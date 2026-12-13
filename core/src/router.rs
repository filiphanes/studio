//! The bus: a real Zenoh router inside the hub process, with its plugins linked statically.
//!
//!   storage_manager  the KV, by domain (docs/MESH.md "Rule 3"): a memory storage on each core domain
//!                    (`layout/**`, `keymap/**`, `config/**`, `channel/**`, `timer/**`, `palette/**`, `ext/**`), one
//!                    on `hub/started`, and one on `<id>/**` for each extension, added when it is discovered
//!                    (Domains::ensure). Each is complete, so it answers for every key it covers. A put outside
//!                    every domain is not stored, and no wildcard reaches a key with a verbatim `@` chunk.
//!   rest             curl GET/PUT/DELETE on any key expression (optional)
//!
//! Every client speaks the native protocol: browsers over the router's WebSocket listener (zenoh-link-ws, one batch
//! per binary message); Node backends, the Rust engine, zenoh-pico devices, the Zenoh CLI tools and other hubs over
//! TCP. The hub itself opens an in-process
//! session on the same runtime.
use crate::config::Config;
use anyhow::{Context, Result, anyhow};
use serde_json::json;
use zenoh::internal::plugins::PluginsManager;
use zenoh::internal::runtime::{Runtime, RuntimeBuilder};
use zenoh::query::QueryTarget;

/// The core domains: documents (`layout`, `keymap`, `config`, `timer`, `palette`), the channel records of every
/// extension (`channel/<ext>/<id>`) and the hub's extension records (`ext/<id>`).
pub const CORE_DOMAINS: [&str; 7] = ["layout", "keymap", "config", "channel", "timer", "palette", "ext"];

/// The hub's start marker, its one stored key outside the core domains.
pub const HUB_STARTED: &str = "hub/started";

/// One memory storage on `key_expr`, complete; replicated with --kv-replicate.
fn storage(key_expr: &str, replicate: bool) -> serde_json::Value {
    let mut s = json!({ "key_expr": key_expr, "volume": { "id": "memory" }, "complete": true });
    if replicate {
        s["replication"] = json!({});
    }
    s
}

pub struct Router {
    /// Kept alive for the hub's lifetime: dropping it stops the router.
    #[allow(dead_code)]
    pub runtime: Runtime,
    pub session: zenoh::Session,
}

fn listen_host(host: &str) -> String {
    if host.contains(':') { format!("[{host}]") } else { host.to_string() }
}

/// The router's listen endpoints: TCP for every native client, WebSocket for browsers (when a port is configured).
pub fn listen_endpoints(host: &str, tcp_port: u16, ws_port: u16) -> Vec<String> {
    let host = listen_host(host);
    let mut out = vec![format!("tcp/{host}:{tcp_port}")];
    if ws_port != 0 {
        out.push(format!("ws/{host}:{ws_port}"));
    }
    out
}

pub fn zenoh_config(cfg: &Config) -> Result<serde_json::Value> {
    let host = listen_host(&cfg.zenoh_host);
    let listen = listen_endpoints(&cfg.zenoh_host, cfg.zenoh_port, cfg.ws_port);
    let mut storages = serde_json::Map::new();
    for domain in CORE_DOMAINS {
        storages.insert(format!("core-{domain}"), storage(&format!("{domain}/**"), cfg.kv_replicate));
    }
    storages.insert("hub".into(), storage(HUB_STARTED, cfg.kv_replicate));
    let mut plugins = json!({ "storage_manager": { "storages": storages } });
    if cfg.rest_port != 0 {
        plugins["rest"] = json!({ "http_port": format!("{}:{}", host, cfg.rest_port) });
    }
    let mut out = json!({
        "mode": "router",
        "listen": { "endpoints": listen },
        "connect": { "endpoints": cfg.connect },
        "scouting": {
            "multicast": {
                "enabled": cfg.scouting,
                // Routers never join each other on their own: linking hubs is a deliberate choice (--connect).
                "autoconnect": { "router": [], "peer": ["router", "peer"] },
            },
            "gossip": { "enabled": true },
        },
        // Every sample that passes the hub gets the hub's HLC timestamp: KV revisions, last-writer-wins in the
        // storage and the order of changes all come from one clock.
        "timestamping": { "enabled": { "router": true, "peer": true, "client": true }, "drop_future_timestamp": false },
        "adminspace": { "enabled": true, "permissions": { "read": true, "write": false } },
    });
    if let Some(path) = &cfg.zenoh_config {
        let text = std::fs::read_to_string(path).with_context(|| format!("zenoh config {}", path.display()))?;
        let overlay = parse_overlay(&text).with_context(|| format!("zenoh config {}", path.display()))?;
        merge(&mut out, overlay);
        // The bus itself stays the hub's: the overlay tunes Zenoh (transport, scouting, timeouts, access
        // control…), it cannot remove the listeners, the links or the plugins the hub runs.
        out["mode"] = json!("router");
        out["listen"] = json!({ "endpoints": listen });
        out["connect"] = json!({ "endpoints": cfg.connect });
    }
    out["plugins"] = plugins;
    // The namespace is how a hub isolates (or shares) its whole key space with clients and other hubs: it is
    // applied by every session, so it must not be dropped by the overlay.
    if let Some(ns) = &cfg.namespace {
        out["namespace"] = json!(ns);
    }
    Ok(out)
}

/// A --zenoh-config file: JSON5 (comments, unquoted keys), one object of Zenoh settings.
fn parse_overlay(text: &str) -> Result<serde_json::Value> {
    let value: serde_json::Value = json5::from_str(text).map_err(|e| anyhow!("{e}"))?;
    if !value.is_object() {
        return Err(anyhow!("expected a JSON5 object of Zenoh settings"));
    }
    Ok(value)
}

/// Deep merge: objects merge key by key; anything else (arrays, scalars) is replaced.
fn merge(base: &mut serde_json::Value, over: serde_json::Value) {
    match (base, over) {
        (serde_json::Value::Object(base), serde_json::Value::Object(over)) => {
            for (key, value) in over {
                match base.get_mut(&key) {
                    Some(slot) => merge(slot, value),
                    None => {
                        base.insert(key, value);
                    }
                }
            }
        }
        (base, over) => *base = over,
    }
}

/// Starts the router with its plugins and opens the hub's own session.
pub async fn start(cfg: &Config) -> Result<Router> {
    let text = zenoh_config(cfg)?.to_string();
    let config = zenoh::Config::from_json5(&text).map_err(|e| anyhow!("zenoh config: {e}"))?;
    let mut plugins = PluginsManager::static_plugins_only();
    plugins.declare_static_plugin::<zenoh_plugin_storage_manager::StoragesPlugin, &str>("storage_manager", true);
    if cfg.rest_port != 0 {
        plugins.declare_static_plugin::<zenoh_plugin_rest::RestPlugin, &str>("rest", true);
    }
    let mut runtime = RuntimeBuilder::new(config).plugins_manager(plugins).build().await.map_err(|e| anyhow!("zenoh router: {e}"))?;
    runtime.start().await.map_err(|e| anyhow!("zenoh router did not start: {e}"))?;
    let session = zenoh::session::init(runtime.clone().into()).await.map_err(|e| anyhow!("zenoh session: {e}"))?;
    Ok(Router { runtime, session })
}

/// Waits until the storages answer: writes `hub/started` and reads it back, then waits for every core domain's
/// storage. The record stays as the hub's start marker ({ version, startedAt }).
pub async fn wait_for_storage(session: &zenoh::Session, cfg: &Config) -> Result<()> {
    for domain in CORE_DOMAINS {
        wait_complete(session, &format!("{domain}/**")).await?;
    }
    let key = HUB_STARTED;
    let started = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let value = json!({ "version": cfg.version, "startedAt": started }).to_string();
    for _ in 0..100 {
        session.put(key, value.clone()).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await.map_err(|e| anyhow!("{e}"))?;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let replies = session.get(key).timeout(std::time::Duration::from_millis(500)).await.map_err(|e| anyhow!("{e}"))?;
        while let Ok(reply) = replies.recv_async().await {
            if let Ok(sample) = reply.result() {
                if sample.payload().to_bytes().as_ref() == value.as_bytes() {
                    return Ok(());
                }
            }
        }
    }
    Err(anyhow!("the KV storage did not start")).context("zenoh storage_manager")
}

/// Waits until a complete storage answers for `key_expr` (a querier on it matches one).
async fn wait_complete(session: &zenoh::Session, key_expr: &str) -> Result<()> {
    let querier = session.declare_querier(key_expr.to_string()).target(QueryTarget::AllComplete).await.map_err(|e| anyhow!("{e}"))?;
    for _ in 0..250 {
        if querier.matching_status().await.map_err(|e| anyhow!("{e}"))?.matching() {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    Err(anyhow!("the storage for {key_expr} did not start"))
}

/// The extension domains: one storage on `<id>/**` per extension, added to the running router when the
/// extension is first discovered (before its saved keys are restored) and kept for the hub's life.
#[derive(Clone)]
pub struct Domains {
    runtime: Runtime,
    session: zenoh::Session,
    replicate: bool,
    declared: std::sync::Arc<tokio::sync::Mutex<std::collections::BTreeSet<String>>>,
}

impl Domains {
    pub fn new(router: &Router, cfg: &Config) -> Self {
        Domains { runtime: router.runtime.clone(), session: router.session.clone(), replicate: cfg.kv_replicate, declared: Default::default() }
    }

    /// Declares the storage of `<id>/**` (once) and waits until it answers.
    pub async fn ensure(&self, id: &str) -> Result<()> {
        let mut declared = self.declared.lock().await;
        if declared.contains(id) {
            return Ok(());
        }
        let key_expr = format!("{id}/**");
        let config = storage(&key_expr, self.replicate).to_string();
        self.runtime
            .config()
            .insert_json5(&format!("plugins/storage_manager/storages/domain-{id}"), &config)
            .map_err(|e| anyhow!("the storage for {key_expr}: {e}"))?;
        wait_complete(&self.session, &key_expr).await?;
        declared.insert(id.to_string());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn websocket_is_an_optional_extra_listener() {
        assert_eq!(listen_endpoints("127.0.0.1", 7447, 0), vec!["tcp/127.0.0.1:7447"]);
        assert_eq!(listen_endpoints("::", 7447, 10000), vec!["tcp/[::]:7447", "ws/[::]:10000"]);
    }

    #[test]
    fn an_overlay_merges_deeply_and_replaces_leaves() {
        let mut base = json!({
            "transport": { "unicast": { "compression": { "enabled": false }, "qos": { "enabled": true } } },
            "listen": { "endpoints": ["tcp/127.0.0.1:7447"] },
        });
        merge(
            &mut base,
            json!({
                "transport": { "unicast": { "compression": { "enabled": true } } },
                "listen": { "endpoints": ["tcp/127.0.0.1:7448"] },
            }),
        );
        assert_eq!(base["transport"]["unicast"]["compression"]["enabled"], json!(true));
        assert_eq!(base["transport"]["unicast"]["qos"]["enabled"], json!(true)); // untouched
        assert_eq!(base["listen"]["endpoints"], json!(["tcp/127.0.0.1:7448"])); // arrays replace
    }

    #[test]
    fn an_overlay_is_a_json5_object() {
        let over = parse_overlay("{ // a comment\n transport: { unicast: { compression: { enabled: true } } } }").unwrap();
        assert_eq!(over["transport"]["unicast"]["compression"]["enabled"], json!(true));
        assert!(parse_overlay("[1, 2]").is_err());
        assert!(parse_overlay("{ not json").is_err());
    }
}
