//! Files a spec names: `studio-file:<ns>/<path>` (segments percent-encoded, as playout writes them) instead of a
//! `file://` URI of another machine (docs/MESH.md "Output nodes").
//!
//! - **Resolution.** A reference becomes a file under this engine's files folder (`STUDIO_FILES_DIR`): a plain path
//!   for a `location` property (`filesink`, `filesrc`), a `file://` URI for any other (`uridecodebin3 uri=…`).
//! - **The mirror.** A Producer reads what it names, so before it is built every named file is brought up to date
//!   from the agents' `@files/<agent>` service (core/src/files.rs): the agent with the newest copy answers, and a local
//!   copy of another size or time is replaced by it, and checked against the source's SHA-256 when it reports one. A
//!   copy keeps the source's modification time (an upload's is on the show clock), so the next check finds it current. With no agent answering, a local copy is used as it is: an output node keeps playing on its
//!   own. A Consumer writes what it names (a recording): only its folder is made.
//! - **The cache.** The copies are listed in a ledger (`.studio-mirror.json`); they follow their sources (`follow`) and
//!   make room for new ones (`make_room`). See `Mirror`.
use crate::kv::Bus;
use gstreamer as gst;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const SCHEME: &str = "studio-file:";
/// One range query; the agents answer at most 4 MiB.
const CHUNK: u64 = 4 * 1024 * 1024;
const META_TIMEOUT: Duration = Duration::from_secs(3);
const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);

/// One `studio-file:` reference in a pipeline description.
#[derive(Debug, Clone, PartialEq)]
struct Reference {
    /// Byte range of the text replaced: the reference with its quotes when it is quoted.
    start: usize,
    end: usize,
    /// The property it is the value of (`uri`, `location`).
    property: String,
    /// `<ns>/<path>`, decoded.
    rel: String,
}

fn decode(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or_else(|| format!("bad escape in {s:?}"))?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| format!("bad escape in {s:?}"))?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| format!("{s:?} is not UTF-8"))
}

/// A path under the files folder (`<ns>/<path>`; a recording may also sit at its top) with no empty, `.`, `..` or
/// hidden segment and no backslash. Only a file in a namespace can be mirrored: the agents serve namespaces.
pub fn check_rel(rel: &str) -> Result<(), String> {
    let segments: Vec<&str> = rel.split('/').collect();
    if segments.iter().any(|s| s.is_empty() || s.starts_with('.') || s.contains(['\\', '\0'])) {
        return Err(format!("{SCHEME}{rel} is not a path under the files folder"));
    }
    Ok(())
}

fn references(pipeline: &str) -> Result<Vec<Reference>, String> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = pipeline[from..].find(SCHEME) {
        let at = from + found;
        let quoted = pipeline[..at].ends_with('"');
        let before = if quoted { &pipeline[..at - 1] } else { &pipeline[..at] };
        let property = before
            .strip_suffix('=')
            .map(|b| b.rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_')).next().unwrap_or(""))
            .unwrap_or("")
            .to_string();
        let body = at + SCHEME.len();
        // A quoted reference ends at its quote (playout quotes every one); a bare one at the next space or link.
        let len = pipeline[body..]
            .find(|c: char| c == '"' || (!quoted && (c == '!' || c.is_whitespace())))
            .unwrap_or(pipeline.len() - body);
        let rel = decode(&pipeline[body..body + len])?;
        check_rel(&rel)?;
        let mut end = body + len;
        let start = if quoted && pipeline[end..].starts_with('"') {
            end += 1;
            at - 1
        } else {
            at
        };
        if property.is_empty() {
            return Err(format!("{SCHEME}{rel} is not the value of a property"));
        }
        out.push(Reference { start, end, property, rel });
        from = end;
    }
    Ok(out)
}

/// The files a pipeline names (`<ns>/<path>`), in order, without repeats.
pub fn named(pipeline: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for r in references(pipeline)? {
        if !out.contains(&r.rel) {
            out.push(r.rel);
        }
    }
    Ok(out)
}

/// A double-quoted gst-launch value.
fn quote(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// `pipeline` with every reference resolved under `root`.
pub fn resolve(pipeline: &str, root: &Path) -> Result<String, String> {
    let mut out = String::with_capacity(pipeline.len());
    let mut last = 0;
    for r in references(pipeline)? {
        let path = local_path(root, &r.rel);
        let value = if r.property == "location" {
            path.to_string_lossy().into_owned()
        } else {
            gst::glib::filename_to_uri(&path, None).map_err(|err| format!("{}: {err}", path.display()))?.to_string()
        };
        out.push_str(&pipeline[last..r.start]);
        out.push_str(&quote(&value));
        last = r.end;
    }
    out.push_str(&pipeline[last..]);
    Ok(out)
}

pub fn local_path(root: &Path, rel: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(rel.split('/'));
    path
}

/// A file's size, modification time (ms) and SHA-256 when known, as `@files/<agent>` reports them.
#[derive(Debug, Clone, PartialEq)]
pub struct Meta {
    pub size: u64,
    pub mtime: u64,
    sha256: Option<String>,
}

impl Meta {
    fn from_json(value: &serde_json::Value) -> Option<Self> {
        Some(Self { size: value["size"].as_u64()?, mtime: value["mtime"].as_u64()?, sha256: value["sha256"].as_str().map(str::to_string) })
    }

    /// The same version: size and time (a hash is not always known yet).
    fn same(&self, other: &Meta) -> bool {
        self.size == other.size && self.mtime == other.mtime
    }
}

fn local_meta(path: &Path) -> Option<Meta> {
    let md = std::fs::metadata(path).ok().filter(|md| md.is_file())?;
    let mtime = md.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    Some(Meta { size: md.len(), mtime, sha256: None })
}

/// The ledger of the copies this engine made, in its files folder (hidden: no listing shows it, no agent serves it).
const LEDGER: &str = ".studio-mirror.json";
/// Free space kept on the files folder's disk, unless `STUDIO_FILES_RESERVE_MB` says otherwise.
const RESERVE_MB: u64 = 1024;
/// How often the copies are checked against their sources (a delete or rename this engine did not hear of).
pub const SWEEP: Duration = Duration::from_secs(600);

/// One copy the mirror made: where from, the version, and when a unit last named it (ms since the epoch).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct Copy {
    agent: String,
    size: u64,
    mtime: u64,
    used: u64,
}

/// What the agent a copy came from says of its file now.
enum Origin {
    Same,
    Changed,
    Missing,
    Silent,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The bytes free for this process on the disk of `path`; None where it is not known.
#[cfg(unix)]
pub fn free_space(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}
#[cfg(not(unix))]
pub fn free_space(_path: &Path) -> Option<u64> {
    None
}

/// The engine's files folder and the bus it mirrors from.
///
/// The copies it makes are a cache of the agents' files, listed in the ledger (`LEDGER`); a file it did not copy is
/// never changed or removed. A copy follows its source: a new upload replaces it, and a delete or rename removes it
/// once the agent it came from says the file is gone and no other agent has that version (an agent that does not
/// answer removes nothing). Before a copy, the disk keeps `reserve` bytes free: the copies used longest ago go first,
/// never one a unit names, one in a prefetched folder, or one whose source no longer has that version.
pub struct Mirror {
    pub root: PathBuf,
    bus: Option<Bus>,
    /// One fetch of a file at a time: a second unit naming it waits, then finds it current.
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    ledger: Mutex<std::collections::BTreeMap<String, Copy>>,
    /// The files the engine's units name (domain.rs `pin_files`).
    pinned: Mutex<std::collections::HashSet<String>>,
    /// The prefetched folders (prefetch.rs).
    prefetched: Mutex<Vec<String>>,
    reserve: u64,
    /// The most the copies may take together (`STUDIO_FILES_CACHE_MB`); None: only the free space limits them.
    cap: Option<u64>,
    /// The session id of the agent this engine is connected to: its answers are about this engine's own folder.
    own: tokio::sync::OnceCell<Option<String>>,
}

impl Mirror {
    pub fn new(root: PathBuf, bus: Option<Bus>) -> Self {
        let ledger = std::fs::read(root.join(LEDGER)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mb = |name: &str| std::env::var(name).ok().and_then(|v| v.parse::<u64>().ok()).map(|v| v * 1024 * 1024);
        let (reserve, cap) = (mb("STUDIO_FILES_RESERVE_MB").unwrap_or(RESERVE_MB * 1024 * 1024), mb("STUDIO_FILES_CACHE_MB"));
        Self { root, bus, locks: Mutex::default(), ledger: Mutex::new(ledger), pinned: Mutex::default(), prefetched: Mutex::default(), reserve, cap, own: tokio::sync::OnceCell::new() }
    }

    /// `STUDIO_FILES_DIR`, else `files` in the working folder (as the agent defaults it).
    pub fn root_from_env() -> PathBuf {
        let dir = std::env::var("STUDIO_FILES_DIR").ok().filter(|d| !d.is_empty()).unwrap_or_else(|| "files".into());
        std::path::absolute(&dir).unwrap_or_else(|_| PathBuf::from(dir))
    }

    /// The bytes the disk of the files folder keeps free.
    pub fn reserve(&self) -> u64 {
        self.reserve
    }

    /// The files the units name now: none of them is evicted.
    pub fn pin(&self, files: std::collections::HashSet<String>) {
        *self.pinned.lock().unwrap() = files;
    }

    pub fn set_prefetched(&self, folders: Vec<String>) {
        *self.prefetched.lock().unwrap() = folders;
    }

    fn lock_of(&self, rel: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(rel.to_string()).or_default().clone()
    }

    fn save_ledger(&self) {
        let bytes = serde_json::to_vec_pretty(&*self.ledger.lock().unwrap()).unwrap_or_default();
        let tmp = self.root.join(format!("{LEDGER}.{}", std::process::id()));
        let written = std::fs::create_dir_all(&self.root).and_then(|_| std::fs::write(&tmp, &bytes)).and_then(|_| std::fs::rename(&tmp, self.root.join(LEDGER)));
        if let Err(err) = written {
            tracing::warn!(%err, "cannot write the mirror's ledger");
        }
    }

    /// Brings every file of `rels` up to date. Err names the first that cannot be had.
    pub async fn ensure_all(&self, rels: &[String]) -> Result<(), String> {
        for rel in rels {
            self.ensure(rel).await.map_err(|err| format!("file {rel}: {err}"))?;
        }
        Ok(())
    }

    async fn ensure(&self, rel: &str) -> Result<(), String> {
        let source = match &self.bus {
            Some(bus) => newest(bus, rel).await,
            None => None,
        };
        self.ensure_from(rel, source).await.map(|_| ())
    }

    /// Brings `rel` up to date from `source` (the agent with the newest copy, None when no agent has it). Ok(true):
    /// it was copied.
    pub async fn ensure_from(&self, rel: &str, source: Option<(String, Meta)>) -> Result<bool, String> {
        let lock = self.lock_of(rel);
        let _held = lock.lock().await;
        let path = local_path(&self.root, rel);
        let local = local_meta(&path);
        match (source, local) {
            (None, Some(_)) => {
                self.used(rel);
                Ok(false)
            }
            (None, None) => Err("no agent has it".into()),
            (Some((_, meta)), Some(local)) if local.same(&meta) => {
                self.used(rel);
                Ok(false)
            }
            (Some((agent, meta)), _) => {
                let bus = self.bus.as_ref().ok_or("no bus")?;
                self.make_room(rel, meta.size).await?;
                tracing::info!(file = rel, from = %agent, bytes = meta.size, "mirroring");
                fetch(bus, &agent, rel, meta.clone(), &path).await?;
                self.ledger.lock().unwrap().insert(rel.to_string(), Copy { agent, size: meta.size, mtime: meta.mtime, used: now_ms() });
                self.save_ledger();
                Ok(true)
            }
        }
    }

    /// A unit named `rel`: a copy's use time moves (written at most once a minute per file).
    fn used(&self, rel: &str) {
        let now = now_ms();
        let stale = match self.ledger.lock().unwrap().get_mut(rel) {
            Some(copy) if now.saturating_sub(copy.used) > 60_000 => {
                copy.used = now;
                true
            }
            _ => false,
        };
        if stale {
            self.save_ledger();
        }
    }

    /// Frees space for `need` more bytes, evicting copies (the oldest use first): the disk keeps the reserve free, and
    /// the copies stay within the cap.
    async fn make_room(&self, rel: &str, need: u64) -> Result<(), String> {
        let mut free = free_space(&self.root).unwrap_or(u64::MAX);
        let want = need.saturating_add(self.reserve);
        let mut cached: u64 = self.ledger.lock().unwrap().iter().filter(|(r, _)| r.as_str() != rel).map(|(_, c)| c.size).sum();
        let fits = |free: u64, cached: u64| free >= want && self.cap.is_none_or(|cap| cached.saturating_add(need) <= cap);
        if fits(free, cached) {
            return Ok(());
        }
        let mut candidates: Vec<(String, Copy)> = {
            let (pinned, prefetched) = (self.pinned.lock().unwrap().clone(), self.prefetched.lock().unwrap().clone());
            self.ledger
                .lock()
                .unwrap()
                .iter()
                .filter(|(r, _)| r.as_str() != rel && !pinned.contains(*r) && !crate::prefetch::covers(&prefetched, r))
                .map(|(r, c)| (r.clone(), c.clone()))
                .collect()
        };
        candidates.sort_by_key(|(_, c)| c.used);
        let mut evicted = 0;
        for (r, copy) in candidates {
            if fits(free, cached) {
                break;
            }
            let lock = self.lock_of(&r);
            let Ok(_held) = lock.try_lock() else { continue };
            if !self.is_copy(&r, &copy) {
                self.ledger.lock().unwrap().remove(&r);
                continue;
            }
            if self.other_holder(&r, &copy).await.is_none() {
                continue; // the only copy of that version: kept
            }
            if std::fs::remove_file(local_path(&self.root, &r)).is_ok() {
                tracing::info!(file = %r, bytes = copy.size, "evicted a copy to make room");
                self.ledger.lock().unwrap().remove(&r);
                free = free.saturating_add(copy.size);
                cached = cached.saturating_sub(copy.size);
                evicted += 1;
            }
        }
        if evicted > 0 {
            self.save_ledger();
        }
        match (free >= want, self.cap) {
            (false, _) => Err(format!("not enough disk space: {need} bytes and {} in reserve needed, {free} free", self.reserve)),
            (true, Some(cap)) if cached.saturating_add(need) > cap => {
                Err(format!("the copies would pass STUDIO_FILES_CACHE_MB: {need} bytes more, {cached} of {cap} taken"))
            }
            _ => Ok(()),
        }
    }

    /// Whether the file at `rel` is still the copy the ledger lists (not replaced or removed by hand).
    fn is_copy(&self, rel: &str, copy: &Copy) -> bool {
        local_meta(&local_path(&self.root, rel)).is_some_and(|m| m.size == copy.size && m.mtime == copy.mtime)
    }

    async fn own_zid(&self) -> Option<String> {
        let bus = self.bus.as_ref()?;
        self.own
            .get_or_init(|| async { bus.session.info().routers_zid().await.next().map(|z| z.to_string()) })
            .await
            .clone()
    }

    /// An agent other than this engine's own that has the version `copy` lists.
    async fn other_holder(&self, rel: &str, copy: &Copy) -> Option<String> {
        let bus = self.bus.as_ref()?;
        let own = self.own_zid().await;
        holders(bus, rel)
            .await
            .into_iter()
            .find(|(_, meta, zid)| meta.size == copy.size && meta.mtime == copy.mtime && (own.is_none() || zid.as_deref() != own.as_deref()))
            .map(|(agent, _, _)| agent)
    }

    /// An agent announced a change to `<ns>/<path>` (`event/<ns>/file`: a put, a delete, a rename's old or new
    /// name): the copies at or below it ask their source what it has now.
    pub async fn changed(&self, rel: &str) {
        let affected: Vec<(String, Copy)> = self
            .ledger
            .lock()
            .unwrap()
            .iter()
            .filter(|(r, _)| r.as_str() == rel || r.strip_prefix(rel).is_some_and(|rest| rest.starts_with('/')))
            .map(|(r, c)| (r.clone(), c.clone()))
            .collect();
        for (r, copy) in affected {
            self.follow(&r, &copy).await;
        }
    }

    /// Every copy against its source (a change this engine missed).
    pub async fn sweep(&self) {
        let all: Vec<(String, Copy)> = self.ledger.lock().unwrap().iter().map(|(r, c)| (r.clone(), c.clone())).collect();
        for (r, copy) in all {
            self.follow(&r, &copy).await;
        }
    }

    /// One copy follows its source: replaced when the source changed, removed when the source says it is gone and
    /// no other agent has the version (then it came from that one).
    async fn follow(&self, rel: &str, copy: &Copy) {
        let Some(bus) = &self.bus else { return };
        if !self.is_copy(rel, copy) {
            // Replaced or removed on this machine: no longer a copy of ours.
            self.ledger.lock().unwrap().remove(rel);
            self.save_ledger();
            return;
        }
        match origin(bus, &copy.agent, rel, copy).await {
            Origin::Same | Origin::Silent => {}
            Origin::Changed => {
                if let Err(err) = self.ensure(rel).await {
                    tracing::warn!(file = rel, %err, "a changed source could not be copied again");
                }
            }
            Origin::Missing => {
                let lock = self.lock_of(rel);
                let _held = lock.lock().await;
                if let Some(agent) = self.other_holder(rel, copy).await {
                    if let Some(c) = self.ledger.lock().unwrap().get_mut(rel) {
                        c.agent = agent;
                    }
                } else if self.is_copy(rel, copy) && std::fs::remove_file(local_path(&self.root, rel)).is_ok() {
                    tracing::info!(file = rel, from = %copy.agent, "the source is gone: removed its copy");
                    self.ledger.lock().unwrap().remove(rel);
                    remove_empty_parents(&self.root, rel);
                }
                self.save_ledger();
            }
        }
    }

    /// Every file under the folder `<ns>/<path>` on the agents, at most `depth` folders down, with the agent that
    /// has its newest copy: `rel` → (agent, meta). Nothing without a bus.
    pub async fn list(&self, folder: &str, depth: usize) -> std::collections::BTreeMap<String, (String, Meta)> {
        let mut files = std::collections::BTreeMap::new();
        let Some(bus) = &self.bus else { return files };
        let mut folders = vec![(folder.trim_end_matches('/').to_string(), 0usize)];
        let mut seen = std::collections::HashSet::new();
        while let Some((dir, level)) = folders.pop() {
            if !seen.insert(dir.clone()) {
                continue;
            }
            let ns = dir.split('/').next().unwrap_or_default().to_string();
            for (agent, entry) in list_all(bus, &dir).await {
                let Some(path) = entry["path"].as_str() else { continue };
                let rel = format!("{ns}/{path}");
                if check_rel(&rel).is_err() {
                    continue;
                }
                match entry["type"].as_str() {
                    Some("dir") if level < depth => folders.push((rel, level + 1)),
                    Some("file") => {
                        let Some(meta) = Meta::from_json(&entry) else { continue };
                        let newer = files.get(&rel).is_none_or(|(_, b): &(String, Meta)| meta.mtime > b.mtime);
                        if newer {
                            files.insert(rel, (agent.clone(), meta));
                        }
                    }
                    _ => {}
                }
            }
        }
        files
    }

}

/// Removes the folders of `rel` that are left empty, up to its namespace folder.
fn remove_empty_parents(root: &Path, rel: &str) {
    let mut path = local_path(root, rel);
    let depth = rel.split('/').count();
    for _ in 2..depth {
        if !path.pop() || std::fs::remove_dir(&path).is_err() {
            break;
        }
    }
}

/// Follows the agents' file events (`event/<ns>/file`) and sweeps the copies every `SWEEP`, for the life of the
/// engine.
pub async fn follow(bus: Bus, mirror: Arc<Mirror>) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let subscriber = bus
        .session
        .declare_subscriber("event/*/file")
        .callback(move |sample| {
            let ns = sample.key_expr().as_str().split('/').nth(1).unwrap_or_default().to_string();
            let Ok(event) = serde_json::from_slice::<serde_json::Value>(&sample.payload().to_bytes()) else { return };
            for field in ["path", "from"] {
                if let Some(path) = event["data"][field].as_str() {
                    let _ = tx.send(format!("{ns}/{}", path.trim_matches('/')));
                }
            }
        })
        .await;
    if let Err(err) = &subscriber {
        tracing::warn!(%err, "cannot follow the agents' file events; copies are checked every 10 minutes");
    }
    let mut sweep = tokio::time::interval(SWEEP);
    sweep.tick().await;
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                Some(rel) => mirror.changed(&rel).await,
                None => std::future::pending::<()>().await,
            },
            _ = sweep.tick() => mirror.sweep().await,
        }
    }
}

/// Each agent's listing of the folder `<ns>/<path>`: (agent, entry), entries as `/files` lists them.
async fn list_all(bus: &Bus, dir: &str) -> Vec<(String, serde_json::Value)> {
    let request = serde_json::json!({ "path": dir, "list": true }).to_string();
    let Ok(replies) = bus.session.get("@files/*").payload(request).timeout(META_TIMEOUT).await else { return Vec::new() };
    let mut out = Vec::new();
    while let Ok(reply) = replies.recv_async().await {
        let Ok(sample) = reply.result() else { continue };
        let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
        if let Ok(serde_json::Value::Array(entries)) = serde_json::from_slice::<serde_json::Value>(&sample.payload().to_bytes()) {
            out.extend(entries.into_iter().map(|e| (agent.clone(), e)));
        }
    }
    out
}

/// Every agent that has `rel`: its name, the version, and its session id (`zid`, so an engine tells its own agent).
async fn holders(bus: &Bus, rel: &str) -> Vec<(String, Meta, Option<String>)> {
    let request = serde_json::json!({ "path": rel }).to_string();
    let Ok(replies) = bus.session.get("@files/*").payload(request).timeout(META_TIMEOUT).await else { return Vec::new() };
    let mut out = Vec::new();
    while let Ok(reply) = replies.recv_async().await {
        let Ok(sample) = reply.result() else { continue };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&sample.payload().to_bytes()) else { continue };
        let Some(meta) = Meta::from_json(&value) else { continue };
        let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
        out.push((agent, meta, value["zid"].as_str().map(str::to_string)));
    }
    out
}

/// The agent with the newest copy of `rel`, and its size and time.
async fn newest(bus: &Bus, rel: &str) -> Option<(String, Meta)> {
    holders(bus, rel).await.into_iter().map(|(agent, meta, _)| (agent, meta)).reduce(|best, next| if next.1.mtime > best.1.mtime { next } else { best })
}

/// What `agent` says of `rel` against the version `copy` lists.
async fn origin(bus: &Bus, agent: &str, rel: &str, copy: &Copy) -> Origin {
    let request = serde_json::json!({ "path": rel }).to_string();
    let Ok(replies) = bus.session.get(format!("@files/{agent}")).payload(request).timeout(META_TIMEOUT).await else { return Origin::Silent };
    let Ok(reply) = replies.recv_async().await else { return Origin::Silent };
    match reply.result() {
        Ok(sample) => match serde_json::from_slice::<serde_json::Value>(&sample.payload().to_bytes()).ok().as_ref().and_then(Meta::from_json) {
            Some(meta) if meta.size == copy.size && meta.mtime == copy.mtime => Origin::Same,
            Some(_) => Origin::Changed,
            None => Origin::Silent,
        },
        Err(err) => {
            let code = serde_json::from_slice::<serde_json::Value>(&err.payload().to_bytes()).ok().and_then(|v| v["code"].as_u64());
            if code == Some(404) { Origin::Missing } else { Origin::Silent }
        }
    }
}

/// Copies `rel` from `agent` into `path`: a hidden file beside it, renamed over it once whole and given the
/// source's time.
async fn fetch(bus: &Bus, agent: &str, rel: &str, meta: Meta, path: &Path) -> Result<(), String> {
    let dir = path.parent().ok_or("no folder")?;
    tokio::fs::create_dir_all(dir).await.map_err(|err| format!("cannot make {}: {err}", dir.display()))?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(".{name}.mirror-{}", std::process::id()));
    let result = async {
        use tokio::io::AsyncWriteExt;
        use sha2::Digest;
        let mut file = tokio::fs::File::create(&tmp).await.map_err(|err| err.to_string())?;
        let mut hasher = sha2::Sha256::new();
        let key = format!("@files/{agent}");
        let mut offset = 0;
        while offset < meta.size {
            let length = CHUNK.min(meta.size - offset);
            let request = serde_json::json!({ "path": rel, "offset": offset, "length": length }).to_string();
            let replies = bus.session.get(&key).payload(request).timeout(CHUNK_TIMEOUT).await.map_err(|err| err.to_string())?;
            let reply = replies.recv_async().await.map_err(|_| format!("{agent} did not answer"))?;
            let bytes = match reply.result() {
                Ok(sample) => sample.payload().to_bytes().into_owned(),
                Err(err) => return Err(format!("{agent}: {}", String::from_utf8_lossy(&err.payload().to_bytes()))),
            };
            if bytes.is_empty() || bytes.len() as u64 > length {
                return Err(format!("{agent} sent {} bytes at {offset} of {}", bytes.len(), meta.size));
            }
            hasher.update(&bytes);
            file.write_all(&bytes).await.map_err(|err| err.to_string())?;
            offset += bytes.len() as u64;
        }
        file.flush().await.map_err(|err| err.to_string())?;
        let got: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if let Some(want) = &meta.sha256
            && *want != got
        {
            return Err(format!("the copy from {agent} does not match its SHA-256"));
        }
        let file = file.into_std().await;
        let mtime = std::time::UNIX_EPOCH + Duration::from_millis(meta.mtime);
        file.set_modified(mtime).map_err(|err| err.to_string())?;
        drop(file);
        // The source changed while it was copied: the next check copies it again.
        if newest_from(bus, agent, rel).await.is_some_and(|now| !now.same(&meta)) {
            return Err(format!("it changed on {agent} while it was copied"));
        }
        tokio::fs::rename(&tmp, path).await.map_err(|err| err.to_string())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    result
}

async fn newest_from(bus: &Bus, agent: &str, rel: &str) -> Option<Meta> {
    let request = serde_json::json!({ "path": rel }).to_string();
    let replies = bus.session.get(format!("@files/{agent}")).payload(request).timeout(META_TIMEOUT).await.ok()?;
    let sample = replies.recv_async().await.ok()?.into_result().ok()?;
    Meta::from_json(&serde_json::from_slice::<serde_json::Value>(&sample.payload().to_bytes()).ok()?)
}

#[cfg(test)]
#[path = "tests/mirror.rs"]
mod tests;
