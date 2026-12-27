//! Files a spec names: `studio-file:<ns>/<path>` (segments percent-encoded, as playout writes them) instead of a
//! `file://` URI of another machine (docs/MESH.md "Files").
//!
//! A reference becomes a file under this machine's files folder (`STUDIO_FILES_DIR`): a plain path for a `location`
//! property (`filesink`, `filesrc`), a `file://` URI for any other (`uridecodebin3 uri=…`). The agent of this machine
//! keeps that folder (core/src/files.rs). What it has not copied yet a Producer reads through the agent, `/files/…` over
//! HTTP, which streams it from the agent that has it. A Consumer writes what it names (a recording).
use gstreamer as gst;
use std::path::{Path, PathBuf};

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
        Self {
            root: std::path::absolute(&dir).unwrap_or_else(|_| PathBuf::from(dir)),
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

#[cfg(test)]
#[path = "tests/files.rs"]
mod tests;
