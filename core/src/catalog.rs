//! The catalog (docs/MESH.md "Catalog, cache and admission"): the core domain `catalog/<id>`, one record per node
//! stations may load, each with its resolved manifest and the `hash` of its UI. It replaces the folder-based
//! `/ext/<id>/manifest.json`.
//!
//!   { id, hash, version, admitted: true, manifest, agent }   an extension this agent installed (its folder)
//!   { id, hash, version, admitted: true, manifest, info }    a node discovered on the mesh and admitted
//!   { id, admitted: false, info }                            a node discovered and not admitted yet (pending)
//!
//! An installed extension is admitted by being installed: this agent writes its record from the folder at every
//! scan and whenever its fingerprint changes (a development edit). Any other node announces itself with the
//! liveliness token `node/<id>/<instance>` and answers `<id>/@info` and `<id>/@manifest` (sdk/node/describe.js): it
//! is listed as pending until an operator admits it (`hub/ext/admit`), and an admitted node's new hash is fetched
//! and recorded. A panel runs in the shell's origin with the full bus, so nothing of a pending node reaches a
//! station: the gateway (`/n/<id>/…`, ui.rs) serves an admitted node's UI files only, from the agent's cache
//! (`data/catalog/<id>/<hash>/`), fetching each on first use with `get <id>/@ui/<path>`. An admitted node also gets
//! a storage for its domain and its state is saved, like an installed extension's, where placement allows it
//! (`config/domain/<id>`, see `hosts_here`).
//!
//! Every agent serves `<id>/@ui/**` for the extensions it installed, so another agent's gateway can load an
//! extension that no node describes (a panel-only one, a disabled one) from wherever it is installed.
use crate::config::Config;
use crate::kv::Kv;
use crate::manifest::{Manifest, ephemeral_of, is_valid_id};
use crate::persist::Persist;
use crate::router::Domains;
use crate::{info, warn};
use anyhow::{Result, anyhow, bail};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zenoh::sample::SampleKind;

const QUERY_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Catalog {
    cfg: Arc<Config>,
    kv: Kv,
    domains: Domains,
    pers: Persist,
    /// The extensions this agent installed, with the hash last written.
    local: Mutex<HashMap<String, String>>,
    /// Admitted nodes whose domain this agent stores already.
    hosted: Mutex<HashSet<String>>,
    /// Every admitted node this agent has seen, placed here or not: each has a file namespace (files.rs).
    admitted: Mutex<HashSet<String>>,
    /// `<id>/@ui/**` of each installed extension.
    ui: Mutex<HashMap<String, Box<dyn std::any::Any + Send>>>,
    _subs: Mutex<Vec<Box<dyn std::any::Any + Send>>>,
}

/// The first reply of a get, as bytes; an error reply's text is the error.
pub async fn query(session: &zenoh::Session, key: &str) -> Result<Vec<u8>> {
    let replies = session.get(key).timeout(QUERY_TIMEOUT).await.map_err(|e| anyhow!("{e}"))?;
    match replies.recv_async().await {
        Ok(reply) => match reply.result() {
            Ok(s) => Ok(s.payload().to_bytes().to_vec()),
            Err(e) => bail!("{key}: {}", String::from_utf8_lossy(&e.payload().to_bytes())),
        },
        Err(_) => bail!("{key}: no reply"),
    }
}

async fn query_json(session: &zenoh::Session, key: &str) -> Result<Value> {
    let bytes = query(session, key).await?;
    serde_json::from_slice(&bytes).map_err(|e| anyhow!("{key}: {e}"))
}

/// A relative UI path that stays inside a folder: no empty, `..` or hidden segment, no node_modules.
pub fn safe_rel(rel: &str) -> Option<String> {
    let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() || parts.iter().any(|s| *s == ".." || s.starts_with('.') || *s == "node_modules" || s.contains('\\')) {
        return None;
    }
    Some(parts.join("/"))
}

impl Catalog {
    pub fn new(cfg: Arc<Config>, kv: Kv, domains: Domains, pers: Persist) -> Arc<Self> {
        Arc::new(Catalog { cfg, kv, domains, pers, local: Mutex::default(), hosted: Mutex::default(), admitted: Mutex::default(), ui: Mutex::default(), _subs: Mutex::default() })
    }

    fn key(id: &str) -> String {
        format!("catalog/{id}")
    }

    pub fn is_local(&self, id: &str) -> bool {
        self.local.lock().unwrap().contains_key(id)
    }

    /// Writes an installed extension's record when its folder's fingerprint changed (or on the first call), and
    /// serves its UI files to other agents.
    pub async fn publish_local(&self, id: &str, dir: &Path, man: &Manifest) {
        self.serve_ui(id, dir, &man.backend_entry).await;
        let (dir, man2) = (dir.to_path_buf(), man.clone());
        let Ok((hash, resolved)) = tokio::task::spawn_blocking(move || (crate::manifest::fingerprint(&dir), crate::manifest::resolved(&dir, &man2))).await else { return };
        let Some(resolved) = resolved else { return };
        if self.local.lock().unwrap().get(id) == Some(&hash) {
            return;
        }
        let rec = json!({ "id": id, "hash": hash, "version": man.version(), "admitted": true, "agent": self.cfg.name, "manifest": resolved });
        match self.kv.put(&Self::key(id), &rec).await {
            Ok(_) => {
                self.local.lock().unwrap().insert(id.to_string(), hash);
            }
            Err(e) => warn!("could not write catalog/{id}: {e}"),
        }
    }

    /// An installed extension is gone from the folder: its record goes, unless another agent wrote it since.
    pub async fn remove_local(&self, id: &str) {
        self.ui.lock().unwrap().remove(id);
        if self.local.lock().unwrap().remove(id).is_none() {
            return;
        }
        if self.kv.get(&Self::key(id)).await.is_some_and(|v| v.get("agent").and_then(Value::as_str) == Some(self.cfg.name.as_str())) {
            let _ = self.kv.delete(&Self::key(id)).await;
        }
    }

    /// After the first scan: removes the records this agent wrote for extensions it no longer has (restored from
    /// data/state), and gives every admitted node a storage and its saved state back.
    pub async fn start(self: &Arc<Self>) -> Result<()> {
        for e in self.kv.entries("catalog/*").await {
            let id = e.key.trim_start_matches("catalog/").to_string();
            let Ok(rec) = serde_json::from_slice::<Value>(&e.value) else { continue };
            let agent = rec.get("agent").and_then(Value::as_str);
            if agent == Some(self.cfg.name.as_str()) && !self.is_local(&id) {
                info!("catalog: {id} is no longer installed here, removed");
                let _ = self.kv.delete(&e.key).await;
            } else if agent.is_none() && rec.get("admitted") == Some(&Value::Bool(true)) {
                self.host(&id, &rec).await;
            }
        }
        let me = Arc::downgrade(self);
        let sub = self
            .kv
            .session
            .liveliness()
            .declare_subscriber("node/*/*")
            .history(true)
            .callback(move |s| {
                if s.kind() != SampleKind::Put {
                    return;
                }
                let Some(id) = s.key_expr().as_str().split('/').nth(1).map(String::from) else { return };
                if let Some(c) = me.upgrade() {
                    tokio::spawn(async move { c.on_node(&id).await });
                }
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        self._subs.lock().unwrap().push(Box::new(sub));
        // A node admitted on another agent: this agent stores its domain too (placement allowing).
        let me = Arc::downgrade(self);
        let sub = self
            .kv
            .watch("catalog/*", move |c| {
                if c.deleted {
                    // Forgotten: its file namespace goes (its files stay on disk).
                    if let Some(cat) = me.upgrade() {
                        cat.admitted.lock().unwrap().remove(c.key.trim_start_matches("catalog/"));
                    }
                    return;
                }
                let Ok(rec) = serde_json::from_slice::<Value>(&c.value) else { return };
                if rec.get("agent").is_some() || rec.get("admitted") != Some(&Value::Bool(true)) {
                    return;
                }
                let id = c.key.trim_start_matches("catalog/").to_string();
                if !is_valid_id(&id) {
                    return;
                }
                if let Some(cat) = me.upgrade() {
                    tokio::spawn(async move { cat.host(&id, &rec).await });
                }
            })
            .await?;
        self._subs.lock().unwrap().push(Box::new(sub));
        Ok(())
    }

    /// A node appeared: listed as pending, or, admitted, its record follows its hash.
    async fn on_node(&self, id: &str) {
        if !is_valid_id(id) || self.is_local(id) {
            return;
        }
        let info = match query_json(&self.kv.session, &format!("{id}/@info")).await {
            Ok(v) => v,
            Err(e) => return warn!("node {id}: no @info ({e})"),
        };
        let rec = self.kv.get(&Self::key(id)).await;
        if rec.as_ref().and_then(|r| r.get("agent")).is_some() {
            return; // installed on another agent, which writes its record
        }
        let admitted = rec.as_ref().and_then(|r| r.get("admitted")) == Some(&Value::Bool(true));
        if !admitted {
            let pending = json!({ "id": id, "admitted": false, "info": info });
            if rec.as_ref() != Some(&pending) {
                info!("node {id} discovered: pending until an operator admits it");
                let _ = self.kv.put(&Self::key(id), &pending).await;
            }
            return;
        }
        if rec.as_ref().and_then(|r| r.get("hash")) != info.get("hash") {
            match self.record(id, info).await {
                Ok(rec) => {
                    info!("node {id}: version {} ({})", rec["version"], rec["hash"]);
                    self.host(id, &rec).await;
                    let _ = self.kv.put(&Self::key(id), &rec).await;
                }
                Err(e) => warn!("node {id}: {e}"),
            }
        }
    }

    /// An admitted record from the node's own description.
    async fn record(&self, id: &str, info: Value) -> Result<Value> {
        let manifest = query_json(&self.kv.session, &format!("{id}/@manifest")).await?;
        if !manifest.is_object() {
            bail!("its @manifest is not an object");
        }
        Ok(json!({
            "id": id, "hash": info.get("hash").cloned().unwrap_or(Value::Null), "version": info.get("version").cloned().unwrap_or(json!("0.0.0")),
            "admitted": true, "manifest": manifest, "info": info,
        }))
    }

    /// Admits a discovered node: its record, a storage for its domain, its saved state.
    pub async fn admit(&self, id: &str) -> Result<Value> {
        if !is_valid_id(id) {
            bail!("invalid id {id:?}");
        }
        if self.is_local(id) {
            return Ok(self.kv.get(&Self::key(id)).await.unwrap_or(Value::Null));
        }
        let info = query_json(&self.kv.session, &format!("{id}/@info")).await.map_err(|e| crate::services::NotFound(format!("node {id} does not answer: {e}")))?;
        let rec = self.record(id, info).await?;
        // The storage first: a node writes its keys again when it sees its record admitted, and they must land.
        self.host(id, &rec).await;
        self.kv.put(&Self::key(id), &rec).await?;
        info!("node {id} admitted");
        Ok(rec)
    }

    /// Removes a node's record (a pending one refused, or an admitted one retired).
    pub async fn forget(&self, id: &str) -> Result<()> {
        if self.is_local(id) {
            bail!("{id} is installed on this agent: remove its folder instead");
        }
        self.kv.delete(&Self::key(id)).await
    }

    /// `<id>/@ui/<path>` from an installed folder, with the gateway's rules (no backend source, nothing hidden).
    async fn serve_ui(&self, id: &str, dir: &Path, deny: &str) {
        if self.ui.lock().unwrap().contains_key(id) {
            return;
        }
        let (dir, deny, prefix) = (dir.to_path_buf(), deny.to_string(), format!("{id}/@ui/"));
        let q = self
            .kv
            .session
            .declare_queryable(format!("{id}/@ui/**"))
            .callback(move |query| {
                let key = query.key_expr().as_str().to_string();
                let rel = key.strip_prefix(&prefix).unwrap_or("").to_string();
                let found = safe_rel(&rel).and_then(|rel| crate::http::resolve_static(&dir, &rel, &deny)).and_then(|(file, _)| std::fs::read(file).ok());
                tokio::spawn(async move {
                    let _ = match found {
                        Some(bytes) => query.reply(key, bytes).await,
                        None => query.reply_err(format!("{rel} not found")).await,
                    };
                });
            })
            .await;
        match q {
            Ok(q) => {
                self.ui.lock().unwrap().insert(id.to_string(), Box::new(q));
            }
            Err(e) => warn!("could not serve {id}/@ui/**: {e}"),
        }
    }

    /// Whether `id` is a node admitted to the show (not one installed here: `Manager::has_extension`).
    pub fn is_admitted(&self, id: &str) -> bool {
        self.admitted.lock().unwrap().contains(id)
    }

    /// Stores an admitted node's domain and restores its saved keys, once, where placement allows it.
    async fn host(&self, id: &str, rec: &Value) {
        self.admitted.lock().unwrap().insert(id.to_string());
        if self.hosted.lock().unwrap().contains(id) {
            return;
        }
        if self.cfg.remote() {
            return; // an agent at a remote site stores no node's domain (docs/MESH.md "Sites")
        }
        let placement = self.kv.get(&format!("config/domain/{id}")).await;
        if !hosts_here(placement.as_ref(), &self.cfg.name) {
            return info!("node {id}: its domain is placed elsewhere (config/domain/{id}); not stored here");
        }
        if !self.hosted.lock().unwrap().insert(id.to_string()) {
            return;
        }
        let doc = rec.get("manifest").and_then(Value::as_object).cloned().unwrap_or_default();
        if let Err(e) = self.domains.ensure(id).await {
            warn!("node {id}: {e}");
        }
        self.pers.register(id, ephemeral_of(&doc, id));
        self.pers.restore(id).await;
    }

    /// A UI file of an admitted node that is not installed here: from the cache, else fetched from the node and
    /// cached. None: not admitted, or the node has no such file.
    pub async fn ui_file(&self, id: &str, rel: &str) -> Result<Option<(PathBuf, Vec<u8>)>> {
        let Some(rel) = safe_rel(rel) else { return Ok(None) };
        let Some(rec) = self.kv.get(&Self::key(id)).await else { return Ok(None) };
        if rec.get("admitted") != Some(&Value::Bool(true)) {
            return Ok(None);
        }
        let hash = rec.get("hash").and_then(Value::as_str).filter(|h| is_valid_id(h)).unwrap_or("unversioned");
        let file = self.cfg.data_dir.join("catalog").join(id).join(hash).join(&rel);
        if let Ok(bytes) = tokio::fs::read(&file).await {
            return Ok(Some((file, bytes)));
        }
        let bytes = match query(&self.kv.session, &format!("{id}/@ui/{rel}")).await {
            Ok(b) => b,
            Err(e) if e.to_string().contains("not found") => return Ok(None),
            Err(e) => return Err(e),
        };
        if let Some(dir) = file.parent() {
            if tokio::fs::create_dir_all(dir).await.is_ok() {
                let _ = crate::persist::write_atomic(&file, &bytes);
            }
        }
        Ok(Some((file, bytes)))
    }

    /// The manifest map of a record (stations' view), for tests and lookups.
    #[allow(dead_code)]
    pub fn manifest_of(rec: &Value) -> Map<String, Value> {
        rec.get("manifest").and_then(Value::as_object).cloned().unwrap_or_default()
    }
}

/// Placement (docs/MESH.md "Placement"): whether this agent stores a node's domain. No record: every agent does.
/// `hosts` names the agents that do; otherwise any agent whose name matches no `avoid` pattern (`*` is a wildcard)
/// does. An installed extension's domain is always stored by its own agent, whatever the record says.
pub fn hosts_here(placement: Option<&Value>, name: &str) -> bool {
    let Some(p) = placement else { return true };
    let names = |k: &str| p.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>()).unwrap_or_default();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placement() {
        assert!(hosts_here(None, "foh"));
        let p = json!({ "hosts": ["lighting", "foh"], "avoid": ["foh"] });
        assert!(hosts_here(Some(&p), "foh"), "hosts wins over avoid");
        assert!(!hosts_here(Some(&p), "video"));
        let p = json!({ "avoid": ["tablet-*", "*-spare"] });
        assert!(!hosts_here(Some(&p), "tablet-3") && !hosts_here(Some(&p), "foh-spare"));
        assert!(hosts_here(Some(&p), "lighting"));
        assert!(glob("*", "") && glob("a*b*c", "aXbYc") && !glob("a*b", "ab-"));
    }

    #[test]
    fn ui_paths_stay_inside() {
        assert_eq!(safe_rel("panels/a.js").as_deref(), Some("panels/a.js"));
        assert_eq!(safe_rel("/panels//a.js").as_deref(), Some("panels/a.js"));
        for bad in ["", "../x", "a/../../x", ".git/config", "node_modules/x.js", "a\\..\\b"] {
            assert_eq!(safe_rel(bad), None, "{bad}");
        }
    }
}
