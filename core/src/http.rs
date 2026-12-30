//! HTTP: routing, generic static files, /api/info and the bridge to extension HTTP mounts. What pages need beyond
//! plain files (the import map, vendored packages, layout URLs) is ui.rs's business; /files is files.rs.
use crate::hub::Hub;
use crate::payload;
use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, header};
use base64::Engine;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use zenoh::bytes::Encoding;

pub fn mime_of(file: &Path) -> String {
    let ext = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let t = match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "txt" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "m3u" => "audio/x-mpegurl; charset=utf-8",
        "m3u8" => "application/vnd.apple.mpegurl",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "m4a" => "audio/mp4",
        "oga" | "ogg" => "audio/ogg",
        _ => return mime_guess::from_ext(&ext).first().map(|m| m.to_string()).unwrap_or_else(|| "application/octet-stream".into()),
    };
    t.to_string()
}

pub fn set_cors(h: &mut HeaderMap) {
    h.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    h.insert("cross-origin-resource-policy", HeaderValue::from_static("cross-origin"));
}

pub fn send_json(status: u16, body: &Value) -> Response<Body> {
    let mut r = Response::new(Body::from(format!("{body}\n")));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let h = r.headers_mut();
    set_cors(h);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

pub fn send_text(status: u16, text: &str) -> Response<Body> {
    let mut r = Response::new(Body::from(text.to_string()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    set_cors(r.headers_mut());
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r
}

pub async fn handle(hub: Arc<Hub>, req: Request<Body>) -> Response<Body> {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    if method == Method::OPTIONS {
        let mut r = Response::new(Body::empty());
        *r.status_mut() = StatusCode::NO_CONTENT;
        let h = r.headers_mut();
        set_cors(h);
        h.insert("access-control-allow-methods", HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"));
        h.insert("access-control-allow-headers", HeaderValue::from_static("content-type, accept, range, if-none-match, x-studio-files-token"));
        h.insert("access-control-max-age", HeaderValue::from_static("86400"));
        return r;
    }
    if path == "/api/info" {
        if method != Method::GET && method != Method::HEAD {
            return send_json(405, &json!({ "error": "GET /api/info" }));
        }
        return send_json(200, &hub.info());
    }
    if path.starts_with("/api/") {
        return send_json(404, &json!({ "error": format!("no route {method} {path} (control and state are on Zenoh)") }));
    }
    if let Some(route) = hub.ext.http_route(&path) {
        return ext_http(&hub, req, &route.id, &route.prefix, &route.status).await;
    }
    if path == "/files" || path.starts_with("/files/") {
        return hub.files.serve(req).await;
    }
    if method != Method::GET && method != Method::HEAD {
        return send_text(405, "Method Not Allowed");
    }
    if let Some(rest) = path.strip_prefix("/n/") {
        return crate::ui::serve_node(&hub, req.headers(), method == Method::HEAD, rest).await;
    }
    crate::ui::serve_public(&hub, req.headers(), method == Method::HEAD, &path).await
}

// ───────────────────────── static files ─────────────────────────

/// Maps base/rel to a file (index.html for folders). Refuses traversal, hidden segments, `deny` and node_modules.
pub fn resolve_static(base: &Path, rel: &str, deny: &str) -> Option<(PathBuf, std::fs::Metadata)> {
    if rel.contains('\0') {
        return None;
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segs.pop();
            }
            s => segs.push(s),
        }
    }
    if segs.iter().any(|s| s.starts_with('.') || *s == "node_modules") {
        return None;
    }
    let clean = segs.join("/");
    if !deny.is_empty() && clean == deny {
        return None;
    }
    let mut file = base.to_path_buf();
    for s in &segs {
        file.push(s);
    }
    let mut md = std::fs::metadata(&file).ok()?;
    if md.is_dir() {
        file.push("index.html");
        md = std::fs::metadata(&file).ok()?;
    }
    (!md.is_dir()).then_some((file, md))
}

pub fn etag_of(md: &std::fs::Metadata) -> String {
    let mtime = md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
    format!("W/\"{:x}-{:x}\"", md.len(), mtime)
}

pub fn not_modified(req_headers: &HeaderMap, etag: &str) -> bool {
    req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|t| t.trim() == etag || t.trim() == "*"))
}

/// A single "bytes=a-b" range within len, or None (whole content). Err(()) when unsatisfiable.
pub fn parse_range(h: &HeaderMap, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(v) = h.get(header::RANGE).and_then(|v| v.to_str().ok()) else { return Ok(None) };
    let Some(spec) = v.strip_prefix("bytes=") else { return Ok(None) };
    if spec.contains(',') {
        return Ok(None);
    }
    let (a, b) = spec.split_once('-').ok_or(())?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        (len.saturating_sub(n), len.saturating_sub(1))
    } else {
        let s: u64 = a.parse().map_err(|_| ())?;
        let e: u64 = if b.is_empty() { len.saturating_sub(1) } else { b.parse::<u64>().map_err(|_| ())?.min(len.saturating_sub(1)) };
        (s, e)
    };
    if len == 0 || start > end || start >= len {
        return Err(());
    }
    Ok(Some((start, end)))
}

/// Applies a file range request to `r`: 416 when the range is invalid, else Content-Range and Content-Length.
/// Returns `(start, end, count)`, or None when the response is already a 416.
pub fn apply_range(req: &HeaderMap, r: &mut Response<Body>, len: u64) -> Option<(u64, u64, u64)> {
    let range = match parse_range(req, len) {
        Ok(range) => range,
        Err(()) => {
            *r.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            r.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{len}")).unwrap());
            return None;
        }
    };
    let (start, end) = range.unwrap_or((0, len.saturating_sub(1)));
    let n = if len == 0 { 0 } else { end - start + 1 };
    if let Some((s, e)) = range {
        *r.status_mut() = StatusCode::PARTIAL_CONTENT;
        r.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {s}-{e}/{len}")).unwrap());
    }
    r.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(n));
    Some((start, end, n))
}

/// Sends bytes (a page) with the hub's caching rules: revalidate, weak ETag.
pub fn serve_bytes(req: &HeaderMap, head: bool, name: &Path, etag: &str, body: Vec<u8>) -> Response<Body> {
    let mut r = Response::new(Body::empty());
    let h = r.headers_mut();
    set_cors(h);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime_of(name)).unwrap());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert(header::ETAG, HeaderValue::from_str(etag).unwrap());
    if not_modified(req, etag) {
        *r.status_mut() = StatusCode::NOT_MODIFIED;
        return r;
    }
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    if !head {
        *r.body_mut() = Body::from(body);
    }
    r
}

/// Streams a file with Range, If-None-Match and HEAD; `csp` for stored user content.
pub async fn serve_file(req: &HeaderMap, head: bool, file: &Path, md: &std::fs::Metadata, csp: Option<&'static str>) -> Response<Body> {
    let etag = etag_of(md);
    let len = md.len();
    let mut r = Response::new(Body::empty());
    let h = r.headers_mut();
    set_cors(h);
    h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&mime_of(file)).unwrap());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    if let Ok(t) = md.modified() {
        h.insert(header::LAST_MODIFIED, HeaderValue::from_str(&httpdate::fmt_http_date(t)).unwrap());
    }
    if let Some(c) = csp {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(c));
    }
    if not_modified(req, &etag) {
        *r.status_mut() = StatusCode::NOT_MODIFIED;
        return r;
    }
    let Some((start, _, n)) = apply_range(req, &mut r, len) else { return r };
    if head || n == 0 {
        return r;
    }
    let Ok(mut f) = tokio::fs::File::open(file).await else { return send_text(404, "Not Found") };
    if start > 0 && f.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return send_text(500, "seek failed");
    }
    *r.body_mut() = Body::from_stream(tokio_util::io::ReaderStream::new(f.take(n)));
    r
}

// ───────────────────────── extension HTTP mounts ─────────────────────────

fn problem(status: u16, detail: &str, instance: &str) -> Response<Body> {
    let title = StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("Error");
    let mut r = send_json(status, &json!({ "title": title, "status": status, "detail": detail, "instance": instance }));
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/problem+json; charset=utf-8"));
    r
}

/// Forwards a request under a declared prefix as a query on ext/<id>/@http (JSON; binary bodies as bodyBase64):
///
///   { method, path, query, headers: { content-type, accept }, body }
///
/// and the backend answers { status?, headers?, body?, bodyBase64?, redirect? }. An error reply becomes a problem
/// response with its code. The query goes whatever this agent's own status is: the backend may run on another
/// agent (remote, elsewhere, or a second copy while this one restarts), and the query reaches it there. `status`
/// only words the 503 when nobody answers.
async fn ext_http(hub: &Hub, req: Request<Body>, id: &str, prefix: &str, status: &str) -> Response<Body> {
    let instance = req.uri().path().to_string();
    let method = req.method().clone();
    let headers = req.headers().clone();
    let query: Map<String, Value> = req
        .uri()
        .query()
        .map(|q| url_pairs(q).into_iter().map(|(k, v)| (k, Value::String(v))).collect())
        .unwrap_or_default();
    let mut body = Value::Null;
    let mut body_b64 = String::new();
    if method != Method::GET && method != Method::HEAD {
        let raw = match axum::body::to_bytes(req.into_body(), 4 * 1024 * 1024).await {
            Ok(b) => b,
            Err(_) => return problem(413, "request body over 4 MB", &instance),
        };
        let mt = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if raw.is_empty() {
        } else if mt == "application/json" || mt.ends_with("+json") {
            match serde_json::from_slice(&raw) {
                Ok(v) => body = v,
                Err(_) => return problem(400, "request body is not valid JSON", &instance),
            }
        } else if mt.is_empty() || mt.starts_with("text/") || mt == "application/x-www-form-urlencoded" || mt.ends_with("+xml") || mt == "application/xml" {
            body = Value::String(String::from_utf8_lossy(&raw).into_owned());
        } else {
            body_b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
        }
    }
    let hv = |k: header::HeaderName| headers.get(k).and_then(|v| v.to_str().ok()).map(|s| Value::String(s.to_string())).unwrap_or(Value::Null);
    let sub = instance.strip_prefix(prefix).filter(|s| !s.is_empty()).unwrap_or("/").to_string();
    let mut fwd = json!({
        "method": method.as_str(), "path": sub, "query": query,
        "headers": { "content-type": hv(header::CONTENT_TYPE), "accept": hv(header::ACCEPT) },
        "body": body,
    });
    if !body_b64.is_empty() {
        fwd["bodyBase64"] = Value::String(body_b64);
    }
    let key = format!("ext/{id}/@http");
    const TIMEOUT: Duration = Duration::from_secs(15);
    let asked = std::time::Instant::now();
    let replies = match hub.session.get(&key).payload(fwd.to_string()).encoding(Encoding::APPLICATION_JSON).timeout(TIMEOUT).await {
        Ok(r) => r,
        Err(e) => return problem(502, &e.to_string(), &instance),
    };
    let Ok(reply) = replies.recv_async().await else {
        // No reply at all: at once when nobody serves the key, after the timeout when the backend did not answer
        // in time (the same 504 as the router's "Timeout" error reply below).
        if asked.elapsed() >= TIMEOUT {
            return problem(504, &format!("request {key:?} timed out"), &instance);
        }
        if status == "running" {
            return problem(503, &format!("extension {id:?} is not answering HTTP requests"), &instance);
        }
        return problem(503, &format!("extension {id:?} is {status} here, and no other agent answers"), &instance);
    };
    let out = match reply.result() {
        Ok(s) => payload::json(&s.payload().to_bytes(), s.encoding()),
        Err(e) => {
            let v = payload::json(&e.payload().to_bytes(), e.encoding());
            let msg = v.get("message").and_then(Value::as_str).map(String::from).unwrap_or_else(|| payload::text(&e.payload().to_bytes(), e.encoding()));
            if msg == "Timeout" {
                return problem(504, &format!("request {key:?} timed out"), &instance);
            }
            let code = v.get("code").and_then(Value::as_str).map_or(500, crate::services::http_status);
            return problem(code, &msg, &instance);
        }
    };
    let Some(out) = out.as_object() else { return problem(502, "the extension sent an invalid response", &instance) };
    let code = out.get("status").and_then(Value::as_f64).map(|n| n as u16);
    let mut r = Response::new(Body::empty());
    set_cors(r.headers_mut());
    if let Some(redirect) = out.get("redirect").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        *r.status_mut() = StatusCode::from_u16(code.unwrap_or(302)).unwrap_or(StatusCode::FOUND);
        r.headers_mut().insert(header::LOCATION, HeaderValue::from_str(redirect).unwrap_or(HeaderValue::from_static("/")));
        r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        return r;
    }
    *r.status_mut() = StatusCode::from_u16(code.unwrap_or(200)).unwrap_or(StatusCode::OK);
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(hs) = out.get("headers").and_then(Value::as_object) {
        for (k, v) in hs {
            if let (Some(v), Ok(name)) = (v.as_str(), header::HeaderName::from_bytes(k.as_bytes())) {
                if let Ok(val) = HeaderValue::from_str(v) {
                    r.headers_mut().insert(name, val);
                }
            }
        }
    }
    let (bytes, default_type): (Option<Vec<u8>>, &str) = match out.get("body") {
        None | Some(Value::Null) => match out.get("bodyBase64").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(b) => match base64::engine::general_purpose::STANDARD.decode(b) {
                Ok(raw) => (Some(raw), "application/octet-stream"),
                Err(_) => return problem(502, "the extension sent invalid base64", &instance),
            },
            None => (None, ""),
        },
        Some(Value::String(s)) => (Some(s.clone().into_bytes()), "text/plain; charset=utf-8"),
        Some(v) => (Some(v.to_string().into_bytes()), "application/json; charset=utf-8"),
    };
    if let Some(b) = bytes {
        if !r.headers().contains_key(header::CONTENT_TYPE) {
            r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(default_type));
        }
        // HEAD gets the length of the body GET would send, as serve_bytes does.
        r.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(b.len()));
        if method != Method::HEAD {
            *r.body_mut() = Body::from(b);
        }
    }
    r
}

/// Query string pairs, percent-decoded (the last value of a repeated name wins).
pub fn url_pairs(q: &str) -> Vec<(String, String)> {
    let dec = |s: &str| percent_encoding::percent_decode_str(&s.replace('+', " ")).decode_utf8_lossy().into_owned();
    q.split('&').filter(|p| !p.is_empty()).map(|p| p.split_once('=').map(|(k, v)| (dec(k), dec(v))).unwrap_or_else(|| (dec(p), String::new()))).collect()
}
