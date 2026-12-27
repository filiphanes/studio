//! File storage: one folder per namespace (extension id or "shared") under the files folder, served at
//! /files/<ns>/… (GET with Range/ETag, HEAD, PUT, DELETE, PATCH {"name"} to rename in place, JSON directory
//! listings). An extension that declares `files.managed` folders limits renames and deletes by other clients to
//! them. Every write, delete or rename is announced as the event event/<ns>/file ({ data: { op, path, from? } }).
//!
//! The same files are served to the mesh on `@files/<agent>` (`serve_bus`, docs/MESH.md "Files"). A GET or HEAD of a file this agent
//! does not have is answered from that agent too (`serve_remote`): streamed range by range, nothing kept here. A
//! directory listing holds every agent's entries (`remote_lists`): one only another agent has carries its `agent`. A
//! delete or rename is sent to every agent (`forward`, `bus_change`), so the copies of that version follow. The library
//! (`files.library` in a manifest) and the folders `config/files` names in `pull` are kept copied from the other agents
//! (`follow_pulls`), and what was deleted while an agent was away goes there when it is back (gone.rs).
//!
//! A deleted file or folder is moved to `<ns>/.trash/<id>/<path>`, which nothing lists or serves, and the reply names the
//! id: PATCH {"restore": id} on the same path puts it back, on every agent that has it there. It is kept for `TRASH_KEEP`,
//! or until its space is needed (`empty_trash`).
use crate::events::{self, Event};
use crate::ext::Manager;
use crate::gone::{Entry, Gone, Log};
use crate::warn;
use crate::http::{mime_of, not_modified, parse_range, send_json, serve_file, set_cors};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use futures::StreamExt;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use tokio::io::AsyncWriteExt;
use zenoh::qos::Priority;
use zenoh::sample::Locality;

static NS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9][a-z0-9_-]{0,63}$").unwrap());
static RENAME_BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[/\\\x00-\x1f\x7f]").unwrap());

/// Stored files are user content: never let an uploaded HTML/SVG run scripts on the hub's origin.
const FILES_CSP: &str = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
pub const FILES_TOKEN_HEADER: &str = "x-studio-files-token";

pub struct FileStore {
    pub root: PathBuf,
    pub max_bytes: u64,
    pub session: zenoh::Session,
    pub ext: Arc<Manager>,
    /// The `@files/<agent>` queryable, kept while the agent runs.
    pub bus: std::sync::Mutex<Option<zenoh::query::Queryable<()>>>,
    /// SHA-256 of the files this agent has served or received, by `<ns>/<path>` (`Hashes`).
    pub hashes: Hashes,
    /// This agent's name, once `serve_bus` runs: its own `@files` answer is not another agent's listing.
    pub agent: std::sync::OnceLock<String>,
    /// What was deleted (gone.rs).
    pub gone: Arc<Gone>,
}

/// `<ns>/<path>` → (size, mtime ms, SHA-256 hex; empty while it is being computed). An entry counts only while the
/// file still has that size and time.
pub type Hashes = Arc<std::sync::Mutex<std::collections::HashMap<String, (u64, u64, String)>>>;

/// A file up to this size is hashed before its `@files` meta reply; a larger one in the background, and its replies
/// carry the hash once it is known.
const HASH_NOW_MAX: u64 = 256 * 1024 * 1024;

fn mtime_ms(md: &std::fs::Metadata) -> u64 {
    md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// The hash of `key` (`<ns>/<path>`) at `size` and `mtime`, when it is known already.
fn known_hash(hashes: &Hashes, key: &str, size: u64, mtime: u64) -> Option<String> {
    hashes.lock().unwrap().get(key).filter(|(s, m, sha)| (*s, *m) == (size, mtime) && !sha.is_empty()).map(|(.., sha)| sha.clone())
}

/// The hash of `abs` (`key` = `<ns>/<path>`) at `size` and `mtime`, when known; starts computing it otherwise.
fn hash_of(hashes: &Hashes, key: &str, abs: &Path, size: u64, mtime: u64) -> Option<String> {
    {
        let mut map = hashes.lock().unwrap();
        match map.get(key) {
            Some((s, m, sha)) if *s == size && *m == mtime => return (!sha.is_empty()).then(|| sha.clone()),
            _ => {}
        }
        map.insert(key.to_string(), (size, mtime, String::new()));
    }
    let store = {
        let (hashes, key) = (hashes.clone(), key.to_string());
        move |sha: String| {
            let mut map = hashes.lock().unwrap();
            match map.get(&key) {
                Some((s, m, _)) if *s == size && *m == mtime => {
                    map.insert(key, (size, mtime, sha));
                }
                _ => {}
            }
        }
    };
    if size <= HASH_NOW_MAX {
        let sha = sha256_file(abs).ok()?;
        store(sha.clone());
        return Some(sha);
    }
    let abs = abs.to_path_buf();
    std::thread::spawn(move || match sha256_file(&abs) {
        Ok(sha) => store(sha),
        Err(e) => warn!("could not hash {}: {e}", abs.display()),
    });
    None
}

/// The largest range one `@files/<agent>` query returns.
pub const BUS_CHUNK_MAX: u64 = 4 * 1024 * 1024;

#[derive(Debug)]
struct FileError(u16, String);

fn ferr(status: u16, msg: impl Into<String>) -> FileError {
    FileError(status, msg.into())
}

impl From<std::io::Error> for FileError {
    fn from(e: std::io::Error) -> Self {
        FileError(500, e.to_string())
    }
}

/// JavaScript's encodeURIComponent (keeps A-Z a-z 0-9 - _ . ! ~ * ' ( )).
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn file_url(ns: &str, rel: &str) -> String {
    let segs: Vec<String> = rel.split('/').filter(|s| !s.is_empty()).map(encode_uri_component).collect();
    format!("/files/{ns}/{}", segs.join("/"))
}

/// A path under a namespace folder: no `..`, no hidden segment. Returns the absolute path and the clean relative one.
fn resolve_in(root: &Path, ext: &Manager, ns: &str, rel: &str) -> Result<(PathBuf, String), FileError> {
    if !NS_RE.is_match(ns) || !(ns == "shared" || ext.has_extension(ns)) {
        return Err(ferr(404, format!("unknown file namespace {ns:?}")));
    }
    let clean = clean_path(rel)?;
    let mut abs = root.join(ns);
    abs.extend(clean.split('/').filter(|s| !s.is_empty()));
    Ok((abs, clean))
}

/// A path inside a namespace without `.` or empty segments: `..`, a hidden segment or a NUL is refused.
fn clean_path(rel: &str) -> Result<String, FileError> {
    let rel = rel.replace('\\', "/");
    let mut segs = Vec::new();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.starts_with('.') || seg.contains('\0') {
            return Err(ferr(400, "invalid path"));
        }
        segs.push(seg);
    }
    Ok(segs.join("/"))
}

const META_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
const RANGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The agent with the newest copy of `<ns>/<path>` and its `{ size, mtime }`. Only agents that hold the file answer
/// (`bus_answer` reads its own folder), so this agent, which does not, never answers itself.
async fn newest_remote(session: &zenoh::Session, path: &str) -> Option<(String, u64, u64)> {
    let request = json!({ "path": path }).to_string();
    let replies = session.get("@files/*").payload(request).timeout(META_TIMEOUT).await.ok()?;
    let mut best: Option<(String, u64, u64)> = None;
    while let Ok(reply) = replies.recv_async().await {
        let Ok(sample) = reply.result() else { continue };
        let Ok(v) = serde_json::from_slice::<Value>(&sample.payload().to_bytes()) else { continue };
        let (Some(size), Some(mtime)) = (v["size"].as_u64(), v["mtime"].as_u64()) else { continue };
        let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
        if best.as_ref().is_none_or(|b| mtime > b.2) {
            best = Some((agent, size, mtime));
        }
    }
    best
}

/// `length` bytes of `path` at `offset` from `agent`. The reply travels at the query's `priority`.
async fn remote_range(session: &zenoh::Session, agent: &str, path: &str, offset: u64, length: u64, priority: Priority) -> Result<Vec<u8>, String> {
    let request = json!({ "path": path, "offset": offset, "length": length }).to_string();
    let replies = session.get(format!("@files/{agent}")).payload(request).priority(priority).timeout(RANGE_TIMEOUT).await.map_err(|e| e.to_string())?;
    let reply = replies.recv_async().await.map_err(|_| format!("{agent} did not answer"))?;
    match reply.result() {
        Ok(sample) => Ok(sample.payload().to_bytes().into_owned()),
        Err(e) => Err(format!("{agent}: {}", String::from_utf8_lossy(&e.payload().to_bytes()))),
    }
}

/// How often pulled folders are listed again, and how long a file must stay unchanged before it is pulled.
const PULL_EVERY: std::time::Duration = std::time::Duration::from_secs(60);
const STABLE: std::time::Duration = std::time::Duration::from_secs(10);
/// Two files of one time and one size are told apart by their hash. Up to this size it is computed for that; of larger
/// files (media) only hashes that are known anyway are compared, so that a start does not read the whole library.
const TIE_HASH_MAX: u64 = 16 * 1024 * 1024;
/// How much of a hash a `walk` carries, in hex digits.
const TIE_HASH_LEN: usize = 16;
/// Folders below a pulled, deleted or renamed one that count.
const WALK_DEPTH: usize = 8;
/// Free space a pull keeps on the files folder's disk, unless `STUDIO_FILES_RESERVE_MB` says otherwise (the gst
/// engine keeps the same for its recordings).
const RESERVE_MB: u64 = 1024;

fn pull_reserve() -> u64 {
    std::env::var("STUDIO_FILES_RESERVE_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(RESERVE_MB).saturating_mul(1024 * 1024)
}

/// The bytes free for an unprivileged writer on the disk holding `path` (None where it cannot be told).
#[cfg(unix)]
fn free_space(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}
#[cfg(not(unix))]
fn free_space(_path: &Path) -> Option<u64> {
    None
}

const TRASH: &str = ".trash";
const TRASH_KEEP: std::time::Duration = std::time::Duration::from_secs(24 * 3600);
const TRASH_EVERY: std::time::Duration = std::time::Duration::from_secs(60);
static TRASH_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]{10,16})-[0-9a-f]{8}$").unwrap());

/// The show clock's time in ms.
fn show_ms() -> u64 {
    crate::clock::show_time().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// An id for one deletion, the same on every agent: when it was made (show time, ms), and a random part.
fn trash_id(ms: u64) -> String {
    format!("{ms:013}-{:08x}", rand::random::<u32>())
}

/// One file of a folder: its path below that folder, its size and its time (ms).
type Found = (String, u64, u64);

/// The files at `abs` and below, without hidden ones; for a file, the file itself, with an empty path.
fn walk(abs: &Path) -> Vec<Found> {
    let mut out = Vec::new();
    let mut at = vec![(abs.to_path_buf(), String::new(), 0)];
    while let Some((path, rel, depth)) = at.pop() {
        let Ok(md) = std::fs::metadata(&path) else { continue };
        if md.is_file() {
            out.push((rel, md.len(), mtime_ms(&md)));
        } else if md.is_dir() && depth <= WALK_DEPTH {
            for e in std::fs::read_dir(&path).into_iter().flatten().flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') {
                    at.push((e.path(), if rel.is_empty() { name } else { format!("{rel}/{name}") }, depth + 1));
                }
            }
        }
    }
    out.sort();
    out
}

/// `path`, or the file `rel` below it.
fn below(path: &str, rel: &str) -> String {
    if rel.is_empty() { path.to_string() } else { format!("{path}/{rel}") }
}

/// A change's `files` (`walk`) as JSON.
fn files_json(files: &[Found]) -> Value {
    files.iter().map(|(rel, size, mtime)| json!([rel, size, mtime])).collect()
}

fn files_of(v: &Value) -> Vec<Found> {
    v.as_array().into_iter().flatten().filter_map(|f| Some((f[0].as_str()?.to_string(), f[1].as_u64()?, f[2].as_u64()?))).collect()
}

/// Gives an upload its time: the show clock's, so the agents order copies the same way whatever their own clocks say, but
/// always later than `floor`, the version it replaces (a camera's or a laptop's clock may have been ahead). Returns it
/// (ms), as the disk keeps it.
fn set_later(file: &std::fs::File, floor: u64) -> std::io::Result<u64> {
    let ms = |ms| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);
    file.set_modified(crate::clock::show_time().max(ms(floor + 1)))?;
    let got = mtime_ms(&file.metadata()?);
    if got > floor {
        return Ok(got);
    }
    // FAT disks keep times to 2 s.
    file.set_modified(ms(floor + 2000))?;
    Ok(mtime_ms(&file.metadata()?))
}

/// Logs that `files` of `path` went at `at`.
fn log_gone(log: &mut Log, path: &str, files: &[Found], at: u64) {
    for (rel, _, mtime) in files {
        log.add(&below(path, rel), Entry { at, mtime: *mtime });
    }
}

/// Logs that `files` are at `path` (again).
fn log_back(log: &mut Log, path: &str, files: &[Found], at: u64) {
    for (rel, ..) in files {
        log.back(&below(path, rel), at);
    }
}

/// Moves a file or folder to the trash. False: it could not be moved there (a folder mounted from another disk), and is deleted.
fn trash_in(root: &Path, ns: &str, clean: &str, id: &str) -> std::io::Result<bool> {
    let abs = root.join(ns).join(clean);
    let held = root.join(ns).join(TRASH).join(id);
    let to = held.join(clean);
    let moved = to.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::rename(&abs, &to));
    if moved.is_ok() {
        return Ok(true);
    }
    let _ = std::fs::remove_dir_all(&held);
    if std::fs::symlink_metadata(&abs)?.is_dir() { std::fs::remove_dir_all(&abs)? } else { std::fs::remove_file(&abs)? }
    Ok(false)
}

/// Keeps the version of a file that a pulled one is about to replace, as a second name of it in the trash (a copy where
/// the disk has no such names), so the file is never missing meanwhile.
fn keep_old(root: &Path, ns: &str, clean: &str, abs: &Path) {
    let id = trash_id(show_ms());
    let to = root.join(ns).join(TRASH).join(&id).join(clean);
    let made = to.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::hard_link(abs, &to).or_else(|_| std::fs::copy(abs, &to).map(|_| ())));
    match made {
        Ok(()) => crate::info!("{ns}/{clean}: another version replaces this one, kept for a day in {ns}/{TRASH}/{id}"),
        Err(e) => warn!("{ns}/{clean}: the version another one replaces cannot be kept: {e}"),
    }
}

/// Puts what a deletion moved to the trash back in its place. False: this agent does not have it there. Never over something else.
fn restore_in(root: &Path, ns: &str, clean: &str, id: &str) -> Result<bool, FileError> {
    if !TRASH_RE.is_match(id) {
        return Err(ferr(400, "not a trash id"));
    }
    let held = root.join(ns).join(TRASH).join(id);
    let from = held.join(clean);
    if std::fs::symlink_metadata(&from).is_err() {
        return Ok(false);
    }
    let abs = root.join(ns).join(clean);
    if std::fs::symlink_metadata(&abs).is_ok() {
        return Err(ferr(409, "a file or folder has that name"));
    }
    if let Some(dir) = abs.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::rename(&from, &abs)?;
    let _ = std::fs::remove_dir_all(&held);
    Ok(true)
}

/// Deletes for good what has been in the trash for `TRASH_KEEP`, and the oldest of the rest while the disk has less free than
/// the reserve and `need` more bytes.
fn empty_trash(root: &Path, now_ms: u64, need: u64) {
    let Ok(spaces) = std::fs::read_dir(root) else { return };
    let mut held: Vec<(u64, PathBuf)> = spaces
        .flatten()
        .filter_map(|ns| std::fs::read_dir(ns.path().join(TRASH)).ok())
        .flat_map(|dir| dir.flatten())
        .filter_map(|e| Some((TRASH_RE.captures(&e.file_name().to_string_lossy())?[1].parse().ok()?, e.path())))
        .collect();
    held.sort();
    for (ms, path) in held {
        let expired = now_ms.saturating_sub(ms) >= TRASH_KEEP.as_millis() as u64;
        if !expired && free_space(&path).is_none_or(|free| free >= need.saturating_add(pull_reserve())) {
            return;
        }
        if let Err(e) = std::fs::remove_dir_all(&path) {
            warn!("trash: {}: {e}", path.display());
        }
    }
}

/// What one pass of a pulled folder left out for want of space: files and their bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Short {
    files: usize,
    bytes: u64,
}

/// Files with a time ahead of this machine's clock that wait to be pulled: size, time, and since when they are like that.
type Ahead = std::collections::HashMap<String, (u64, u64, std::time::Instant)>;

/// What a pass may copy: path → (agent, size, mtime).
type Versions = std::collections::BTreeMap<String, (String, u64, u64)>;

/// A folder this agent keeps copied from the others: `<ns>`, or `<ns>/<path>`, without the folders in `except`.
#[derive(Clone, Debug, PartialEq)]
struct Pulled {
    folder: String,
    except: Vec<String>,
}

impl Pulled {
    /// Whether the file `path` (`<ns>/…`) is one of this folder.
    fn has(&self, path: &str) -> bool {
        let inside = |folder: &str| path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'));
        inside(&self.folder) && !self.except.iter().any(|e| inside(e))
    }
}

/// The folders this agent keeps copied: the library of the extensions it runs (`Manager::libraries`) and those
/// `config/files` adds (`pull: [{ folder, hosts?, avoid? }]`). An entry for a library folder says which agents keep it.
fn pulled_folders(libraries: &[(String, Vec<String>)], config: Option<&Value>, name: &str) -> Vec<Pulled> {
    let path = |f: &str| Some(f.trim_matches('/').to_string()).filter(|f| !f.is_empty() && clean_path(f).is_ok_and(|c| c == *f));
    let placed: Vec<(String, bool)> = config
        .and_then(|c| c.get("pull"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|e| Some((path(e.get("folder")?.as_str()?)?, pulls_here(e, name))))
        .collect();
    let mut out: Vec<Pulled> = Vec::new();
    for (ns, entries) in libraries {
        let folder = |e: &str| path(&format!("{ns}/{}", e.trim_matches('/')));
        let except: Vec<String> = entries.iter().filter_map(|e| folder(e.strip_prefix('!')?)).collect();
        for f in entries.iter().filter(|e| !e.starts_with('!')).filter_map(|e| folder(e)) {
            if placed.iter().find(|(p, _)| *p == f).is_none_or(|(_, here)| *here) {
                out.push(Pulled { folder: f, except: except.clone() });
            }
        }
    }
    for (folder, here) in placed {
        if here && !out.iter().any(|p| p.folder == folder) {
            out.push(Pulled { folder, except: Vec::new() });
        }
    }
    out
}

/// Whether an entry of `config/files` is for the agent `name`: `hosts` names the agents; without it, every agent whose
/// name matches no `avoid` pattern (`*` is a wildcard).
fn pulls_here(entry: &Value, name: &str) -> bool {
    let names = |k: &str| entry[k].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>()).unwrap_or_default();
    let hosts = names("hosts");
    if !hosts.is_empty() {
        return hosts.contains(&name);
    }
    !names("avoid").iter().any(|pat| glob(pat, name))
}

fn glob(pat: &str, s: &str) -> bool {
    match pat.split_once('*') {
        None => pat == s,
        Some((head, rest)) => s.strip_prefix(head).is_some_and(|tail| (0..=tail.len()).filter(|&i| tail.is_char_boundary(i)).any(|i| glob(rest, &tail[i..]))),
    }
}

/// What another agent has in a folder: its files, and what it knows was deleted there, as `<ns>/<path>`.
struct Theirs {
    agent: String,
    files: Vec<Found>,
    /// The beginning of each file's SHA-256, where that agent knows it.
    hashes: std::collections::HashMap<String, String>,
    gone: Vec<(String, Entry)>,
}

/// `@files/<agent>`'s `{ size, mtime, sha256? }` of a file.
async fn remote_meta(session: &zenoh::Session, agent: &str, path: &str) -> Option<Value> {
    let request = json!({ "path": path }).to_string();
    let replies = session.get(format!("@files/{agent}")).payload(request).timeout(META_TIMEOUT).await.ok()?;
    let sample = replies.recv_async().await.ok()?.into_result().ok()?;
    serde_json::from_slice(&sample.payload().to_bytes()).ok()
}

/// The listing of `<ns>/<dir>` on every other agent that answers, by agent.
async fn remote_lists(session: &zenoh::Session, me: &str, path: &str) -> Vec<(String, Vec<Value>)> {
    let request = json!({ "path": path, "list": true }).to_string();
    let Ok(replies) = session.get("@files/*").payload(request).timeout(META_TIMEOUT).await else { return Vec::new() };
    let mut out = Vec::new();
    while let Ok(reply) = replies.recv_async().await {
        let Ok(sample) = reply.result() else { continue };
        let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
        if agent == me {
            continue;
        }
        if let Ok(Value::Array(entries)) = serde_json::from_slice::<Value>(&sample.payload().to_bytes()) {
            out.push((agent, entries));
        }
    }
    out
}

/// This agent's entries, then those only other agents have, marked with the agent (the one with the newest copy
/// when several have it), ordered as `list_in` orders them.
fn merge_lists(local: Vec<Value>, remote: Vec<(String, Vec<Value>)>) -> Vec<Value> {
    let name = |v: &Value| v.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
    let here: std::collections::HashSet<String> = local.iter().map(name).collect();
    let mut elsewhere: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    for (agent, entries) in remote {
        for mut e in entries {
            let n = name(&e);
            if n.is_empty() || n.starts_with('.') || here.contains(&n) {
                continue;
            }
            let newer = elsewhere.get(&n).is_none_or(|b| e["mtime"].as_u64().unwrap_or(0) > b["mtime"].as_u64().unwrap_or(0));
            if newer {
                e["agent"] = json!(agent);
                elsewhere.insert(n, e);
            }
        }
    }
    let mut all: Vec<Value> = local.into_iter().chain(elsewhere.into_values()).collect();
    let is_dir = |v: &Value| v.get("type").and_then(Value::as_str) == Some("dir");
    all.sort_by(|a, b| is_dir(b).cmp(&is_dir(a)).then_with(|| natural_cmp(&name(a), &name(b))));
    all
}

/// A new name for a file or folder in place: no separator, control character or leading dot.
fn valid_name(name: &str) -> bool {
    !(name.is_empty() || name == "." || name == ".." || name.starts_with('.') || RENAME_BAD.is_match(name) || name.len() > 255)
}

/// Writes an upload (HTTP PUT): into a hidden file beside its place, given its time (`set_later`), then renamed into
/// place and announced.
#[allow(clippy::too_many_arguments)]
async fn write_in(root: &Path, ext: &Manager, hashes: &Hashes, gone: &Gone, session: &zenoh::Session, max_bytes: u64, ns: &str, rel: &str, body: Body) -> Result<Value, FileError> {
    let (abs, clean) = resolve_in(root, ext, ns, rel)?;
    if clean.is_empty() {
        return Err(ferr(400, "a file name is required"));
    }
    let dir = abs.parent().map(Path::to_path_buf).unwrap_or_else(|| root.to_path_buf());
    tokio::fs::create_dir_all(&dir).await?;
    if abs.is_dir() {
        return Err(ferr(409, "a directory has that name"));
    }
    let tmp = dir.join(format!(".upload-{}-{}-{:08x}", std::process::id(), crate::events::now_ms() as u64, rand::random::<u32>()));
    let result = async {
        let mut f = tokio::fs::File::create(&tmp).await?;
        let mut hasher = Sha256::new();
        let mut n: u64 = 0;
        let mut stream = body.into_data_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| ferr(400, e.to_string()))?;
            n += chunk.len() as u64;
            if n > max_bytes {
                return Err(ferr(413, format!("file larger than {} bytes", max_bytes)));
            }
            hasher.update(&chunk);
            f.write_all(&chunk).await?;
        }
        f.flush().await?;
        let f = f.into_std().await;
        let sha = hex::encode(hasher.finalize());
        // Under the log's lock, as a pull is (`pull_file`): neither replaces what the other just put there.
        let path = format!("{ns}/{clean}");
        gone.with(|log| {
            let here = std::fs::metadata(&abs).map(|md| mtime_ms(&md)).unwrap_or(0);
            let deleted = log.get(&path).map_or(0, |e| e.mtime);
            // A pulled file's own time, where this disk keeps times less exactly.
            let noted = hashes.lock().unwrap().get(&path).map_or(0, |(_, m, _)| *m);
            let mtime = set_later(&f, here.max(deleted).max(noted))?;
            std::fs::rename(&tmp, &abs)?;
            hashes.lock().unwrap().insert(path.clone(), (n, mtime, sha.clone()));
            Ok::<_, FileError>(())
        })?;
        Ok::<_, FileError>((n, sha))
    }
    .await;
    let (n, sha) = match result {
        Ok(r) => r,
        Err(e) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(e);
        }
    };
    events::publish(session, ns, "file", Event { data: Some(json!({ "op": "put", "path": clean, "size": n })), ..Default::default() });
    Ok(json!({ "path": clean, "size": n, "sha256": sha, "url": file_url(ns, &clean) }))
}

/// A change another agent forwards on `@files/<agent>` (`serve_bus`): `{ op: "delete" | "rename", path, files, at, name?,
/// trash? }`, or `{ op: "restore", path, trash, at }` for what a delete with that `trash` moved away here. `files` is what
/// was changed there (`walk`: the file, or the files of a folder). It is applied when this agent has the same versions of
/// them at `path` and no others; anything else is left alone here (in a pulled folder, `take_deletions` sees to it).
/// Returns the reply `{ done }` and the event to announce.
fn bus_change(root: &Path, ext: &Manager, gone: &Gone, req: &Value) -> Result<(Value, Option<(String, Value)>), FileError> {
    let bad = || ferr(400, "expected { op, path, files, at }");
    let path = req.get("path").and_then(Value::as_str).ok_or_else(bad)?;
    let at = req["at"].as_u64().ok_or_else(bad)?;
    let (ns, rel) = path.split_once('/').unwrap_or((path, ""));
    let (abs, clean) = resolve_in(root, ext, ns, rel)?;
    if clean.is_empty() {
        return Err(ferr(400, "a path is required"));
    }
    let path = format!("{ns}/{clean}");
    if req["op"] == "restore" {
        let done = gone.with(|log| {
            let done = matches!(restore_in(root, ns, &clean, req["trash"].as_str().unwrap_or_default()), Ok(true));
            if done {
                log_back(log, &path, &walk(&abs), at);
            }
            done
        });
        let size = std::fs::metadata(&abs).map(|md| md.len()).unwrap_or(0);
        return Ok((json!({ "done": done }), done.then(|| (ns.to_string(), json!({ "op": "put", "path": clean, "size": size })))));
    }
    let files = files_of(&req["files"]);
    let not_done = Ok((json!({ "done": false }), None));
    if files.is_empty() {
        return not_done;
    }
    match req["op"].as_str() {
        Some("delete") => {
            let id = req["trash"].as_str().filter(|id| TRASH_RE.is_match(id)).ok_or_else(bad)?;
            let done = gone.with(|log| {
                if walk(&abs) != files {
                    return Ok(false);
                }
                trash_in(root, ns, &clean, id)?;
                log_gone(log, &path, &files, at);
                Ok::<_, FileError>(true)
            })?;
            if !done {
                return not_done;
            }
            Ok((json!({ "done": true }), Some((ns.to_string(), json!({ "op": "delete", "path": clean })))))
        }
        Some("rename") => {
            let name = req["name"].as_str().unwrap_or_default().trim();
            if !valid_name(name) {
                return Err(ferr(400, "invalid name"));
            }
            let dst = abs.parent().unwrap_or(root).join(name);
            let dir = clean.rfind('/').map(|i| &clean[..=i]).unwrap_or("");
            let to = format!("{dir}{name}");
            let done = gone.with(|log| {
                let taken = |src: std::fs::Metadata| std::fs::symlink_metadata(&dst).is_ok_and(|there| !same_file(&src, &there));
                if walk(&abs) != files || std::fs::symlink_metadata(&abs).is_ok_and(taken) {
                    return Ok(false);
                }
                std::fs::rename(&abs, &dst)?;
                log_gone(log, &path, &files, at);
                log_back(log, &format!("{ns}/{to}"), &files, at);
                Ok::<_, FileError>(true)
            })?;
            if !done {
                return not_done;
            }
            Ok((json!({ "done": true }), Some((ns.to_string(), json!({ "op": "rename", "path": to, "from": clean })))))
        }
        _ => Err(ferr(400, "op is delete, rename or restore")),
    }
}

/// One `@files/<agent>` query: `{ "path": "<ns>/<rel>" }` asks for the file's `{ size, mtime, sha256? }` (mtime in
/// ms since the epoch, on the show clock for an upload; the hash once it is known); with `offset` (and `length`, at most
/// `BUS_CHUNK_MAX`) it asks for those bytes; with `"list": true` it asks for the folder's listing (an array of the
/// HTTP listing's entries; empty when this agent has no such folder); with `"walk": true` for every file below it and
/// what was deleted there, `{ files: [[path, size, mtime, hash?]], gone: [[path, at, mtime]] }`, all paths as
/// `<ns>/<rel>` (`hash`: the first `TIE_HASH_LEN` digits of the SHA-256, when it is known already).
fn bus_answer(root: &Path, ext: &Manager, hashes: &Hashes, gone: &Gone, req: &Value) -> Result<(Vec<u8>, bool), FileError> {
    let path = req.get("path").and_then(Value::as_str).ok_or_else(|| ferr(400, "expected { path }"))?;
    let (ns, rel) = path.split_once('/').unwrap_or((path, ""));
    if req.get("list") == Some(&Value::Bool(true)) {
        return Ok((Value::Array(list_in(root, ext, ns, rel)?).to_string().into_bytes(), true));
    }
    let (abs, clean) = resolve_in(root, ext, ns, rel)?;
    if req.get("walk") == Some(&Value::Bool(true)) {
        let folder = if clean.is_empty() { ns.to_string() } else { format!("{ns}/{clean}") };
        let files: Vec<Value> = walk(&abs)
            .into_iter()
            .map(|(rel, size, mtime)| {
                let path = below(&folder, &rel);
                match known_hash(hashes, &path, size, mtime) {
                    Some(sha) => json!([path, size, mtime, sha[..TIE_HASH_LEN]]),
                    None => json!([path, size, mtime]),
                }
            })
            .collect();
        let gone: Vec<Value> = gone.with(|log| log.under(&folder)).into_iter().map(|(p, e)| json!([p, e.at, e.mtime])).collect();
        return Ok((json!({ "files": files, "gone": gone }).to_string().into_bytes(), true));
    }
    if clean.is_empty() {
        return Err(ferr(400, "a file path is required"));
    }
    let md = std::fs::metadata(&abs).map_err(|_| ferr(404, format!("{path} not found")))?;
    if !md.is_file() {
        return Err(ferr(404, format!("{path} is not a file")));
    }
    let Some(offset) = req.get("offset").and_then(Value::as_u64) else {
        let mtime = mtime_ms(&md);
        let mut meta = json!({ "size": md.len(), "mtime": mtime });
        if let Some(sha) = hash_of(hashes, &format!("{ns}/{clean}"), &abs, md.len(), mtime) {
            meta["sha256"] = json!(sha);
        }
        return Ok((meta.to_string().into_bytes(), true));
    };
    let length = req.get("length").and_then(Value::as_u64).unwrap_or(BUS_CHUNK_MAX).min(BUS_CHUNK_MAX).min(md.len().saturating_sub(offset));
    use std::io::{Read, Seek};
    let mut f = std::fs::File::open(&abs)?;
    f.seek(std::io::SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; length as usize];
    f.read_exact(&mut buf)?;
    Ok((buf, false))
}

/// Orders names like localeCompare(…, { numeric: true }): case-insensitive, digit runs by value.
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (ar, br): (Vec<char>, Vec<char>) = (a.to_lowercase().chars().collect(), b.to_lowercase().chars().collect());
    let (mut i, mut j) = (0, 0);
    while i < ar.len() && j < br.len() {
        if ar[i].is_ascii_digit() && br[j].is_ascii_digit() {
            let (si, sj) = (i, j);
            while i < ar.len() && ar[i].is_ascii_digit() {
                i += 1;
            }
            while j < br.len() && br[j].is_ascii_digit() {
                j += 1;
            }
            let na: u64 = ar[si..i].iter().collect::<String>().parse().unwrap_or(0);
            let nb: u64 = br[sj..j].iter().collect::<String>().parse().unwrap_or(0);
            if na != nb {
                return na.cmp(&nb);
            }
            continue;
        }
        if ar[i] != br[j] {
            return ar[i].cmp(&br[j]);
        }
        i += 1;
        j += 1;
    }
    match (ar.len() - i).cmp(&(br.len() - j)) {
        Ordering::Equal => a.cmp(b),
        o => o,
    }
}

/// A folder's entries on this agent's disk: folders first, then by name (`natural_cmp`); empty when there is no such
/// folder.
fn list_in(root: &Path, ext: &Manager, ns: &str, dir: &str) -> Result<Vec<Value>, FileError> {
    let (abs, rel) = resolve_in(root, ext, ns, dir)?;
    let entries = match std::fs::read_dir(&abs) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            if abs.is_file() {
                return Err(ferr(400, "not a directory"));
            }
            return Err(e.into());
        }
    };
    let mut out: Vec<(bool, String, Value)> = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(md) = std::fs::metadata(e.path()) else { continue };
        if !(md.is_file() || md.is_dir()) {
            continue;
        }
        let p = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let mtime = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
        let url = file_url(ns, &p);
        let v = if md.is_dir() {
            json!({ "name": name, "path": p, "type": "dir", "size": 0, "mtime": mtime, "url": format!("{url}/") })
        } else {
            json!({ "name": name, "path": p, "type": "file", "size": md.len(), "mtime": mtime, "url": url })
        };
        out.push((md.is_dir(), name, v));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| natural_cmp(&a.1, &b.1)));
    Ok(out.into_iter().map(|(_, _, v)| v).collect())
}

impl FileStore {
    fn resolve(&self, ns: &str, rel: &str) -> Result<(PathBuf, String), FileError> {
        resolve_in(&self.root, &self.ext, ns, rel)
    }

    /// A rename or delete is allowed when the extension declares no managed folders, when the path is inside one
    /// of them (never the folder itself), or when the request carries the namespace's backend token.
    fn may_change(&self, req_token: Option<&str>, ns: &str, clean: &str) -> Result<(), FileError> {
        let Some(folders) = self.ext.managed_folders(ns) else { return Ok(()) };
        if folders.iter().map(|f| f.trim_matches('/')).any(|f| !f.is_empty() && clean.starts_with(&format!("{f}/"))) {
            return Ok(());
        }
        if let Some(t) = req_token {
            let want = self.ext.files_token(ns);
            if t.len() == want.len() && t.bytes().zip(want.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0 {
                return Ok(());
            }
        }
        if folders.is_empty() {
            return Err(ferr(403, format!("the files of {ns} are renamed and deleted only by the extension itself")));
        }
        Err(ferr(403, format!("only files inside {} can be renamed or deleted here", folders.join(", "))))
    }

    fn list(&self, ns: &str, dir: &str) -> Result<Vec<Value>, FileError> {
        list_in(&self.root, &self.ext, ns, dir)
    }

    /// Other agents' listings of `<ns>/<dir>` (none before `serve_bus`, which names this agent).
    async fn remote_lists(&self, ns: &str, dir: &str) -> Vec<(String, Vec<Value>)> {
        let Some(me) = self.agent.get() else { return Vec::new() };
        let path = if dir.is_empty() { ns.to_string() } else { format!("{ns}/{dir}") };
        remote_lists(&self.session, me, &path).await
    }

    async fn write(&self, ns: &str, rel: &str, len: u64, body: Body) -> Result<Value, FileError> {
        self.make_room(len).await;
        write_in(&self.root, &self.ext, &self.hashes, &self.gone, &self.session, self.max_bytes, ns, rel, body).await
    }

    /// The trash gives way to what is about to be written.
    async fn make_room(&self, need: u64) {
        let root = self.root.clone();
        let _ = tokio::task::spawn_blocking(move || empty_trash(&root, show_ms(), need)).await;
    }

    /// Empties the trash as it gets old or in the way, for the life of the agent.
    pub async fn follow_trash(&self) {
        let mut tick = tokio::time::interval(TRASH_EVERY);
        loop {
            tick.tick().await;
            self.make_room(0).await;
        }
    }

    /// `trash` in the reply: the id that `restore` takes. `version`: an ETag; a file that is another one by now stays (412).
    async fn remove(&self, ns: &str, rel: &str, version: Option<&str>) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "refusing to delete the whole namespace"));
        }
        let path = format!("{ns}/{clean}");
        let at = show_ms();
        let id = trash_id(at);
        let mut kept = true;
        let here = match tokio::fs::metadata(&abs).await {
            Ok(md) => {
                if md.is_file() && version.is_some_and(|v| v != crate::http::etag_of(&md)) {
                    return Err(ferr(412, "the file is another one by now"));
                }
                let files = self.gone.with(|log| {
                    let files = walk(&abs);
                    kept = trash_in(&self.root, ns, &clean, &id)?;
                    log_gone(log, &path, &files, at);
                    Ok::<_, FileError>(files)
                })?;
                self.announce(ns, json!({ "op": "delete", "path": clean }));
                Some(files)
            }
            Err(_) => None,
        };
        // The same versions on the other agents go too (a file only they have: the newest one).
        let files = match &here {
            Some(files) => files.clone(),
            None => newest_remote(&self.session, &path).await.map(|(_, size, mtime)| (String::new(), size, mtime)).into_iter().collect(),
        };
        if here.is_none() && files.is_empty() {
            return Err(ferr(404, "not found"));
        }
        let agents = self.forward(json!({ "op": "delete", "path": path, "files": files_json(&files), "at": at, "trash": id })).await;
        if here.is_none() && agents.is_empty() {
            return Err(ferr(404, "not found"));
        }
        Ok(json!({ "path": clean, "deleted": true, "agents": agents, "trash": kept.then_some(id) }))
    }

    /// Puts a deleted file or folder back, here and on every agent that moved it to its trash.
    async fn restore(&self, ns: &str, rel: &str, id: &str) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "a path is required"));
        }
        let path = format!("{ns}/{clean}");
        let at = show_ms();
        let here = self.gone.with(|log| {
            let here = restore_in(&self.root, ns, &clean, id)?;
            if here {
                log_back(log, &path, &walk(&abs), at);
            }
            Ok::<_, FileError>(here)
        })?;
        let md = std::fs::metadata(&abs).ok().filter(|_| here);
        if let Some(md) = &md {
            self.announce(ns, json!({ "op": "put", "path": clean, "size": md.len() }));
        }
        let agents = self.forward(json!({ "op": "restore", "path": path, "trash": id, "at": at })).await;
        if !here && agents.is_empty() {
            return Err(ferr(404, "no longer in the trash"));
        }
        let etag = md.filter(|md| md.is_file()).map(|md| crate::http::etag_of(&md));
        Ok(json!({ "path": clean, "restored": true, "url": file_url(ns, &clean), "agents": agents, "etag": etag }))
    }

    /// Keeps folders copied from the other agents (`pulled_folders`), for the life of the agent: on a change to
    /// `config/files`, on an agent's `event/<ns>/file` in one of them, and once a minute (a recording, or a file copied in
    /// by hand, comes with no event). An agent at a remote site pulls nothing.
    pub async fn follow_pulls(&self, kv: crate::kv::Kv, cfg: Arc<crate::config::Config>) {
        if cfg.remote() {
            return;
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
        let config_tx = tx.clone();
        let _config = kv.watch("config/files", move |_| {
            let _ = config_tx.send(None);
        });
        let _config = _config.await;
        let events_tx = tx.clone();
        let _events = self
            .session
            .declare_subscriber("event/*/file")
            .callback(move |sample| {
                let ns = sample.key_expr().as_str().split('/').nth(1).unwrap_or_default().to_string();
                if let Ok(e) = serde_json::from_slice::<Value>(&sample.payload().to_bytes())
                    && let Some(path) = e["data"]["path"].as_str()
                {
                    let _ = events_tx.send(Some(format!("{ns}/{}", path.trim_matches('/'))));
                }
            })
            .await;
        drop(tx);
        let mut tick = tokio::time::interval(PULL_EVERY);
        let mut pulling: Vec<Pulled> = Vec::new();
        // What each folder's last pass left out for want of space: said once, and again when it changes.
        let mut short: std::collections::HashMap<String, Short> = std::collections::HashMap::new();
        let mut ahead = Ahead::new();
        loop {
            // `every`: the whole of every folder; `changed`: only the folders with one of these paths.
            let (mut every, mut changed) = (false, Vec::<String>::new());
            tokio::select! {
                m = rx.recv() => match m {
                    None => return,
                    Some(None) => every = true,
                    Some(Some(path)) => changed.push(path),
                },
                _ = tick.tick() => every = true,
            }
            // A burst (many uploads, our own pulls' events) settles into one pass.
            let settle = tokio::time::sleep(std::time::Duration::from_millis(500));
            tokio::pin!(settle);
            loop {
                tokio::select! {
                    _ = &mut settle => break,
                    m = rx.recv() => match m {
                        None => return,
                        Some(None) => every = true,
                        Some(Some(path)) => changed.push(path),
                    },
                }
            }
            let config = kv.get("config/files").await;
            let folders = pulled_folders(&self.ext.libraries(), config.as_ref(), &cfg.name);
            if folders != pulling {
                let names: Vec<&str> = folders.iter().map(|f| f.folder.as_str()).collect();
                crate::info!("files: keeping copies of {}", if names.is_empty() { "nothing".to_string() } else { names.join(", ") });
                pulling = folders.clone();
            }
            for pulled in folders {
                if !every && !changed.iter().any(|path| *path == pulled.folder || pulled.has(path)) {
                    continue;
                }
                let (now, waits) = self.pull_folder(&pulled, &changed, &mut ahead).await;
                if waits {
                    tick.reset_after(STABLE + std::time::Duration::from_secs(1));
                }
                let before = short.get(&pulled.folder).copied().unwrap_or_default();
                if now != before {
                    self.report_short(&pulled.folder, &cfg.name, now);
                    short.insert(pulled.folder, now);
                }
            }
        }
    }

    /// Says that a pulled folder does not fit (a warning in the log and `event/<ns>/pull`, which the shell shows), or
    /// that it fits again.
    fn report_short(&self, folder: &str, agent: &str, short: Short) {
        let ns = folder.split('/').next().unwrap_or(folder);
        if short.files == 0 {
            crate::info!("pull {folder}: everything fits again");
            return;
        }
        let mb = short.bytes.div_ceil(1024 * 1024);
        let reserve = pull_reserve() / (1024 * 1024);
        let message = format!("pull {folder}: {} file(s), {mb} MB, do not fit on {agent}, which keeps {reserve} MB free", short.files);
        warn!("{message}");
        let data = json!({ "folder": folder, "agent": agent, "files": short.files, "bytes": short.bytes, "reserve": reserve * 1024 * 1024 });
        events::publish(&self.session, ns, "pull", Event { level: "warn", code: "no-space".into(), message, address: format!("files/{folder}"), data: Some(data) });
    }

    /// What the other agents have in `folder`, and what they know was deleted there.
    async fn theirs(&self, folder: &str) -> Vec<Theirs> {
        let request = json!({ "path": folder, "walk": true }).to_string();
        let Ok(replies) = self.session.get("@files/*").payload(request).allowed_destination(Locality::Remote).timeout(META_TIMEOUT).await else { return Vec::new() };
        let mut out = Vec::new();
        while let Ok(reply) = replies.recv_async().await {
            let Ok(sample) = reply.result() else { continue };
            let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
            let Ok(v) = serde_json::from_slice::<Value>(&sample.payload().to_bytes()) else { continue };
            let gone = files_of(&v["gone"]).into_iter().map(|(path, at, mtime)| (path, Entry { at, mtime })).collect();
            let hashes = v["files"].as_array().into_iter().flatten().filter_map(|f| Some((f[0].as_str()?.to_string(), f[3].as_str()?.to_string()))).collect();
            out.push(Theirs { agent, files: files_of(&v["files"]), hashes, gone });
        }
        out
    }

    /// Brings a pulled folder up to date with what was deleted: a file another agent deleted while this one was away
    /// goes to the trash here as well, and one that was deleted and is here again as it was (put back by hand) counts as
    /// a file again, everywhere.
    fn take_deletions(&self, pulled: &Pulled, theirs: &[Theirs]) {
        let at = show_ms();
        let mut deleted = Vec::new();
        self.gone.with(|log| {
            let here = |path: &str| {
                let (ns, rel) = path.split_once('/')?;
                let (abs, clean) = self.resolve(ns, rel).ok()?;
                let md = std::fs::metadata(&abs).ok().filter(|md| md.is_file())?;
                Some((ns.to_string(), clean, abs, mtime_ms(&md)))
            };
            for (path, entry) in theirs.iter().flat_map(|t| &t.gone) {
                if !pulled.has(path) || log.get(path).is_some_and(|mine| mine.at >= entry.at) {
                    continue;
                }
                if let Some((ns, clean, abs, mtime)) = here(path)
                    && mtime <= entry.mtime
                {
                    if let Err(e) = trash_in(&self.root, &ns, &clean, &trash_id(at)) {
                        warn!("{path} was deleted on another agent and cannot be deleted here: {e}");
                        continue;
                    }
                    // A folder that is empty now goes with its last file.
                    let top = self.root.join(&pulled.folder);
                    for dir in abs.ancestors().skip(1).take_while(|d| *d != top && d.starts_with(&top)) {
                        if std::fs::remove_dir(dir).is_err() {
                            break;
                        }
                    }
                    crate::info!("{path} was deleted while this agent was away: moved to the trash");
                    deleted.push((ns, clean));
                }
                log.add(path, *entry);
            }
            for (path, entry) in log.under(&pulled.folder) {
                if entry.mtime > 0 && here(&path).is_some_and(|(.., mtime)| mtime <= entry.mtime) {
                    log.back(&path, at);
                }
            }
        });
        for (ns, clean) in deleted {
            self.announce(&ns, json!({ "op": "delete", "path": clean }));
        }
    }

    /// One pass over a pulled folder: what was deleted elsewhere goes, then every file another agent has in a newer
    /// version than this one (or that this one lacks) is copied here, and then those that win a tie (`ties`). Returns what
    /// did not fit, and whether a file waits.
    async fn pull_folder(&self, pulled: &Pulled, announced: &[String], ahead: &mut Ahead) -> (Short, bool) {
        let (mut short, mut waits) = (Short::default(), false);
        let theirs = self.theirs(&pulled.folder).await;
        self.take_deletions(pulled, &theirs);
        let mut newest = Versions::new();
        for t in &theirs {
            for (path, size, mtime) in &t.files {
                if pulled.has(path) && newest.get(path).is_none_or(|b| *mtime > b.2) {
                    newest.insert(path.clone(), (t.agent.clone(), *size, *mtime));
                }
            }
        }
        waits |= self.pull_files(&pulled.folder, newest, false, announced, ahead, &mut short).await;
        let ties = self.ties(pulled, &theirs).await;
        waits |= self.pull_files(&pulled.folder, ties, true, announced, ahead, &mut short).await;
        (short, waits)
    }

    /// Files another agent has with the time of the one here but with other content (copied in by hand on both, or saved
    /// on both in the same millisecond), where that agent's is the one to keep: the larger one, or of one size the one
    /// with the higher hash. Every agent decides the same way, so one version is left.
    async fn ties(&self, pulled: &Pulled, theirs: &[Theirs]) -> Versions {
        // The best so far that is not the one here, with its hash when known.
        let mut best: std::collections::BTreeMap<String, (String, u64, u64, Option<String>)> = Default::default();
        for t in theirs {
            for (path, size, mtime) in t.files.iter().filter(|f| pulled.has(&f.0)) {
                let (size, mtime) = (*size, *mtime);
                let Some((abs, _)) = path.split_once('/').and_then(|(ns, rel)| self.resolve(ns, rel).ok()) else { continue };
                let Some(md) = std::fs::metadata(&abs).ok().filter(|md| md.is_file() && mtime_ms(md) == mtime) else { continue };
                let mut hash = t.hashes.get(path).cloned();
                let held = best.get(path).map_or(md.len(), |b| b.1);
                if size < held {
                    continue;
                }
                if size == held {
                    if hash.is_none() && size <= TIE_HASH_MAX {
                        // An agent that is gone by now is asked only once.
                        let Some(meta) = remote_meta(&self.session, &t.agent, path).await else { break };
                        if meta["size"].as_u64() == Some(size) && meta["mtime"].as_u64() == Some(mtime) {
                            hash = meta["sha256"].as_str().and_then(|sha| sha.get(..TIE_HASH_LEN)).map(str::to_string);
                        }
                    }
                    let held = match best.get(path) {
                        Some(b) => b.3.clone(),
                        None if size <= TIE_HASH_MAX => {
                            let (hashes, key) = (self.hashes.clone(), path.clone());
                            tokio::task::spawn_blocking(move || hash_of(&hashes, &key, &abs, size, mtime)).await.ok().flatten()
                        }
                        None => known_hash(&self.hashes, path, size, mtime),
                    };
                    let (Some(hash), Some(held)) = (&hash, &held) else { continue };
                    if hash.as_str() <= &held[..TIE_HASH_LEN] {
                        continue;
                    }
                }
                best.insert(path.clone(), (t.agent.clone(), size, mtime, hash));
            }
        }
        best.into_iter().map(|(path, (agent, size, mtime, _))| (path, (agent, size, mtime))).collect()
    }

    /// Copies the `versions` that are newer than the ones here (`tie`: or as old), unless one would leave less than the
    /// reserve free on this disk. A file changed in the last `STABLE` may still be written and waits for a later pass,
    /// unless `announced` names it: an upload is announced once it is whole. Of a time ahead of the clock nothing can be
    /// said, so such a file waits until it has been the same for `STABLE`. Returns whether a file waits.
    async fn pull_files(&self, folder: &str, versions: Versions, tie: bool, announced: &[String], ahead: &mut Ahead, short: &mut Short) -> bool {
        let mut waits = false;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        for (path, (agent, size, mtime)) in versions {
            let (ns, rel) = path.split_once('/').unwrap_or((&path, ""));
            let Ok((abs, clean)) = self.resolve(ns, rel) else {
                warn!("pull {folder}: this agent has no file namespace {ns:?}");
                return waits;
            };
            // Copied before, onto a disk that keeps times less exactly (exFAT): `pull_file` noted the source's.
            let copied = |md: &std::fs::Metadata| md.len() == size && self.hashes.lock().unwrap().get(&path).is_some_and(|(s, m, _)| (*s, *m) == (size, mtime));
            if std::fs::metadata(&abs).is_ok_and(|md| md.is_dir() || mtime_ms(&md) > mtime || (!tie && (mtime_ms(&md) == mtime || copied(&md)))) || self.gone.with(|log| log.covers(&path, mtime)) {
                continue;
            }
            if !announced.contains(&path) {
                let settled = if mtime > now {
                    let (s, m, since) = *ahead.entry(path.clone()).or_insert((size, mtime, std::time::Instant::now()));
                    if (s, m) != (size, mtime) {
                        ahead.remove(&path);
                    }
                    (s, m) == (size, mtime) && since.elapsed() >= STABLE
                } else {
                    now - mtime >= STABLE.as_millis() as u64
                };
                if !settled {
                    waits = true;
                    continue;
                }
            }
            ahead.remove(&path);
            // The copy is written beside the file before it replaces it, so it needs its whole size.
            self.make_room(size).await;
            if free_space(&self.root).is_some_and(|free| size.saturating_add(pull_reserve()) > free) {
                short.files += 1;
                short.bytes += size;
                continue;
            }
            match self.pull_file(&agent, ns, &clean, &abs, size, mtime).await {
                Ok(()) => crate::info!("pulled {path} from {agent} ({size} bytes)"),
                Err(e) => warn!("pull {path} from {agent}: {e}"),
            }
        }
        waits
    }

    /// Copies one file from `agent` by ranges into a hidden file beside its place, checks it against the SHA-256 the
    /// agent reports, gives it the source's time and renames it into place. The version here goes to the trash: two
    /// agents may have changed the file while they were apart.
    async fn pull_file(&self, agent: &str, ns: &str, clean: &str, abs: &Path, size: u64, mtime: u64) -> Result<(), String> {
        let path = format!("{ns}/{clean}");
        let meta = remote_meta(&self.session, agent, &path).await.ok_or("no answer")?;
        if meta["size"].as_u64() != Some(size) || meta["mtime"].as_u64() != Some(mtime) {
            return Err("it changed; the next pass takes it".into());
        }
        let dir = abs.parent().ok_or("no folder")?;
        tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
        let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("file");
        let tmp = dir.join(format!(".{name}.pull-{}", std::process::id()));
        let result = async {
            let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
            let mut hasher = Sha256::new();
            let mut offset = 0;
            while offset < size {
                let bytes = remote_range(&self.session, agent, &path, offset, BUS_CHUNK_MAX.min(size - offset), Priority::Background).await?;
                if bytes.is_empty() {
                    return Err(format!("{agent} sent nothing at {offset}"));
                }
                hasher.update(&bytes);
                file.write_all(&bytes).await.map_err(|e| e.to_string())?;
                offset += bytes.len() as u64;
            }
            file.flush().await.map_err(|e| e.to_string())?;
            let sha: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
            if let Some(want) = meta["sha256"].as_str()
                && want != sha
            {
                return Err("the copy does not match its SHA-256".into());
            }
            let file = file.into_std().await;
            file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(mtime)).map_err(|e| e.to_string())?;
            drop(file);
            let now = remote_meta(&self.session, agent, &path).await;
            if now.as_ref().is_none_or(|m| m["size"].as_u64() != Some(size) || m["mtime"].as_u64() != Some(mtime)) {
                return Err("it changed while it was copied; the next pass takes it".into());
            }
            self.gone.with(|log| {
                if log.covers(&path, mtime) {
                    return Err("it was deleted while it was copied".to_string());
                }
                if std::fs::metadata(abs).is_ok_and(|md| mtime_ms(&md) > mtime) {
                    return Err("a newer version was saved here while it was copied".to_string());
                }
                if abs.exists() {
                    keep_old(&self.root, ns, clean, abs);
                }
                std::fs::rename(&tmp, abs).map_err(|e| e.to_string())
            })?;
            self.hashes.lock().unwrap().insert(path.clone(), (size, mtime, sha));
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
        } else {
            self.announce(ns, json!({ "op": "put", "path": clean, "size": size }));
        }
        result
    }

    /// Sends a change to every other agent (`bus_change`): the names of those that applied it.
    async fn forward(&self, req: Value) -> Vec<String> {
        let me = self.agent.get().cloned().unwrap_or_default();
        let Ok(replies) = self.session.get("@files/*").payload(req.to_string()).timeout(META_TIMEOUT).await else { return Vec::new() };
        let mut done = Vec::new();
        while let Ok(reply) = replies.recv_async().await {
            let Ok(sample) = reply.result() else { continue };
            let agent = sample.key_expr().as_str().rsplit('/').next().unwrap_or_default().to_string();
            let applied = serde_json::from_slice::<Value>(&sample.payload().to_bytes()).is_ok_and(|v| v["done"] == json!(true));
            if applied && agent != me {
                done.push(agent);
            }
        }
        done
    }

    /// A new name in the same folder: one plain path segment, never replacing an existing entry (a change of
    /// letter case of the same entry is allowed).
    async fn rename(&self, ns: &str, rel: &str, name: &str) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "refusing to rename the namespace"));
        }
        let name = name.trim();
        if !valid_name(name) {
            return Err(ferr(400, "invalid name"));
        }
        let dir = clean.rfind('/').map(|i| &clean[..=i]).unwrap_or("");
        let to = format!("{dir}{name}");
        let path = format!("{ns}/{clean}");
        let at = show_ms();
        let Ok(src) = std::fs::symlink_metadata(&abs) else {
            // Only on other agents: renamed there.
            let Some((_, size, mtime)) = newest_remote(&self.session, &path).await else { return Err(ferr(404, "not found")) };
            let agents = self.forward(json!({ "op": "rename", "path": path, "name": name, "files": [["", size, mtime]], "at": at })).await;
            if agents.is_empty() {
                return Err(ferr(409, "not renamed: another agent has a file or folder of that name, or a newer version"));
            }
            return Ok(json!({ "path": to, "from": clean, "url": file_url(ns, &to), "agents": agents }));
        };
        let dst = abs.parent().unwrap_or(&self.root).join(name);
        if to == clean {
            return Ok(json!({ "path": clean, "from": clean, "url": file_url(ns, &clean) }));
        }
        if let Ok(st) = std::fs::symlink_metadata(&dst) {
            if !(to.eq_ignore_ascii_case(&clean) && same_file(&src, &st)) {
                return Err(ferr(409, "a file or folder has that name"));
            }
        }
        let files = self.gone.with(|log| {
            let files = walk(&abs);
            std::fs::rename(&abs, &dst)?;
            log_gone(log, &path, &files, at);
            log_back(log, &format!("{ns}/{to}"), &files, at);
            Ok::<_, FileError>(files)
        })?;
        self.announce(ns, json!({ "op": "rename", "path": to, "from": clean }));
        // Copies of the same versions on the other agents follow.
        let agents = self.forward(json!({ "op": "rename", "path": path, "name": name, "files": files_json(&files), "at": at })).await;
        Ok(json!({ "path": to, "from": clean, "url": file_url(ns, &to), "agents": agents }))
    }

    /// Answers `@files/<agent>` (`bus_answer`) for the rest of the agent's life.
    pub async fn serve_bus(&self, agent: &str) -> anyhow::Result<()> {
        let _ = self.agent.set(agent.to_string());
        let (root, ext, hashes, gone, key) = (self.root.clone(), self.ext.clone(), self.hashes.clone(), self.gone.clone(), format!("@files/{agent}"));
        let session = self.session.clone();
        let own = key.clone();
        let q = self
            .session
            .declare_queryable(&key)
            .callback(move |query| {
                let (root, ext, hashes, gone, own, session) = (root.clone(), ext.clone(), hashes.clone(), gone.clone(), own.clone(), session.clone());
                tokio::spawn(async move {
                    let req = query.payload().and_then(|p| serde_json::from_slice::<Value>(&p.to_bytes()).ok()).unwrap_or(Value::Null);
                    if req.get("op").is_some() {
                        let answer = tokio::task::spawn_blocking(move || bus_change(&root, &ext, &gone, &req)).await.unwrap_or_else(|e| Err(ferr(500, e.to_string())));
                        let _ = match answer {
                            Ok((reply, event)) => {
                                if let Some((ns, data)) = event {
                                    events::publish(&session, &ns, "file", Event { data: Some(data), ..Default::default() });
                                }
                                query.reply(&own, reply.to_string()).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await
                            }
                            Err(e) => query.reply_err(json!({ "message": e.1, "code": crate::services::code_of_status(e.0) }).to_string()).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await,
                        };
                        return;
                    }
                    let answer = tokio::task::spawn_blocking(move || bus_answer(&root, &ext, &hashes, &gone, &req)).await.unwrap_or_else(|e| Err(ferr(500, e.to_string())));
                    let _ = match answer {
                        Ok((bytes, true)) => query.reply(&own, bytes).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await,
                        Ok((bytes, false)) => query.reply(&own, bytes).encoding(zenoh::bytes::Encoding::APPLICATION_OCTET_STREAM).await,
                        Err(e) => query.reply_err(json!({ "message": e.1, "code": crate::services::code_of_status(e.0) }).to_string()).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await,
                    };
                });
            })
            .await
            .map_err(|e| anyhow::anyhow!("cannot serve {key}: {e}"))?;
        *self.bus.lock().unwrap() = Some(q);
        Ok(())
    }

    /// A file only other agents have: its headers from the newest copy's `{ size, mtime }` (the ETag is the one that
    /// agent gives it), and its bytes, or the requested range, streamed from that agent in `BUS_CHUNK_MAX` pieces.
    /// None when no agent has it.
    async fn serve_remote(&self, req: &HeaderMap, head: bool, ns: &str, clean: &str) -> Option<Response<Body>> {
        let path = format!("{ns}/{clean}");
        let (agent, len, mtime) = newest_remote(&self.session, &path).await?;
        let etag = format!("W/\"{len:x}-{mtime:x}\"");
        let mut r = Response::new(Body::empty());
        let h = r.headers_mut();
        set_cors(h);
        h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime_of(Path::new(clean))).unwrap());
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
        h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        h.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(FILES_CSP));
        if let Ok(v) = HeaderValue::from_str(&agent) {
            h.insert("x-studio-file-agent", v);
        }
        let modified = std::time::UNIX_EPOCH + std::time::Duration::from_millis(mtime);
        h.insert(header::LAST_MODIFIED, HeaderValue::from_str(&httpdate::fmt_http_date(modified)).unwrap());
        if not_modified(req, &etag) {
            *r.status_mut() = StatusCode::NOT_MODIFIED;
            return Some(r);
        }
        let range = match parse_range(req, len) {
            Ok(range) => range,
            Err(()) => {
                *r.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                r.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{len}")).unwrap());
                return Some(r);
            }
        };
        let (start, end) = range.unwrap_or((0, len.saturating_sub(1)));
        let n = if len == 0 { 0 } else { end - start + 1 };
        if let Some((s, e)) = range {
            *r.status_mut() = StatusCode::PARTIAL_CONTENT;
            r.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {s}-{e}/{len}")).unwrap());
        }
        r.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(n));
        if head || n == 0 {
            return Some(r);
        }
        // One range query at a time; a failed or short one ends the body early (the client sees a cut response).
        let session = self.session.clone();
        let stream = futures::stream::unfold(Some(start), move |at| {
            let (session, agent, path) = (session.clone(), agent.clone(), path.clone());
            async move {
                let pos = at?;
                if pos > end {
                    return None;
                }
                let want = (end + 1 - pos).min(BUS_CHUNK_MAX);
                match remote_range(&session, &agent, &path, pos, want, Priority::Data).await {
                    Ok(bytes) if !bytes.is_empty() && bytes.len() as u64 <= want => {
                        let next = pos + bytes.len() as u64;
                        Some((Ok(axum::body::Bytes::from(bytes)), Some(next)))
                    }
                    Ok(bytes) => Some((Err(std::io::Error::other(format!("{agent} sent {} bytes at {pos}", bytes.len()))), None)),
                    Err(e) => Some((Err(std::io::Error::other(e)), None)),
                }
            }
        });
        *r.body_mut() = Body::from_stream(stream);
        Some(r)
    }

    fn announce(&self, ns: &str, data: Value) {
        events::publish(&self.session, ns, "file", Event { data: Some(data), ..Default::default() });
    }

    pub async fn serve(&self, req: Request<Body>) -> Response<Body> {
        let send = |status: u16, body: Value| {
            let mut r = send_json(status, &body);
            r.headers_mut().insert("access-control-expose-headers", HeaderValue::from_static("etag, content-range, content-length"));
            r
        };
        let fail = |e: FileError| send(e.0, json!({ "error": e.1 }));
        let raw_path = req.uri().path().to_string();
        let parts: Vec<&str> = raw_path.split('/').collect(); // "", "files", ns, rest…
        let ns = parts.get(2).copied().unwrap_or("").to_string();
        let rest: Vec<&str> = parts.iter().skip(3).copied().collect();
        let mut decoded = Vec::new();
        for seg in &rest {
            match percent_encoding::percent_decode_str(seg).decode_utf8() {
                Ok(d) => decoded.push(d.into_owned()),
                Err(_) => return fail(ferr(400, "bad URL encoding")),
            }
        }
        let rel = decoded.join("/");
        let wants_dir = raw_path.ends_with('/') || rest.is_empty();
        let token = req.headers().get(FILES_TOKEN_HEADER).and_then(|v| v.to_str().ok()).map(String::from);
        let method = req.method().clone();
        let check = |me: &Self| -> Result<(), FileError> {
            let (_, clean) = me.resolve(&ns, &rel)?;
            me.may_change(token.as_deref(), &ns, &clean)
        };
        match method {
            Method::PUT => {
                let len = req.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                if len > self.max_bytes {
                    return fail(ferr(413, format!("file larger than {} bytes", self.max_bytes)));
                }
                return match self.write(&ns, &rel, len, req.into_body()).await {
                    Ok(m) => send(201, m),
                    Err(e) => fail(e),
                };
            }
            Method::DELETE => {
                if let Err(e) = check(self) {
                    return fail(e);
                }
                let version = req.headers().get(header::IF_MATCH).and_then(|v| v.to_str().ok());
                return match self.remove(&ns, &rel, version).await {
                    Ok(m) => send(200, m),
                    Err(e) => fail(e),
                };
            }
            Method::PATCH => {
                let body = axum::body::to_bytes(req.into_body(), 4096).await.ok();
                let body = body.and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or_default();
                let (name, trash) = (body["name"].as_str(), body["restore"].as_str());
                if let Err(e) = check(self) {
                    return fail(e);
                }
                let done = match (name, trash) {
                    (_, Some(id)) => self.restore(&ns, &rel, id).await,
                    (Some(name), None) => self.rename(&ns, &rel, name).await,
                    _ => Err(ferr(400, r#"expected {"name": "<new name>"} or {"restore": "<trash id>"}"#)),
                };
                return match done {
                    Ok(m) => send(200, m),
                    Err(e) => fail(e),
                };
            }
            Method::GET | Method::HEAD => {}
            _ => {
                let mut r = send(405, json!({ "error": "method not allowed" }));
                r.headers_mut().insert("allow", HeaderValue::from_static("GET, HEAD, PUT, DELETE, PATCH"));
                return r;
            }
        }
        let head = method == Method::HEAD;
        // A file this agent cannot serve (not here, or a namespace it does not have) may be on another agent.
        let headers = req.headers();
        let remote = |e: FileError| {
            let (ns, rel) = (&ns, &rel);
            async move {
                if e.0 != 404 || !NS_RE.is_match(ns) {
                    return fail(e);
                }
                if wants_dir {
                    // A namespace this agent does not have: what the others hold of it.
                    let Ok(clean) = clean_path(rel) else { return fail(e) };
                    let remote = self.remote_lists(ns, &clean).await;
                    if remote.is_empty() {
                        return fail(e);
                    }
                    return send(200, json!({ "namespace": ns, "path": clean, "entries": merge_lists(Vec::new(), remote) }));
                }
                let Ok(clean) = clean_path(rel) else { return fail(e) };
                match self.serve_remote(headers, head, ns, &clean).await {
                    Some(mut r) => {
                        r.headers_mut().insert("access-control-expose-headers", HeaderValue::from_static("etag, content-range, content-length"));
                        r
                    }
                    None => fail(e),
                }
            }
        };
        let (abs, clean) = match self.resolve(&ns, &rel) {
            Ok(r) => r,
            Err(e) => return remote(e).await,
        };
        let md = std::fs::metadata(&abs);
        if wants_dir || md.as_ref().is_ok_and(|m| m.is_dir()) {
            if md.as_ref().is_ok_and(|m| !m.is_dir()) {
                return fail(ferr(400, "not a directory"));
            }
            return match self.list(&ns, &clean) {
                Ok(entries) => {
                    let remote = self.remote_lists(&ns, &clean).await;
                    send(200, json!({ "namespace": ns, "path": clean, "entries": merge_lists(entries, remote) }))
                }
                Err(e) => fail(e),
            };
        }
        let Ok(md) = md else { return remote(ferr(404, "not found")).await };
        let mut r = serve_file(headers, head, &abs, &md, Some(FILES_CSP)).await;
        set_cors(r.headers_mut());
        r.headers_mut().insert("access-control-expose-headers", HeaderValue::from_static("etag, content-range, content-length"));
        r
    }
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural() {
        let mut v = vec!["b10", "b2", "A1", "a10", "a2"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["A1", "a2", "a10", "b2", "b10"]);
    }

    #[test]
    fn listings_merge_what_only_other_agents_have() {
        let e = |name: &str, kind: &str, mtime: u64| json!({ "name": name, "path": name, "type": kind, "size": 1, "mtime": mtime, "url": "" });
        let local = vec![e("clips", "dir", 1), e("a.mp4", "file", 5)];
        let remote = vec![
            ("video".to_string(), vec![e("a.mp4", "file", 9), e("rec 10.mp4", "file", 3), e("rec 9.mp4", "file", 3), e(".tmp", "file", 1), e("takes", "dir", 2)]),
            ("spare".to_string(), vec![e("rec 10.mp4", "file", 4)]),
        ];
        let merged = merge_lists(local, remote);
        let names: Vec<(&str, Option<&str>)> = merged.iter().map(|v| (v["name"].as_str().unwrap(), v.get("agent").and_then(Value::as_str))).collect();
        assert_eq!(
            names,
            vec![("clips", None), ("takes", Some("video")), ("a.mp4", None), ("rec 9.mp4", Some("video")), ("rec 10.mp4", Some("spare"))],
            "folders first, by natural name; the local copy wins; elsewhere the newest; nothing hidden"
        );
    }

    #[test]
    fn the_library_is_pulled_and_config_adds_and_places() {
        let libraries = vec![
            ("lyrics".to_string(), vec!["songs".to_string(), "lists/".to_string()]),
            ("ograf".to_string(), vec!["media".to_string(), "!media/recordings".to_string()]),
            ("bible".to_string(), vec!["/".to_string(), "../x".to_string()]),
        ];
        let names = |config: Option<&Value>, agent: &str| pulled_folders(&libraries, config, agent).into_iter().map(|p| p.folder).collect::<Vec<_>>();
        assert_eq!(names(None, "foh"), vec!["lyrics/songs", "lyrics/lists", "ograf/media", "bible"]);
        let config = json!({ "pull": [
            { "folder": "shared/recordings/" },
            { "folder": "ograf/media", "hosts": ["foh"] },
            { "folder": "bible", "avoid": ["tablet-*"] },
            { "folder": "../x" }, { "folder": "shared/.hidden" }, { "folder": "" }, { "nofolder": 1 },
        ] });
        assert_eq!(names(Some(&config), "foh"), vec!["lyrics/songs", "lyrics/lists", "ograf/media", "bible", "shared/recordings"]);
        assert_eq!(names(Some(&config), "tablet-2"), vec!["lyrics/songs", "lyrics/lists", "shared/recordings"]);
        assert_eq!(names(Some(&json!({ "pull": "shared" })), "foh").len(), 4);
        let media = &pulled_folders(&libraries, None, "foh")[2];
        assert!(media.has("ograf/media/a.mp4") && media.has("ograf/media/recordings.txt"));
        assert!(!media.has("ograf/media/recordings/2026/a.wav") && !media.has("ograf/media") && !media.has("ograf/media-old/a.mp4"));
        assert!(glob("*", "") && glob("a*b*c", "aXbYc") && !glob("a*b", "ab-"));
    }

    #[test]
    fn a_walk_finds_the_files_below_a_folder_or_the_file_itself() {
        let dir = std::env::temp_dir().join(format!("studio-walk-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("b/c")).unwrap();
        std::fs::create_dir_all(dir.join(".trash")).unwrap();
        for f in ["a.txt", "b/c/d.txt", ".hidden", ".trash/x"] {
            std::fs::write(dir.join(f), b"abc").unwrap();
        }
        let files = walk(&dir);
        assert_eq!(files.iter().map(|(rel, size, _)| (rel.as_str(), *size)).collect::<Vec<_>>(), vec![("a.txt", 3), ("b/c/d.txt", 3)]);
        assert_eq!(files_of(&files_json(&files)), files);
        assert_eq!(walk(&dir.join("a.txt"))[0].0, "");
        assert!(walk(&dir.join("none")).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_upload_is_later_than_what_it_replaces() {
        let file = std::env::temp_dir().join(format!("studio-later-{}", std::process::id()));
        let f = std::fs::File::create(&file).unwrap();
        let now = show_ms();
        assert!((now..now + 5_000).contains(&set_later(&f, 0).unwrap()), "the show clock's time");
        assert!((now..now + 5_000).contains(&set_later(&f, now - 3_600_000).unwrap()));
        let ahead = now + 3_600_000;
        assert!((ahead + 1..=ahead + 2_000).contains(&set_later(&f, ahead).unwrap()), "just after a time ahead of it");
        let _ = std::fs::remove_file(file);
    }

    #[test]
    fn hashes_are_cached_by_size_and_time() {
        let dir = std::env::temp_dir().join(format!("studio-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.bin");
        std::fs::write(&file, b"abc").unwrap();
        let hashes = Hashes::default();
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(hash_of(&hashes, "shared/a.bin", &file, 3, 1).as_deref(), Some(abc));
        // Cached: the file is not read again while size and time match.
        std::fs::write(&file, b"xyz").unwrap();
        assert_eq!(hash_of(&hashes, "shared/a.bin", &file, 3, 1).as_deref(), Some(abc));
        // Another time: hashed again.
        assert_ne!(hash_of(&hashes, "shared/a.bin", &file, 3, 2).as_deref(), Some(abc));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_trash_gives_back_and_is_emptied() {
        let root = std::env::temp_dir().join(format!("studio-trash-{}", std::process::id()));
        let clip = root.join("shared/media/a.mp4");
        std::fs::create_dir_all(clip.parent().unwrap()).unwrap();
        std::fs::write(&clip, b"one").unwrap();
        let id = |ms: u64| format!("{ms:013}-0000000a");
        let day = TRASH_KEEP.as_millis() as u64;
        let (old, new) = (id(1_000), id(1_000 + day));
        assert!(trash_in(&root, "shared", "media/a.mp4", &old).unwrap() && !clip.exists());
        std::fs::write(&clip, b"two").unwrap();
        assert!(matches!(restore_in(&root, "shared", "media/a.mp4", &old), Err(FileError(409, _))), "never over another file");
        assert!(trash_in(&root, "shared", "media", &new).unwrap(), "a folder");
        // Only what has been there for a day goes, and other hidden folders are nobody's trash.
        std::fs::create_dir_all(root.join("shared/.trash/notes")).unwrap();
        empty_trash(&root, 1_000 + day, 0);
        assert!(!restore_in(&root, "shared", "media/a.mp4", &old).unwrap());
        assert!(root.join("shared/.trash/notes").exists());
        assert!(restore_in(&root, "shared", "media", &new).unwrap());
        assert_eq!(std::fs::read(&clip).unwrap(), b"two");
        assert!(restore_in(&root, "shared", "media", "../../x").is_err());
        // No disk has this much free: the oldest go until it fits, here all of them.
        assert!(trash_in(&root, "shared", "media", &new).unwrap());
        empty_trash(&root, 1_000 + day, u64::MAX);
        assert!(!restore_in(&root, "shared", "media", &new).unwrap());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn uri() {
        assert_eq!(encode_uri_component("a b/č(1).mp4"), "a%20b%2F%C4%8D(1).mp4");
    }
}
