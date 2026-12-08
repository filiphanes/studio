//! The hub's handle on the KV: the memory storage at <prefix>/** behind the hub's own Zenoh session. Everything
//! in the studio (browsers, backends, the REST plugin, any Zenoh client) reads, writes and watches the same keys
//! with plain get/put/delete/subscribe; the hub keeps no copy. Values are JSON (Zenoh encoding application/json).
//!
//! A revision is the sample's timestamp (the hub router's HLC, NTP64) as a decimal string: one clock for every
//! write, so revisions order changes and identify a value for compare-and-set (control.rs: hub/kv/put).
use crate::config::Config;
use anyhow::{Result, anyhow};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use zenoh::bytes::Encoding;
use zenoh::qos::{CongestionControl, Priority};
use zenoh::query::{ConsolidationMode, QueryTarget};
use zenoh::sample::SampleKind;

#[derive(Clone)]
pub struct Kv {
    pub session: zenoh::Session,
    prefix: String,
    /// The newest revision seen per key ((ntp64, deleted)), from every write that passes the hub. A write reaches
    /// the hub's subscriber before the storage has necessarily applied it, so compare-and-set checks this first.
    revs: Arc<Mutex<HashMap<String, (u64, bool)>>>,
    tracker: Arc<OnceLock<zenoh::pubsub::Subscriber<()>>>,
}

/// One stored value: raw bytes, its encoding and its revision.
#[derive(Clone, Debug)]
pub struct Entry {
    pub key: String,
    pub value: Vec<u8>,
    pub encoding: Encoding,
    pub revision: String,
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
    pub fn new(session: zenoh::Session, cfg: &Config) -> Self {
        Kv { session, prefix: cfg.kv_prefix.clone(), revs: Arc::default(), tracker: Arc::default() }
    }

    fn note(revs: &Mutex<HashMap<String, (u64, bool)>>, key: &str, t: u64, deleted: bool) {
        let mut m = revs.lock().unwrap();
        match m.get(key) {
            Some((cur, _)) if *cur > t => {}
            _ => {
                m.insert(key.to_string(), (t, deleted));
            }
        }
    }

    /// Starts following every write under the prefix (for `revision`).
    pub async fn track(&self) -> Result<()> {
        let revs = self.revs.clone();
        let prefix = self.prefix.clone();
        let sub = self
            .session
            .declare_subscriber(self.wire("**"))
            .callback(move |s| {
                let Some(key) = s.key_expr().as_str().strip_prefix(&prefix).and_then(|r| r.strip_prefix('/')) else { return };
                let Some(ts) = s.timestamp() else { return };
                Kv::note(&revs, key, ts.get_time().as_u64(), s.kind() == SampleKind::Delete);
            })
            .await
            .map_err(|e| anyhow!("{e}"))?;
        let _ = self.tracker.set(sub);
        Ok(())
    }

    /// A key's revision for compare-and-set against `expect`: when the caller names a newer revision than the hub
    /// has seen (its own write is still on the way here), waits briefly for that write to arrive.
    pub async fn revision_for(&self, key: &str, expect: &str) -> String {
        let want: Option<u64> = expect.parse().ok();
        let mut current = self.revision(key).await;
        for _ in 0..50 {
            let Some(want) = want else { break };
            if current == expect || current.parse::<u64>().unwrap_or(0) >= want {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
            current = self.revision(key).await;
        }
        current
    }

    /// A key's current revision ("" when it does not exist): the newest write seen, else the storage's.
    pub async fn revision(&self, key: &str) -> String {
        if let Some((t, deleted)) = self.revs.lock().unwrap().get(key).copied() {
            return if deleted { String::new() } else { t.to_string() };
        }
        self.entry(key).await.map(|e| e.revision).unwrap_or_default()
    }

    pub fn wire(&self, key: &str) -> String {
        format!("{}/{}", self.prefix, key)
    }

    /// The KV key of a wire key (None when outside the KV prefix).
    pub fn key_of<'a>(&self, wire: &'a str) -> Option<&'a str> {
        wire.strip_prefix(&self.prefix).and_then(|r| r.strip_prefix('/'))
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
                    out.push(Entry { key: key.to_string(), value: s.payload().to_bytes().to_vec(), encoding: s.encoding().clone(), revision: revision_of(s.timestamp()) });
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
        Kv::note(&self.revs, key, ts.get_time().as_u64(), false);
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
        Kv::note(&self.revs, key, ts.get_time().as_u64(), true);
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
        let prefix = self.prefix.clone();
        self.session
            .declare_subscriber(self.wire(pattern))
            .callback(move |s| {
                let wire = s.key_expr().as_str();
                let Some(key) = wire.strip_prefix(&prefix).and_then(|r| r.strip_prefix('/')) else { return };
                f(Change { key: key.to_string(), value: s.payload().to_bytes().to_vec(), deleted: s.kind() == SampleKind::Delete });
            })
            .await
            .map_err(|e| anyhow!("{e}"))
    }
}
