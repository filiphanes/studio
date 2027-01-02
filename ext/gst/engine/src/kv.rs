//! The hub's KV from the engine's side: the hub's storage of the gst domain (gst/**, one storage per domain),
//! reached through the engine's own Zenoh session (`Bus`). `watch` delivers the current values of a key pattern
//! and then every change, in order, to one consumer; it reads them again until it has them all (docs/MESH.md "KV": a
//! failed read is not an empty one). `put_json` writes the engine's own keys, and `write_all`
//! applies the engine's KV writes and its bus messages. The engine keeps one copy of what it holds: the last value
//! of each key it wrote (`Bus::written`) and of each key it found at start and has not written since
//! (`Bus::replayed`, the specs a previous run left). `rewrite_all` puts them back into a new hub's storage (the
//! engine survives the hub; its keys are not persisted, so a restarted hub starts without them) and deletes the
//! stored keys of this node that it holds in neither.
//!
//! Every key under gst/ is written by the engine alone (docs/MESH.md "Rule 1"). Another client (playout) changes
//! the desired state with a request on `set/gst/<kind>/…` (`serve_set`): the engine writes the value and answers
//! `{ ok, value, revision }`, and its spec watch applies it as before; a spec that does not parse or validate is
//! refused (`invalid`, `domain::check_set`) and nothing is written. A status (`gst/<kind>/<id>/status`,
//! `gst/status`, `gst/devices`) is refused (`read-only`). The parameters are the node contract's (`delete`, `merge`,
//! `create`, `lead`, `startAt`) and `settle`; any other is refused (`unsupported`).
//!
//! Several engines share a show as instances (docs/MESH.md "Several instances"): each has a node name (`main` unless
//! set) and its keys are `gst/<node>/…` on the wire. Inside the engine every key is the node-relative `gst/…`;
//! `Bus::wire` and `Bus::local` translate at this edge, so the rest of the engine never sees the node.
//!
//! A revision is the write's Zenoh timestamp (the hub's HLC, NTP64) as a u64: it orders the changes of a key.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use zenoh::bytes::Encoding;
use zenoh::qos::{CongestionControl, Priority};
use zenoh::query::{ConsolidationMode, QueryTarget};
use zenoh::sample::{Sample, SampleKind};

use crate::clock::{ClockSample, local_ms};

/// The engine's Zenoh session. Cheap to clone.
#[derive(Clone)]
pub struct Bus {
    pub session: zenoh::Session,
    /// This instance's node name: its keys are `gst/<node>/…` on the wire.
    node: Arc<str>,
    /// The last value of every key the engine wrote (deleted keys removed), held while writing, so a rewrite
    /// never puts an older value after a newer one.
    written: Arc<tokio::sync::Mutex<BTreeMap<String, serde_json::Value>>>,
    /// The keys the spec watches found stored at start and the engine has not written or deleted since. Locked
    /// after `written` when both are.
    replayed: Arc<tokio::sync::Mutex<BTreeMap<String, serde_json::Value>>>,
}

impl Bus {
    /// Opens a client session to the hub's router (`tcp/127.0.0.1:<port>`).
    pub async fn open(url: &str, node: &str) -> anyhow::Result<Self> {
        let namespace = std::env::var("STUDIO_NAMESPACE").ok().filter(|n| !n.is_empty());
        let mut config = serde_json::json!({
            "mode": "client",
            "connect": { "endpoints": [url] },
            "scouting": { "multicast": { "enabled": false }, "gossip": { "enabled": false } },
        });
        // The session namespace: keys are prefixed with it on the wire and stripped on receipt, so the
        // engine's own keys (gst/…) never contain it.
        if let Some(ns) = &namespace {
            config["namespace"] = serde_json::json!(ns);
        }
        let config = zenoh::Config::from_json5(&config.to_string()).map_err(|err| anyhow::anyhow!("zenoh config: {err}"))?;
        let session = zenoh::open(config).await.map_err(|err| anyhow::anyhow!("{err}"))?;
        Ok(Self { session, node: node.into(), written: Arc::default(), replayed: Arc::default() })
    }

    /// The value the engine holds for `key`: its last write, else what it found stored at start.
    pub async fn current(&self, key: &str) -> Option<serde_json::Value> {
        let written = self.written.lock().await;
        match written.get(key) {
            Some(value) => Some(value.clone()),
            None => self.replayed.lock().await.get(key).cloned(),
        }
    }

    /// A node-relative key (`gst/<rest>`) as it is on the wire (`gst/<node>/<rest>`); any other key unchanged.
    pub fn wire(&self, key: &str) -> String {
        wire_key(&self.node, key)
    }

    /// A wire key as the engine knows it: `gst/<node>/<rest>` → `gst/<rest>`.
    pub fn local(&self, wire: &str) -> String {
        local_key(&self.node, wire)
    }

    /// The first reply to a get on `key` (a queryable such as `clock/time`), as JSON.
    pub async fn request_json(&self, key: &str, timeout: Duration) -> anyhow::Result<serde_json::Value> {
        let replies = self.session.get(key).timeout(timeout).await.map_err(|err| anyhow::anyhow!("{err}"))?;
        match replies.recv_async().await {
            Ok(reply) => match reply.result() {
                Ok(sample) => Ok(serde_json::from_slice(&sample.payload().to_bytes())?),
                Err(err) => anyhow::bail!("{key}: {}", String::from_utf8_lossy(&err.payload().to_bytes())),
            },
            Err(_) => anyhow::bail!("no reply on {key}"),
        }
    }
}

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
    /// A live key whose value is not JSON. It is forwarded instead of dropped so a spec key can become a
    /// permanent spec error rather than silently disappearing.
    Malformed {
        key: String,
        revision: u64,
        message: String,
    },
    /// The history of the pattern has been delivered. Sent once per watch.
    Replayed,
}

pub fn wire_key(node: &str, key: &str) -> String {
    match key.strip_prefix("gst/") {
        Some(rest) => format!("gst/{node}/{rest}"),
        None if key == "gst" => format!("gst/{node}"),
        None => key.to_owned(),
    }
}

pub fn local_key(node: &str, wire: &str) -> String {
    match wire.strip_prefix("gst/").and_then(|rest| rest.strip_prefix(node)).and_then(|rest| rest.strip_prefix('/')) {
        Some(rest) => format!("gst/{rest}"),
        None => wire.to_owned(),
    }
}

/// Whether a pattern (`prefix/**`, or an exact key) names the key. `**` here always has a chunk below it.
#[cfg_attr(not(test), allow(dead_code))]
pub fn matches_pattern(pattern: &str, key: &str) -> bool {
    match pattern.strip_suffix("**") {
        Some(prefix) => key.starts_with(prefix) && key.len() > prefix.len(),
        None => pattern == key,
    }
}

fn revision_of(sample: &Sample) -> u64 {
    sample.timestamp().map(|ts| ts.get_time().as_u64()).unwrap_or(0)
}

/// What a read asks for: the values that the storages hold, or the liveliness tokens that there are.
#[derive(Clone, Copy)]
enum Of {
    Stored,
    Tokens,
}

/// What there is under `wire`, the oldest write first: all of it, or an error. A storage holds its whole domain, so one
/// error among the replies says that keys are missing. A link that is lost leaves no error, neither this engine's nor
/// one between two hubs: the answer just ends. The token of the hub that was answering is gone then.
async fn read(bus: &Bus, of: Of, wire: &str) -> anyhow::Result<Vec<Sample>> {
    let hubs = hub_tokens(bus).await;
    anyhow::ensure!(!hubs.is_empty(), "cannot read {wire}: no hub has its storages up");
    let replies = match of {
        Of::Stored => {
            let get = bus.session.get(wire).target(QueryTarget::BestMatching).consolidation(ConsolidationMode::None);
            get.timeout(Duration::from_secs(10)).await
        }
        Of::Tokens => bus.session.liveliness().get(wire).timeout(Duration::from_secs(2)).await,
    }
    .map_err(|err| anyhow::anyhow!("cannot read {wire}: {err}"))?;
    let mut found = Vec::new();
    while let Ok(reply) = replies.recv_async().await {
        match reply.into_result() {
            Ok(sample) if sample.kind() == SampleKind::Put => found.push(sample),
            Ok(_) => {}
            Err(err) => anyhow::bail!("cannot read {wire}: {}", String::from_utf8_lossy(&err.payload().to_bytes())),
        }
    }
    anyhow::ensure!(hubs.is_subset(&hub_tokens(bus).await), "cannot read {wire}: a hub was lost meanwhile");
    found.sort_by_key(revision_of);
    Ok(found)
}

/// `read`, made again until it succeeds. The engine must not start on a part: it would take the rest for deleted, or a
/// name that another engine holds for free.
async fn read_all(bus: &Bus, of: Of, wire: &str) -> Vec<Sample> {
    let mut said = String::new();
    loop {
        match read(bus, of, wire).await {
            Ok(found) => return found,
            Err(err) => {
                let err = err.to_string();
                if err != said {
                    tracing::warn!("{err}; reading it again");
                }
                said = err;
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// The liveliness tokens under `wire`, once an answer with all of them has come.
pub async fn tokens(bus: &Bus, wire: &str) -> Vec<String> {
    read_all(bus, Of::Tokens, wire).await.iter().map(|token| token.key_expr().as_str().to_owned()).collect()
}

/// Watches `pattern` until the consumer goes away: the stored values first (oldest write first), then
/// `Replayed`, then every change. A subscriber is declared before the storage is read and the samples it gets
/// meanwhile follow the stored ones, so nothing falls between; a sample older than what a key already
/// delivered is dropped. A watch that ends is returned as an error.
pub async fn watch(bus: Bus, pattern: &str, events: mpsc::UnboundedSender<Event>) -> anyhow::Result<()> {
    let wire = &bus.wire(pattern);
    let (live_tx, mut live) = mpsc::unbounded_channel::<Sample>();
    let _subscriber = bus
        .session
        .declare_subscriber(wire)
        .callback(move |sample| {
            let _ = live_tx.send(sample);
        })
        .await
        .map_err(|err| anyhow::anyhow!("cannot subscribe to {wire}: {err}"))?;
    let stored = read_all(&bus, Of::Stored, wire).await;
    if pattern.starts_with("gst/") {
        let mut replayed = bus.replayed.lock().await;
        for sample in &stored {
            if let Ok(value) = serde_json::from_slice(&sample.payload().to_bytes()) {
                replayed.insert(bus.local(sample.key_expr().as_str()), value);
            }
        }
    }
    let mut last: HashMap<String, u64> = HashMap::new();
    let emit = |sample: Sample, last: &mut HashMap<String, u64>| -> bool {
        let key = bus.local(sample.key_expr().as_str());
        let revision = revision_of(&sample);
        if last.get(&key).is_some_and(|seen| *seen >= revision) {
            return true;
        }
        last.insert(key.clone(), revision);
        let event = match sample.kind() {
            SampleKind::Put => match serde_json::from_slice(&sample.payload().to_bytes()) {
                Ok(value) => Event::Change(Change { key, revision, value: Some(value) }),
                Err(err) => {
                    tracing::warn!(key = %key, %err, "a KV value is not JSON");
                    Event::Malformed { key, revision, message: err.to_string() }
                }
            },
            SampleKind::Delete => Event::Change(Change { key, revision, value: None }),
        };
        events.send(event).is_ok()
    };
    for sample in stored {
        if !emit(sample, &mut last) {
            return Ok(());
        }
    }
    while let Ok(sample) = live.try_recv() {
        if !emit(sample, &mut last) {
            return Ok(());
        }
    }
    if events.send(Event::Replayed).is_err() {
        return Ok(());
    }
    while let Some(sample) = live.recv().await {
        if !emit(sample, &mut last) {
            return Ok(());
        }
    }
    anyhow::bail!("the watch of {pattern} ended")
}

/// Writes a JSON value under `key` with a timestamp from the session and returns it as the revision.
pub async fn put_json(bus: &Bus, key: &str, value: &serde_json::Value) -> anyhow::Result<u64> {
    let mut written = bus.written.lock().await;
    let ts = put_raw(bus, key, value).await?;
    written.insert(key.to_owned(), value.clone());
    bus.replayed.lock().await.remove(key);
    Ok(ts)
}

async fn put_raw(bus: &Bus, key: &str, value: &serde_json::Value) -> anyhow::Result<u64> {
    let ts = bus.session.new_timestamp();
    bus.session
        .put(bus.wire(key), value.to_string())
        .encoding(Encoding::APPLICATION_JSON)
        .congestion_control(CongestionControl::Block)
        .timestamp(ts)
        .await
        .map_err(|err| anyhow::anyhow!("{err}"))?;
    Ok(ts.get_time().as_u64())
}

/// Puts every key the engine holds again (a new hub's storage starts without them) and deletes the stored keys
/// of this node it holds in neither map: it is their only writer, so what it holds is the truth. Returns how many
/// it wrote and how many it deleted. When the read fails, nothing is deleted.
pub async fn rewrite_all(bus: &Bus) -> (usize, usize) {
    let written = bus.written.lock().await;
    let replayed = bus.replayed.lock().await;
    let mut n = 0;
    for (key, value) in replayed.iter().filter(|(key, _)| !written.contains_key(*key)).chain(written.iter()) {
        match put_raw(bus, key, value).await {
            Ok(_) => n += 1,
            Err(err) => tracing::warn!(%err, key = %key, "cannot write an engine key again"),
        }
    }
    let mut gone = 0;
    for key in stored_keys(bus).await {
        if written.contains_key(&key) || replayed.contains_key(&key) {
            continue;
        }
        let ts = bus.session.new_timestamp();
        match bus.session.delete(bus.wire(&key)).timestamp(ts).await {
            Ok(()) => gone += 1,
            Err(err) => tracing::warn!(%err, key = %key, "cannot delete a key the engine no longer holds"),
        }
    }
    (n, gone)
}

/// The node-relative keys the storages hold under this node (`gst/<node>/**`); none when the read fails.
async fn stored_keys(bus: &Bus) -> BTreeSet<String> {
    let stored = read(bus, Of::Stored, &bus.wire("gst/**")).await.unwrap_or_default();
    stored.iter().map(|sample| bus.local(sample.key_expr().as_str())).collect()
}

/// The service tokens (svc/studio-agent/<zid>) of the show's hubs, which each declares once its storages are up. Empty
/// when no hub has one yet, and when the link is lost. They come in any order, which changes from one answer to the next.
pub async fn hub_tokens(bus: &Bus) -> BTreeSet<String> {
    let mut hubs = BTreeSet::new();
    let Ok(replies) = bus.session.liveliness().get("svc/studio-agent/*").timeout(Duration::from_millis(900)).await else { return hubs };
    while let Ok(reply) = replies.recv_async().await {
        if let Ok(token) = reply.result() {
            hubs.insert(token.key_expr().as_str().to_owned());
        }
    }
    hubs
}

/// Follows the hubs' service tokens (a new zid is a new hub process) and writes the engine's keys again when one
/// appears that was not there before. `hubs` are those seen before the engine read its keys: one that came up since may
/// lack them, and so may one that had no token yet, as a hub takes clients before its storages are up.
/// Polled: a client sees the token of the router it reconnected to only by asking.
pub async fn follow_hub(bus: Bus, mut hubs: BTreeSet<String>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tick.tick().await;
        let now = hub_tokens(&bus).await;
        if now.is_empty() {
            continue;
        }
        if let Some(hub) = now.difference(&hubs).next() {
            let (n, gone) = rewrite_all(&bus).await;
            tracing::info!(%hub, keys = n, removed = gone, "a new hub is up: wrote the engine's keys again and removed those it no longer holds");
        }
        hubs = now;
    }
}

/// A message the engine publishes on the bus: a JSON payload (`event/gst/error`), or raw bytes with the encoding
/// `application/octet-stream` (a tap's JPEG, a meter frame), the way hub clients send a `Uint8Array`
/// (`public/payload.js`). `subject` is the bus key (Zenoh key expression) it goes to.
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

/// An event (`event/…`, JSON) as it goes on the wire: its `address`, a node-relative key inside the engine, names
/// this node's key (`gst/<node>/…`), and an event with no address gets the node itself (`gst/<node>`), so a reader
/// of `event/gst/*` can tell which engine of the show it came from. Any other payload is unchanged.
pub fn wire_event(node: &str, subject: &str, payload: Vec<u8>) -> Vec<u8> {
    if !subject.starts_with("event/") {
        return payload;
    }
    let Ok(serde_json::Value::Object(mut event)) = serde_json::from_slice::<serde_json::Value>(&payload) else {
        return payload;
    };
    let address = match event.get("address").and_then(serde_json::Value::as_str) {
        Some(address) => wire_key(node, address),
        None => wire_key(node, "gst"),
    };
    event.insert("address".into(), serde_json::Value::String(address));
    serde_json::Value::Object(event).to_string().into_bytes()
}

async fn publish(bus: &Bus, publish: Publish) -> anyhow::Result<()> {
    // Meters and taps are streams: high rate, each frame worthless on its own, so they sit below state and
    // commands and are dropped when the link cannot take them. JSON bus messages are events: kept, in order.
    let (encoding, congestion, priority) = if publish.bytes {
        (Encoding::APPLICATION_OCTET_STREAM, CongestionControl::Drop, Priority::DataLow)
    } else {
        (Encoding::APPLICATION_JSON, CongestionControl::Block, Priority::Data)
    };
    let payload = if publish.bytes { publish.payload } else { wire_event(&bus.node, &publish.subject, publish.payload) };
    bus.session
        .put(bus.wire(&publish.subject), payload)
        .encoding(encoding)
        .congestion_control(congestion)
        .priority(priority)
        .await
        .map_err(|err| anyhow::anyhow!("{err}"))
}

/// Writes one of the engine's own keys: a value, or a deletion (`None`). Returns the write's revision.
async fn write_key(bus: &Bus, key: &str, value: Option<&serde_json::Value>) -> anyhow::Result<u64> {
    match value {
        Some(value) => put_json(bus, key, value).await,
        None => {
            let mut written = bus.written.lock().await;
            let ts = bus.session.new_timestamp();
            bus.session.delete(bus.wire(key)).timestamp(ts).await.map_err(|err| anyhow::anyhow!("{err}"))?;
            written.remove(key);
            bus.replayed.lock().await.remove(key);
            Ok(ts.get_time().as_u64())
        }
    }
}

/// A refused request: its code (public/codes.js) and message.
pub type Refusal = (&'static str, String);

/// The parameters a set request may carry (docs/MESH.md "Rule 1"); any other is refused (`unsupported`).
const SET_PARAMETERS: [&str; 7] = ["delete", "merge", "create", "check", "lead", "startAt", "settle"];

/// How far ahead a set request may be scheduled (`startAt=<show ms>`), as in sdk/node/schedule.js.
const MAX_SCHEDULE_MS: f64 = 60_000.0;

/// When a set request runs, in show ms: `None` on arrival (no `startAt`, or one already past).
pub fn starts_at(start_at: Option<&str>, now_ms: f64) -> Result<Option<f64>, Refusal> {
    let Some(text) = start_at else { return Ok(None) };
    let at = text.parse::<f64>().ok().filter(|at| at.is_finite()).ok_or_else(|| ("invalid", format!("startAt {text:?} is not a hub time in ms")))?;
    let ahead = at - now_ms;
    if ahead > MAX_SCHEDULE_MS {
        return Err(("invalid", format!("startAt is {:.0} s ahead (at most {:.0} s)", ahead / 1000.0, MAX_SCHEDULE_MS / 1000.0)));
    }
    Ok((ahead > 0.0).then_some(at))
}

/// `patch` applied to `target` as a JSON Merge Patch (RFC 7386): objects merge, a null field removes, anything
/// else replaces.
pub fn merge_patch(target: &mut serde_json::Value, patch: &serde_json::Value) {
    let serde_json::Value::Object(fields) = patch else {
        *target = patch.clone();
        return;
    };
    if !target.is_object() {
        *target = serde_json::Value::Object(serde_json::Map::new());
    }
    let object = target.as_object_mut().expect("an object");
    for (name, value) in fields {
        if value.is_null() {
            object.remove(name);
        } else {
            merge_patch(object.entry(name.clone()).or_insert(serde_json::Value::Null), value);
        }
    }
}

/// Whether a set request may change `key`: `Ok`, or the refusal's code and message. These are the keys of the manifest (its
/// `properties`, without the node), the read-only ones apart. Any other is refused, as every owner does (docs/MESH.md "Rule 1"):
/// a misspelt one would be stored, answered with "ok" and never read.
pub fn settable(key: &str) -> Result<(), Refusal> {
    let chunks: Vec<&str> = key.split('/').collect();
    if !chunks.iter().all(|c| !c.is_empty() && !c.contains('*') && !c.chars().any(|ch| ch.is_whitespace() || matches!(ch, '$' | '?' | '#'))) {
        return Err(("invalid", format!("{key:?} is not a key")));
    }
    match chunks[..] {
        ["gst", "producer" | "channel" | "consumer" | "capture" | "sampler", _]
        | ["gst", "producer", _, "transport" | "volume" | "uniforms"]
        | ["gst", "channel", _, "master"]
        | ["gst", "channel", _, "layer", _] => Ok(()),
        ["gst", "status" | "devices"] | ["gst", "producer" | "channel" | "consumer" | "capture" | "sampler", _, "status"] => {
            Err(("read-only", format!("{key} is read-only")))
        }
        _ => Err(("invalid", format!("{key} is not a key of gst: its manifest declares no such property"))),
    }
}

/// The controller a write of `key` belongs to: the value's `owner`, else the owner of the spec it is below (a
/// transport, a runtime record, a deletion), as the engine last wrote it.
async fn owner_of(bus: &Bus, key: &str, value: Option<&serde_json::Value>) -> Option<String> {
    if let Some(owner) = value.and_then(|v| v.get("owner")).and_then(serde_json::Value::as_str) {
        return Some(owner.to_string());
    }
    let spec: String = key.split('/').take(3).collect::<Vec<_>>().join("/");
    let written = bus.written.lock().await;
    written.get(&spec).and_then(|v| v.get("owner")).and_then(serde_json::Value::as_str).map(str::to_string)
}

/// The longest a set request waits for its unit's build (`settle=<ms>`).
const SETTLE_MAX_MS: u64 = 30_000;
/// The states a unit's build ends in, for a set request that waits for it.
const SETTLED: [&str; 4] = ["playing", "paused", "idle", "error"];

/// A set request that waits for its unit's build: the statuses of that unit since before the write.
struct Settle {
    _subscriber: zenoh::pubsub::Subscriber<()>,
    statuses: mpsc::UnboundedReceiver<serde_json::Value>,
    revision: u64,
    wait: Duration,
}

/// What a set request is answered with: now, or once its unit's build settles.
enum SetReply {
    Now(serde_json::Value),
    Settle(serde_json::Value, Settle),
}

/// The first status of the written spec (`revision`) in a settled state, else the last one of it when the wait
/// ends; with whether it settled.
async fn settle(mut settle: Settle) -> (Option<serde_json::Value>, bool) {
    let want = serde_json::json!(settle.revision.to_string());
    let deadline = tokio::time::sleep(settle.wait);
    tokio::pin!(deadline);
    let mut last = None;
    loop {
        tokio::select! {
            status = settle.statuses.recv() => match status {
                Some(status) if status["revision"] == want => {
                    if SETTLED.contains(&status["state"].as_str().unwrap_or_default()) {
                        return (Some(status), true);
                    }
                    last = Some(status);
                }
                Some(_) => {}
                None => return (last, false),
            },
            _ = &mut deadline => return (last, false),
        }
    }
}

/// One set request: the key, the value (`None` deletes) from its payload and parameters, written by the engine
/// unless it comes from a controller that does not lead (fencing). `merge` applies the payload to the current value
/// as a merge patch; `create` is refused (`exists`) when the key holds a value. `check` only asks whether it would be
/// accepted: nothing is written, and the reply has the value and a null revision. With `settle=<ms>`, a spec's reply
/// waits (up to `SETTLE_MAX_MS`) until its unit is built or has failed, and carries that status. Every accepted set
/// is a write with a new revision, the same value again too.
async fn set_one(bus: &Bus, leaders: &crate::fence::Leaders, query: &zenoh::query::Query) -> Result<SetReply, Refusal> {
    let wire = query.key_expr().as_str();
    let key = &bus.local(wire.strip_prefix("set/").unwrap_or(wire));
    let parameters = query.parameters();
    if let Some((name, _)) = parameters.iter().find(|(name, _)| !SET_PARAMETERS.contains(name)) {
        return Err(("unsupported", format!("{key}: no parameter {name:?} (one of {})", SET_PARAMETERS.join(", "))));
    }
    settable(key)?;
    let (delete, merge, create) = (parameters.contains_key("delete"), parameters.contains_key("merge"), parameters.contains_key("create"));
    if delete && (merge || create) {
        return Err(("invalid", format!("{key}: delete takes no merge or create")));
    }
    let value = if delete {
        None
    } else {
        let payload = match query.payload() {
            None => serde_json::Value::Null,
            Some(payload) => serde_json::from_slice(&payload.to_bytes()).map_err(|err| ("invalid", format!("{key}: not JSON ({err})")))?,
        };
        let current = bus.current(key).await;
        if create && current.as_ref().is_some_and(|v| !v.is_null()) {
            return Err(("exists", format!("{key} exists")));
        }
        if merge {
            if !payload.is_object() {
                return Err(("invalid", format!("{key}: a merge is an object")));
            }
            let mut merged = current.unwrap_or(serde_json::Value::Null);
            merge_patch(&mut merged, &payload);
            Some(merged)
        } else {
            Some(payload)
        }
    };
    crate::domain::check_set(key, value.as_ref()).map_err(|message| ("invalid", format!("{key}: {message}")))?;
    let owner = owner_of(bus, key, value.as_ref()).await;
    let leader = owner.as_deref().and_then(|owner| leaders.leader(owner));
    crate::fence::check(owner.as_deref(), leader.as_deref(), parameters.get("lead")).map_err(|(code, message)| (code, format!("{key}: {message}")))?;
    if parameters.contains_key("check") {
        return Ok(SetReply::Now(serde_json::json!({ "ok": true, "value": value, "revision": null })));
    }
    let wait = match parameters.get("settle") {
        None => None,
        Some(ms) => Some(ms.parse::<u64>().map_err(|_| ("invalid", format!("{key}: settle is a number of milliseconds")))?.min(SETTLE_MAX_MS)),
    };
    let is_spec = matches!(crate::domain::UnitKey::parse(key), Some((_, None)));
    // Only a spec that builds something waits: a deletion, a null, or a key below a unit answers at once.
    let wait = wait.filter(|_| is_spec && value.as_ref().is_some_and(|v| !v.is_null()));
    // The unit's statuses are followed from before the write, so none of the new spec's can be missed.
    let statuses = match wait {
        None => None,
        Some(_) => {
            let (tx, rx) = mpsc::unbounded_channel();
            let subscriber = bus
                .session
                .declare_subscriber(bus.wire(&format!("{key}/status")))
                .callback(move |sample| {
                    if let Ok(status) = serde_json::from_slice(&sample.payload().to_bytes()) {
                        let _ = tx.send(status);
                    }
                })
                .await
                .map_err(|err| ("failed", format!("{key}: {err}")))?;
            Some((subscriber, rx))
        }
    };
    let revision = write_key(bus, key, value.as_ref()).await.map_err(|err| ("failed", format!("{key}: {err}")))?;
    let body = serde_json::json!({ "ok": true, "value": value.unwrap_or(serde_json::Value::Null), "revision": revision.to_string() });
    Ok(match (statuses, wait) {
        (Some((subscriber, statuses)), Some(ms)) => SetReply::Settle(body, Settle { _subscriber: subscriber, statuses, revision, wait: Duration::from_millis(ms) }),
        _ => SetReply::Now(body),
    })
}

/// Runs one set request and answers it.
async fn answer_set(bus: &Bus, leaders: &crate::fence::Leaders, query: zenoh::query::Query) {
    let reply = set_one(bus, leaders, &query).await;
    let sent = match reply {
        Ok(SetReply::Now(body)) => query.reply(query.key_expr().clone(), body.to_string()).encoding(Encoding::APPLICATION_JSON).await,
        Ok(SetReply::Settle(mut body, wait)) => {
            // The wait is the request's own: the next set is taken at once.
            tokio::spawn(async move {
                let (status, settled) = settle(wait).await;
                body["status"] = status.unwrap_or(serde_json::Value::Null);
                body["settled"] = serde_json::json!(settled);
                if let Err(err) = query.reply(query.key_expr().clone(), body.to_string()).encoding(Encoding::APPLICATION_JSON).await {
                    tracing::warn!(%err, key = %query.key_expr(), "cannot answer a set request");
                }
            });
            return;
        }
        Err(refusal) => return refuse_set(&query, refusal).await,
    };
    if let Err(err) = sent {
        tracing::warn!(%err, key = %query.key_expr(), "cannot answer a set request");
    }
}

async fn refuse_set(query: &zenoh::query::Query, (code, message): Refusal) {
    let body = serde_json::json!({ "message": message, "code": code }).to_string();
    if let Err(err) = query.reply_err(body).encoding(Encoding::APPLICATION_JSON).await {
        tracing::warn!(%err, key = %query.key_expr(), "cannot answer a set request");
    }
}

/// Serves `set/gst/<node>/**` for the life of the engine, one request at a time, in arrival order. One with a
/// `startAt` is held until that instant of the show clock (those of one instant in arrival order); before the first
/// clock sample there is no show time, and it runs on arrival.
pub async fn serve_set(bus: Bus, leaders: crate::fence::Leaders, clock: watch::Receiver<Option<ClockSample>>) -> anyhow::Result<()> {
    let key = format!("set/{}", bus.wire("gst/**"));
    let queryable = bus.session.declare_queryable(&key).await.map_err(|err| anyhow::anyhow!("cannot declare {key}: {err}"))?;
    let now_ms = || clock.borrow().map(|sample| local_ms() + sample.offset_ms);
    let mut held: std::collections::VecDeque<(f64, zenoh::query::Query)> = Default::default();
    loop {
        while let Some(now) = now_ms()
            && held.front().is_some_and(|(at, _)| *at <= now)
        {
            let (_, query) = held.pop_front().expect("a held request");
            answer_set(&bus, &leaders, query).await;
        }
        // At least a millisecond (the timer's own step), so an early wake-up does not spin.
        let wait = held.front().map(|(at, _)| Duration::from_secs_f64((at - now_ms().unwrap_or(*at)).max(1.0) / 1000.0));
        let query = tokio::select! {
            query = queryable.recv_async() => match query { Ok(query) => query, Err(_) => return Ok(()) },
            _ = tokio::time::sleep(wait.unwrap_or_default()), if wait.is_some() => continue,
        };
        let when = now_ms().map_or(Ok(None), |now| starts_at(query.parameters().get("startAt"), now));
        match when {
            Ok(None) => answer_set(&bus, &leaders, query).await,
            Ok(Some(at)) => held.insert(held.partition_point(|(other, _)| *other <= at), (at, query)),
            Err(refusal) => refuse_set(&query, refusal).await,
        }
    }
}

/// Applies the engine's own writes in the order they were queued, one at a time, so the storage sees a key's
/// values in the order the engine produced them; the engine's publishes (`event/gst/error`) keep their place
/// among them. Stream frames come through their own bounded queue and go out between those writes. A failed
/// key write is retried with its latest value: the engine dedupes statuses, so dropping it would lose that
/// status until the next change.
pub async fn write_all(
    bus: Bus,
    mut writes: mpsc::UnboundedReceiver<crate::domain::Write>,
    mut streams: mpsc::Receiver<Publish>,
) {
    use crate::domain::Write;
    use std::collections::BTreeMap;
    use tokio::time::{Duration, Instant};

    /// When a failed key write is tried again.
    const RETRY: Duration = Duration::from_secs(1);

    let mut retries: BTreeMap<String, Option<serde_json::Value>> = BTreeMap::new();
    let mut retry_at: Option<Instant> = None;
    let mut streams_open = true;
    loop {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(retry_at.unwrap_or_else(Instant::now)), if retry_at.is_some() => {
                let pending = std::mem::take(&mut retries);
                for (key, value) in pending {
                    if let Err(err) = write_key(&bus, &key, value.as_ref()).await {
                        tracing::warn!(%err, key = %key, "cannot write an engine key; retrying its latest value");
                        retries.insert(key, value);
                    }
                }
                retry_at = if retries.is_empty() { None } else { Some(Instant::now() + RETRY) };
            }
            write = writes.recv() => {
                let Some(write) = write else { break };
                match &write {
                    Write::Put { key, value } => match put_json(&bus, key, value).await {
                        Ok(_) => {
                            retries.remove(key);
                        }
                        Err(err) => {
                            tracing::warn!(%err, key = %key, "cannot write an engine key; retrying its latest value");
                            retries.insert(key.clone(), Some(value.clone()));
                            retry_at.get_or_insert_with(|| Instant::now() + RETRY);
                        }
                    },
                    Write::Delete { key } => match write_key(&bus, key, None).await {
                        Ok(_) => {
                            retries.remove(key);
                        }
                        Err(err) => {
                            tracing::warn!(%err, key = %key, "cannot delete an engine key; retrying");
                            retries.insert(key.clone(), None);
                            retry_at.get_or_insert_with(|| Instant::now() + RETRY);
                        }
                    },
                    Write::Publish(message) => {
                        if let Err(err) = publish(&bus, message.clone()).await {
                            tracing::warn!(%err, ?write, "cannot write an engine key or message");
                        }
                    }
                }
            }
            frame = streams.recv(), if streams_open => {
                match frame {
                    Some(frame) => {
                        if let Err(err) = publish(&bus, frame).await {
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
#[path = "tests/kv.rs"]
mod tests;
