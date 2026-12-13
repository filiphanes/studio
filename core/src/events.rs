//! Events: one shape for everything that happens (as opposed to state, which is KV). The key is
//! event/<origin>/<name>, the origin being the extension id (or a core origin: hub, shared), and the payload
//!
//!   { level: "info"|"warn"|"error", message?, code?, address?, data?, time }
//!
//! where address names the KV parameter or instance the event concerns and time is the show clock (ms, clock.rs). Shells
//! toast warn/error events; panels subscribe to the names they care about. public/events.js and sdk/node use the
//! same shape.
use serde_json::{Map, Value, json};
use zenoh::bytes::Encoding;

#[derive(Default)]
pub struct Event {
    pub level: &'static str,
    pub message: String,
    pub code: String,
    pub address: String,
    pub data: Option<Value>,
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_micros() as f64 / 1000.0
}

pub fn publish(session: &zenoh::Session, origin: &str, name: &str, ev: Event) {
    let mut m = Map::new();
    m.insert("level".into(), json!(if ev.level.is_empty() { "info" } else { ev.level }));
    if !ev.message.is_empty() {
        m.insert("message".into(), json!(ev.message));
    }
    if !ev.code.is_empty() {
        m.insert("code".into(), json!(ev.code));
    }
    if !ev.address.is_empty() {
        m.insert("address".into(), json!(ev.address));
    }
    if let Some(d) = ev.data {
        m.insert("data".into(), d);
    }
    m.insert("time".into(), json!(crate::clock::show_ms().round() as i64));
    let session = session.clone();
    let key = format!("event/{origin}/{name}");
    let body = Value::Object(m).to_string();
    tokio::spawn(async move {
        let _ = session.put(key, body).encoding(Encoding::APPLICATION_JSON).await;
    });
}
