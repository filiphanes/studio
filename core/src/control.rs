//! The service "studio-agent" (queryables; named by the liveliness token svc/studio-agent/<zid> once every storage is up
//! and holds its saved state, hub.rs): a thin adapter from requests to the
//! manager's operations, and the hub clock. Replies are JSON; failures are error replies { message, code } (400 bad
//! payload, 404, 500).
//!
//!   hub/ext/reload     extension id, or no payload to rescan      hub/ext/restart, hub/ext/kill   extension id
//!   hub/ext/admit      node id → its catalog record: a discovered node becomes loadable (catalog.rs)
//!   hub/ext/forget     node id: its catalog record goes (a pending node refused, an admitted one retired)
//!   hub/show/export, hub/show/import   the show file (show.rs)
//!   hub/agent/<zid>    what /api/info says of this hub (hub.rs)
//!
//! The hub writes nothing on a client's behalf: an owned key is changed with a request to its owner
//! (`set/<key>`, docs/MESH.md "Rule 1") and a document is put directly by the client.
use crate::ext::Manager;
use crate::services::{Failure, Reply, Request, Service};
use serde_json::{Value, json};
use std::sync::Arc;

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
    Ok(svc)
}
