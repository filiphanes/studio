//! The catalog (docs/MESH.md "The catalog"): the core domain `catalog/<id>`, one record per extension that an agent of
//! the show has installed, with its resolved manifest and the `hash` of its folder:
//!
//!   { id, hash, version, manifest, agent }
//!
//! An agent writes the records of its extensions at every scan and whenever a fingerprint changes (a development edit).
//! It also serves `<id>/@ui/**` for them, so another agent's gateway (`/n/<id>/…`, ui.rs) can load the UI of an
//! extension it has not installed: from its cache (`data/catalog/<id>/<hash>/`), filled on first use.
use crate::config::Config;
use crate::kv::Kv;
use crate::manifest::{Manifest, is_valid_id};
use crate::{info, warn};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const QUERY_TIMEOUT: Duration = Duration::from_secs(5);

pub struct Catalog {
    cfg: Arc<Config>,
    kv: Kv,
    /// The extensions this agent installed, with the hash last written.
    local: Mutex<HashMap<String, String>>,
    /// `<id>/@ui/**` of each installed extension.
    ui: Mutex<HashMap<String, Box<dyn std::any::Any + Send>>>,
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

/// A relative UI path that stays inside a folder: no empty, `..` or hidden segment, no node_modules.
pub fn safe_rel(rel: &str) -> Option<String> {
    let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() || parts.iter().any(|s| *s == ".." || s.starts_with('.') || *s == "node_modules" || s.contains('\\')) {
        return None;
    }
    Some(parts.join("/"))
}

impl Catalog {
    pub fn new(cfg: Arc<Config>, kv: Kv) -> Arc<Self> {
        Arc::new(Catalog { cfg, kv, local: Mutex::default(), ui: Mutex::default() })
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
        let rec = json!({ "id": id, "hash": hash, "version": man.version(), "agent": self.cfg.name, "manifest": resolved });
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
    /// data/state).
    pub async fn start(&self) {
        for e in self.kv.entries("catalog/*").await {
            let id = e.key.trim_start_matches("catalog/");
            let Ok(rec) = serde_json::from_slice::<Value>(&e.value) else { continue };
            if rec.get("agent").and_then(Value::as_str) == Some(self.cfg.name.as_str()) && !self.is_local(id) {
                info!("catalog: {id} is no longer installed here, removed");
                let _ = self.kv.delete(&e.key).await;
            }
        }
    }

    /// Removes the record of an extension that only an agent that is gone had installed.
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

    /// A UI file of an extension that is installed on another agent only: from the cache, else fetched from that agent
    /// and cached. None: no agent has the extension, or it has no such file.
    pub async fn ui_file(&self, id: &str, rel: &str) -> Result<Option<(PathBuf, Vec<u8>)>> {
        let Some(rel) = safe_rel(rel) else { return Ok(None) };
        let Some(rec) = self.kv.get(&Self::key(id)).await else { return Ok(None) };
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_paths_stay_inside() {
        assert_eq!(safe_rel("panels/a.js").as_deref(), Some("panels/a.js"));
        assert_eq!(safe_rel("/panels//a.js").as_deref(), Some("panels/a.js"));
        for bad in ["", "../x", "a/../../x", ".git/config", "node_modules/x.js", "a\\..\\b"] {
            assert_eq!(safe_rel(bad), None, "{bad}");
        }
    }
}
