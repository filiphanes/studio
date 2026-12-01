//! The hub's KV bucket from the engine's side (PLAYOUT §2.2). `watch` delivers the history of a key
//! pattern and then every change, in order, to one consumer. `put_json` writes the engine's own keys,
//! and `write_all` applies the engine's KV writes and its bus messages.
//! The bucket is the hub's official JetStream KV; the engine keeps no copy of its own.

use async_nats::jetstream::kv::{Operation, Store};
use futures_util::StreamExt;
use tokio::sync::mpsc;

/// One change of a watched key. `value` is `None` when the key was deleted or purged.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub key: String,
    pub revision: u64,
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Change(Change),
    /// The history of the pattern has been delivered. Sent once per watch.
    Replayed,
}

/// Whether a pattern (`prefix.>`, or an exact key) names the key.
pub fn matches_pattern(pattern: &str, key: &str) -> bool {
    match pattern.strip_suffix('>') {
        Some(prefix) => key.starts_with(prefix) && key.len() > prefix.len(),
        None => pattern == key,
    }
}

/// Whether any live key of the bucket matches the pattern right now.
async fn has_live_keys(store: &Store, pattern: &str) -> anyhow::Result<bool> {
    let mut keys = store.keys().await?;
    while let Some(key) = keys.next().await {
        if matches_pattern(pattern, &key?) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Watches `pattern` until the consumer goes away. Changes arrive in order and `Replayed` follows the
/// history. A watch that ends or fails is returned as an error.
pub async fn watch(
    store: Store,
    pattern: &str,
    events: mpsc::UnboundedSender<Event>,
) -> anyhow::Result<()> {
    // The watch is created before the live-key check, so the history it replays is the history the
    // check sees.
    let mut changes = store.watch_with_history(pattern).await?;
    // The end of the history is marked on an entry (`seen_current`). A pattern with no live key may
    // have no such entry, so it is announced at once. Otherwise the entry that completes the history
    // announces it.
    let mut replayed = !has_live_keys(&store, pattern).await?;
    if replayed {
        let _ = events.send(Event::Replayed);
    }
    while let Some(entry) = changes.next().await {
        let entry = entry?;
        let change = match entry.operation {
            Operation::Put => match serde_json::from_slice(&entry.value) {
                Ok(value) => Some(Change {
                    key: entry.key.clone(),
                    revision: entry.revision,
                    value: Some(value),
                }),
                Err(err) => {
                    tracing::warn!(key = %entry.key, %err, "ignoring a value that is not JSON");
                    None
                }
            },
            Operation::Delete | Operation::Purge => Some(Change {
                key: entry.key.clone(),
                revision: entry.revision,
                value: None,
            }),
        };
        if let Some(change) = change
            && events.send(Event::Change(change)).is_err()
        {
            return Ok(());
        }
        if !replayed && entry.seen_current {
            replayed = true;
            let _ = events.send(Event::Replayed);
        }
    }
    anyhow::bail!("the watch of {pattern} ended")
}

/// Writes a JSON value under `key` and returns the new revision.
pub async fn put_json(store: &Store, key: &str, value: &serde_json::Value) -> anyhow::Result<u64> {
    Ok(store.put(key, value.to_string().into()).await?)
}

/// A message the engine publishes on the bus: a JSON payload (`gst.event`, `event.gst.error`), or raw bytes
/// marked `Content-Type: application/octet-stream` (a tap's JPEG, a meter frame), the way hub clients send a
/// `Uint8Array` (`public/payload.js`).
#[derive(Debug, Clone, PartialEq)]
pub struct Publish {
    pub subject: String,
    pub payload: Vec<u8>,
    /// Marks the payload as bytes (`application/octet-stream`); otherwise it is JSON text.
    pub bytes: bool,
}

impl Publish {
    pub fn json(subject: impl Into<String>, value: &serde_json::Value) -> Self {
        Self {
            subject: subject.into(),
            payload: value.to_string().into_bytes(),
            bytes: false,
        }
    }

    pub fn bytes(subject: impl Into<String>, payload: Vec<u8>) -> Self {
        Self {
            subject: subject.into(),
            payload,
            bytes: true,
        }
    }
}

/// How many stream frames may wait for the writer. Streams (taps, meters) are fire-and-forget: a frame that
/// finds the queue full is dropped rather than queued (AGENTS.md, "Don't hurt a live show").
pub const STREAM_QUEUE: usize = 64;

/// The sending half of the stream queue, cloned into the streaming and bus threads of the pipelines.
pub type Streams = mpsc::Sender<Publish>;

/// Queues a stream frame for the writer, or drops it when the queue is full or closed. Callable from any
/// thread (it never blocks).
pub fn send_stream(streams: &Streams, publish: Publish) {
    let _ = streams.try_send(publish);
}

async fn publish(client: &async_nats::Client, publish: Publish) -> anyhow::Result<()> {
    if publish.bytes {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert("Content-Type", "application/octet-stream");
        client
            .publish_with_headers(publish.subject, headers, publish.payload.into())
            .await?;
    } else {
        client
            .publish(publish.subject, publish.payload.into())
            .await?;
    }
    Ok(())
}

/// Applies the engine's own writes in the order they were queued, one at a time, so the bucket sees a key's
/// values in the order the engine produced them; the engine's publishes (`gst.event`) keep their place
/// among them. Stream frames come through their own bounded queue and go out between those writes. A failed
/// write is logged; the next one still goes.
pub async fn write_all(
    store: Store,
    client: async_nats::Client,
    mut writes: mpsc::UnboundedReceiver<crate::domain::Write>,
    mut streams: mpsc::Receiver<Publish>,
) {
    use crate::domain::Write;
    let mut streams_open = true;
    loop {
        tokio::select! {
            biased;
            write = writes.recv() => {
                let Some(write) = write else { break };
                let result = match &write {
                    Write::Put { key, value } => put_json(&store, key, value).await.map(|_| ()),
                    Write::Delete { key } => store.delete(key).await.map_err(anyhow::Error::from),
                    Write::Publish(message) => publish(&client, message.clone()).await,
                };
                if let Err(err) = result {
                    tracing::warn!(%err, ?write, "cannot write an engine key or message");
                }
            }
            frame = streams.recv(), if streams_open => {
                match frame {
                    Some(frame) => {
                        if let Err(err) = publish(&client, frame).await {
                            tracing::debug!(%err, "cannot publish a stream frame");
                        }
                    }
                    None => streams_open = false,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wildcard_pattern_matches_the_keys_below_its_prefix() {
        assert!(matches_pattern("gst.producer.>", "gst.producer.main"));
        assert!(matches_pattern("gst.producer.>", "gst.producer.main.status"));
        assert!(!matches_pattern("gst.producer.>", "gst.producer."));
        assert!(!matches_pattern("gst.producer.>", "gst.status"));
        assert!(matches_pattern("gst.status", "gst.status"));
        assert!(!matches_pattern("gst.status", "gst.statuses"));
    }
}
