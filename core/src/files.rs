//! File storage: one folder per namespace (extension id or "shared") under the files folder, served at
//! /files/<ns>/… (GET with Range/ETag, HEAD, PUT, DELETE, PATCH {"name"} to rename in place, JSON directory
//! listings). An extension that declares `files.managed` folders limits renames and deletes by other clients to
//! them. Every write, delete or rename is announced as the event event/<ns>/file ({ data: { op, path, from? } }).
use crate::events::{self, Event};
use crate::ext::Manager;
use crate::http::{etag_of, mime_of, send_json, serve_file, set_cors};
use axum::body::Body;
use axum::http::{HeaderValue, Method, Request, Response};
use futures::StreamExt;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use tokio::io::AsyncWriteExt;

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
}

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

impl FileStore {
    fn is_namespace(&self, ns: &str) -> bool {
        ns == "shared" || self.ext.has_extension(ns)
    }

    fn resolve(&self, ns: &str, rel: &str) -> Result<(PathBuf, String), FileError> {
        if !NS_RE.is_match(ns) || !self.is_namespace(ns) {
            return Err(ferr(404, format!("unknown file namespace {ns:?}")));
        }
        let mut segs = Vec::new();
        for seg in rel.replace('\\', "/").split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.starts_with('.') || seg.contains('\0') {
                return Err(ferr(400, "invalid path"));
            }
            segs.push(seg.to_string());
        }
        let mut abs = self.root.join(ns);
        for s in &segs {
            abs.push(s);
        }
        Ok((abs, segs.join("/")))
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
        Err(ferr(403, format!("only files inside {} can be renamed or deleted here", folders.join(", "))))
    }

    fn list(&self, ns: &str, dir: &str) -> Result<Vec<Value>, FileError> {
        let (abs, rel) = self.resolve(ns, dir)?;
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

    async fn write(&self, ns: &str, rel: &str, body: Body) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "a file name is required"));
        }
        let dir = abs.parent().map(Path::to_path_buf).unwrap_or_else(|| self.root.clone());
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
                if n > self.max_bytes {
                    return Err(ferr(413, format!("file larger than {} bytes", self.max_bytes)));
                }
                hasher.update(&chunk);
                f.write_all(&chunk).await?;
            }
            f.flush().await?;
            drop(f);
            tokio::fs::rename(&tmp, &abs).await?;
            Ok::<_, FileError>((n, hex::encode(hasher.finalize())))
        }
        .await;
        let (n, sha) = match result {
            Ok(r) => r,
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(e);
            }
        };
        self.announce(ns, json!({ "op": "put", "path": clean, "size": n }));
        Ok(json!({ "path": clean, "size": n, "sha256": sha, "url": file_url(ns, &clean) }))
    }

    async fn remove(&self, ns: &str, rel: &str) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "refusing to delete the whole namespace"));
        }
        let md = tokio::fs::metadata(&abs).await.map_err(|_| ferr(404, "not found"))?;
        if md.is_dir() { tokio::fs::remove_dir_all(&abs).await? } else { tokio::fs::remove_file(&abs).await? }
        self.announce(ns, json!({ "op": "delete", "path": clean }));
        Ok(json!({ "path": clean, "deleted": true }))
    }

    /// A new name in the same folder: one plain path segment, never replacing an existing entry (a change of
    /// letter case of the same entry is allowed).
    async fn rename(&self, ns: &str, rel: &str, name: &str) -> Result<Value, FileError> {
        let (abs, clean) = self.resolve(ns, rel)?;
        if clean.is_empty() {
            return Err(ferr(400, "refusing to rename the namespace"));
        }
        let name = name.trim();
        if name.is_empty() || name == "." || name == ".." || name.starts_with('.') || RENAME_BAD.is_match(name) || name.len() > 255 {
            return Err(ferr(400, "invalid name"));
        }
        let src = std::fs::symlink_metadata(&abs).map_err(|_| ferr(404, "not found"))?;
        let dir = clean.rfind('/').map(|i| &clean[..=i]).unwrap_or("");
        let to = format!("{dir}{name}");
        let dst = abs.parent().unwrap_or(&self.root).join(name);
        if to == clean {
            return Ok(json!({ "path": clean, "from": clean, "url": file_url(ns, &clean) }));
        }
        if let Ok(st) = std::fs::symlink_metadata(&dst) {
            if !(to.eq_ignore_ascii_case(&clean) && same_file(&src, &st)) {
                return Err(ferr(409, "a file or folder has that name"));
            }
        }
        tokio::fs::rename(&abs, &dst).await?;
        self.announce(ns, json!({ "op": "rename", "path": to, "from": clean }));
        Ok(json!({ "path": to, "from": clean, "url": file_url(ns, &to) }))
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
                return match self.write(&ns, &rel, req.into_body()).await {
                    Ok(m) => send(201, m),
                    Err(e) => fail(e),
                };
            }
            Method::DELETE => {
                if let Err(e) = check(self) {
                    return fail(e);
                }
                return match self.remove(&ns, &rel).await {
                    Ok(m) => send(200, m),
                    Err(e) => fail(e),
                };
            }
            Method::PATCH => {
                let body = axum::body::to_bytes(req.into_body(), 4096).await.ok();
                let name = body.and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.get("name").and_then(Value::as_str).map(String::from));
                let Some(name) = name else { return fail(ferr(400, r#"expected {"name": "<new name>"}"#)) };
                if let Err(e) = check(self) {
                    return fail(e);
                }
                return match self.rename(&ns, &rel, &name).await {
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
        let (abs, clean) = match self.resolve(&ns, &rel) {
            Ok(r) => r,
            Err(e) => return fail(e),
        };
        let md = std::fs::metadata(&abs);
        if wants_dir || md.as_ref().is_ok_and(|m| m.is_dir()) {
            if md.as_ref().is_ok_and(|m| !m.is_dir()) {
                return fail(ferr(400, "not a directory"));
            }
            return match self.list(&ns, &clean) {
                Ok(entries) => send(200, json!({ "namespace": ns, "path": clean, "entries": entries })),
                Err(e) => fail(e),
            };
        }
        let Ok(md) = md else { return fail(ferr(404, "not found")) };
        let _ = (etag_of, mime_of);
        let mut r = serve_file(req.headers(), method == Method::HEAD, &abs, &md, Some(FILES_CSP)).await;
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
    fn uri() {
        assert_eq!(encode_uri_component("a b/č(1).mp4"), "a%20b%2F%C4%8D(1).mp4");
    }
}
