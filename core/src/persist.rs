//! Persistence: every KV key under a core prefix, plus every key under a known extension's own id prefix, is
//! written to data/state/, one file per owner, and flushed on a clean shutdown. Extensions opt momentary keys out
//! with `"persist": false` in their property schema. A KV watch keeps each owner's `live` entries (the file's
//! content) current; it also keeps saved keys of an extension that is disabled or no longer present (its
//! registration is never removed), so nothing is lost by turning an extension off.
//!
//! keymap/<command id> is the operator's key override for one command ([combo], [] unbinds it).
//! channel/<ext>/<id> are the channels operators create: user configuration, so they persist like config.
//!
//! Files: `<ext>.cbor` holds `<ext>/…`, `config/<ext>/…` and `channel/<ext>/…`; `core.cbor` holds `layout/…`,
//! `keymap/…`, `timer/…` and `config/ext/…` (see `owner`). Each is a CBOR sequence (see cbor.rs): a snapshot of
//! the owner's entries, then a log of changes appended at most once per `save_every` (the latest value of each
//! key that changed, so a fader moved a hundred times costs one entry). A file whose log outgrows its live data
//! is rewritten (compacted) atomically, and so is one whose stale log is over a quarter of its live data on a clean
//! shutdown (a large show with a few changes is not rewritten at every stop). Values and keys are shared (`Arc`):
//! a save takes its entries under the lock as reference counts and encodes and writes them after it, so the KV
//! watch never waits for a large file to be encoded. The watch drops a key that is not saved before it copies the
//! value, and a value equal to the stored one costs no allocation.
//!
//! `save_every` is short (20 ms) because the hub can crash while on-air engines survive it (`survivesHub`): the
//! next hub restores these files and the backends act on them again, so a take, a cue or a graphic saved seconds
//! late would be rolled back on air. An append reaches the OS at once, which a crashed process cannot undo; it is
//! synced to the disk at most every `SYNC_EVERY` (a power cut may lose that much), a compaction at once. Loading replays a file in
//! order and cuts off an entry an interrupted append left torn. Values are stored as the KV holds them: only a
//! restore (a trust boundary) checks that one is JSON.
//!
//! A file of another format is moved aside (<owner>.cbor.v<format>, or .bad when it is not a state file), and so
//! is a data/state.json from before (state.json.v<format>): the hub starts without that state.
use crate::cbor;
use crate::keyexpr::{covers, is_valid_kv_key};
use crate::kv::Kv;
use crate::manifest::is_valid_id;
use crate::payload::as_json;
use crate::{info, warn};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zenoh::sample::SampleKind;

pub const CORE_PERSIST: [&str; 5] = ["layout/", "config/", "channel/", "timer/", "keymap/"];
pub const FORMAT: u64 = 3;
const CORE_FILE: &str = "core";
/// A log may grow to twice the live data plus this before its file is compacted.
const LOG_SLACK: u64 = 64 * 1024;
/// How long an append may wait for its sync to the disk.
const SYNC_EVERY: Duration = Duration::from_secs(2);

fn has_core_prefix(key: &str) -> bool {
    CORE_PERSIST.iter().any(|p| key.starts_with(p))
}

/// Core prefixes, and an extension's own keys minus the ones its schema says not to persist. The watch's first
/// per-delivery test: it runs before any value work.
pub fn persisted(key: &str, exts: &HashMap<String, Vec<String>>) -> bool {
    if has_core_prefix(key) {
        return true;
    }
    let Some((ext_id, _)) = key.split_once('/') else { return false };
    match exts.get(ext_id) {
        Some(ephemeral) => !ephemeral.iter().any(|p| covers(p, key)),
        None => false,
    }
}

/// The file a key is saved in: its extension's (`<ext>/…`, `config/<ext>/…`, `channel/<ext>/…`), else core's
/// (`layout/`, `keymap/`, `timer/`, and `config/ext/<id>`, which turns an extension on or off).
pub fn owner(key: &str) -> &str {
    let mut parts = key.split('/');
    match parts.next().unwrap_or("") {
        first @ ("config" | "channel") => match (parts.next(), parts.next()) {
            (Some(id), Some(_)) if is_valid_id(id) && !(first == "config" && id == "ext") => id,
            _ => CORE_FILE,
        },
        "layout" | "timer" | "keymap" => CORE_FILE,
        id if is_valid_id(id) => id,
        _ => CORE_FILE,
    }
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

fn entry_len(key: &str, value: Option<&[u8]>) -> u64 {
    cbor::entry_len(key.len(), value.map(<[u8]>::len))
}

/// What a save writes for one file: the changed entries appended (None: deleted), or every live entry.
enum Job {
    Append(Vec<(Arc<str>, Option<Bytes>)>),
    Compact(Vec<(Arc<str>, Bytes)>),
}

impl Job {
    fn encode(&self) -> Vec<u8> {
        let mut buf = Vec::new();
        match self {
            Job::Append(entries) => {
                for (key, value) in entries {
                    cbor::entry(&mut buf, key, value.as_deref());
                }
            }
            Job::Compact(entries) if entries.is_empty() => {}
            Job::Compact(entries) => {
                cbor::header(&mut buf, FORMAT);
                for (key, value) in entries {
                    cbor::entry(&mut buf, key, Some(value));
                }
            }
        }
        buf
    }
}

/// One owner's saved keys and what its file holds.
#[derive(Default)]
struct Shard {
    live: BTreeMap<Arc<str>, Bytes>,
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
    /// Applies a value (None: deleted) without marking it; the stored key when something changed. An unchanged
    /// value allocates nothing; a changed one is one copy of the value (an existing key is not copied again).
    fn apply(&mut self, key: &str, value: Option<&[u8]>) -> Option<Arc<str>> {
        match value {
            Some(v) => {
                if let Some(old) = self.live.get_mut(key) {
                    if **old == *v {
                        return None;
                    }
                    self.live_bytes = self.live_bytes + entry_len(key, Some(v)) - entry_len(key, Some(old));
                    *old = Bytes::from(v);
                    return self.live.get_key_value(key).map(|(k, _)| k.clone());
                }
                let k: Arc<str> = Arc::from(key);
                self.live_bytes += entry_len(key, Some(v));
                self.live.insert(k.clone(), Bytes::from(v));
                Some(k)
            }
            None => {
                let (k, old) = self.live.remove_entry(key)?;
                self.live_bytes -= entry_len(key, Some(&old));
                Some(k)
            }
        }
    }

    fn set(&mut self, key: &str, value: Option<&[u8]>) -> bool {
        let Some(k) = self.apply(key, value) else { return false };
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
    /// (`finish`) when the stale log is over a quarter of the live data. Reference counts only: no value is copied.
    fn take_job(&mut self, finish: bool) -> Option<Job> {
        let mut compact = self.rewrite || (finish && !self.clean && self.stale_bytes() * 4 > self.live_bytes);
        if self.dirty.is_empty() && !compact {
            return None;
        }
        if !compact {
            let append: u64 = self.dirty.iter().map(|k| entry_len(k, self.live.get(&**k).map(|v| &**v))).sum();
            compact = self.file_bytes == 0 || self.file_bytes + append > 2 * self.live_bytes + LOG_SLACK;
        }
        let job = if compact {
            Job::Compact(self.live.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        } else {
            Job::Append(self.dirty.iter().map(|k| (k.clone(), self.live.get(&**k).cloned())).collect())
        };
        self.dirty.clear();
        Some(job)
    }
}

struct State {
    shards: HashMap<String, Shard>,
    exts: HashMap<String, Vec<String>>,
    armed: bool,
    sync_armed: bool,
}

#[derive(Clone)]
pub struct Persist {
    dir: PathBuf,
    every: Duration,
    kv: Kv,
    st: Arc<Mutex<State>>,
    /// Held for a whole save, so two saves never interleave their writes to one file.
    io: Arc<Mutex<()>>,
    /// The subscribers that follow the KV, by pattern: each persisted core prefix and each registered extension's
    /// domain (`<id>/**`); None until start().
    _watch: Arc<Mutex<Option<HashMap<String, zenoh::pubsub::Subscriber<()>>>>>,
}

impl Persist {
    pub fn new(dir: PathBuf, every: Duration, kv: Kv) -> Self {
        Persist {
            dir,
            every,
            kv,
            st: Arc::new(Mutex::new(State { shards: HashMap::new(), exts: HashMap::new(), armed: false, sync_armed: false })),
            io: Arc::default(),
            _watch: Arc::new(Mutex::new(None)),
        }
    }

    /// Reads data/state/ and restores the core prefixes into the KV.
    pub async fn load(&self) {
        self.set_aside_legacy();
        let mut files: Vec<PathBuf> = match std::fs::read_dir(&self.dir) {
            Ok(rd) => rd.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "cbor")).collect(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return warn!("could not read {}: {e}", self.dir.display()),
        };
        files.sort();
        let mut restore = Vec::new();
        let mut arm = false;
        {
            let mut st = self.st.lock().unwrap();
            for file in files {
                arm |= read_file(&file, &mut st.shards);
            }
            for shard in st.shards.values() {
                restore.extend(shard.live.iter().filter(|(k, _)| has_core_prefix(k)).map(|(k, v)| (k.to_string(), json_bytes(v))));
            }
            if arm {
                self.arm(&mut st);
            }
        }
        let mut n = 0;
        for (key, bytes) in restore {
            if self.kv.put_raw(&key, bytes).await.is_ok() {
                n += 1;
            }
        }
        info!("restored {n} persisted KV entries from {}", self.dir.display());
    }

    /// A data/state.json (the format before per-owner files) is not read: it is moved aside.
    fn set_aside_legacy(&self) {
        let Some(data) = self.dir.parent() else { return };
        let old = data.join("state.json");
        let Ok(raw) = std::fs::read(&old) else { return };
        let format = serde_json::from_slice::<serde_json::Value>(&raw).ok().and_then(|d| d.get("format").and_then(serde_json::Value::as_u64)).unwrap_or(1);
        let aside = old.with_extension(format!("json.v{format}"));
        match std::fs::rename(&old, &aside) {
            Ok(()) => warn!("{} is format {format}, not {FORMAT}: moved to {}, starting without it", old.display(), aside.display()),
            Err(e) => warn!("{} is format {format}, not {FORMAT}, and could not be moved aside: {e}", old.display()),
        }
    }

    /// Records an extension's `"persist": false` key patterns (every discovered extension, never removed). Saved
    /// keys they cover (saved before the property was marked) are dropped from its file.
    pub fn register(&self, ext_id: &str, ephemeral: Vec<String>) {
        let mut st = self.st.lock().unwrap();
        if let Some(shard) = st.shards.get_mut(ext_id) {
            let prefix = format!("{ext_id}/");
            let stale: Vec<Arc<str>> = shard.live.keys().filter(|k| k.starts_with(&prefix) && ephemeral.iter().any(|p| covers(p, k))).cloned().collect();
            for key in &stale {
                shard.set(key, None);
            }
            if !stale.is_empty() {
                info!("dropped {} saved {ext_id} keys its manifest no longer persists", stale.len());
                self.arm(&mut st);
            }
        }
        st.exts.insert(ext_id.to_string(), ephemeral);
    }

    /// Puts an extension's saved keys back into the (memory-only) storage before its backend starts.
    pub async fn restore(&self, ext_id: &str) {
        // An extension discovered after start (a rescan) is followed from now on; the values restored below are
        // the ones its file holds, so their deliveries arm no save.
        if let Err(e) = self.follow(&format!("{ext_id}/**")).await {
            warn!("cannot follow {ext_id}/**: {e}");
        }
        let prefix = format!("{ext_id}/");
        let candidates: Vec<(String, Bytes)> = {
            let st = self.st.lock().unwrap();
            let ephemeral = st.exts.get(ext_id).cloned().unwrap_or_default();
            let Some(shard) = st.shards.get(ext_id) else { return };
            shard.live.range::<str, _>((std::ops::Bound::Included(prefix.as_str()), std::ops::Bound::Unbounded)).take_while(|(k, _)| k.starts_with(&prefix)).filter(|(k, _)| !ephemeral.iter().any(|p| covers(p, k))).map(|(k, v)| (k.to_string(), v.clone())).collect()
        };
        if candidates.is_empty() {
            return;
        }
        let present: std::collections::HashSet<String> = self.kv.keys(&format!("{ext_id}/**")).await.into_iter().collect();
        let mut n = 0;
        for (key, value) in candidates {
            if present.contains(&key) {
                continue;
            }
            if self.kv.put_raw(&key, json_bytes(&value)).await.is_ok() {
                n += 1;
            }
        }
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
        let sub = self
            .kv
            .session
            .declare_subscriber(pattern.to_string())
            .callback(move |s| {
                let key = s.key_expr().as_str();
                if s.kind() == SampleKind::Delete {
                    me.update(key, None);
                } else {
                    me.update(key, Some(&s.payload().to_bytes()));
                }
            })
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        if let Some(subs) = self._watch.lock().unwrap().as_mut() {
            subs.entry(pattern.to_string()).or_insert(sub);
        }
        Ok(())
    }

    fn update(&self, key: &str, value: Option<&[u8]>) {
        let mut st = self.st.lock().unwrap();
        if !persisted(key, &st.exts) {
            return;
        }
        let owner = owner(key);
        if !st.shards.contains_key(owner) {
            st.shards.insert(owner.to_string(), Shard::default());
        }
        if st.shards.get_mut(owner).is_some_and(|shard| shard.set(key, value)) {
            self.arm(&mut st);
        }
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
        let mut current: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        for pattern in self.patterns() {
            current.extend(self.kv.entries(&pattern).await.into_iter().filter(|e| persisted(&e.key, &exts)).map(|e| (e.key, e.value)));
        }
        {
            let mut st = self.st.lock().unwrap();
            for shard in st.shards.values_mut() {
                let gone: Vec<Arc<str>> = shard.live.keys().filter(|k| !current.contains_key(&***k) && persisted(k, &exts)).cloned().collect();
                for key in gone {
                    shard.set(&key, None);
                }
            }
            for (key, value) in current {
                st.shards.entry(owner(&key).to_string()).or_default().set(&key, Some(&value));
            }
        }
        let me = self.clone();
        let _ = tokio::task::spawn_blocking(move || me.save(true)).await;
    }

    /// Writes what changed (`Shard::take_job`): an append of the changed keys to their owners' files, or a rewrite.
    /// The jobs are taken under the state lock as reference counts; encoding and writing happen after it, under
    /// `io` only. On shutdown (`finish`) the appended files are synced before it returns.
    pub fn save(&self, finish: bool) {
        let _io = self.io.lock().unwrap();
        let jobs: Vec<(String, Job)> = {
            let mut st = self.st.lock().unwrap();
            st.armed = false;
            st.shards.iter_mut().filter_map(|(name, shard)| shard.take_job(finish).map(|job| (name.clone(), job))).collect()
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
    let mut log = false;
    let mut foreign = false;
    while let Some((key, value)) = r.entry() {
        entries += 1;
        log |= value.is_none();
        if !is_valid_kv_key(key) {
            foreign = true;
            continue;
        }
        let owner = owner(key);
        let shard = shards.entry(owner.to_string()).or_default();
        if owner == name {
            shard.apply(key, value);
        } else {
            // In the wrong file (one copied in by hand): saved in its own, dropped from this one.
            shard.set(key, value);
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
    shard.clean = !log && !foreign && entries == shard.live.len();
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
        exts.insert("media".to_string(), vec!["media/*/live".to_string()]);
        exts.insert("lyrics".to_string(), vec![]);
        assert!(persisted("layout/worship", &exts));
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
        assert_eq!(owner("config/displays/plan"), "displays");
        assert_eq!(owner("config/theme"), "core");
        assert_eq!(owner("channel/playout/channel-1"), "playout");
        assert_eq!(owner("dmx/cue/1/1.5"), "dmx");
        assert_eq!(owner("config/.x/y"), "core");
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

    fn file(entries: &[(&str, Option<&[u8]>)]) -> Vec<u8> {
        let mut buf = Vec::new();
        cbor::header(&mut buf, FORMAT);
        for (k, v) in entries {
            cbor::entry(&mut buf, k, *v);
        }
        buf
    }

    #[test]
    fn replays_a_log_and_cuts_a_torn_tail() {
        let dir = scratch("replay");
        let mut buf = file(&[("dmx/gm", Some(b"1")), ("dmx/fixture/1", Some(b"{}")), ("dmx/gm", Some(b"0.5")), ("dmx/fixture/1", None)]);
        let good = buf.len();
        cbor::entry(&mut buf, "dmx/blackout", Some(b"true"));
        buf.truncate(buf.len() - 2);
        let path = dir.join("dmx.cbor");
        std::fs::write(&path, &buf).unwrap();
        let mut shards = HashMap::new();
        assert!(!read_file(&path, &mut shards));
        let dmx = &shards["dmx"];
        assert_eq!(dmx.live.len(), 1);
        assert_eq!(&*dmx.live["dmx/gm"], b"0.5");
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
        let mut v2 = Vec::new();
        cbor::header(&mut v2, 2);
        std::fs::write(&old, v2).unwrap();
        let mut shards = HashMap::new();
        assert!(read_file(&seed, &mut shards));
        assert!(!read_file(&old, &mut shards));
        assert!(shards["core"].dirty.contains("layout/a"));
        assert!(shards["dmx"].dirty.contains("dmx/gm"));
        assert!(shards["seed"].rewrite && shards["seed"].live.is_empty(), "the file the entries came from is emptied (removed)");
        assert!(dir.join("old.cbor.v2").exists() && !old.exists());
    }

    fn shard_with(entries: &[(&str, &[u8])]) -> Shard {
        let mut shard = Shard::default();
        for (k, v) in entries {
            shard.apply(k, Some(v));
        }
        shard
    }

    #[test]
    fn a_change_marks_the_key_once_and_an_equal_value_is_no_change() {
        let mut shard = shard_with(&[("dmx/gm", b"1")]);
        assert!(!shard.set("dmx/gm", Some(b"1")), "the same value");
        assert!(shard.dirty.is_empty());
        assert!(shard.set("dmx/gm", Some(b"0.5")) && shard.set("dmx/gm", Some(b"0.25")));
        assert_eq!(shard.dirty.len(), 1);
        let key = shard.dirty.iter().next().unwrap();
        assert!(Arc::ptr_eq(key, shard.live.get_key_value("dmx/gm").unwrap().0), "dirty shares the stored key");
        assert!(shard.set("dmx/gm", None) && !shard.set("dmx/gm", None));
        assert_eq!(shard.live_bytes, 0);
    }

    #[test]
    fn live_bytes_is_the_encoded_size() {
        let shard = shard_with(&[("dmx/fixture/1", b"{\"name\":\"a\"}"), ("dmx/gm", b"1")]);
        let job = Job::Compact(shard.live.iter().map(|(k, v)| (k.clone(), v.clone())).collect());
        assert_eq!(job.encode().len() as u64, cbor::header_len(FORMAT) + shard.live_bytes);
    }

    #[test]
    fn shutdown_compacts_only_a_file_with_much_stale_log() {
        let big = vec![b'x'; 10_000];
        let mut shard = shard_with(&[("dmx/cue/1/1", &big), ("dmx/gm", b"1")]);
        let snapshot = cbor::header_len(FORMAT) + shard.live_bytes;
        // A snapshot and a small log (the grand master moved twice): appended at shutdown, not rewritten.
        shard.file_bytes = snapshot + 2 * entry_len("dmx/gm", Some(b"0.5"));
        shard.set("dmx/gm", Some(b"0.7"));
        assert!(matches!(shard.take_job(true), Some(Job::Append(e)) if e.len() == 1));
        assert!(shard.take_job(true).is_none(), "nothing left to write");
        // Most of the file superseded (the big cue rewritten): compacted at shutdown, with nothing changed since.
        shard.file_bytes = snapshot + 2 * entry_len("dmx/cue/1/1", Some(&big));
        assert!(matches!(shard.take_job(true), Some(Job::Compact(e)) if e.len() == 2));
        assert!(shard.take_job(false).is_none() && shard.dirty.is_empty());
    }

    #[test]
    fn a_long_log_is_compacted_without_waiting_for_shutdown() {
        let mut shard = shard_with(&[("a/b", b"1")]);
        shard.file_bytes = cbor::header_len(FORMAT) + shard.live_bytes + LOG_SLACK;
        shard.set("a/b", Some(b"2"));
        assert!(matches!(shard.take_job(false), Some(Job::Compact(_))));
        let mut fresh = shard_with(&[]);
        fresh.set("a/b", Some(b"1"));
        assert!(matches!(fresh.take_job(false), Some(Job::Compact(_))), "no file yet: written whole");
    }

    #[test]
    fn json_only_at_restore() {
        assert_eq!(json_bytes(b"{\"a\":1}"), b"{\"a\":1}");
        assert_eq!(json_bytes(b"plain text"), b"\"plain text\"");
        assert_eq!(json_bytes(b""), b"null");
    }
}
