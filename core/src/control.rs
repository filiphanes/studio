//! The service "studio-agent" (queryables; named by the liveliness token svc/studio-agent/<zid> once every storage is up,
//! hub.rs): a thin adapter from requests to the
//! manager's operations, and the hub clock. Replies are JSON; failures are error replies { message, code } (400 bad
//! payload, 404, 500).
//!
//!   hub/ext/reload     extension id, or no payload to rescan      hub/ext/restart, hub/ext/kill   extension id
//!   hub/ext/admit      node id → its catalog record: a discovered node becomes loadable (catalog.rs)
//!   hub/ext/forget     node id: its catalog record goes (a pending node refused, an admitted one retired)
//!   hub/layout/reset   { id } → the embedded factory record for that built-in layout, written back to KV
//!   hub/layout/builtins → [{ id, name, i18n, order }]: the embedded built-in layouts (a deleted one can be reset)
//!   hub/show/export, hub/show/import   the show file (show.rs)
//!
//! The hub writes nothing on a client's behalf: an owned key is changed with a request to its owner
//! (`set/<key>`, docs/MESH.md "Rule 1") and a document is put directly by the client.
use crate::ext::Manager;
use crate::keyexpr::is_key_chunk;
use crate::services::{Failure, Reply, Request, Service};
use serde_json::{Value, json};
use std::sync::Arc;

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

pub async fn add_control_service(m: Arc<Manager>, catalog: Arc<crate::catalog::Catalog>) -> anyhow::Result<Arc<Service>> {
    let svc = Service::new(m.session.clone());

    let by_id = |op: &'static str| {
        let m = m.clone();
        move |r: Request| {
            let m = m.clone();
            async move {
                let id = id_of(&r);
                if id.is_empty() {
                    return Err(Failure::new("invalid", "the payload is the extension id"));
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
    for op in ["admit", "forget"] {
        let c = catalog.clone();
        svc.serve(&format!("hub/ext/{op}"), move |r: Request| {
            let c = c.clone();
            async move {
                let id = id_of(&r);
                if id.is_empty() {
                    return Err(Failure::new("invalid", "the payload is the node id"));
                }
                if op == "admit" {
                    return Ok(c.admit(&id).await?);
                }
                c.forget(&id).await?;
                ok()
            }
        })
        .await?;
    }
    let mm = m.clone();
    svc.serve("hub/layout/reset", move |r| {
        let m = mm.clone();
        async move {
            let id = id_of(&r);
            if id.is_empty() {
                return Err(Failure::new("invalid", r#"the payload is { "id" }"#));
            }
            // The id comes from any client and becomes part of a key: exactly one chunk.
            if !is_key_chunk(&id) || id.contains('.') {
                return Err(Failure::new("invalid", "the id must be one key chunk (no slashes, wildcards or spaces)"));
            }
            let Some(layout) = built_in_layout(&id) else { return Err(Failure::new("not-found", "not a built-in layout")) };
            m.kv.put(&format!("layout/{id}"), &layout).await?;
            Ok(layout)
        }
    })
    .await?;
    svc.serve("hub/layout/builtins", |_r| async { Ok(Value::Array(built_in_layouts())) }).await?;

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
