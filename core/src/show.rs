//! The show file (docs/MESH.md "Show file"): the saved key space as one JSON document, minus what is derived (the
//! catalog, the `ext/<id>` status records) and what is not saved (`"persist": false`).
//!
//!   hub/show/export              → { "studio-show": 1, exported, namespace, keys: { "<key>": value } }
//!   hub/show/import  that object → { ok, keys }: each key put as it is (documents and owned keys alike, as a
//!                                  restore does), other keys left alone
//!
//! Export reads every domain from whichever storage answers, so it holds what the whole mesh holds, not only this
//! agent's replicas. It is the boundary of the "no migrations" rule: data/state/ may be reset between versions, a
//! show file may not, so its format only ever gains fields.
use crate::config::Config;
use crate::keyexpr::is_valid_kv_key;
use crate::kv::Kv;
use crate::persist::{Persist, persisted};
use crate::services::{Failure, Service};
use serde_json::{Map, Value, json};
use std::sync::Arc;

pub const FORMAT: u64 = 1;
/// The core domains a show file holds: the documents and the channel records (not `ext`, not `catalog`, and not what is
/// held just now: `playback`, `held`).
const SHOW_CORE: [&str; 6] = ["layout", "keymap", "config", "channel", "timer", "palette"];

pub async fn export(kv: &Kv, pers: &Persist, cfg: &Config) -> Value {
    let (ids, exts) = pers.saved_domains();
    let mut keys = Map::new();
    // What is held just now is not the show: the file has the value beneath (docs/MESH.md "Held values").
    let mut under = Map::new();
    for e in kv.entries("held/**").await {
        if let Some(v) = crate::payload::json(&e.value, &e.encoding).get("under") {
            under.insert(e.key["held/".len()..].to_string(), v.clone());
        }
    }
    for d in SHOW_CORE.iter().map(|d| d.to_string()).chain(ids) {
        let mut entries = kv.entries(&format!("{d}/**")).await;
        entries.sort_by(|a, b| a.key.cmp(&b.key));
        for e in entries {
            if persisted(&e.key, &exts) || SHOW_CORE.iter().any(|c| e.key.starts_with(&format!("{c}/"))) {
                let value = under.remove(&e.key).unwrap_or_else(|| crate::payload::json(&e.value, &e.encoding));
                keys.insert(e.key.clone(), value);
            }
        }
    }
    json!({ "studio-show": FORMAT, "exported": crate::persist::now_iso(), "namespace": cfg.namespace, "keys": keys })
}

/// The keys of a show file, checked: a state key of a domain a show file holds.
pub fn import_keys(doc: &Value) -> Result<Vec<(String, Value)>, String> {
    match doc.get("studio-show").and_then(Value::as_u64) {
        Some(v) if v <= FORMAT => {}
        Some(v) => return Err(format!("show file format {v} is newer than this hub's ({FORMAT})")),
        None => return Err("not a show file (no \"studio-show\")".into()),
    }
    let Some(keys) = doc.get("keys").and_then(Value::as_object) else { return Err("a show file has \"keys\"".into()) };
    let mut out = Vec::new();
    for (k, v) in keys {
        let root = k.split('/').next().unwrap_or("");
        if !is_valid_kv_key(k) || k.contains("/@") || ["ext", "catalog", "playback", "held"].contains(&root) || !k.contains('/') {
            return Err(format!("{k:?} is not a key a show file holds"));
        }
        out.push((k.clone(), v.clone()));
    }
    Ok(out)
}

pub async fn add(svc: &Arc<Service>, kv: Kv, pers: Persist, cfg: Arc<Config>) -> anyhow::Result<()> {
    let (k, p, c) = (kv.clone(), pers.clone(), cfg.clone());
    svc.serve_read("hub/show/export", move |_r| {
        let (k, p, c) = (k.clone(), p.clone(), c.clone());
        async move { Ok(export(&k, &p, &c).await) }
    })
    .await?;
    svc.serve("hub/show/import", move |r| {
        let kv = kv.clone();
        async move {
            let keys = import_keys(&r.data).map_err(|e| Failure::new("invalid", e))?;
            let n = keys.len();
            for (k, v) in keys {
                kv.put(&k, &v).await?;
            }
            Ok(json!({ "ok": true, "keys": n }))
        }
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_checks_the_file() {
        let ok = json!({ "studio-show": 1, "keys": { "layout/a": {}, "lyrics/index": 3 } });
        assert_eq!(import_keys(&ok).unwrap().len(), 2);
        for bad in [json!({ "keys": {} }), json!({ "studio-show": 2, "keys": {} }), json!({ "studio-show": 1 })] {
            assert!(import_keys(&bad).is_err(), "{bad}");
        }
        for key in ["ext/lyrics", "catalog/lyrics", "playback/rundown/a.b", "held/dmx/gm", "lyrics/@search", "lyrics", "a/*"] {
            assert!(import_keys(&json!({ "studio-show": 1, "keys": { key: 1 } })).is_err(), "{key}");
        }
    }
}
