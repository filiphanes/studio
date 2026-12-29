//! Persistence: every KV key under a core prefix, plus every key under a known extension's own id prefix, is
//! written to data/state/, one file per owner, and flushed on a clean shutdown. Extensions opt momentary keys out
//! with `"persist": false` in their property schema. A KV watch keeps each owner's `live` entries (the file's
//! content) current; it also keeps saved keys of an extension that is disabled or no longer present (its
//! registration is never removed), so nothing is lost by turning an extension off.
//!
//! keymap/<command id> is the operator's key override for one command ([combo], [] unbinds it).
//! channel/<ext>/<id> are the channels operators create: user configuration, so they persist like config.
//! playback/<ext>/<id> and held/<key> are what is held now (docs/MESH.md "Held values"): saved, since the value beneath
//! must come back after a restart too.
//!
//! Files: `<ext>.cbor` holds `<ext>/…`, and `config/`, `channel/`, `playback/` and `held/<ext>/…`; `core.cbor` holds every other key
//! of a core domain: `layout/…`, `keymap/…`, `timer/…`, `palette/…`, `catalog/…` and the core's `config/…`
//! (`config/ext/…`, `config/agent/…`, `config/hub/…`, `config/files`; see `owner`). Each is a CBOR sequence (see cbor.rs): a snapshot of
//! the owner's entries, then a log of changes appended at most once per `save_every` (the latest value of each
//! key that changed, so a fader moved a hundred times costs one entry). A file whose log outgrows its live data
//! is rewritten (compacted) atomically, and so is one whose stale log is over a quarter of its live data on a clean
//! shutdown (a large show with a few changes is not rewritten at every stop). Values and keys are shared (`Arc`):
//! a save takes its entries under the lock as reference counts and encodes and writes them after it, so the KV
//! watch never waits for a large file to be encoded. The watch drops a key that is not saved before it copies the
//! value, and a value equal to the stored one costs no allocation.
//!
//! `save_every` is short (20 ms) because the agent can crash while its backends outlive it (local launch): the
//! next hub restores these files and the backends act on them again, so a take, a cue or a graphic saved seconds
//! late would be rolled back on air. An append reaches the OS at once, which a crashed process cannot undo; it is
//! synced to the disk at most every `SYNC_EVERY` (a power cut may lose that much), a compaction at once. Loading replays a file in
//! order and cuts off an entry an interrupted append left torn. Values are stored as the KV holds them: only a
//! restore (a trust boundary) checks that one is JSON.
//!
//! Each entry carries the timestamp of the write that set it, and a restore puts the value back with that timestamp
//! (`Kv::put_at`), so a key keeps its revision across restarts and the storage orders it against other replicas'
//! writes by when it was written, not by when this hub started. A deletion stays in the file as a tombstone (no
//! value) until the first rewrite after the retention window (`--retention`, 7 days); with replication (the
//! default) it is restored as a deletion at its timestamp, so a replica that still holds the old value
//! cannot bring it back. The retention rule: a hub that was away longer than the window (`alive`, written hourly
//! and at shutdown) sets its saved state aside (`*.cbor.stale`) and starts empty, taking the current state from the
//! other replicas instead of reviving what they deleted and forgot; but only when another hub answers within a few
//! seconds of the start, since otherwise the files are the only copy. Without replication they are always restored.
//!
//! A file of another format is moved aside (<owner>.cbor.v<format>, or .bad when it is not a state file): the hub
//! starts without that state.
use crate::cbor;
use crate::keyexpr::is_valid_kv_key;
use crate::kv::Kv;
use crate::manifest::{Ephemeral, is_reserved, is_valid_id};
use crate::payload::as_json;
use crate::{info, warn};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use zenoh::sample::SampleKind;
use zenoh::time::{NTP64, Timestamp, TimestampId};

/// The core domains that are saved: every one but `ext/` (each agent's live status records, written again at start).
pub const CORE_PERSIST: [&str; 9] = ["layout/", "config/", "channel/", "playback/", "held/", "timer/", "keymap/", "palette/", "catalog/"];
pub const FORMAT: u64 = 4;
const CORE_FILE: &str = "core";
/// A log may grow to twice the live data plus this before its file is compacted.
const LOG_SLACK: u64 = 64 * 1024;
/// How long an append may wait for its sync to the disk.
const SYNC_EVERY: Duration = Duration::from_secs(2);
/// How often a running hub marks its saved state as current (`alive`), for the retention rule.
const ALIVE_EVERY: Duration = Duration::from_secs(3600);
const ALIVE_FILE: &str = "alive";
/// How long a hub whose saved state is past the retention window waits for another hub before restoring it anyway.
const PEER_WAIT: Duration = Duration::from_secs(4);
/// The storages have taken an older write by then, so a deletion sent again comes after it (`delete_again`).
const REVIVED_WAIT: Duration = Duration::from_millis(300);

/// A timestamp as the files store it: the NTP64 time (8 bytes, big-endian), then the writer's id (its significant
/// little-endian bytes, 1 to 16).
fn ts_bytes(ts: &Timestamp) -> Vec<u8> {
    let id = ts.get_id();
    let mut out = ts.get_time().as_u64().to_be_bytes().to_vec();
    out.extend_from_slice(&id.to_le_bytes()[..id.size()]);
    out
}

fn ts_len(ts: &Timestamp) -> usize {
    8 + ts.get_id().size()
}

fn ts_from(bytes: &[u8]) -> Option<Timestamp> {
    let (time, id) = bytes.split_at_checked(8)?;
    let id = TimestampId::try_from(id).ok()?;
    Some(Timestamp::new(NTP64(u64::from_be_bytes(time.try_into().ok()?)), id))
}

/// Now as an NTP64 time (the clock the timestamps use).
fn ntp_now() -> NTP64 {
    NTP64::from(SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default())
}

fn has_core_prefix(key: &str) -> bool {
    CORE_PERSIST.iter().any(|p| key.starts_with(p))
}

/// Core prefixes, and an extension's own keys minus the ones its schema says not to persist. The watch's first
/// per-delivery test: it runs before any value work.
pub fn persisted(key: &str, exts: &HashMap<String, Ephemeral>) -> bool {
    if has_core_prefix(key) {
        return true;
    }
    let Some((ext_id, _)) = key.split_once('/') else { return false };
    match exts.get(ext_id) {
        Some(ephemeral) => !ephemeral.covers(key),
        None => false,
    }
}

/// The file a key is saved in: its extension's (`<ext>/…`, and `config/`, `channel/`, `playback/` and `held/<ext>/…`), else core's. A
/// reserved name is never an extension's (manifest.rs `is_reserved`), so `config/agent/…`, `config/ext/…` and every
/// other core domain stay in core's file.
pub fn owner(key: &str) -> &str {
    let mut parts = key.split('/');
    let first = parts.next().unwrap_or("");
    let ext = match first {
        "config" | "channel" | "playback" | "held" => match (parts.next(), parts.next()) {
            (Some(id), Some(_)) => id,
            _ => CORE_FILE,
        },
        id => id,
    };
    if is_valid_id(ext) && !is_reserved(ext) { ext } else { CORE_FILE }
}

/// A stored value as JSON text for the KV: kept as it is when it parses, else as_json's reading of it.
fn json_bytes(value: &[u8]) -> Vec<u8> {
    if serde_json::from_slice::<serde::de::IgnoredAny>(value).is_ok() {
        return value.to_vec();
    }
    serde_json::to_vec(&as_json(value)).unwrap_or_default()
}

/// A stored value: shared, so a save's snapshot of a file is reference counts, not copies.
type Bytes = Arc<[u8]>;

fn entry_len(key: &str, value: Option<&[u8]>, ts: &Timestamp) -> u64 {
    cbor::entry_len(key.len(), value.map(<[u8]>::len), ts_len(ts))
}

/// One saved key: its value, or None for a tombstone (a deletion kept for the retention window, so a replica that
/// still holds the old value cannot bring it back), and the timestamp of the write that set it.
#[derive(Clone)]
struct Item {
    value: Option<Bytes>,
    ts: Timestamp,
}

impl Item {
    fn len(&self, key: &str) -> u64 {
        entry_len(key, self.value.as_deref(), &self.ts)
    }
}

/// What a save writes for one file: the changed entries appended, or every entry (values and live tombstones).
enum Job {
    Append(Vec<(Arc<str>, Item)>),
    Compact(Vec<(Arc<str>, Item)>),
}

impl Job {
    fn encode(&self) -> Vec<u8> {
        let mut buf = Vec::new();
        let (entries, header) = match self {
            Job::Append(entries) => (entries, false),
            Job::Compact(entries) => (entries, !entries.is_empty()),
        };
        if header {
            cbor::header(&mut buf, FORMAT);
        }
        for (key, item) in entries {
            cbor::entry(&mut buf, key, item.value.as_deref(), &ts_bytes(&item.ts));
        }
        buf
    }
}

/// One owner's saved keys and what its file holds.
#[derive(Default)]
struct Shard {
    /// The saved keys, tombstones included.
    live: BTreeMap<Arc<str>, Item>,
    /// The encoded size of `live` (its entries, without the header).
    live_bytes: u64,
    /// Keys changed since the last save (sharing `live`'s key).
    dirty: BTreeSet<Arc<str>>,
    /// The file's length (0: no file).
    file_bytes: u64,
    /// The file is a snapshot with no log after it.
    clean: bool,
    /// The file must be rewritten: an append failed, or it holds entries another file owns.
    rewrite: bool,
    /// Appended to since its last sync to the disk.
    unsynced: bool,
}

impl Shard {
    /// Applies a write (None: deleted) without marking it; the stored key when the file must change. A write older
    /// than the saved one is ignored (the latest write wins, as in the storage). An unchanged value only takes the
    /// newer timestamp in memory: nothing to write, nothing allocated (the file keeps the older one, which restores
    /// the same value). A deletion keeps the key as a tombstone, also one of a key not saved here (a file's own
    /// tombstones come back that way, and a replica may still hold the key).
    fn apply(&mut self, key: &str, value: Option<&[u8]>, ts: Timestamp) -> Option<Arc<str>> {
        if let Some(old) = self.live.get_mut(key) {
            if ts <= old.ts {
                return None;
            }
            if old.value.as_deref() == value {
                self.live_bytes = self.live_bytes + ts_len(&ts) as u64 - ts_len(&old.ts) as u64;
                old.ts = ts;
                return None;
            }
            let item = Item { value: value.map(Bytes::from), ts };
            self.live_bytes = self.live_bytes + item.len(key) - old.len(key);
            *old = item;
            return self.live.get_key_value(key).map(|(k, _)| k.clone());
        }
        let k: Arc<str> = Arc::from(key);
        let item = Item { value: value.map(Bytes::from), ts };
        self.live_bytes += item.len(key);
        self.live.insert(k.clone(), item);
        Some(k)
    }

    /// Whether a write is older than the deletion this key has here.
    fn deleted_since(&self, key: &str, ts: &Timestamp) -> bool {
        self.live.get(key).is_some_and(|i| i.value.is_none() && i.ts > *ts)
    }

    /// Drops the tombstones older than `cutoff`; true when one was dropped.
    fn purge(&mut self, cutoff: NTP64) -> bool {
        let expired: Vec<Arc<str>> = self.live.iter().filter(|(_, i)| i.value.is_none() && *i.ts.get_time() < cutoff).map(|(k, _)| k.clone()).collect();
        for key in &expired {
            if let Some(item) = self.live.remove(key) {
                self.live_bytes -= item.len(key);
            }
            self.dirty.remove(key);
        }
        !expired.is_empty()
    }

    /// The saved values (not the tombstones).
    fn values(&self) -> impl Iterator<Item = (&Arc<str>, &Bytes, &Timestamp)> {
        self.live.iter().filter_map(|(k, i)| i.value.as_ref().map(|v| (k, v, &i.ts)))
    }

    /// Removes a key without a trace (no tombstone): one its owner no longer persists.
    fn forget(&mut self, key: &str) -> bool {
        let Some(item) = self.live.remove(key) else { return false };
        self.live_bytes -= item.len(key);
        self.dirty.remove(key);
        self.rewrite = true;
        true
    }

    fn set(&mut self, key: &str, value: Option<&[u8]>, ts: Timestamp) -> bool {
        let Some(k) = self.apply(key, value, ts) else { return false };
        if !self.dirty.contains(key) {
            self.dirty.insert(k);
        }
        true
    }

    /// Bytes of the file that are not the live entries: superseded values and deletes in its log.
    fn stale_bytes(&self) -> u64 {
        self.file_bytes.saturating_sub(cbor::header_len(FORMAT) + self.live_bytes)
    }

    /// What the next save writes for this file, and clears `dirty`: an append of the changed keys, or a rewrite
    /// when it must be rewritten, when the append would let the log outgrow twice the live data, or on shutdown
    /// (`finish`) when the stale log is over a quarter of the live data. A rewrite leaves out the tombstones older
    /// than `cutoff`. Reference counts only: no value is copied.
    fn take_job(&mut self, finish: bool, cutoff: NTP64) -> Option<Job> {
        let mut compact = self.rewrite || (finish && !self.clean && self.stale_bytes() * 4 > self.live_bytes);
        if self.dirty.is_empty() && !compact {
            return None;
        }
        if !compact {
            let append: u64 = self.dirty.iter().filter_map(|k| self.live.get(&**k).map(|i| i.len(k))).sum();
            compact = self.file_bytes == 0 || self.file_bytes + append > 2 * self.live_bytes + LOG_SLACK;
        }
        let job = if compact {
            self.purge(cutoff);
            Job::Compact(self.live.iter().map(|(k, i)| (k.clone(), i.clone())).collect())
        } else {
            Job::Append(self.dirty.iter().filter_map(|k| self.live.get(&**k).map(|i| (k.clone(), i.clone()))).collect())
        };
        self.dirty.clear();
        Some(job)
    }
}

struct State {
    shards: HashMap<String, Shard>,
    exts: HashMap<String, Ephemeral>,
    armed: bool,
    sync_armed: bool,
}

/// How saved state meets other replicas (docs/MESH.md "Persistence with replicas").
#[derive(Clone, Copy)]
pub struct Replicas {
    /// The KV is replicated (unless --no-replicate): tombstones are restored, and state older than `retention` is
    /// not, when another hub is up.
    pub on: bool,
    /// How long a tombstone is kept, and how old saved state may be and still merge with other replicas.
    pub retention: Duration,
}

#[derive(Clone)]
pub struct Persist {
    dir: PathBuf,
    every: Duration,
    replicas: Replicas,
    kv: Kv,
    st: Arc<Mutex<State>>,
    /// Held for a whole save, so two saves never interleave their writes to one file.
    io: Arc<Mutex<()>>,
    /// The subscribers that follow the KV, by pattern: each persisted core prefix and each registered extension's
    /// domain (`<id>/**`); None until start().
    _watch: Arc<Mutex<Option<HashMap<String, zenoh::pubsub::Subscriber<()>>>>>,
}

impl Persist {
    pub fn new(dir: PathBuf, every: Duration, replicas: Replicas, kv: Kv) -> Self {
        Persist {
            dir,
            every,
            replicas,
            kv,
            st: Arc::new(Mutex::new(State { shards: HashMap::new(), exts: HashMap::new(), armed: false, sync_armed: false })),
            io: Arc::default(),
            _watch: Arc::new(Mutex::new(None)),
        }
    }

    /// Reads data/state/ and restores the core prefixes into the KV.
    pub async fn load(&self) {
        let mut files: Vec<PathBuf> = match std::fs::read_dir(&self.dir) {
            Ok(rd) => rd.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "cbor")).collect(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return warn!("could not read {}: {e}", self.dir.display()),
        };
        files.sort();
        if let Some(age) = self.too_old().filter(|_| !files.is_empty()) {
            if self.other_hub().await {
                self.set_aside_stale(&files, age);
                self.mark_alive();
                return;
            }
            warn!("saved state is {} days old, beyond the retention window, but no other hub is up: restoring it (it is the only copy)", age.as_secs() / 86_400);
        }
        let cutoff = self.cutoff();
        let mut restore = Vec::new();
        let mut arm = false;
        {
            let mut st = self.st.lock().unwrap();
            for file in files {
                arm |= read_file(&file, &mut st.shards);
            }
            for shard in st.shards.values_mut() {
                if shard.purge(cutoff) {
                    shard.rewrite = true;
                    arm = true;
                }
                restore.extend(shard.live.iter().filter(|(k, i)| has_core_prefix(k) && (i.value.is_some() || self.replicas.on)).map(|(k, i)| (k.to_string(), i.clone())));
            }
            if arm {
                self.arm(&mut st);
            }
        }
        let n = self.put_back(restore).await;
        info!("restored {n} persisted KV entries from {}", self.dir.display());
        self.mark_alive();
    }

    /// Puts saved entries back with their original timestamps: a value, or a tombstone as a deletion. A newer write
    /// of the same key elsewhere (another replica) wins over it in the storage. The count of entries written.
    async fn put_back(&self, entries: Vec<(String, Item)>) -> usize {
        let mut n = 0;
        for (key, item) in entries {
            let done = match &item.value {
                Some(v) => self.kv.put_at(&key, json_bytes(v), item.ts).await.map(|_| ()),
                None => self.kv.delete_at(&key, item.ts).await,
            };
            n += usize::from(done.is_ok());
        }
        n
    }

    /// The oldest a tombstone may be.
    fn cutoff(&self) -> NTP64 {
        ntp_now() - NTP64::from(self.replicas.retention)
    }

    /// With replicas, the age of saved state older than the retention window: when the hub was last running
    /// (`alive`), so a machine back after longer starts empty and takes the current state from the other replicas
    /// instead of merging values and deletions from before what they still remember.
    fn too_old(&self) -> Option<Duration> {
        if !self.replicas.on {
            return None;
        }
        let ms: u64 = std::fs::read_to_string(self.dir.join(ALIVE_FILE)).ok()?.trim().parse().ok()?;
        let age = SystemTime::now().duration_since(UNIX_EPOCH + Duration::from_millis(ms)).ok()?;
        (age > self.replicas.retention).then_some(age)
    }

    /// Whether another hub's storages are up (its token `svc/studio-agent/<zid>`; this hub declares its own only after
    /// loading), waiting a few seconds for the links to come up.
    async fn other_hub(&self) -> bool {
        let deadline = tokio::time::Instant::now() + PEER_WAIT;
        loop {
            if let Ok(replies) = self.kv.session.liveliness().get("svc/studio-agent/*").timeout(Duration::from_millis(500)).await {
                if replies.recv_async().await.is_ok_and(|r| r.result().is_ok()) {
                    return true;
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// Moves every state file aside (`<owner>.cbor.stale`, replacing an older one), so the hub starts without them.
    fn set_aside_stale(&self, files: &[PathBuf], age: Duration) {
        warn!(
            "saved state is {} days old, beyond the {}-day retention window and another hub is up: starting without it (the files are moved to *.cbor.stale); the other replicas fill the KV",
            age.as_secs() / 86_400,
            self.replicas.retention.as_secs() / 86_400
        );
        for file in files {
            let aside = file.with_extension("cbor.stale");
            if let Err(e) = std::fs::rename(file, &aside) {
                warn!("could not move {} aside: {e}", file.display());
            }
        }
    }

    /// Records that the saved state is current as of now (`alive`, ms since the epoch).
    fn mark_alive(&self) {
        let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        if let Err(e) = write_atomic(&self.dir.join(ALIVE_FILE), ms.to_string().as_bytes()) {
            warn!("could not write {}: {e}", self.dir.join(ALIVE_FILE).display());
        }
    }

    /// Records which keys of an extension are not saved (every discovered extension, never removed). Saved
    /// keys that are among them (saved before the property was marked) are dropped from its file.
    pub fn register(&self, ext_id: &str, ephemeral: Ephemeral) {
        let mut st = self.st.lock().unwrap();
        if let Some(shard) = st.shards.get_mut(ext_id) {
            let prefix = format!("{ext_id}/");
            let stale: Vec<Arc<str>> = shard.live.keys().filter(|k| k.starts_with(&prefix) && ephemeral.covers(k)).cloned().collect();
            for key in &stale {
                shard.forget(key);
            }
            if !stale.is_empty() {
                info!("dropped {} saved {ext_id} keys its manifest no longer persists", stale.len());
                self.arm(&mut st);
            }
        }
        st.exts.insert(ext_id.to_string(), ephemeral);
    }

    /// The registered domains (extensions, --domain) and whether a key is saved: what a show file
    /// holds (show.rs).
    pub fn saved_domains(&self) -> (Vec<String>, HashMap<String, Ephemeral>) {
        let st = self.st.lock().unwrap();
        let mut ids: Vec<String> = st.exts.keys().cloned().collect();
        ids.sort();
        (ids, st.exts.clone())
    }

    /// Puts an extension's saved keys back into the (memory-only) storage before its backend starts.
    pub async fn restore(&self, ext_id: &str) {
        // An extension discovered after start (a rescan) is followed from now on; the values restored below are
        // the ones its file holds, so their deliveries arm no save.
        if let Err(e) = self.follow(&format!("{ext_id}/**")).await {
            warn!("cannot follow {ext_id}/**: {e}");
        }
        let prefix = format!("{ext_id}/");
        let candidates: Vec<(String, Item)> = {
            let st = self.st.lock().unwrap();
            let ephemeral = st.exts.get(ext_id).cloned().unwrap_or_default();
            let Some(shard) = st.shards.get(ext_id) else { return };
            shard
                .live
                .range::<str, _>((std::ops::Bound::Included(prefix.as_str()), std::ops::Bound::Unbounded))
                .take_while(|(k, _)| k.starts_with(&prefix))
                .filter(|(k, i)| !ephemeral.covers(k) && (i.value.is_some() || self.replicas.on))
                .map(|(k, i)| (k.to_string(), i.clone()))
                .collect()
        };
        if candidates.is_empty() {
            return;
        }
        // What the KV has already (from a replica, or from a backend that survived the hub) stays unless the saved write
        // is newer: this hub may have run the show while the others were away.
        let mut present: HashMap<String, Timestamp> = HashMap::new();
        for e in self.kv.entries(&format!("{ext_id}/**")).await {
            if let Some(ts) = e.timestamp
                && present.get(&e.key).is_none_or(|seen| *seen < ts)
            {
                present.insert(e.key, ts);
            }
        }
        let n = self.put_back(candidates.into_iter().filter(|(k, i)| present.get(k).is_none_or(|ts| i.ts > *ts)).collect()).await;
        if n > 0 {
            info!("restored {n} persisted KV entries for {ext_id}");
        }
    }

    /// The patterns persistence follows: the persisted core prefixes and every registered extension's domain. A
    /// pattern never spans two domains (a watch on `**` would take in every stream and event).
    fn patterns(&self) -> Vec<String> {
        let mut out: Vec<String> = CORE_PERSIST.iter().map(|p| format!("{p}**")).collect();
        out.extend(self.st.lock().unwrap().exts.keys().map(|id| format!("{id}/**")));
        out
    }

    /// Follows the KV after load and the default-layout seeding, before the extensions start (each one's domain is
    /// followed by `restore`). Values are kept as
    /// delivered: no JSON work happens on a delivery. Its own subscribers rather than `Kv::watch`, which copies
    /// every value: the payload is read in place, and copied only for a saved key whose value changed.
    pub async fn start(&self) -> anyhow::Result<()> {
        self._watch.lock().unwrap().get_or_insert_with(HashMap::new);
        let me = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(ALIVE_EVERY);
            tick.tick().await;
            loop {
                tick.tick().await;
                let m = me.clone();
                let _ = tokio::task::spawn_blocking(move || m.mark_alive()).await;
            }
        });
        for pattern in self.patterns() {
            self.follow(&pattern).await?;
        }
        Ok(())
    }

    /// Subscribes to one pattern (once), when following has started.
    async fn follow(&self, pattern: &str) -> anyhow::Result<()> {
        if self._watch.lock().unwrap().as_ref().is_none_or(|subs| subs.contains_key(pattern)) {
            return Ok(());
        }
        let me = self.clone();
        let session = self.kv.session.clone();
        let sub = self
            .kv
            .session
            .declare_subscriber(pattern.to_string())
            .callback(move |s| {
                let key = s.key_expr().as_str();
                let ts = s.timestamp().copied().unwrap_or_else(|| session.new_timestamp());
                if s.kind() == SampleKind::Delete {
                    me.update(key, None, ts);
                } else {
                    me.update(key, Some(&s.payload().to_bytes()), ts);
                }
            })
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        if let Some(subs) = self._watch.lock().unwrap().as_mut() {
            subs.entry(pattern.to_string()).or_insert(sub);
        }
        Ok(())
    }

    fn update(&self, key: &str, value: Option<&[u8]>, ts: Timestamp) {
        let mut st = self.st.lock().unwrap();
        if !persisted(key, &st.exts) {
            return;
        }
        let owner = owner(key);
        if !st.shards.contains_key(owner) {
            st.shards.insert(owner.to_string(), Shard::default());
        }
        let Some(shard) = st.shards.get_mut(owner) else { return };
        let revived = self.replicas.on && value.is_some() && shard.deleted_since(key, &ts);
        if shard.set(key, value, ts) {
            self.arm(&mut st);
        }
        if revived {
            self.delete_again(key.to_string());
        }
    }

    /// A replica that was away put back a key that was deleted since. The storage should ignore that, but Zenoh 1.10.2's
    /// takes an older write while the newer one is not in its replication log yet, up to 10 s (storages_mgt/service.rs
    /// `guard_cache_if_latest`), and then knows of no deletion any more. So it gets the deletion again, with its own time.
    fn delete_again(&self, key: String) {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(REVIVED_WAIT).await;
            let deleted = me.st.lock().unwrap().shards.get(owner(&key)).and_then(|s| s.live.get(key.as_str())).filter(|i| i.value.is_none()).map(|i| i.ts);
            let Some(ts) = deleted else { return }; // written anew meanwhile
            if let Err(e) = me.kv.delete_at(&key, ts).await {
                warn!("{key} was deleted, and an older value came back: {e}");
            }
        });
    }

    /// Schedules a save `every` from now, unless one is already scheduled.
    fn arm(&self, st: &mut State) {
        if st.armed {
            return;
        }
        st.armed = true;
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(me.every).await;
            let _ = tokio::task::spawn_blocking(move || me.save(false)).await;
        });
    }

    /// Schedules a sync of the appended files `SYNC_EVERY` from now, unless one is already scheduled.
    fn arm_sync(&self, st: &mut State) {
        if st.sync_armed {
            return;
        }
        st.sync_armed = true;
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(SYNC_EVERY).await;
            let _ = tokio::task::spawn_blocking(move || me.sync()).await;
        });
    }

    /// Syncs the files appended to since their last sync.
    fn sync(&self) {
        let _io = self.io.lock().unwrap();
        self.sync_files();
    }

    /// `sync` for a caller that holds `io`.
    fn sync_files(&self) {
        let names: Vec<String> = {
            let mut st = self.st.lock().unwrap();
            st.sync_armed = false;
            st.shards.iter_mut().filter(|(_, s)| s.unsynced).map(|(n, s)| {
                s.unsynced = false;
                n.clone()
            }).collect()
        };
        for name in names {
            let file = self.dir.join(format!("{name}.cbor"));
            if let Err(e) = std::fs::OpenOptions::new().append(true).open(&file).and_then(|f| f.sync_data()) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    warn!("could not sync {}: {e}", file.display());
                }
            }
        }
    }

    /// Reads the persisted keys straight from the storage and saves, compacting every file: used on shutdown, so
    /// the files never depend on how far the watch got.
    pub async fn flush(&self) {
        let exts = self.st.lock().unwrap().exts.clone();
        let mut current: BTreeMap<String, (Vec<u8>, Timestamp)> = BTreeMap::new();
        let now = self.kv.session.new_timestamp();
        for pattern in self.patterns() {
            current.extend(self.kv.entries(&pattern).await.into_iter().filter(|e| persisted(&e.key, &exts)).map(|e| (e.key, (e.value, e.timestamp.unwrap_or(now)))));
        }
        {
            let mut st = self.st.lock().unwrap();
            for shard in st.shards.values_mut() {
                let gone: Vec<Arc<str>> = shard.values().map(|(k, _, _)| k).filter(|k| !current.contains_key(&***k) && persisted(k, &exts)).cloned().collect();
                for key in gone {
                    shard.set(&key, None, now);
                }
            }
            for (key, (value, ts)) in current {
                st.shards.entry(owner(&key).to_string()).or_default().set(&key, Some(&value), ts);
            }
        }
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || {
            me.save(true);
            me.mark_alive();
        })
        .await;
    }

    /// Writes what changed (`Shard::take_job`): an append of the changed keys to their owners' files, or a rewrite.
    /// The jobs are taken under the state lock as reference counts; encoding and writing happen after it, under
    /// `io` only. On shutdown (`finish`) the appended files are synced before it returns.
    pub fn save(&self, finish: bool) {
        let _io = self.io.lock().unwrap();
        let cutoff = self.cutoff();
        let jobs: Vec<(String, Job)> = {
            let mut st = self.st.lock().unwrap();
            st.armed = false;
            st.shards.iter_mut().filter_map(|(name, shard)| shard.take_job(finish, cutoff).map(|job| (name.clone(), job))).collect()
        };
        for (name, job) in jobs {
            let compact = matches!(job, Job::Compact(_));
            let buf = job.encode();
            drop(job);
            let file = self.dir.join(format!("{name}.cbor"));
            let result = if !compact {
                append(&file, &buf)
            } else if buf.is_empty() {
                std::fs::remove_file(&file).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(anyhow::Error::from)
            } else {
                write_atomic(&file, &buf)
            };
            let mut st = self.st.lock().unwrap();
            let Some(shard) = st.shards.get_mut(&name) else { continue };
            match result {
                Ok(()) if compact => {
                    shard.file_bytes = buf.len() as u64;
                    shard.clean = true;
                    shard.rewrite = false;
                    shard.unsynced = false;
                }
                Ok(()) => {
                    shard.file_bytes += buf.len() as u64;
                    shard.clean = false;
                    shard.unsynced = true;
                    self.arm_sync(&mut st);
                }
                Err(e) => {
                    warn!("could not persist state to {}: {e}", file.display());
                    shard.rewrite = true;
                    self.arm(&mut st);
                }
            }
        }
        if finish {
            self.sync_files();
        }
    }
}

/// Replays one file into the shards. True when something must be saved: entries it holds for another owner, a
/// torn tail it could not cut off.
fn read_file(file: &Path, shards: &mut HashMap<String, Shard>) -> bool {
    let Some(name) = file.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { return false };
    let raw = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) => {
            warn!("could not read {}: {e}", file.display());
            return false;
        }
    };
    let mut r = cbor::Reader::new(&raw);
    match r.header() {
        Some(FORMAT) => {}
        other => {
            let aside = file.with_extension(other.map_or("cbor.bad".to_string(), |f| format!("cbor.v{f}")));
            match std::fs::rename(file, &aside) {
                Ok(()) => warn!("{} is not a format {FORMAT} state file: moved to {}, starting without it", file.display(), aside.display()),
                Err(e) => warn!("{} is not a format {FORMAT} state file and could not be moved aside: {e}", file.display()),
            }
            return false;
        }
    }
    let mut entries = 0usize;
    let mut foreign = false;
    while let Some((key, value, ts)) = r.entry() {
        entries += 1;
        let Some(ts) = ts_from(ts).filter(|_| is_valid_kv_key(key)) else {
            foreign = true;
            continue;
        };
        let owner = owner(key);
        let shard = shards.entry(owner.to_string()).or_default();
        if owner == name {
            shard.apply(key, value, ts);
        } else {
            // In the wrong file (one copied in by hand): saved in its own, dropped from this one.
            shard.set(key, value, ts);
            foreign = true;
        }
    }
    let mut end = raw.len() as u64;
    let mut must_save = foreign;
    if !r.at_end() {
        warn!("{}: {} bytes after the last complete entry (an interrupted save) cut off", file.display(), raw.len() - r.pos);
        end = r.pos as u64;
        if let Err(e) = std::fs::OpenOptions::new().write(true).open(file).and_then(|f| f.set_len(end)) {
            warn!("could not cut off {}: {e}", file.display());
            must_save = true;
        }
    }
    let shard = shards.entry(name).or_default();
    shard.file_bytes = end;
    shard.clean = !foreign && entries == shard.live.len();
    shard.rewrite = foreign || must_save;
    must_save
}

fn append(file: &Path, data: &[u8]) -> anyhow::Result<()> {
    let mut f = std::fs::OpenOptions::new().append(true).open(file)?;
    f.write_all(data)?;
    Ok(())
}

/// Writes a file whole: a temporary file, synced, renamed over it, and the folder synced, so a crash leaves the old
/// file or the new one.
pub fn write_atomic(file: &Path, data: &[u8]) -> anyhow::Result<()> {
    let dir = file.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp = file.with_extension("tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, file)?;
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

pub fn now_iso() -> String {
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, (rem / 60) % 60, rem % 60, d.subsec_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_keys() {
        let mut exts = HashMap::new();
        let of = |id: &str, properties: serde_json::Value| Ephemeral::of(serde_json::json!({ "properties": properties }).as_object().unwrap(), id);
        exts.insert("media".to_string(), of("media", serde_json::json!({ "media/*/live": { "persist": false } })));
        exts.insert("lyrics".to_string(), Ephemeral::default());
        assert!(persisted("layout/worship", &exts));
        assert!(persisted("palette/colors", &exts), "the operators' color palette");
        assert!(!persisted("ext/media/agent-a", &exts), "an agent's status record");
        assert!(persisted("config/ext/media", &exts));
        assert!(persisted("media/main/file", &exts));
        assert!(!persisted("media/main/live", &exts));
        assert!(!persisted("media/main/live/title", &exts));
        assert!(persisted("lyrics/index", &exts));
        assert!(!persisted("unknown/x", &exts));
        assert!(!persisted("presence/x", &exts));
        assert!(!persisted("lyrics", &exts));
    }

    #[test]
    fn owners() {
        assert_eq!(owner("layout/worship"), "core");
        assert_eq!(owner("keymap/shell.clock"), "core");
        assert_eq!(owner("timer/onair"), "core");
        assert_eq!(owner("config/ext/dmx"), "core");
        assert_eq!(owner("config/browser-windows/stage"), "browser-windows");
        assert_eq!(owner("config/theme"), "core");
        assert_eq!(owner("channel/playout/channel-1"), "playout");
        assert_eq!(owner("playback/rundown/sunday.c1"), "rundown");
        assert_eq!(owner("held/audio/foh/ch/1/fader"), "audio");
        assert_eq!(owner("dmx/cue/1/1.5"), "dmx");
        assert_eq!(owner("config/.x/y"), "core");
        // The core's own names are never an extension's file.
        assert_eq!(owner("config/agent/video-a"), "core");
        assert_eq!(owner("config/hub/dev"), "core");
        assert_eq!(owner("catalog/lyrics"), "core");
        assert_eq!(owner("palette/colors"), "core");
    }

    #[test]
    fn iso_time() {
        let s = now_iso();
        assert_eq!(s.len(), 24);
        assert!(s.ends_with('Z'));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-persist-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A timestamp `secs` seconds after the NTP epoch, by writer 1.
    fn ts(secs: u64) -> Timestamp {
        Timestamp::new(NTP64(secs << 32), TimestampId::try_from(&[1u8][..]).unwrap())
    }

    const KEEP_ALL: NTP64 = NTP64(0);

    /// A state file of entries written at 1, 2, 3… seconds.
    fn file(entries: &[(&str, Option<&[u8]>)]) -> Vec<u8> {
        let mut buf = Vec::new();
        cbor::header(&mut buf, FORMAT);
        for (i, (k, v)) in entries.iter().enumerate() {
            cbor::entry(&mut buf, k, *v, &ts_bytes(&ts(i as u64 + 1)));
        }
        buf
    }

    #[test]
    fn timestamps_round_trip() {
        let id = TimestampId::try_from(&[0x34u8, 0x12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff][..]).unwrap();
        for t in [ts(7), Timestamp::new(NTP64(u64::MAX), id)] {
            let b = ts_bytes(&t);
            assert_eq!(b.len(), ts_len(&t));
            assert_eq!(ts_from(&b), Some(t));
        }
        assert_eq!(ts_bytes(&ts(1)), [0, 0, 0, 1, 0, 0, 0, 0, 1]);
        assert_eq!(ts_from(&[0, 0, 0, 1, 0, 0, 0, 0]), None, "no id");
        assert_eq!(ts_from(&[0, 0, 0, 1, 0, 0, 0, 0, 0]), None, "a zero id");
        assert_eq!(ts_from(&[0; 25]), None, "an id over 16 bytes");
    }

    #[test]
    fn replays_a_log_and_cuts_a_torn_tail() {
        let dir = scratch("replay");
        let mut buf = file(&[("dmx/gm", Some(b"1")), ("dmx/fixture/1", Some(b"{}")), ("dmx/gm", Some(b"0.5")), ("dmx/fixture/1", None)]);
        let good = buf.len();
        cbor::entry(&mut buf, "dmx/blackout", Some(b"true"), &ts_bytes(&ts(9)));
        buf.truncate(buf.len() - 2);
        let path = dir.join("dmx.cbor");
        std::fs::write(&path, &buf).unwrap();
        let mut shards = HashMap::new();
        assert!(!read_file(&path, &mut shards));
        let dmx = &shards["dmx"];
        assert!(!dmx.live.contains_key("dmx/blackout"), "the torn entry is cut off");
        assert_eq!(dmx.values().count(), 1);
        let gm = &dmx.live["dmx/gm"];
        assert_eq!((gm.value.as_deref(), gm.ts), (Some(&b"0.5"[..]), ts(3)), "the value with the timestamp it was written at");
        let gone = &dmx.live["dmx/fixture/1"];
        assert_eq!((gone.value.as_deref(), gone.ts), (None, ts(4)), "a deletion is a tombstone");
        assert!(!dmx.clean, "a file with a log is compacted at shutdown");
        assert_eq!(std::fs::metadata(&path).unwrap().len(), good as u64);
        assert_eq!(dmx.file_bytes, good as u64);
    }

    #[test]
    fn moves_entries_to_their_owner_and_other_formats_aside() {
        let dir = scratch("owners");
        let seed = dir.join("seed.cbor");
        std::fs::write(&seed, file(&[("layout/a", Some(b"{}")), ("dmx/gm", Some(b"1"))])).unwrap();
        let old = dir.join("old.cbor");
        let mut v3 = Vec::new();
        cbor::header(&mut v3, 3);
        std::fs::write(&old, v3).unwrap();
        let mut shards = HashMap::new();
        assert!(read_file(&seed, &mut shards));
        assert!(!read_file(&old, &mut shards));
        assert!(shards["core"].dirty.contains("layout/a"));
        assert!(shards["dmx"].dirty.contains("dmx/gm"));
        assert_eq!(shards["dmx"].live["dmx/gm"].ts, ts(2), "moved with its timestamp");
        assert!(shards["seed"].rewrite && shards["seed"].live.is_empty(), "the file the entries came from is emptied (removed)");
        assert!(dir.join("old.cbor.v3").exists() && !old.exists());
    }

    #[test]
    fn a_snapshot_keeps_its_tombstones() {
        let dir = scratch("tomb");
        let path = dir.join("dmx.cbor");
        std::fs::write(&path, file(&[("dmx/gone", None), ("dmx/gm", Some(b"1"))])).unwrap();
        let mut shards = HashMap::new();
        assert!(!read_file(&path, &mut shards));
        let dmx = &shards["dmx"];
        assert_eq!((dmx.live["dmx/gone"].value.as_deref(), dmx.live["dmx/gone"].ts), (None, ts(1)));
        assert!(dmx.clean, "a snapshot, tombstones included");
    }

    #[test]
    fn an_entry_without_a_valid_timestamp_is_dropped() {
        let dir = scratch("badts");
        let mut buf = file(&[("dmx/gm", Some(b"1"))]);
        cbor::entry(&mut buf, "dmx/blackout", Some(b"true"), &[0, 0, 0, 1]);
        let path = dir.join("dmx.cbor");
        std::fs::write(&path, &buf).unwrap();
        let mut shards = HashMap::new();
        assert!(read_file(&path, &mut shards), "the file is rewritten without it");
        assert_eq!(shards["dmx"].live.len(), 1);
    }

    fn shard_with(entries: &[(&str, &[u8])]) -> Shard {
        let mut shard = Shard::default();
        for (k, v) in entries {
            shard.apply(k, Some(v), ts(1));
        }
        shard
    }

    #[test]
    fn a_change_marks_the_key_once_and_an_equal_value_is_no_change() {
        let mut shard = shard_with(&[("dmx/gm", b"1")]);
        assert!(!shard.set("dmx/gm", Some(b"1"), ts(2)), "the same value");
        assert!(shard.dirty.is_empty());
        assert_eq!(shard.live["dmx/gm"].ts, ts(2), "with the newer timestamp, in memory");
        assert!(shard.set("dmx/gm", Some(b"0.5"), ts(3)) && shard.set("dmx/gm", Some(b"0.25"), ts(4)));
        assert_eq!(shard.dirty.len(), 1);
        let key = shard.dirty.iter().next().unwrap();
        assert!(Arc::ptr_eq(key, shard.live.get_key_value("dmx/gm").unwrap().0), "dirty shares the stored key");
        assert!(shard.set("dmx/gm", None, ts(5)) && !shard.set("dmx/gm", None, ts(6)));
        assert_eq!(shard.live_bytes, entry_len("dmx/gm", None, &ts(5)), "a tombstone");
        assert!(shard.set("dmx/other", None, ts(7)), "a deletion of a key never saved is remembered too");
    }

    #[test]
    fn an_older_write_loses() {
        let mut shard = shard_with(&[]);
        assert!(shard.set("dmx/gm", Some(b"1"), ts(5)));
        assert!(!shard.set("dmx/gm", Some(b"0"), ts(4)), "an older value");
        assert!(!shard.set("dmx/gm", None, ts(3)), "an older deletion");
        assert!(!shard.set("dmx/gm", Some(b"0"), ts(5)), "the same write");
        assert_eq!(shard.live["dmx/gm"].value.as_deref(), Some(&b"1"[..]));
        assert!(shard.set("dmx/gm", None, ts(6)));
        assert!(!shard.set("dmx/gm", Some(b"1"), ts(5)), "an older value does not bring a deleted key back");
        assert!(shard.deleted_since("dmx/gm", &ts(5)) && !shard.deleted_since("dmx/gm", &ts(6)) && !shard.deleted_since("dmx/other", &ts(5)));
        assert!(shard.set("dmx/gm", Some(b"2"), ts(7)), "a newer one does");
    }

    #[test]
    fn tombstones_go_at_the_first_rewrite_after_the_retention_window() {
        let mut shard = shard_with(&[("dmx/a", b"1"), ("dmx/b", b"2")]);
        shard.set("dmx/a", None, ts(10));
        shard.set("dmx/b", None, ts(20));
        assert!(matches!(shard.take_job(false, NTP64(15 << 32)), Some(Job::Compact(e)) if e.len() == 1), "no file yet: written whole, without the expired one");
        assert!(!shard.live.contains_key("dmx/a") && shard.live.contains_key("dmx/b"));
        assert_eq!(shard.live_bytes, entry_len("dmx/b", None, &ts(20)));
        assert!(shard.purge(NTP64(25 << 32)) && shard.live.is_empty() && shard.live_bytes == 0);
    }

    #[test]
    fn forget_leaves_no_tombstone() {
        let mut shard = shard_with(&[("media/a/live", b"1")]);
        assert!(shard.forget("media/a/live") && !shard.forget("media/a/live"));
        assert!(shard.live.is_empty() && shard.rewrite);
        assert!(matches!(shard.take_job(false, KEEP_ALL), Some(Job::Compact(e)) if e.is_empty()));
    }

    #[test]
    fn live_bytes_is_the_encoded_size() {
        let mut shard = shard_with(&[("dmx/fixture/1", b"{\"name\":\"a\"}"), ("dmx/gm", b"1")]);
        shard.set("dmx/gm", None, ts(2));
        let job = Job::Compact(shard.live.iter().map(|(k, i)| (k.clone(), i.clone())).collect());
        assert_eq!(job.encode().len() as u64, cbor::header_len(FORMAT) + shard.live_bytes);
    }

    #[test]
    fn shutdown_compacts_only_a_file_with_much_stale_log() {
        let big = vec![b'x'; 10_000];
        let mut shard = shard_with(&[("dmx/cue/1/1", &big), ("dmx/gm", b"1")]);
        let snapshot = cbor::header_len(FORMAT) + shard.live_bytes;
        // A snapshot and a small log (the grand master moved twice): appended at shutdown, not rewritten.
        shard.file_bytes = snapshot + 2 * entry_len("dmx/gm", Some(b"0.5"), &ts(1));
        shard.set("dmx/gm", Some(b"0.7"), ts(2));
        assert!(matches!(shard.take_job(true, KEEP_ALL), Some(Job::Append(e)) if e.len() == 1));
        assert!(shard.take_job(true, KEEP_ALL).is_none(), "nothing left to write");
        // Most of the file superseded (the big cue rewritten): compacted at shutdown, with nothing changed since.
        shard.file_bytes = snapshot + 2 * entry_len("dmx/cue/1/1", Some(&big), &ts(1));
        assert!(matches!(shard.take_job(true, KEEP_ALL), Some(Job::Compact(e)) if e.len() == 2));
        assert!(shard.take_job(false, KEEP_ALL).is_none() && shard.dirty.is_empty());
    }

    #[test]
    fn a_long_log_is_compacted_without_waiting_for_shutdown() {
        let mut shard = shard_with(&[("a/b", b"1")]);
        shard.file_bytes = cbor::header_len(FORMAT) + shard.live_bytes + LOG_SLACK;
        shard.set("a/b", Some(b"2"), ts(2));
        assert!(matches!(shard.take_job(false, KEEP_ALL), Some(Job::Compact(_))));
        let mut fresh = shard_with(&[]);
        fresh.set("a/b", Some(b"1"), ts(1));
        assert!(matches!(fresh.take_job(false, KEEP_ALL), Some(Job::Compact(_))), "no file yet: written whole");
    }

    #[test]
    fn json_only_at_restore() {
        assert_eq!(json_bytes(b"{\"a\":1}"), b"{\"a\":1}");
        assert_eq!(json_bytes(b"plain text"), b"\"plain text\"");
        assert_eq!(json_bytes(b""), b"null");
    }
}
