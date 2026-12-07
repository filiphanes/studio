//! UI delivery: what the shell and extension pages need on top of plain files.
//!
//!   - Every HTML page gets public/importmap.json (the shell, output pages, renderer pages), so @studio/*,
//!     vanjs-core and the vendored Zenoh client resolve the same everywhere. Pages with their own map are left alone.
//!   - The vendored packages in public/vendor/node_modules are served (node_modules is refused everywhere else).
//!   - Layout URLs (/worship, /td-desk …) are client-side routes: they get the shell.
use crate::http::{etag_of, resolve_static, send_text, serve_bytes, serve_file};
use crate::hub::Hub;
use axum::body::Body;
use axum::http::{HeaderMap, Response};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::LazyLock;

static LAYOUT_ROUTE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/([\w-]+)/?$").unwrap());
static HEAD_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<head[^>]*>").unwrap());

fn decode_path(p: &str) -> String {
    percent_encoding::percent_decode_str(p).decode_utf8_lossy().into_owned()
}

pub async fn serve_public(hub: &Hub, req: &HeaderMap, head: bool, path: &str) -> Response<Body> {
    let public = hub.cfg.root.join("public");
    let mut p = decode_path(path);
    if let Some(c) = LAYOUT_ROUTE_RE.captures(&p) {
        if !public.join(&c[1]).exists() {
            p = "/index.html".into();
        }
    }
    let vendored = p.starts_with("/vendor/node_modules/");
    serve(hub, req, head, &public, &p, "", vendored).await
}

/// /ext/<id>/<rest>: the extension's files except its backend source; manifest.json is the resolved one.
pub async fn serve_extension(hub: &Hub, req: &HeaderMap, head: bool, id_and_rest: &str) -> Response<Body> {
    let decoded = decode_path(id_and_rest);
    let (id, rest) = decoded.split_once('/').unwrap_or((decoded.as_str(), ""));
    if rest == "manifest.json" {
        let Some(body) = hub.ext.manifest_json(id) else { return send_text(404, &format!("unknown extension {id:?}")) };
        let etag = format!("W/\"{}\"", hex::encode(Sha256::digest(body.as_slice())));
        return serve_bytes(req, head, Path::new("manifest.json"), &etag, body.to_vec());
    }
    let Some((dir, deny)) = hub.ext.static_dir(id) else { return send_text(404, &format!("unknown extension {id:?}")) };
    serve(hub, req, head, &dir, rest, &deny, false).await
}

async fn serve(hub: &Hub, req: &HeaderMap, head: bool, base: &Path, rel: &str, deny: &str, allow_node_modules: bool) -> Response<Body> {
    let Some((file, md)) = resolve_static(base, rel, deny, allow_node_modules) else { return send_text(404, "Not Found") };
    if file.extension().is_some_and(|e| e.eq_ignore_ascii_case("html")) {
        if let Some((page, etag)) = with_import_map(hub, &file, &md) {
            return serve_bytes(req, head, &file, &etag, page);
        }
    }
    serve_file(req, head, &file, &md, None).await
}

/// The page with the import map at the start of <head>. The map file is read on every request: edit it and reload.
fn with_import_map(hub: &Hub, file: &Path, md: &std::fs::Metadata) -> Option<(Vec<u8>, String)> {
    let page = std::fs::read_to_string(file).ok()?;
    if page.contains(r#"type="importmap""#) {
        return None;
    }
    let map_file = hub.cfg.root.join("public").join("importmap.json");
    let import_map = std::fs::read_to_string(&map_file).ok()?;
    let mmd = std::fs::metadata(&map_file).ok()?;
    let tag = format!("\n    <script type=\"importmap\">{}</script>", import_map.trim());
    let out = match HEAD_TAG_RE.find(&page) {
        Some(m) => format!("{}{}{}", &page[..m.end()], tag, &page[m.end()..]),
        None => format!("{tag}{page}"),
    };
    let etag = format!("{}-{}", etag_of(md).trim_end_matches('"'), etag_of(&mmd).trim_start_matches("W/\""));
    Some((out.into_bytes(), etag))
}
