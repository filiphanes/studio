//! Files a spec names: `studio-file:<ns>/<path>` (segments percent-encoded, as playout writes them) instead of a
//! `file://` URI of another machine (docs/MESH.md "Files").
//!
//! A reference becomes a file under this machine's files folder (`STUDIO_FILES_DIR`): a plain path for a `location`
//! property (`filesink`, `filesrc`), a `file://` URI for any other (`uridecodebin3 uri=…`). The agent of this machine
//! keeps that folder (core/src/files.rs). What it has not copied yet a Producer reads through the agent, `/files/…` over
//! HTTP, which streams it from the agent that has it. A Consumer writes what it names (a recording); the recordings
//! by track of a Capture are staged outside the files folder and uploaded through the hub's `/files` API (capture.rs).
use gstreamer as gst;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const SCHEME: &str = "studio-file:";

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
/// hidden segment and no backslash.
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

/// `rel` percent-encoded for a URL, its slashes kept.
fn encode(rel: &str) -> String {
    rel.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// The path of a file (`<ns>/<path>`) under `root`.
pub fn local_path(root: &Path, rel: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(rel.split('/'));
    path
}

/// Free space kept on the files folder's disk, unless `STUDIO_FILES_RESERVE_MB` says otherwise.
const RESERVE_MB: u64 = 1024;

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

/// The files folder of this machine, and its agent, which has the files of the others.
#[derive(Debug, Clone)]
pub struct Files {
    pub root: PathBuf,
    /// Where a recording by track is written before it is uploaded through the hub's files API; outside `root`.
    pub staging: PathBuf,
    /// The agent's HTTP address (`STUDIO_HTTP_URL`).
    pub http: Option<String>,
    /// The bytes a recording leaves free on the disk.
    pub reserve: u64,
}

impl Files {
    /// `STUDIO_FILES_DIR`, else `files` in the working folder (as the agent defaults it).
    pub fn from_env() -> Self {
        let var = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        let dir = var("STUDIO_FILES_DIR").unwrap_or_else(|| "files".into());
        let staging = var("STUDIO_RECORDING_STAGING_DIR").map(PathBuf::from).unwrap_or_else(|| {
            match var("STUDIO_HOME") {
                Some(home) => PathBuf::from(home).join("staging").join(format!("gst-{}", std::process::id())),
                None => std::env::temp_dir().join(format!("gst-staging-{}", std::process::id())),
            }
        });
        Self {
            root: std::path::absolute(&dir).unwrap_or_else(|_| PathBuf::from(dir)),
            staging,
            http: var("STUDIO_HTTP_URL"),
            reserve: var("STUDIO_FILES_RESERVE_MB").and_then(|v| v.parse::<u64>().ok()).unwrap_or(RESERVE_MB).saturating_mul(1024 * 1024),
        }
    }

    /// The URI a file is read from: this machine's copy, else the agent's `/files/<ns>/<path>`.
    fn uri(&self, rel: &str) -> Result<String, String> {
        let path = local_path(&self.root, rel);
        if let Some(http) = &self.http
            && !path.is_file()
        {
            return Ok(format!("{}/files/{}", http.trim_end_matches('/'), encode(rel)));
        }
        gst::glib::filename_to_uri(&path, None).map(|uri| uri.to_string()).map_err(|err| format!("{}: {err}", path.display()))
    }

    /// `pipeline` with every reference resolved.
    pub fn resolve(&self, pipeline: &str) -> Result<String, String> {
        let mut out = String::with_capacity(pipeline.len());
        let mut last = 0;
        for r in references(pipeline)? {
            let value = if r.property == "location" { local_path(&self.root, &r.rel).to_string_lossy().into_owned() } else { self.uri(&r.rel)? };
            out.push_str(&pipeline[last..r.start]);
            out.push_str(&quote(&value));
            last = r.end;
        }
        out.push_str(&pipeline[last..]);
        Ok(out)
    }
}

/// Uploads a local file to the hub's files API: `PUT /files/<rel>` (`rel` is `<namespace>/<path>`). The hub answers
/// 201 and announces `event/<namespace>/file` to every client, the same as a panel's or a backend's upload.
pub fn put_file(http: &str, rel: &str, path: &Path) -> Result<(), String> {
    let rest = http.strip_prefix("http://").ok_or_else(|| format!("hub URL {http:?} is not http://"))?;
    let (authority, prefix) = match rest.find('/') {
        Some(at) => (&rest[..at], rest[at..].trim_end_matches('/')),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err(format!("hub URL {http:?} has no host"));
    }
    let endpoint = format!("{prefix}/files/{}", encode(rel));
    let addrs: Vec<_> = authority.to_socket_addrs().map_err(|err| format!("cannot resolve {authority}: {err}"))?.collect();
    let Some(addr) = addrs.first() else {
        return Err(format!("{authority} resolved to no address"));
    };
    let mut stream = TcpStream::connect_timeout(addr, Duration::from_secs(5)).map_err(|err| format!("cannot reach {authority}: {err}"))?;
    let file = std::fs::File::open(path).map_err(|err| format!("cannot open {}: {err}", path.display()))?;
    let len = file.metadata().map_err(|err| format!("cannot read {}: {err}", path.display()))?.len();
    let head = format!(
        "PUT {endpoint} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/octet-stream\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).map_err(|err| format!("cannot send {endpoint}: {err}"))?;
    let mut file = BufReader::new(file);
    std::io::copy(&mut file.by_ref().take(len), &mut stream).map_err(|err| format!("cannot send {endpoint}: {err}"))?;
    stream.flush().map_err(|err| format!("cannot send {endpoint}: {err}"))?;
    let mut reader = BufReader::new(stream);
    let mut status = String::new();
    reader.read_line(&mut status).map_err(|err| format!("cannot read the answer of {endpoint}: {err}"))?;
    let code = status.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    let mut line = String::new();
    let mut body = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|err| format!("cannot read the answer of {endpoint}: {err}"))? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }
    let _ = reader.by_ref().take(64 * 1024).read_to_string(&mut body);
    if code != 200 && code != 201 {
        return Err(format!("PUT {endpoint} failed ({code}): {}", body.trim()));
    }
    Ok(())
}

#[cfg(test)]
#[path = "tests/files.rs"]
mod tests;
