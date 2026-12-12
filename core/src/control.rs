//! The service "studio-hub" (queryables; named by the liveliness token svc/studio-hub/<zid>): a thin adapter from requests to the
//! manager's operations, the hub clock, and compare-and-set writes. Replies are JSON; failures are error replies
//! { message, code } (400 bad payload, 404, 409 revision mismatch, 500).
//!
//!   hub/ext/reload     extension id, or no payload to rescan      hub/ext/restart, hub/ext/kill   extension id
//!   hub/layout/reset   { id } → the embedded factory record for that built-in layout, written back to KV
//!   hub/layout/builtins → [{ id, name, i18n, order }]: the embedded built-in layouts (a deleted one can be reset)
//!   hub/time           → the hub's wall clock in ms (a float with µs precision): clients sample it NTP-style
//!   hub/kv/put         { key, value, expect? } → { ok, revision }   expect: the revision the key must have now
//!                      ("0" or 0: the key must not exist); a mismatch is a 409
//!   hub/kv/delete      { key, expect? } → { ok, deleted }
//!
//! A plain write needs none of this: any client puts kv/<key> directly. Conditional writes go through the
//! hub, which serializes them per key: it reads the stored revision, compares, and writes with its own timestamp.
//! (A plain put by another client between the read and the write is not excluded; records that several clients
//! edit are written with `expect` by all of them.)
use crate::ext::Manager;
use crate::keyexpr::{is_key_chunk, is_valid_kv_key};
use crate::services::{Failure, Reply, Request, Service};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

pub static DEFAULT_LAYOUTS: &str = include_str!("default-layouts.json");

/// One embedded factory layout record: only ids present in default-layouts.json can be reset.
pub fn built_in_layout(id: &str) -> Option<Value> {
    serde_json::from_str::<Value>(DEFAULT_LAYOUTS).ok()?.get(id).cloned()
}

/// The embedded built-in layouts, without their trees: what a client offers to restore, in tab order.
pub fn built_in_layouts() -> Vec<Value> {
    let Ok(Value::Object(all)) = serde_json::from_str::<Value>(DEFAULT_LAYOUTS) else { return Vec::new() };
    let mut out: Vec<Value> = all
        .iter()
        .map(|(id, rec)| json!({ "id": id, "name": rec.get("name"), "i18n": rec.get("i18n"), "order": rec.get("order") }))
        .collect();
    out.sort_by_key(|v| v.get("order").and_then(Value::as_i64).unwrap_or(99));
    out
}

fn ok() -> Reply {
    Ok(json!({ "ok": true }))
}

fn id_of(r: &Request) -> String {
    match &r.data {
        Value::Object(o) => o.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string(),
        _ => r.text.trim().to_string(),
    }
}

static KEY_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn key_lock(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut m = KEY_LOCKS.lock().unwrap();
    if m.len() > 4096 {
        m.retain(|_, l| Arc::strong_count(l) > 1);
    }
    m.entry(key.to_string()).or_default().clone()
}

/// expect → the revision it names ("" for "must not exist"), or None when absent.
fn expected(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::Null => None,
        Value::Number(n) if n.as_u64() == Some(0) => Some(String::new()),
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) if s == "0" => Some(String::new()),
        Value::String(s) => Some(s.clone()),
        _ => None,
    }
}

pub async fn add_control_service(m: Arc<Manager>) -> anyhow::Result<Arc<Service>> {
    let svc = Service::new(m.session.clone(), "studio-hub").await?;

    let by_id = |op: &'static str| {
        let m = m.clone();
        move |r: Request| {
            let m = m.clone();
            async move {
                let id = id_of(&r);
                if id.is_empty() {
                    return Err(Failure::new(400, "the payload is the extension id"));
                }
                match op {
                    "restart" => m.restart(&id).await?,
                    _ => m.kill(&id)?,
                }
                ok()
            }
        }
    };
    svc.serve("hub/ext/restart", by_id("restart")).await?;
    svc.serve("hub/ext/kill", by_id("kill")).await?;
    let mm = m.clone();
    svc.serve("hub/ext/reload", move |r| {
        let m = mm.clone();
        async move {
            m.reload(&id_of(&r)).await?; // no payload: rescan everything
            ok()
        }
    })
    .await?;
    let mm = m.clone();
    svc.serve("hub/layout/reset", move |r| {
        let m = mm.clone();
        async move {
            let id = id_of(&r);
            if id.is_empty() {
                return Err(Failure::new(400, r#"the payload is { "id" }"#));
            }
            // The id comes from any client and becomes part of a key: exactly one chunk.
            if !is_key_chunk(&id) || id.contains('.') {
                return Err(Failure::new(400, "the id must be one key chunk (no slashes, wildcards or spaces)"));
            }
            let Some(layout) = built_in_layout(&id) else { return Err(Failure::new(404, "not a built-in layout")) };
            m.kv.put(&format!("layout/{id}"), &layout).await?;
            Ok(layout)
        }
    })
    .await?;
    svc.serve("hub/layout/builtins", |_r| async { Ok(Value::Array(built_in_layouts())) }).await?;
    svc.serve("hub/time", |_r| async { Ok(json!(crate::events::now_ms())) }).await?;

    let mm = m.clone();
    svc.serve("hub/kv/put", move |r| {
        let m = mm.clone();
        async move {
            let key = r.data.get("key").and_then(Value::as_str).unwrap_or("").to_string();
            if !is_valid_kv_key(&key) {
                return Err(Failure::new(400, format!("invalid key {key:?}")));
            }
            let Some(value) = r.data.get("value") else { return Err(Failure::new(400, r#"the payload is { "key", "value", "expect"? }"#)) };
            let _g = key_lock(&key);
            let _g = _g.lock().await;
            if let Some(expect) = expected(r.data.get("expect")) {
                let current = m.kv.revision_for(&key, &expect).await;
                if current != expect {
                    return Err(Failure::new(409, format!("revision mismatch on {key:?} (expected {})", if expect.is_empty() { "none" } else { &expect })));
                }
            }
            let revision = m.kv.put(&key, value).await?;
            Ok(json!({ "ok": true, "revision": revision }))
        }
    })
    .await?;
    let mm = m.clone();
    svc.serve("hub/kv/delete", move |r| {
        let m = mm.clone();
        async move {
            let key = r.data.get("key").and_then(Value::as_str).unwrap_or("").to_string();
            if !is_valid_kv_key(&key) {
                return Err(Failure::new(400, format!("invalid key {key:?}")));
            }
            let _g = key_lock(&key);
            let _g = _g.lock().await;
            let expect = expected(r.data.get("expect"));
            let current = match &expect {
                Some(e) => m.kv.revision_for(&key, e).await,
                None => m.kv.revision(&key).await,
            };
            if current.is_empty() {
                return Ok(json!({ "ok": true, "deleted": false }));
            }
            if let Some(expect) = expect {
                if current != expect {
                    return Err(Failure::new(409, format!("revision mismatch on {key:?} (expected {expect})")));
                }
            }
            m.kv.delete(&key).await?;
            Ok(json!({ "ok": true, "deleted": true }))
        }
    })
    .await?;
    Ok(svc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_layouts_lists_every_embedded_layout_in_tab_order_without_trees() {
        let list = built_in_layouts();
        let all: Value = serde_json::from_str(DEFAULT_LAYOUTS).unwrap();
        assert_eq!(list.len(), all.as_object().unwrap().len());
        let orders: Vec<i64> = list.iter().map(|v| v["order"].as_i64().unwrap_or(99)).collect();
        assert!(orders.windows(2).all(|w| w[0] <= w[1]), "sorted by order: {orders:?}");
        for v in &list {
            let id = v["id"].as_str().unwrap();
            assert!(v.get("tree").is_none());
            assert!(built_in_layout(id).is_some(), "{id} can be reset");
        }
    }
}
