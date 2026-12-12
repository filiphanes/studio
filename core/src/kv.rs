//! The hub's handle on the KV: the memory storage at kv/** behind the hub's own Zenoh session. Everything
//! in the studio (browsers, backends, the REST plugin, any Zenoh client) reads, writes and watches the same keys
//! with plain get/put/delete/subscribe; the hub keeps no copy. Values are JSON (Zenoh encoding application/json).
//!
//! A revision is the sample's timestamp (NTP64, stamped by its writer's hybrid logical clock) as a decimal string.
//! The hub writes only its own records (`ext/<id>`, built-in layouts) and the startup restore; it never writes on a
//! client's behalf (docs/MESH.md "Rule 1").
use crate::config::KV_PREFIX;
use anyhow::{Result, anyhow};
use serde_json::Value;
use std::time::Duration;
use zenoh::bytes::Encoding;
use zenoh::qos::{CongestionControl, Priority};
use zenoh::query::{ConsolidationMode, QueryTarget};
use zenoh::sample::SampleKind;

#[derive(Clone)]
pub struct Kv {
    pub session: zenoh::Session,
}

/// One stored value: raw bytes and their encoding.
#[derive(Clone, Debug)]
pub struct Entry {
    pub key: String,
    pub value: Vec<u8>,
    pub encoding: Encoding,
}

/// A change seen by a watch.
pub struct Change {
    pub key: String,
    pub value: Vec<u8>,
    pub deleted: bool,
}

pub fn revision_of(ts: Option<&zenoh::time::Timestamp>) -> String {
    ts.map(|t| t.get_time().as_u64().to_string()).unwrap_or_default()
}

impl Kv {
    pub fn new(session: zenoh::Session) -> Self {
        Kv { session }
    }

    pub fn wire(&self, key: &str) -> String {
        format!("{KV_PREFIX}/{key}")
    }

    /// The KV key of a wire key (None when outside the KV prefix).
    pub fn key_of<'a>(&self, wire: &'a str) -> Option<&'a str> {
        wire.strip_prefix(KV_PREFIX).and_then(|r| r.strip_prefix('/'))
    }

    /// Every current entry matching a KV pattern, read from the storage.
    pub async fn entries(&self, pattern: &str) -> Vec<Entry> {
        let mut out = Vec::new();
        let Ok(replies) = self
            .session
            .get(self.wire(pattern))
            .target(QueryTarget::BestMatching)
            .consolidation(ConsolidationMode::None)
            .timeout(Duration::from_secs(5))
            .await
        else {
            return out;
        };
        while let Ok(reply) = replies.recv_async().await {
            if let Ok(s) = reply.result() {
                if s.kind() != SampleKind::Put {
                    continue;
                }
                if let Some(key) = self.key_of(s.key_expr().as_str()) {
                    out.push(Entry { key: key.to_string(), value: s.payload().to_bytes().to_vec(), encoding: s.encoding().clone() });
                }
            }
        }
        out
    }

    pub async fn entry(&self, key: &str) -> Option<Entry> {
        self.entries(key).await.into_iter().find(|e| e.key == key)
    }

    /// A key's value as JSON, or None when it does not exist.
    pub async fn get(&self, key: &str) -> Option<Value> {
        self.entry(key).await.map(|e| crate::payload::json(&e.value, &e.encoding))
    }

    pub async fn keys(&self, pattern: &str) -> Vec<String> {
        self.entries(pattern).await.into_iter().map(|e| e.key).collect()
    }

    /// Writes a JSON value; returns its revision. The hub timestamps its own writes, so the revision is known.
    /// State is never dropped (QoS `state`): it waits for space instead.
    pub async fn put_raw(&self, key: &str, json: Vec<u8>) -> Result<String> {
        let ts = self.session.new_timestamp();
        self.session
            .put(self.wire(key), json)
            .encoding(Encoding::APPLICATION_JSON)
            .timestamp(ts)
            .congestion_control(CongestionControl::Block)
            .priority(Priority::Data)
            .await
            .map_err(|e| anyhow!("{e}"))?;
        Ok(revision_of(Some(&ts)))
    }

    pub async fn put(&self, key: &str, value: &Value) -> Result<String> {
        self.put_raw(key, serde_json::to_vec(value)?).await
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        let ts = self.session.new_timestamp();
        self.session
            .delete(self.wire(key))
            .timestamp(ts)
            .congestion_control(CongestionControl::Block)
            .priority(Priority::Data)
            .await
            .map_err(|e| anyhow!("{e}"))
    }

    /// Calls `f` for every change under a KV pattern (puts and deletes), until the returned subscriber is dropped.
    /// Values arrive as published: no JSON work happens on a delivery.
    pub async fn watch<F>(&self, pattern: &str, f: F) -> Result<zenoh::pubsub::Subscriber<()>>
    where
        F: Fn(Change) + Send + Sync + 'static,
    {
        self.session
            .declare_subscriber(self.wire(pattern))
            .callback(move |s| {
                let wire = s.key_expr().as_str();
                let Some(key) = wire.strip_prefix(KV_PREFIX).and_then(|r| r.strip_prefix('/')) else { return };
                f(Change { key: key.to_string(), value: s.payload().to_bytes().to_vec(), deleted: s.kind() == SampleKind::Delete });
            })
            .await
            .map_err(|e| anyhow!("{e}"))
    }
}
