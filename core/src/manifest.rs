//! manifest.json, read and checked. Everything here is pure: no KV, no processes, no HTTP.
//!
//!   panels  [{ id, module, icon, role }]   optional: panels/<id>.js files are panels without an entry
//!   outputs [{ id, title, url, i18n }]
//!   properties { "<kv key pattern>": { …JSON Schema… } }                       the extension's KV keys
//!   commands   { "<id>": { input?, output?, keys?, scope?, safe?, idempotent? } } what an operator can run
//!   events     { "<name>": { data?, key? } }                                    what it announces / streams
//!   contributes { "<ext>.<point>": { "<id>": { … } } }                         what it offers another extension
//!   backend, http, config, i18n, enabled (absent = on), files { managed, library }
//!   hub  "1.2"   the versions of the hub it runs on, as Cargo writes them
//!
//! The resolved manifest (`resolved`, what the catalog carries) adds what the folder holds: `panels` (the panels/
//! scan), `locales` (the locales/*.json languages) and `layouts` (the layouts/*.json ids: the extension's factory
//! layouts, which the shell puts in `layout/<id>`).
//!
//! Keys and patterns are key expressions ("lyrics/index", "media/*/live"). Persistence is not opt-in: every KV
//! key under the extension's own id prefix is saved unless its property schema says `"persist": false`.
use crate::keyexpr::{covers, is_key_chunk, is_valid_key, overlap, specificity};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// The top-level namespaces the core owns: an extension id is its own top-level namespace (<id>/… keys, its
/// domain's storage, files/<id>, event/<id>/…, config/<id>/…, data/state/<id>.cbor), so it may not be a core domain
/// or a reserved namespace (docs/MESH.md "Rule 2") or one of these: `agent` names the launch lists
/// (`config/agent/<name>`), `core` the core's state file.
const RESERVED: [&str; 28] = [
    "agent", "bus", "catalog", "channel", "clock", "command", "config", "core", "event", "ext", "files", "held", "hub", "keymap", "kv", "layout", "lead", "node",
    "palette", "panel", "playback", "presence", "run", "set", "shared", "studio", "svc", "timer",
];

static ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9][a-z0-9_-]{0,63}$").unwrap());
static HTTP_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[\w./-]+$").unwrap());
static LOCALE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z]{2,3}([_-][a-z0-9]{2,8})*$").unwrap());
static DECL_NAME_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$").unwrap());
static PANEL_ICON_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)^export\s+const\s+icon\s*=\s*['"]([A-Za-z0-9_-]+)['"]"#).unwrap());
static PANEL_ROLE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)^export\s+const\s+role\s*=\s*['"]([a-z]+)['"]"#).unwrap());
const PANEL_ROLES: [&str; 7] = ["operate", "browse", "inspect", "monitor", "sequence", "configure", "system"];
const COMMAND_MEMBERS: [&str; 8] = ["input", "output", "keys", "scope", "safe", "idempotent", "titleKey", "descriptionKey"];

pub fn is_valid_id(id: &str) -> bool {
    ID_RE.is_match(id)
}

/// A name the core keeps for itself, which no extension may take.
pub fn is_reserved(id: &str) -> bool {
    RESERVED.contains(&id.to_ascii_lowercase().as_str())
}

#[derive(Clone, Debug, Default)]
pub struct Manifest {
    pub doc: Map<String, Value>,
    pub http_paths: Vec<String>,
    pub ui_set: HashSet<String>,
    pub backend_entry: String,
    pub managed: Option<Vec<String>>,
    /// `files.library`: the folders every agent that runs the extension keeps a copy of; one with a `!` is left out.
    pub library: Vec<String>,
    /// Why it does not run on this hub ("hub"): it stays off, whatever the show's settings say.
    pub unfit: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Read {
    pub id: String,
    pub dir_name: String,
    pub dir_path: PathBuf,
    pub manifest: Manifest,
}

fn get<'a>(doc: &'a Map<String, Value>, k: &str) -> &'a Value {
    doc.get(k).unwrap_or(&Value::Null)
}

fn str_of<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// `version` is the hub's.
pub fn read_manifest(dir_path: &Path, dir_name: &str, version: &str) -> anyhow::Result<Read> {
    // The folder name is the extension's identity (its default id, the watcher's key, its files/<id> namespace):
    // it becomes a key chunk (ext/<id>, config/ext/<id>), so a name that cannot be one is rejected here.
    if !is_key_chunk(dir_name) || dir_name.contains('.') {
        anyhow::bail!("folder name {dir_name:?} is not one key chunk (letters, digits, - and _; no dots, spaces or wildcards)");
    }
    let raw = std::fs::read(dir_path.join("manifest.json"))?;
    let doc: Map<String, Value> = serde_json::from_slice(&raw).map_err(|e| anyhow::anyhow!("manifest.json: {e}"))?;
    let id = match get(&doc, "id").as_str() {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => dir_name.to_string(),
    };
    if !is_valid_id(&id) {
        anyhow::bail!("invalid extension id {id:?} (use letters, digits, - and _)");
    }
    if is_reserved(&id) {
        anyhow::bail!("extension id {id:?} is reserved for the core (it is a top-level key namespace)");
    }
    let mut m = Manifest { doc, ..Default::default() };
    m.http_paths = m.parse_http_prefixes();
    m.ui_set = m.compute_ui_files(dir_path);
    m.backend_entry = backend_entry(get(&m.doc, "backend"));
    let folders = |k: &str| get(&m.doc, "files").get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>());
    (m.managed, m.library) = (folders("managed"), folders("library").unwrap_or_default());
    m.unfit = m.unfit_for(version);
    Ok(Read { id, dir_name: dir_name.to_string(), dir_path: dir_path.to_path_buf(), manifest: m })
}

/// The backend's source file relative to the extension folder ("" for none): static serving refuses it.
fn backend_entry(v: &Value) -> String {
    match v.as_str() {
        Some(s) if !s.is_empty() => {
            let p = Path::new(s).components().filter(|c| !matches!(c, std::path::Component::CurDir)).collect::<PathBuf>();
            p.to_string_lossy().replace('\\', "/")
        }
        _ => String::new(),
    }
}

impl Manifest {
    pub fn field(&self, k: &str) -> &Value {
        get(&self.doc, k)
    }

    pub fn has_backend(&self) -> bool {
        match self.field("backend") {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.is_empty(),
            _ => true,
        }
    }

    /// The versions of the hub it runs on: `"1.2"` is 1.2 and later before 2, `"=1.2.0"` that one only.
    fn hub_versions(&self) -> Option<Result<semver::VersionReq, String>> {
        match self.field("hub") {
            Value::Null => None,
            Value::String(s) => Some(semver::VersionReq::parse(s).map_err(|e| e.to_string())),
            _ => Some(Err("not a string".into())),
        }
    }

    fn unfit_for(&self, version: &str) -> Option<String> {
        let wanted = self.hub_versions()?.ok()?;
        let hub = semver::Version::parse(version).ok()?;
        // A pre-release counts as the version it leads to.
        let release = semver::Version::new(hub.major, hub.minor, hub.patch);
        (!wanted.matches(&hub) && !wanted.matches(&release)).then(|| format!("needs Studio Hub {wanted}, and this one is {version}"))
    }

    /// The default enable state: an absent "enabled" means true; a non-boolean is ignored as true.
    pub fn enabled_default(&self) -> bool {
        self.field("enabled").as_bool().unwrap_or(true)
    }

    pub fn name(&self, id: &str) -> String {
        self.field("name").as_str().filter(|s| !s.is_empty()).unwrap_or(id).to_string()
    }

    pub fn version(&self) -> String {
        self.field("version").as_str().filter(|s| !s.is_empty()).unwrap_or("0.0.0").to_string()
    }

    /// The panels an extension offers: every panels/<id>.js file, plus manifest entries that add or override.
    pub fn panels(&self, dir_path: &Path) -> Vec<Value> {
        let mut ids: Vec<String> = Vec::new();
        let mut by_id: HashMap<String, Map<String, Value>> = HashMap::new();
        let mut add = |p: Map<String, Value>| {
            let id = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(cur) = by_id.get_mut(&id) {
                cur.extend(p);
            } else {
                ids.push(id.clone());
                by_id.insert(id, p);
            }
        };
        for p in discover_panels(dir_path) {
            add(p);
        }
        if let Some(list) = self.field("panels").as_array() {
            for p in list.iter().filter_map(Value::as_object) {
                if is_valid_id(p.get("id").and_then(Value::as_str).unwrap_or("")) {
                    add(p.clone());
                }
            }
        }
        ids.into_iter().filter_map(|id| by_id.remove(&id)).filter(|p| !p.get("module").and_then(Value::as_str).unwrap_or("").is_empty()).map(Value::Object).collect()
    }

    /// Which of the extension's own keys are not saved. Core-persisted keys (config/<id>/…, channel/<id>/…) cannot opt out.
    pub fn ephemeral(&self, id: &str) -> Ephemeral {
        Ephemeral::of(&self.doc, id)
    }

    fn parse_http_prefixes(&self) -> Vec<String> {
        self.field("http")
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|p| HTTP_PREFIX_RE.is_match(p) && !p.starts_with("/api/") && !p.starts_with("/n/") && !p.starts_with("/files/"))
                    .map(|p| p.trim_end_matches('/').to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Files whose change only needs a panel remount (no backend restart); panels/ is UI too.
    fn compute_ui_files(&self, dir_path: &Path) -> HashSet<String> {
        let norm = |f: &str| f.trim_start_matches("./").to_string();
        let mut ui: HashSet<String> = self.panels(dir_path).iter().map(|p| norm(str_of(p, "module"))).collect();
        if let Some(points) = self.field("contributes").as_object() {
            for entries in points.values().filter_map(Value::as_object) {
                for e in entries.values() {
                    let m = str_of(e, "module");
                    if !m.is_empty() {
                        ui.insert(norm(m));
                    }
                }
            }
        }
        ui
    }

    /// Checks properties, commands, events, contributes and "enabled" without rejecting the extension.
    pub fn declaration_issues(&self, id: &str) -> Vec<String> {
        let mut issues = Vec::new();
        if let Some(v) = self.doc.get("enabled") {
            if !v.is_boolean() {
                issues.push(r#""enabled" ignored: it must be true or false"#.to_string());
            }
        }
        if let Some(Err(e)) = self.hub_versions() {
            issues.push(format!(r#""hub" ignored: it must be versions like "1.2" or ">=1.2, <3" ({e})"#));
        }
        let mut objects = |field: &str| -> Map<String, Value> {
            match self.field(field) {
                Value::Null => Map::new(),
                Value::Object(m) => m.clone(),
                _ => {
                    issues.push(format!("{field:?} ignored: it must be an object"));
                    Map::new()
                }
            }
        };
        let props = objects("properties");
        let commands = objects("commands");
        let events = objects("events");
        let contributes = objects("contributes");
        let schema_ok = |issues: &mut Vec<String>, wh: &str, v: &Value| -> bool {
            if !v.is_object() {
                issues.push(format!("{wh} ignored: the schema must be an object"));
                return false;
            }
            if !local_refs(v) {
                issues.push(format!(r##"{wh} ignored: only local $ref values ("#/$defs/…") are supported"##));
                return false;
            }
            true
        };
        let own = [format!("{id}/"), format!("config/{id}/"), format!("channel/{id}/"), format!("playback/{id}/")];
        for (pattern, schema) in &props {
            let wh = format!("property {pattern:?}");
            if !is_valid_key(pattern, true) || !own.iter().any(|p| pattern.starts_with(p.as_str())) {
                issues.push(format!(r#"{wh} ignored: a property must start with "{id}/", "config/{id}/", "channel/{id}/" or "playback/{id}/""#));
                continue;
            }
            if let Some(persist) = schema.get("persist") {
                match persist.as_bool() {
                    None => issues.push(format!("{wh}: persist must be true or false")),
                    Some(false) if !pattern.starts_with(&format!("{id}/")) => issues.push(format!(r#"{wh}: only the extension's own keys ("{id}/…") can opt out of persistence"#)),
                    _ => {}
                }
            }
            if let Some(hold) = schema.get("hold") {
                if !hold.is_boolean() && !hold.is_object() {
                    issues.push(format!("{wh}: hold must be true, false or an object"));
                } else if hold != &Value::Bool(false) && (schema.get("readOnly") == Some(&Value::Bool(true)) || !pattern.starts_with(&format!("{id}/"))) {
                    issues.push(format!(r#"{wh}: only a parameter ("{id}/…") can be held"#));
                }
            }
            schema_ok(&mut issues, &wh, schema);
        }
        for (name, def) in &commands {
            let wh = format!("command {name:?}");
            let Some(obj) = def.as_object().filter(|_| DECL_NAME_RE.is_match(name)) else {
                issues.push(format!("{wh} ignored: the id must match {} and the declaration be an object", DECL_NAME_RE.as_str()));
                continue;
            };
            for (k, v) in obj {
                if !COMMAND_MEMBERS.contains(&k.as_str()) {
                    issues.push(format!("{wh}: unknown member {k:?}"));
                } else if k == "input" || k == "output" {
                    schema_ok(&mut issues, &format!("{wh} {k}"), v);
                } else if k == "scope" && v != "global" && v != "panel" {
                    issues.push(format!(r#"{wh}: scope must be "global" or "panel""#));
                }
            }
        }
        for (name, def) in &events {
            let wh = format!("event {name:?}");
            let Some(obj) = def.as_object().filter(|_| DECL_NAME_RE.is_match(name)) else {
                issues.push(format!("{wh} ignored: the name must match {} and the declaration be an object", DECL_NAME_RE.as_str()));
                continue;
            };
            if let Some(key) = obj.get("key") {
                let k = key.as_str().unwrap_or("");
                if !is_valid_key(k, true) || !k.starts_with(&format!("{id}/")) {
                    issues.push(format!(r#"{wh} ignored: a stream's key must be this extension's ("{id}/…")"#));
                    continue;
                }
            }
            if let Some(data) = obj.get("data") {
                schema_ok(&mut issues, &format!("{wh} data"), data);
            }
        }
        for (point, raw) in &contributes {
            let wh = format!("contribution point {point:?}");
            let valid = point.split_once('.').is_some_and(|(owner, name)| is_valid_id(owner) && DECL_NAME_RE.is_match(name));
            let Some(entries) = raw.as_object().filter(|_| valid) else {
                issues.push(format!(r#"{wh} ignored: it must be "<extension>.<name>" and hold an object of entries"#));
                continue;
            };
            for (eid, entry) in entries {
                if !DECL_NAME_RE.is_match(eid) || !entry.is_object() {
                    issues.push(format!("{wh}: entry {eid:?} ignored: the id must match {} and the entry be an object", DECL_NAME_RE.as_str()));
                }
            }
        }
        issues.sort();
        issues
    }
}

/// Every "$ref" in a schema points inside the same schema document.
fn local_refs(v: &Value) -> bool {
    match v {
        Value::Object(m) => {
            if let Some(Value::String(r)) = m.get("$ref") {
                if !r.starts_with("#/") {
                    return false;
                }
            }
            m.values().all(local_refs)
        }
        Value::Array(a) => a.iter().all(local_refs),
        _ => true,
    }
}

/// Every panels/<id>.js file is a panel with that id; its icon and role are read statically from the source.
fn discover_panels(dir_path: &Path) -> Vec<Map<String, Value>> {
    let Ok(entries) = std::fs::read_dir(dir_path.join("panels")) else { return Vec::new() };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()).filter(|e| e.file_type().map(|t| !t.is_dir()).unwrap_or(false)).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        let Some(id) = name.strip_suffix(".js") else { continue };
        if !is_valid_id(id) {
            continue;
        }
        let mut p = Map::new();
        p.insert("id".into(), json!(id));
        p.insert("module".into(), json!(format!("panels/{name}")));
        if let Ok(src) = std::fs::read(dir_path.join("panels").join(&name)) {
            let head = String::from_utf8_lossy(&src[..src.len().min(16 << 10)]).into_owned();
            if let Some(c) = PANEL_ICON_RE.captures(&head) {
                p.insert("icon".into(), json!(&c[1]));
            }
            if let Some(c) = PANEL_ROLE_RE.captures(&head) {
                if PANEL_ROLES.contains(&&c[1]) {
                    p.insert("role".into(), json!(&c[1]));
                }
            }
        }
        out.push(p);
    }
    out
}

/// Which of an extension's own keys are not saved: those covered by a property whose schema says `"persist": false` (a pattern
/// covers the matching keys and everything under them), unless a more specific property without it covers them too:
/// `"audio/**"` says nothing about `"audio/*/vca/*/name"`. The same property gives a key its schema (public/schema-registry.js).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ephemeral {
    patterns: Vec<String>,
    /// The other properties that may lie within one of `patterns`.
    saved: Vec<String>,
}

impl Ephemeral {
    pub fn of(doc: &Map<String, Value>, id: &str) -> Self {
        let prefix = format!("{id}/");
        let properties = get(doc, "properties");
        let own = properties.as_object().into_iter().flatten().filter(|(pattern, _)| pattern.starts_with(&prefix) && is_valid_key(pattern, true));
        let (off, on): (Vec<_>, Vec<_>) = own.partition(|(_, p)| p.get("persist") == Some(&Value::Bool(false)));
        let names = |list: Vec<(&String, &Value)>| list.into_iter().map(|(pattern, _)| pattern.clone()).collect::<Vec<_>>();
        let (patterns, mut saved) = (names(off), names(on));
        saved.retain(|s| patterns.iter().any(|p| specificity(s) > specificity(p) && overlap(s, p)));
        Self { patterns, saved }
    }

    pub fn covers(&self, key: &str) -> bool {
        let of = self.patterns.iter().filter(|p| covers(p, key)).map(|p| specificity(p)).max();
        of.is_some_and(|of| !self.saved.iter().any(|s| specificity(s) > of && covers(s, key)))
    }
}

/// Top-level folders that are no part of what a station loads: left out of the fingerprint.
pub const NOT_UI: [&str; 5] = ["engine", "bin", "test", "third_party", "target"];

/// An extension folder's fingerprint, the `hash` of its catalog entry: SHA-256 over `<path>\0<size>\0<mtime ms>\n` of
/// every file, sorted by path, leaving out hidden entries, node_modules and the top-level NOT_UI folders; its first
/// 16 hex digits.
pub fn fingerprint(dir: &Path) -> String {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir.join(rel)) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" || (rel.is_empty() && NOT_UI.contains(&name.as_str())) {
                continue;
            }
            let p = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                walk(dir, &p, out);
            } else if ft.is_file() {
                let Ok(md) = e.metadata() else { continue };
                let mtime = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis());
                out.push(format!("{p}\0{}\0{mtime}\n", md.len()));
            }
        }
    }
    let mut lines = Vec::new();
    walk(dir, "", &mut lines);
    lines.sort();
    let mut h = <sha2::Sha256 as sha2::Digest>::new();
    for l in &lines {
        sha2::Digest::update(&mut h, l.as_bytes());
    }
    hex::encode(sha2::Digest::finalize(h))[..16].to_string()
}

/// The manifest as stations read it: the file as written, plus `panels` and `locales` resolved from the folder.
pub fn resolved(dir: &Path, man: &Manifest) -> Option<Map<String, Value>> {
    let raw = std::fs::read(dir.join("manifest.json")).ok()?;
    let mut doc: Map<String, Value> = serde_json::from_slice(&raw).ok()?;
    doc.insert("panels".into(), Value::Array(man.panels(dir)));
    doc.insert("locales".into(), json!(locale_langs(dir)));
    doc.insert("layouts".into(), json!(layout_ids(dir)));
    Some(doc)
}

/// The names of `<sub>/*.json` files that `valid` accepts, without the extension, sorted.
fn json_names(dir_path: &Path, sub: &str, valid: impl Fn(&str) -> bool) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir_path.join(sub)) else { return Vec::new() };
    let set: BTreeSet<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| !t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().to_string_lossy().strip_suffix(".json").map(String::from))
        .filter(|n| valid(n))
        .collect();
    set.into_iter().collect()
}

/// An extension's catalogs are its locales/*.json files, the file name being the language.
pub fn locale_langs(dir_path: &Path) -> Vec<String> {
    json_names(dir_path, "locales", |l| LOCALE_RE.is_match(l))
}

/// An extension's factory layouts are its layouts/*.json files, the file name being the layout id.
pub fn layout_ids(dir_path: &Path) -> Vec<String> {
    json_names(dir_path, "layouts", is_valid_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(v: Value) -> Manifest {
        Manifest { doc: v.as_object().unwrap().clone(), ..Default::default() }
    }

    #[test]
    fn an_extension_fits_the_versions_of_the_hub_that_it_names() {
        let unfit = |hub: Value, version: &str| manifest(json!({ "hub": hub })).unfit_for(version);
        for (hub, version) in [("1.2", "1.2.0"), ("1.2", "1.9.3"), (">=1.2, <3", "2.4.0"), ("=1.2.0", "1.2.0"), ("1.2", "1.2.0-rc.1"), ("=1.2.0-rc.1", "1.2.0-rc.1")] {
            assert_eq!(unfit(json!(hub), version), None, "{hub} on {version}");
        }
        for (hub, version) in [("1.2", "1.1.9"), ("1.2", "2.0.0"), ("=1.2.0", "1.2.1")] {
            assert!(unfit(json!(hub), version).is_some(), "{hub} on {version}");
        }
        assert_eq!(unfit(json!("1.2"), "1.0.0").unwrap(), "needs Studio Hub ^1.2, and this one is 1.0.0");
        // What cannot be read is reported and keeps nothing from running; so does a hub without a version of that form.
        for hub in [json!("new"), json!(2)] {
            assert_eq!(unfit(hub.clone(), "1.0.0"), None);
            assert!(manifest(json!({ "hub": hub })).declaration_issues("x")[0].starts_with(r#""hub" ignored"#));
        }
        assert_eq!(unfit(json!("1.2"), "dev"), None);
        assert_eq!(manifest(json!({})).unfit_for("1.0.0"), None);
    }

    #[test]
    fn ephemeral() {
        let m = manifest(json!({ "properties": {
            "media/*/live": { "persist": false }, "media/*/file": {}, "config/media/x": { "persist": false }, "other/x": { "persist": false }
        }}));
        let unsaved = m.ephemeral("media");
        assert_eq!(unsaved, Ephemeral { patterns: vec!["media/*/live".to_string()], saved: vec![] });
        assert!(unsaved.covers("media/main/live") && unsaved.covers("media/main/live/title"));
        assert!(!unsaved.covers("media/main/file") && !unsaved.covers("media/x"));
    }

    #[test]
    fn a_more_specific_property_is_saved_within_one_that_is_not() {
        let m = manifest(json!({ "properties": {
            "audio/**": { "persist": false }, "audio/*/balance": {}, "audio/*/vca/*/name": {}, "audio/*/vca/*/strips": { "type": "array" },
            "audio/*/*/*/fader": { "persist": false }, "audio/*/about": { "persist": false }
        }}));
        let unsaved = m.ephemeral("audio");
        for key in ["audio/foh/balance", "audio/foh/vca/3/name", "audio/foh/vca/3/strips"] {
            assert!(!unsaved.covers(key), "{key}");
        }
        for key in ["audio/foh/ch/1/name", "audio/foh/ch/1/fader", "audio/foh/vca/3/fader", "audio/foh/vca/3", "audio/foh/about"] {
            assert!(unsaved.covers(key), "{key}");
        }
    }

    #[test]
    fn issues() {
        let m = manifest(json!({
            "enabled": "yes",
            "properties": { "lyrics/index": { "type": "integer" }, "lyrics.bad": {}, "config/lyrics/x": { "persist": false }, "playback/lyrics/*/level": {}, "playback/other/*/level": {} },
            "commands": { "next": { "input": { "$ref": "http://x" } }, "bad.id": {} },
            "events": { "lists": { "key": "lyrics/lists" }, "meter": { "key": "other/meter" } },
            "contributes": { "rundown.cue": { "song": {} }, "nodot": {} }
        }));
        let issues = m.declaration_issues("lyrics");
        let text = issues.join("\n");
        assert!(text.contains(r#""enabled" ignored"#));
        assert!(text.contains(r#"property "lyrics.bad" ignored"#));
        assert!(text.contains(r#"property "config/lyrics/x": only the extension's own keys"#));
        assert!(text.contains(r#"property "playback/other/*/level" ignored"#));
        assert!(!text.contains(r#"property "playback/lyrics"#));
        assert!(text.contains(r#"command "next" input ignored"#));
        assert!(text.contains(r#"command "bad.id" ignored"#));
        assert!(text.contains(r#"event "meter" ignored"#));
        assert!(!text.contains(r#"event "lists""#));
        assert!(text.contains(r#"contribution point "nodot" ignored"#));
        assert!(!text.contains("rundown.cue"));
    }

    #[test]
    fn layouts_are_the_json_files_of_layouts() {
        let dir = std::env::temp_dir().join(format!("studio-layouts-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("layouts/nested.json")).unwrap();
        for f in ["stage.json", "a-b_c.json", "bad.id.json", "notes.txt", ".hidden.json"] {
            std::fs::write(dir.join("layouts").join(f), "{}").unwrap();
        }
        assert_eq!(layout_ids(&dir), vec!["a-b_c".to_string(), "stage".to_string()]);
        assert!(layout_ids(&dir.join("none")).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn backend_and_http() {
        let mut m = manifest(json!({ "backend": "./backend.js", "http": ["/ograf/v1/", "/api/x", "bad prefix"] }));
        m.http_paths = m.parse_http_prefixes();
        assert!(m.has_backend());
        assert_eq!(backend_entry(m.field("backend")), "backend.js");
        assert_eq!(m.http_paths, vec!["/ograf/v1".to_string()]);
        assert!(!manifest(json!({ "backend": false })).has_backend());
        assert!(!manifest(json!({})).has_backend());
    }
}
