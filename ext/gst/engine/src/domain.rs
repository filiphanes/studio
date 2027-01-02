//! The domain engine: Producers, Channels, Consumers, Captures and Samplers, in one engine.
//!
//! The KV namespaces are one per primitive:
//!
//! | key | primitive | status |
//! | --- | --- | --- |
//! | `gst/producer/<id>` | a source pipeline (`producer.rs`) | `gst/producer/<id>/status` |
//! | `gst/channel/<id>` | a stage and mixer (`channel.rs`) | `gst/channel/<id>/status` |
//! | `gst/consumer/<id>` | an output or a WHEP relay (`consumer.rs`) | `gst/consumer/<id>/status` |
//! | `gst/capture/<id>` | an audio device recorded by track (`capture.rs`) | `gst/capture/<id>/status` |
//! | `gst/sampler/<id>` | the colors of a picture's areas (`sampler.rs`) | `gst/sampler/<id>/status` |
//!
//! Below each spec: `.transport` and `.volume` (producers) and `.layer.<n>` / `.master` (a channel's typed
//! runtime records). Nothing else is read: the engine writes its own `.status` keys, and their own changes are
//! ignored here.
//!
//! Reconciliation is domain-level, never a graph diff: a Producer or Consumer whose spec changed is replaced
//! (NULL, drop, spawn), a Channel hot-plugs only the layer branches whose source changed (`Channel::reconcile`), a
//! Capture whose device stays the same goes on while its recording begins or ends (`Capture::change`), and a Sampler whose
//! picture stays the same goes on with other areas (`Sampler::change`).
//! A unit that fails goes to NULL and is retried after 2, 5, then 10 s while the rest keep running. An owner
//! (`ext.<id>`) that is `disabled` or `stopped` idles its units until it runs again.
//!
//! The queue never waits for a pipeline to stop. A unit that is torn down hands its pipeline to a retire thread
//! (an SRT sink takes about a second to reach NULL, and a TAKE on another channel must not wait for it); a new
//! build of the same key waits for that thread (`Input::Retired`), because it reuses the old one's inter names,
//! ports and devices.
//!
//! A unit's `.status` is its whole story: state, error and end of stream (`eos`) are fields of it, and its owner
//! derives anything else from them. Errors and warnings are also logged; a missing element factory is the hub's
//! `event/gst/error`. Channels publish their meter frames and loudness JSON as streams (dropped when nobody
//! listens, never queued for a slow client).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;
use serde_json::{Value as Json, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::capture::{self, Capture, CaptureSpec};
use crate::channel::Channel;
use crate::clock::{ClockSample, local_ms};
use crate::consumer::Consumer;
use crate::holds::{Holds, PropTarget};
use crate::kv::{Change, Event, Publish, Streams, send_stream};
use crate::files::Files;
use crate::owner::{self, Owners};
use crate::producer::{DELIVERS, Producer};
use crate::rtsp::{self, MountSpec};
use crate::sampler::{Sampler, SamplerSpec};
use crate::spec_error::SpecError;
use crate::streams::{FrameStats, Loudness, LoudnessSpec, METER_PERIOD, Meter, MeterSpec, STATS_PERIOD, level_db};
use crate::transport::{self, Follow};
use crate::tween::Timeline;
use crate::webrtc;

/// Everything the engine reacts to, in one queue: KV changes, owners' records, pipeline buses, retries,
/// transport ticks and shutdown.
#[derive(Debug)]
pub enum Input {
    Kv(Event),
    Owner(Event),
    /// Whether an instance of an owner leads (its leader tokens, fence.rs): a leading owner is never idle.
    Leading {
        owner: String,
        leading: bool,
    },
    /// Whether the agent with session `zid` is up (its token `svc/studio-agent/<zid>`, owner.rs): its records of the
    /// owners count only while it is.
    Agent {
        zid: String,
        alive: bool,
    },
    Pipeline {
        unit: UnitKey,
        generation: u64,
        message: PipelineMessage,
    },
    Retry {
        unit: UnitKey,
        generation: u64,
    },
    /// A pipeline handed to a retire thread is at NULL and dropped; a build of its key may start.
    Retired {
        unit: UnitKey,
    },
    /// A Capture's status has news: the device's format, a recording that began, ended or failed (capture.rs).
    Captured {
        unit: UnitKey,
        generation: u64,
    },
    /// The machine's monitors have changed (screen.rs).
    Displays,
    /// A transport drift check of a producer.
    Tick {
        producer: String,
        epoch: u64,
    },
    /// Every initial replay (the owners and the five spec patterns) is in the queue. Sent by `main` once
    /// all the watch replay markers have been forwarded, so the engine never announces ready with only one
    /// namespace replayed.
    InitialReplayComplete,
    Shutdown {
        done: oneshot::Sender<()>,
    },
}

impl Input {
    /// What the input is about, for the slow-input warning.
    fn describe(&self) -> String {
        match self {
            Self::Kv(Event::Change(change)) | Self::Owner(Event::Change(change)) => {
                change.key.clone()
            }
            Self::Kv(event) | Self::Owner(event) => format!("{event:?}"),
            Self::Leading { owner, leading } => format!("lead/{owner}: {leading}"),
            Self::Agent { zid, alive } => format!("svc/studio-agent/{zid}: {alive}"),
            Self::Pipeline { unit, message, .. } => {
                let kind = match message {
                    PipelineMessage::State(_) => "state",
                    PipelineMessage::Delivers => "delivers",
                    PipelineMessage::SegmentDone { .. } => "segment done",
                    PipelineMessage::Eos => "eos",
                    PipelineMessage::Error { .. } => "error",
                    PipelineMessage::Warning { .. } => "warning",
                };
                format!("{} {kind}", unit.spec_key())
            }
            Self::Retry { unit, .. } => format!("{} retry", unit.spec_key()),
            Self::Retired { unit } => format!("{} retired", unit.spec_key()),
            Self::Captured { unit, .. } => format!("{} news", unit.spec_key()),
            Self::Displays => "displays".into(),
            Self::Tick { producer, .. } => format!("gst/producer/{producer} tick"),
            Self::InitialReplayComplete => "initial replay".into(),
            Self::Shutdown { .. } => "shutdown".into(),
        }
    }
}

/// A transport seek the pipeline refused is tried again after this long, this many times in a row, then on each
/// tick (`Engine::seek_transport`).
const SEEK_RETRY_MS: u64 = 20;
const SEEK_RETRIES: u32 = 10;

/// An input that holds the queue this long is logged: two frames at 50 fps.
const SLOW_INPUT: Duration = Duration::from_millis(40);
/// A pipeline that takes this long to reach NULL on its retire thread is logged.
const SLOW_RETIRE: Duration = Duration::from_millis(250);
/// A build of the same key waits this long for the old pipeline. One that hangs in its plugin never gets to NULL (`vtenc_h264_hw`
/// locks itself out when it is closed with pictures on their way); it is left behind, and its thread with it.
const RETIRE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq)]
pub enum PipelineMessage {
    State(gst::State),
    /// A Producer's source has delivered (`Producer::delivers`).
    Delivers,
    /// The source has read a segment to its end at `position` (s), which plays a little later (`transport::Round`).
    SegmentDone {
        seqnum: gst::Seqnum,
        position: Option<f64>,
    },
    Eos,
    Error {
        message: String,
        element: Option<String>,
    },
    Warning {
        message: String,
        element: Option<String>,
    },
}

/// A write of one of the engine's keys, or a message it publishes. `kv::write_all` applies them in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Write {
    Put {
        key: String,
        value: Json,
    },
    /// Removes one of the engine's own keys (a deleted spec's status).
    Delete {
        key: String,
    },
    Publish(Publish),
}

pub const ENGINE_ERROR_SUBJECT: &str = "event/gst/error";

const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
];

fn retry_delay(failures: u32) -> Duration {
    RETRY_DELAYS[(failures.max(1) as usize - 1).min(RETRY_DELAYS.len() - 1)]
}

/// A spec error the engine reports once: retrying the same value cannot help.
fn invalid_spec(err: impl std::fmt::Display) -> anyhow::Error {
    SpecError(err.to_string()).into()
}

/// Expands a typed channel runtime record into the internal prop groups: `pads` is element → pad → group, and
/// `elements` is element → group. Both map to the same targets the engine applies to live elements and pads.
fn expand_runtime(value: &Json) -> BTreeMap<PropTarget, Json> {
    let mut out = BTreeMap::new();
    if let Some(pads) = value.get("pads").and_then(Json::as_object) {
        for (element, pad_map) in pads {
            let Some(pad_map) = pad_map.as_object() else {
                continue;
            };
            for (pad, groups) in pad_map {
                let Some(groups) = groups.as_object() else {
                    continue;
                };
                for (group, group_value) in groups {
                    out.insert(
                        PropTarget {
                            element: element.clone(),
                            pad: Some(pad.clone()),
                            group: group.clone(),
                        },
                        group_value.clone(),
                    );
                }
            }
        }
    }
    if let Some(elements) = value.get("elements").and_then(Json::as_object) {
        for (element, groups) in elements {
            let Some(groups) = groups.as_object() else {
                continue;
            };
            for (group, group_value) in groups {
                out.insert(
                    PropTarget {
                        element: element.clone(),
                        pad: None,
                        group: group.clone(),
                    },
                    group_value.clone(),
                );
            }
        }
    }
    out
}

/// Which primitive a key names, with its id.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum UnitKey {
    Producer(String),
    Channel(String),
    Consumer(String),
    Capture(String),
    Sampler(String),
}

impl UnitKey {
    /// `gst/<kind>/<id>[/<below>]`.
    pub fn parse(key: &str) -> Option<(Self, Option<&str>)> {
        let rest = key.strip_prefix("gst/")?;
        let (kind, rest) = rest.split_once('/')?;
        let (id, below) = match rest.split_once('/') {
            Some((id, below)) => (id, Some(below)),
            None => (rest, None),
        };
        if id.is_empty() {
            return None;
        }
        let key = match kind {
            "producer" => Self::Producer(id.to_string()),
            "channel" => Self::Channel(id.to_string()),
            "consumer" => Self::Consumer(id.to_string()),
            "capture" => Self::Capture(id.to_string()),
            "sampler" => Self::Sampler(id.to_string()),
            _ => return None,
        };
        Some((key, below))
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Producer(_) => "producer",
            Self::Channel(_) => "channel",
            Self::Consumer(_) => "consumer",
            Self::Capture(_) => "capture",
            Self::Sampler(_) => "sampler",
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Self::Producer(id) | Self::Channel(id) | Self::Consumer(id) | Self::Capture(id) | Self::Sampler(id) => id,
        }
    }

    /// `gst/<kind>/<id>`: the spec key, the prop-group namespace and the event address.
    pub fn spec_key(&self) -> String {
        format!("gst/{}/{}", self.kind(), self.id())
    }

    pub fn status_key(&self) -> String {
        format!("gst/{}/{}/status", self.kind(), self.id())
    }
}

/// The spec's own id must be the id its KV key names: both become one unit.
fn ensure_spec_id(kind: &str, key_id: &str, spec_id: &str) -> anyhow::Result<()> {
    if key_id != spec_id {
        return Err(invalid_spec(format!(
            "{kind} spec id {spec_id:?} does not match its key gst.{kind}.{key_id}"
        )));
    }
    Ok(())
}

/// A pipeline's `studio-file:` references must be well formed (files.rs).
fn check_files(pipeline: &str) -> anyhow::Result<()> {
    crate::files::named(pipeline).map(|_| ()).map_err(invalid_spec)
}

fn parse_producer(key_id: &str, spec: &Json) -> anyhow::Result<crate::producer::ProducerSpec> {
    let parsed: crate::producer::ProducerSpec = serde_json::from_value(spec.clone())
        .map_err(|err| invalid_spec(format!("invalid producer spec: {err}")))?;
    parsed.validate().map_err(invalid_spec)?;
    ensure_spec_id("producer", key_id, &parsed.id)?;
    Ok(parsed)
}

fn parse_channel(key_id: &str, spec: &Json) -> anyhow::Result<crate::channel::ChannelSpec> {
    let parsed: crate::channel::ChannelSpec = serde_json::from_value(spec.clone())
        .map_err(|err| invalid_spec(format!("invalid channel spec: {err}")))?;
    parsed.validate().map_err(invalid_spec)?;
    ensure_spec_id("channel", key_id, &parsed.id)?;
    Ok(parsed)
}

fn parse_consumer(key_id: &str, spec: &Json) -> anyhow::Result<crate::consumer::ConsumerSpec> {
    let parsed: crate::consumer::ConsumerSpec = serde_json::from_value(spec.clone())
        .map_err(|err| invalid_spec(format!("invalid consumer spec: {err}")))?;
    parsed.validate().map_err(invalid_spec)?;
    ensure_spec_id("consumer", key_id, &parsed.id)?;
    Ok(parsed)
}

fn parse_capture(key_id: &str, spec: &Json) -> anyhow::Result<CaptureSpec> {
    let parsed: CaptureSpec = serde_json::from_value(spec.clone())
        .map_err(|err| invalid_spec(format!("invalid capture spec: {err}")))?;
    parsed.validate().map_err(invalid_spec)?;
    ensure_spec_id("capture", key_id, &parsed.id)?;
    Ok(parsed)
}

fn parse_sampler(key_id: &str, spec: &Json) -> anyhow::Result<SamplerSpec> {
    let parsed: SamplerSpec = serde_json::from_value(spec.clone())
        .map_err(|err| invalid_spec(format!("invalid sampler spec: {err}")))?;
    parsed.validate().map_err(invalid_spec)?;
    ensure_spec_id("sampler", key_id, &parsed.id)?;
    Ok(parsed)
}

/// Parses and validates a spec without building anything, so a malformed replacement never tears down a
/// last good unit.
fn validate_spec(key: &UnitKey, spec: &Json) -> anyhow::Result<()> {
    match key {
        UnitKey::Producer(id) => check_files(&parse_producer(id, spec)?.pipeline),
        UnitKey::Channel(id) => parse_channel(id, spec).map(|_| ()),
        UnitKey::Consumer(id) => match parse_consumer(id, spec)?.kind {
            crate::consumer::ConsumerKind::Pipeline { pipeline, .. } => check_files(&pipeline),
            _ => Ok(()),
        },
        UnitKey::Capture(id) => parse_capture(id, spec).map(|_| ()),
        UnitKey::Sampler(id) => parse_sampler(id, spec).map(|_| ()),
    }
}

/// A set request's check of its value (kv::set_one): a spec (`gst/<kind>/<id>`) must parse and validate as the
/// engine does before it builds anything, so a refusal is the reply. A pipeline that fails to build is still
/// reported in the unit's status record. Other keys, a null and a deletion pass.
pub fn check_set(key: &str, value: Option<&Json>) -> Result<(), String> {
    match (UnitKey::parse(key), value) {
        (Some((unit, None)), Some(spec)) if !spec.is_null() => validate_spec(&unit, spec).map_err(|err| format!("{err:#}")),
        _ => Ok(()),
    }
}

/// Whether a changed channel spec needs a new pipeline for its loudness stream: the `stromdsp-meter` is
/// built with the channel, so adding, removing or rewiring it cannot be reconciled in place.
fn loudness_changed(old: &Json, new: &crate::channel::ChannelSpec) -> bool {
    serde_json::from_value::<crate::channel::ChannelSpec>(old.clone())
        .map_or(true, |old| old.loudness != new.loudness)
}

/// What runs for a unit. `None` while it failed, is idle, or is a mount waiting for its first client.
enum Live {
    Producer(Producer),
    Channel(Channel),
    Consumer(Consumer),
    Capture(Capture),
    Sampler(Sampler),
}

impl Live {
    fn pipeline(&self) -> Option<gst::Pipeline> {
        match self {
            Self::Producer(producer) => Some(producer.pipeline().clone()),
            Self::Channel(channel) => Some(channel.pipeline().clone()),
            Self::Consumer(consumer) => consumer.pipeline().cloned(),
            Self::Capture(capture) => Some(capture.pipeline().clone()),
            Self::Sampler(sampler) => Some(sampler.pipeline().clone()),
        }
    }
}

/// Takes a unit's pipeline to NULL and drops it (on a retire thread, or inline at shutdown). A Capture does it by
/// itself: its files are closed first.
fn retire(live: Live) {
    if !matches!(live, Live::Capture(_))
        && let Some(pipeline) = live.pipeline()
    {
        set_null(&pipeline);
    }
    drop(live);
}

/// Runs `stop` on a thread of its own and sends `Input::Retired` once: when it is done, or after `timeout` without it.
fn retire_on_thread(
    inputs: mpsc::UnboundedSender<Input>,
    unit: UnitKey,
    timeout: Duration,
    stop: impl FnOnce() + Send + 'static,
) -> std::io::Result<()> {
    let sent = Arc::new(AtomicBool::new(false));
    let (done, stopped) = std::sync::mpsc::channel::<()>();
    let started = Instant::now();
    let name = format!("{}-{}", unit.kind(), unit.id());
    let (late, late_inputs, late_unit) = (sent.clone(), inputs.clone(), unit.clone());
    std::thread::Builder::new().name(format!("retire-{name}")).spawn(move || {
        stop();
        drop(done);
        let took = started.elapsed();
        if took >= SLOW_RETIRE {
            tracing::info!(unit = %unit.spec_key(), ms = took.as_millis() as u64, "a pipeline took long to stop; the other units kept running");
        }
        if !sent.swap(true, Ordering::SeqCst) {
            let _ = inputs.send(Input::Retired { unit });
        }
    })?;
    // Without this thread the build waits for as long as the pipeline takes.
    let _ = std::thread::Builder::new().name(format!("await-{name}")).spawn(move || {
        if stopped.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) && !late.swap(true, Ordering::SeqCst) {
            tracing::error!(unit = %late_unit.spec_key(), "a pipeline does not stop; it is left behind, and a new one may start");
            let _ = late_inputs.send(Input::Retired { unit: late_unit });
        }
    });
    Ok(())
}

/// One reconciled unit: its desired spec, what runs, and its status.
struct Unit {
    spec: Json,
    owner: Option<String>,
    live: Option<Live>,
    generation: u64,
    stop: Arc<AtomicBool>,
    meters: Arc<Mutex<Vec<Meter>>>,
    loudness: Arc<Mutex<Vec<Loudness>>>,
    /// The programme frame gauge of a channel, published by its bus watch.
    stats: Option<Arc<Mutex<FrameStats>>>,
    /// The RTSP path a mounted consumer serves.
    mount: Option<String>,
    failures: u32,
    errored: bool,
    idle: bool,
    /// Built once the old pipeline of this key is at NULL (`Engine::retiring`).
    waiting: bool,
    /// A replaced Producer whose build waits: the Channels reading it re-plug when it starts.
    reset_dependents: bool,
    status: Option<Json>,
}

impl Unit {
    fn new(spec: Json, owner: Option<String>, generation: u64, failures: u32) -> Self {
        Self {
            spec,
            owner,
            live: None,
            generation,
            stop: Arc::new(AtomicBool::new(false)),
            meters: Arc::default(),
            loudness: Arc::default(),
            stats: None,
            mount: None,
            failures,
            errored: false,
            idle: false,
            waiting: false,
            reset_dependents: false,
            status: None,
        }
    }

    fn pipeline(&self) -> Option<gst::Pipeline> {
        self.live.as_ref().and_then(Live::pipeline)
    }

    /// The producer's own media position (a channel or consumer has none).
    fn position(&self) -> Option<f64> {
        match &self.live {
            Some(Live::Producer(producer)) => producer.position(),
            _ => None,
        }
    }

    /// The producer's own media duration; the live fillers of its tails do not count.
    fn duration(&self) -> Option<f64> {
        match &self.live {
            Some(Live::Producer(producer)) => producer.duration(),
            _ => None,
        }
    }

    fn elements(&self) -> Option<&BTreeMap<String, gst::Element>> {
        match &self.live {
            Some(Live::Producer(producer)) => Some(producer.elements()),
            Some(Live::Channel(channel)) => Some(channel.elements()),
            Some(Live::Consumer(consumer)) if !consumer.elements().is_empty() => {
                Some(consumer.elements())
            }
            _ => None,
        }
    }
}

/// Replaces a unit's meter stream, or clears it when the spec no longer names one (a stopped bus watch may
/// still hold the old `Arc`, but an empty list publishes nothing).
fn apply_meter_spec(unit: &mut Unit, meter: Option<&MeterSpec>) {
    let mut meters = unit
        .meters
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match meter {
        Some(meter) => *meters = vec![Meter::new(meter)],
        None => meters.clear(),
    }
}

/// Replaces a unit's loudness stream, or clears it when the channel no longer names one.
fn apply_loudness_spec(unit: &mut Unit, loudness: Option<&LoudnessSpec>) {
    let mut streams = unit
        .loudness
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match loudness {
        Some(loudness) => *streams = vec![Loudness::new("mmeter", loudness)],
        None => streams.clear(),
    }
}

/// The domain engine.
pub struct Engine {
    units: BTreeMap<UnitKey, Unit>,
    /// The transport record of every producer, kept whether or not it runs.
    transports: BTreeMap<String, Follow>,
    /// The typed `gst/producer/<id>/volume` of each producer, kept whether or not it runs.
    volumes: BTreeMap<String, f64>,
    /// The uniforms of a producer's shader, kept for a later build like its volume.
    uniforms: BTreeMap<String, crate::producer::Uniforms>,
    /// The targets the last runtime record of each channel layer (or master) expanded to, so a changed record
    /// removes the groups of a side that went away.
    runtime_targets: BTreeMap<String, BTreeSet<PropTarget>>,
    /// Keys whose old pipelines are still going to NULL on a retire thread, with how many.
    retiring: BTreeMap<UnitKey, usize>,
    epochs: u64,
    generation: u64,
    inputs: mpsc::UnboundedSender<Input>,
    writes: mpsc::UnboundedSender<Write>,
    streams: Streams,
    clock: watch::Receiver<Option<ClockSample>>,
    rtsp: Option<Arc<rtsp::Server>>,
    holds: Holds,
    owners: Owners,
    webrtc: Arc<webrtc::Registry>,
    /// Re-seek a producer whose pipeline drifts from its transport record (`config.transportDrift`).
    transport_drift: bool,
    /// The files folder `studio-file:` references resolve to, and this machine's agent.
    files: Files,
    /// The Captures that run, for who asks for a waveform.
    captures: Arc<capture::Registry>,
    /// The revision of each unit's spec: its status names the spec it describes (`revision`), which is what a set
    /// request that waits for the build looks for (kv.rs `settle`).
    revisions: BTreeMap<UnitKey, u64>,
}

impl Engine {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        inputs: mpsc::UnboundedSender<Input>,
        writes: mpsc::UnboundedSender<Write>,
        streams: Streams,
        clock: watch::Receiver<Option<ClockSample>>,
        rtsp: Option<Arc<rtsp::Server>>,
        owners: Owners,
        webrtc: Arc<webrtc::Registry>,
        transport_drift: bool,
    ) -> Self {
        Self {
            units: BTreeMap::new(),
            transports: BTreeMap::new(),
            volumes: BTreeMap::new(),
            uniforms: BTreeMap::new(),
            runtime_targets: BTreeMap::new(),
            retiring: BTreeMap::new(),
            revisions: BTreeMap::new(),
            epochs: 0,
            generation: 0,
            inputs,
            writes,
            streams,
            clock,
            rtsp,
            holds: Holds::default(),
            owners,
            webrtc,
            transport_drift,
            files: Files::from_env(),
            captures: Arc::default(),
        }
    }

    /// The Captures that run (`capture::serve`).
    pub fn captures(&self) -> Arc<capture::Registry> {
        self.captures.clone()
    }

    /// A producer's typed volume key: the linear fader of its audio tail, kept for a later build.
    fn producer_volume(&mut self, id: &str, value: Option<Json>) {
        let volume = value
            .as_ref()
            .and_then(Json::as_f64)
            .filter(|volume| volume.is_finite())
            .map(|volume| volume.clamp(0.0, 10.0))
            .unwrap_or(1.0);
        self.volumes.insert(id.to_string(), volume);
        if let Some(Live::Producer(producer)) = self
            .units
            .get(&UnitKey::Producer(id.to_string()))
            .and_then(|unit| unit.live.as_ref())
            && let Err(err) = producer.set_volume(volume)
        {
            tracing::warn!(producer = id, %err, "cannot set the producer volume");
        }
    }

    /// The uniforms of a producer's shader, `{ name: number }`: a whole set, which its next frame uses.
    fn producer_uniforms(&mut self, id: &str, value: Option<Json>) {
        let uniforms: crate::producer::Uniforms = value
            .as_ref()
            .and_then(Json::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(name, value)| Some((name.clone(), value.as_f64()? as f32)))
            .collect();
        if let Some(Live::Producer(producer)) =
            self.units.get(&UnitKey::Producer(id.to_string())).and_then(|unit| unit.live.as_ref())
        {
            producer.set_uniforms(uniforms.clone());
        }
        if uniforms.is_empty() {
            self.uniforms.remove(id);
        } else {
            self.uniforms.insert(id.to_string(), uniforms);
        }
    }

    /// A channel layer or master runtime record (one atomic value): expand its groups into `Holds`, remove the
    /// ones the record no longer names, and apply what changed to the running channel. A missing record forgets
    /// them. The record is rewritten whole when any part of it changes (a T-bar, a fader), so only the groups that
    /// are news are applied: the others keep their running tweens, shader latches and audio settings untouched.
    fn channel_runtime(&mut self, key: &UnitKey, slot: &str, revision: u64, value: Option<Json>) {
        let UnitKey::Channel(id) = key else {
            return;
        };
        let graph = key.spec_key();
        let slot_key = format!("{id}/{slot}");
        let old = self.runtime_targets.remove(&slot_key).unwrap_or_default();
        let new = value.as_ref().map(expand_runtime).unwrap_or_default();
        for target in old.difference(&new.keys().cloned().collect()) {
            self.holds.remove(&graph, target);
        }
        let mut changed = Vec::new();
        for (target, group) in &new {
            if self
                .holds
                .put(&graph, target.clone(), revision, group.clone())
            {
                changed.push(target.clone());
            }
        }
        self.runtime_targets
            .insert(slot_key, new.keys().cloned().collect());
        if changed.is_empty() {
            return;
        }
        let elements = self
            .units
            .get(key)
            .filter(|unit| !unit.errored && !unit.idle)
            .and_then(|unit| unit.elements())
            .cloned();
        let Some(elements) = elements else {
            return;
        };
        let timeline = self.timeline();
        for target in changed.iter().filter(|target| target.pad.is_none()) {
            if let Some(element) = elements.get(&target.element) {
                self.holds
                    .apply_target(&graph, target, element, timeline.as_ref());
            }
        }
        let layers: BTreeSet<u32> = changed
            .iter()
            .filter_map(|target| target.pad.as_deref().and_then(crate::holds::pad_layer))
            .collect();
        if !layers.is_empty() {
            self.holds
                .apply_mixers_for(&graph, &elements, timeline.as_ref(), Some(&layers));
        }
    }

    /// Applies one input. `ready` fires only at the explicit initial-replay barrier.
    pub async fn handle(&mut self, input: Input, ready: &mut Option<oneshot::Sender<()>>) -> bool {
        match input {
            Input::Kv(Event::Change(change)) => self.change(change),
            Input::Kv(Event::Malformed {
                key,
                revision: _,
                message,
            }) => self.malformed(&key, &message),
            Input::Kv(Event::Replayed) => {
                tracing::info!(
                    units = self.units.len(),
                    "one initial replay handed to the engine"
                );
            }
            Input::Owner(event) => {
                owner::track(&mut self.owners, event);
                self.owners_changed();
            }
            Input::Leading { owner, leading } => {
                self.owners.set_leading(&owner, leading);
                self.owners_changed();
            }
            Input::Agent { zid, alive } => {
                self.owners.set_agent(&zid, alive);
                self.owners_changed();
            }
            Input::InitialReplayComplete => {
                tracing::info!(units = self.units.len(), "initial replay complete");
                if let Some(ready) = ready.take() {
                    let _ = ready.send(());
                }
            }
            Input::Pipeline {
                unit,
                generation,
                message,
            } => self.pipeline_message(&unit, generation, message),
            Input::Retry { unit, generation } => self.retry(&unit, generation),
            Input::Retired { unit } => self.retired(&unit),
            Input::Captured { unit, generation } => self.captured(&unit, generation),
            Input::Displays => self.displays_changed(),
            Input::Tick { producer, epoch } => self.tick(&producer, epoch),
            Input::Shutdown { done } => {
                self.shutdown();
                let _ = done.send(());
                return false;
            }
        }
        true
    }

    /// One KV change: a spec, a producer transport or volume, or a channel runtime record.
    fn change(&mut self, change: Change) {
        let Some((key, below)) = UnitKey::parse(&change.key) else {
            return;
        };
        match below {
            None => {
                match change.value {
                    Some(spec) => {
                        self.revisions.insert(key.clone(), change.revision);
                        self.set(key.clone(), spec);
                        self.restamp(&key);
                    }
                    None => {
                        self.revisions.remove(&key);
                        self.remove(&key);
                    }
                }
            }
            Some("transport") => {
                if let UnitKey::Producer(id) = &key {
                    self.transport(id, change.value);
                }
            }
            Some("volume") => {
                if let UnitKey::Producer(id) = &key {
                    self.producer_volume(id, change.value);
                }
            }
            Some("uniforms") => {
                if let UnitKey::Producer(id) = &key {
                    self.producer_uniforms(id, change.value);
                }
            }
            Some(below) => {
                if matches!(key, UnitKey::Channel(_)) {
                    if let Some(layer) = below.strip_prefix("layer/") {
                        if layer.parse::<u32>().is_ok() {
                            self.channel_runtime(&key, below, change.revision, change.value);
                        }
                    } else if below == "master" {
                        self.channel_runtime(&key, "master", change.revision, change.value);
                    }
                }
            }
        }
    }

    /// A new spec. A Producer or Consumer is replaced; a Channel reconciles its layer branches in place when
    /// only they changed, and is replaced when its backbone did.
    fn set(&mut self, key: UnitKey, spec: Json) {
        if self.units.get(&key).is_some_and(|unit| unit.spec == spec) {
            return;
        }
        let owner = spec["owner"].as_str().map(str::to_string);
        // Parse and validate before any teardown: a malformed replacement must not stop the unit that is
        // already running on a good spec.
        if let Err(err) = validate_spec(&key, &spec) {
            self.invalid(&key, owner, format!("{err:#}"));
            return;
        }
        if let Some(owner) = &owner
            && self.owners.is_idle(owner)
        {
            // The old unit may still be running (the owner went idle and came back, or a status write was
            // missed): run the normal teardown so its pipeline, mount, WHEP entry and bus watch go away
            // before the idle record replaces it.
            self.teardown(&key);
            let mut unit = Unit::new(spec, Some(owner.clone()), self.generation, 0);
            unit.idle = true;
            self.units.insert(key.clone(), unit);
            self.report(&key, state_status("idle", self.since(), false));
            return;
        }
        if self.reconcile_in_place(&key, &spec) {
            return;
        }
        // A running Producer that changes (a media file, an input URL) is replaced; the Channels reading it
        // re-plug their branches so a branch that was left waiting at the old producer's hold/EOS attaches to
        // the new one.
        let replaced = match &key {
            UnitKey::Producer(id)
                if self.units.get(&key).is_some_and(|unit| unit.live.is_some()) =>
            {
                Some(id.clone())
            }
            _ => None,
        };
        self.teardown(&key);
        self.start(key.clone(), spec, 0);
        if let Some(producer) = replaced {
            match self.units.get_mut(&key) {
                Some(unit) if unit.waiting => unit.reset_dependents = true,
                _ => self.reset_channels_for(&producer),
            }
        }
    }

    /// Records a permanent spec error. A unit that is still running keeps the last good spec (the replacement
    /// was never applied); otherwise the key gets an errored unit with no pipeline, and only a new value can
    /// clear it.
    fn invalid(&mut self, key: &UnitKey, owner: Option<String>, message: String) {
        if self
            .units
            .get(key)
            .is_some_and(|unit| unit.live.is_some() && !unit.errored && !unit.idle)
        {
            tracing::warn!(
                unit = %key.spec_key(),
                %message,
                "ignoring an invalid replacement; the last good unit keeps running"
            );
            self.event(key, "error", Some(&message), None);
            return;
        }
        self.teardown(key);
        self.generation += 1;
        let mut unit = Unit::new(Json::Null, owner, self.generation, 1);
        unit.errored = true;
        self.units.insert(key.clone(), unit);
        tracing::warn!(unit = %key.spec_key(), %message, "the spec is invalid; waiting for a new value");
        self.event(key, "error", Some(&message), None);
        let since = self.since();
        self.report(key, error_status(message, None, since));
    }

    /// A KV value that is not JSON. A spec key becomes a permanent spec error instead of silently vanishing.
    fn malformed(&mut self, key: &str, error: &str) {
        let Some((unit, below)) = UnitKey::parse(key) else {
            tracing::warn!(key = %key, %error, "ignoring a KV value that is not JSON");
            return;
        };
        if below.is_some() {
            tracing::warn!(
                key = %key,
                %error,
                "ignoring a transport, volume or runtime value that is not JSON"
            );
            return;
        }
        let owner = self.units.get(&unit).and_then(|unit| unit.owner.clone());
        self.invalid(&unit, owner, format!("invalid JSON in {key}: {error}"));
    }

    /// Re-attaches the branches of every Channel that reads `producer` (a replaced Producer).
    fn reset_channels_for(&mut self, producer: &str) {
        let keys: Vec<UnitKey> = self
            .units
            .iter()
            .filter(|(_, unit)| matches!(unit.live, Some(Live::Channel(_))))
            .map(|(key, _)| key.clone())
            .collect();
        for key in keys {
            let elements = {
                let Some(unit) = self.units.get_mut(&key) else {
                    continue;
                };
                let Some(Live::Channel(channel)) = &mut unit.live else {
                    continue;
                };
                match channel.reset_source(producer) {
                    Ok(true) => channel
                        .elements()
                        .iter()
                        .map(|(name, element)| (name.clone(), element.clone()))
                        .collect::<Vec<_>>(),
                    Ok(false) => continue,
                    Err(err) => {
                        tracing::warn!(
                            channel = %key.id(),
                            producer,
                            %err,
                            "cannot re-plug the channel branches after a producer replacement"
                        );
                        continue;
                    }
                }
            };
            tracing::info!(channel = %key.id(), producer, "re-plugged the channel branches");
            let timeline = self.timeline();
            for (name, element) in &elements {
                self.holds
                    .apply(&key.spec_key(), name, element, timeline.as_ref());
            }
        }
    }

    /// A Channel whose layer list changed is hot-plugged, a Capture that is to record something else goes on with its
    /// device, and a Sampler that is to read other areas with its picture; anything else replaces the pipeline.
    fn reconcile_in_place(&mut self, key: &UnitKey, spec: &Json) -> bool {
        if matches!(key, UnitKey::Capture(_) | UnitKey::Sampler(_)) {
            let Some(unit) = self.units.get_mut(key).filter(|unit| !unit.errored && !unit.idle) else {
                return false;
            };
            let taken = match &mut unit.live {
                Some(Live::Capture(capture)) => parse_capture(key.id(), spec).is_ok_and(|new| capture.change(&new)),
                Some(Live::Sampler(sampler)) => parse_sampler(key.id(), spec).is_ok_and(|new| sampler.change(&new)),
                _ => false,
            };
            if taken {
                unit.spec = spec.clone();
            }
            return taken;
        }
        let UnitKey::Channel(id) = key else {
            return false;
        };
        let Ok(new) = parse_channel(id, spec) else {
            return false;
        };
        let Some(unit) = self.units.get(key) else {
            return false;
        };
        let Some(Live::Channel(channel)) = &unit.live else {
            return false;
        };
        if unit.errored
            || unit.idle
            || channel.needs_rebuild(&new)
            // The loudness meter is built with the pipeline: adding, removing or rewiring it needs a rebuild.
            || loudness_changed(&unit.spec, &new)
        {
            return false;
        }
        let (elements, meter, loudness, state, meters_ok) = {
            let Some(unit) = self.units.get_mut(key) else {
                return false;
            };
            let Some(Live::Channel(channel)) = &mut unit.live else {
                return false;
            };
            if let Err(err) = channel.reconcile(&new) {
                tracing::warn!(channel = %id, %err, "the layer branches cannot be reconciled in place");
                return false;
            }
            unit.spec = spec.clone();
            let elements: Vec<(String, gst::Element)> = channel
                .elements()
                .iter()
                .map(|(name, element)| (name.clone(), element.clone()))
                .collect();
            let meter = channel.meter_spec();
            let loudness = channel.loudness_spec().cloned();
            let state = state_name(channel.pipeline().current_state());
            let meters_ok = channel.configure_meters();
            (elements, meter, loudness, state, meters_ok)
        };
        let timeline = self.timeline();
        for (name, element) in &elements {
            self.holds
                .apply(&key.spec_key(), name, element, timeline.as_ref());
        }
        if let Some(unit) = self.units.get_mut(key) {
            apply_meter_spec(unit, meter.as_ref());
            apply_loudness_spec(unit, loudness.as_ref());
        }
        if let Err(err) = meters_ok {
            tracing::warn!(channel = %id, %err, "the channel meters cannot be updated");
        }
        // A changed layer set is news even when the state stays `playing`: a station watching the status
        // learns that the composition changed. (A replaced Producer does the same to its dependents.)
        if let Some(unit) = self.units.get_mut(key) {
            unit.status = None;
        }
        self.settled(key, state);
        true
    }

    /// Builds `spec` as a new unit and starts it (or mounts it). While an old pipeline of the same key is still
    /// going to NULL the unit only waits: `retired` builds it then.
    fn start(&mut self, key: UnitKey, spec: Json, failures: u32) {
        self.generation += 1;
        let generation = self.generation;
        if let Some(old) = self.units.get(&key) {
            old.stop.store(true, Ordering::SeqCst);
        }
        if self.retiring.contains_key(&key) {
            let owner = spec["owner"].as_str().map(str::to_string);
            let mut unit = Unit::new(spec, owner, generation, failures);
            unit.waiting = true;
            tracing::debug!(unit = %key.spec_key(), "the build waits for the old pipeline to stop");
            self.units.insert(key, unit);
            return;
        }
        self.build_unit(key, spec, failures, generation);
    }

    /// Builds and starts a unit whose old pipeline is gone.
    fn build_unit(&mut self, key: UnitKey, spec: Json, failures: u32, generation: u64) {
        // A typed parse first: an invalid spec is reported once and never retried (only a new value fixes it);
        // a missing factory or a failed start is retried after 2, 5, then every 10 s.
        let owner = spec["owner"].as_str().map(str::to_string);
        let mut unit = Unit::new(spec.clone(), owner.clone(), generation, failures);
        let built = self.build(&key, &spec, &mut unit, generation);
        match built {
            Ok(target) => {
                self.units.insert(key.clone(), unit);
                // The bus watch was attached before the start, so its first state arrives after this.
                if let Some(Err(err)) = target {
                    self.fail(&key, generation, format!("{err:#}"), None);
                    return;
                }
                self.publish_webrtc(&key);
                if self
                    .units
                    .get(&key)
                    .is_some_and(|unit| unit.mount.is_some())
                {
                    let since = self.since();
                    self.report(&key, state_status("null", since, false));
                }
            }
            Err(err) => {
                let message = format!("{err:#}");
                let permanent = err.downcast_ref::<SpecError>().is_some();
                tracing::warn!(unit = %key.spec_key(), %message, failures, permanent, "the unit failed to build");
                self.event(&key, "error", Some(&message), None);
                let since = self.since();
                unit.failures = failures + 1;
                unit.errored = true;
                self.units.insert(key.clone(), unit);
                self.report(&key, error_status(message, None, since));
                if permanent {
                    tracing::warn!(unit = %key.spec_key(), "the spec is invalid; waiting for a new value");
                } else {
                    self.schedule_retry(&key, generation, failures + 1);
                }
            }
        }
    }

    /// Builds the live object of `unit` and prepares it (holds, meters, mount). Returns the state to start
    /// at (`Some(Err)` when the start failed).
    fn build(
        &mut self,
        key: &UnitKey,
        spec: &Json,
        unit: &mut Unit,
        generation: u64,
    ) -> anyhow::Result<Option<Result<(), anyhow::Error>>> {
        match key {
            UnitKey::Producer(id) => {
                let mut parsed = parse_producer(id, spec)?;
                parsed.pipeline = self.files.resolve(&parsed.pipeline).map_err(invalid_spec)?;
                let producer = Producer::spawn(&parsed)?;
                if let Some(volume) = self.volumes.get(id) {
                    producer.set_volume(*volume)?;
                }
                if let Some(uniforms) = self.uniforms.get(id) {
                    producer.set_uniforms(uniforms.clone());
                }
                let pipeline = producer.pipeline().clone();
                self.watch(key, &pipeline, generation, unit);
                let elements: Vec<(String, gst::Element)> = producer
                    .elements()
                    .iter()
                    .map(|(name, element)| (name.clone(), element.clone()))
                    .collect();
                let timeline = self.timeline();
                for (name, element) in &elements {
                    self.holds
                        .apply(&key.spec_key(), name, element, timeline.as_ref());
                }
                // A transport record means the media is positioned by seeks: start at PAUSED and seek when
                // prerolled, so it never plays from 0 on the shared timeline for a fraction of a second.
                let target = match self.transports.get_mut(id) {
                    Some(follow) => {
                        follow.pending = true;
                        (follow.playing, follow.plain) = (None, false); // of the clip before
                        gst::State::Paused
                    }
                    None => gst::State::Playing,
                };
                producer.set_state(target)?;
                unit.live = Some(Live::Producer(producer));
                Ok(Some(Ok(())))
            }
            UnitKey::Channel(id) => {
                let parsed = parse_channel(id, spec)?;
                let channel = Channel::new(&parsed)?;
                // Before the bus watch, which shares the gauge with the probe on the channel's output.
                unit.stats = Some(channel.stats());
                let pipeline = channel.pipeline().clone();
                self.watch(key, &pipeline, generation, unit);
                let elements: Vec<(String, gst::Element)> = channel
                    .elements()
                    .iter()
                    .map(|(name, element)| (name.clone(), element.clone()))
                    .collect();
                let timeline = self.timeline();
                for (name, element) in &elements {
                    self.holds
                        .apply(&key.spec_key(), name, element, timeline.as_ref());
                }
                if let Some(meter) = channel.meter_spec() {
                    apply_meter_spec(unit, Some(&meter));
                }
                apply_loudness_spec(unit, channel.loudness_spec());
                channel.configure_meters()?;
                channel
                    .pipeline()
                    .set_state(gst::State::Playing)
                    .map_err(anyhow::Error::from)?;
                unit.live = Some(Live::Channel(channel));
                Ok(Some(Ok(())))
            }
            UnitKey::Consumer(id) => {
                let mut parsed = parse_consumer(id, spec)?;
                // A Consumer writes the files it names (a recording): their folders are made, the paths resolved.
                if let crate::consumer::ConsumerKind::Pipeline { pipeline, .. } = &mut parsed.kind {
                    for rel in crate::files::named(pipeline).map_err(invalid_spec)? {
                        let path = crate::files::local_path(&self.files.root, &rel);
                        if let Some(dir) = path.parent() {
                            std::fs::create_dir_all(dir).map_err(|err| anyhow::anyhow!("cannot make {}: {err}", dir.display()))?;
                        }
                    }
                    *pipeline = self.files.resolve(pipeline).map_err(invalid_spec)?;
                }
                let consumer = Consumer::spawn(&parsed)?;
                if let Some((path, pipeline)) = consumer.mount_pipeline() {
                    let rtsp = self
                        .rtsp
                        .as_ref()
                        .ok_or_else(|| anyhow::anyhow!("the RTSP server is not running"))?;
                    let audio_source = parsed
                        .audio_source
                        .clone()
                        .or_else(|| parsed.source.clone())
                        .unwrap_or_else(|| format!("ch={}", parsed.channel));
                    let spec = MountSpec {
                        pipeline: pipeline.to_string(),
                        source: parsed
                            .source
                            .clone()
                            .unwrap_or_else(|| format!("ch={}", parsed.channel)),
                        audio_source: Some(audio_source),
                        video: parsed.stream != "audio",
                        audio: parsed.stream != "video",
                    };
                    let inputs = self.inputs.clone();
                    let name = key.clone();
                    let on_state: rtsp::OnState = Arc::new(move |state| {
                        let _ = inputs.send(Input::Pipeline {
                            unit: name.clone(),
                            generation,
                            message: PipelineMessage::State(state),
                        });
                    });
                    rtsp.mount(path, &spec, on_state)?;
                    unit.mount = Some(path.to_string());
                } else {
                    let pipeline = consumer.pipeline().expect("a running consumer").clone();
                    self.watch(key, &pipeline, generation, unit);
                }
                let start = if unit.mount.is_some() {
                    Ok(())
                } else {
                    consumer.start()
                };
                unit.live = Some(Live::Consumer(consumer));
                Ok(Some(start))
            }
            UnitKey::Capture(id) => {
                let host = capture::Host {
                    root: self.files.root.clone(),
                    staging: self.files.staging.clone(),
                    http: self.files.http.clone(),
                    deliver: None,
                    reserve: self.files.reserve,
                    streams: self.streams.clone(),
                    clock: self.clock.clone(),
                };
                let mut capture = Capture::new(&parse_capture(id, spec)?, &host, self.captures.clone())?;
                self.watch(key, capture.pipeline(), generation, unit);
                let (inputs, unit_key) = (self.inputs.clone(), key.clone());
                capture.start(
                    host,
                    Arc::new(move || {
                        let _ = inputs.send(Input::Captured { unit: unit_key.clone(), generation });
                    }),
                )?;
                unit.live = Some(Live::Capture(capture));
                Ok(Some(Ok(())))
            }
            UnitKey::Sampler(id) => {
                let sampler = Sampler::new(&parse_sampler(id, spec)?, self.streams.clone())?;
                let pipeline = sampler.pipeline().clone();
                self.watch(key, &pipeline, generation, unit);
                unit.live = Some(Live::Sampler(sampler));
                Ok(Some(pipeline.set_state(gst::State::Playing).map(|_| ()).map_err(anyhow::Error::from)))
            }
        }
    }

    /// A Capture has news: its status says it.
    fn captured(&mut self, key: &UnitKey, generation: u64) {
        let Some(unit) = self.units.get(key) else {
            return;
        };
        if unit.generation != generation || unit.errored || unit.idle {
            return;
        }
        if let Some(status) = unit.status.clone() {
            self.report(key, status);
        }
    }

    /// Attaches the bus watch of one build.
    fn watch(&self, key: &UnitKey, pipeline: &gst::Pipeline, generation: u64, unit: &Unit) {
        watch_bus(
            pipeline,
            key.clone(),
            generation,
            unit.stop.clone(),
            self.inputs.clone(),
            unit.meters.clone(),
            unit.loudness.clone(),
            unit.stats.clone(),
            self.streams.clone(),
            self.clock.clone(),
        );
    }

    /// Stops what runs and forgets it (the spec stays). The pipeline goes to NULL on a retire thread.
    fn halt(&mut self, key: &UnitKey) {
        if let Some(live) = self.detach(key) {
            self.retire_later(key, live);
        }
    }

    /// Stops a unit's bus watch, mount and WHEP sessions and takes what runs out of it.
    fn detach(&mut self, key: &UnitKey) -> Option<Live> {
        let unit = self.units.get_mut(key)?;
        unit.stop.store(true, Ordering::SeqCst);
        unit.waiting = false;
        let live = unit.live.take();
        let mount = unit.mount.take();
        if let Some(path) = mount
            && let Some(rtsp) = &self.rtsp
        {
            rtsp.unmount(&path);
        }
        if matches!(key, UnitKey::Consumer(_)) {
            self.webrtc.forget(key.id());
        }
        live
    }

    /// Takes `live` to NULL on a thread of its own and reports `Input::Retired` when it is gone, or given
    /// up (`RETIRE_TIMEOUT`), so the queue goes on with the other units meanwhile.
    fn retire_later(&mut self, key: &UnitKey, live: Live) {
        *self.retiring.entry(key.clone()).or_default() += 1;
        if let Err(err) = retire_on_thread(self.inputs.clone(), key.clone(), RETIRE_TIMEOUT, move || retire(live)) {
            // The closure (and with it the unit, whose Drop goes to NULL) is gone already: nothing is retiring.
            tracing::warn!(unit = %key.spec_key(), %err, "no retire thread; the pipeline stopped inline");
            self.release_retiring(key);
        }
    }

    fn release_retiring(&mut self, key: &UnitKey) {
        if let Some(count) = self.retiring.get_mut(key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.retiring.remove(key);
            }
        }
    }

    /// An old pipeline of `key` is at NULL: a build that waited for it starts now.
    fn retired(&mut self, key: &UnitKey) {
        self.release_retiring(key);
        if self.retiring.contains_key(key) {
            return;
        }
        let Some(unit) = self.units.get(key) else {
            return;
        };
        if !unit.waiting || unit.idle || unit.errored {
            return;
        }
        let (spec, failures, reset) = (unit.spec.clone(), unit.failures, unit.reset_dependents);
        self.start(key.clone(), spec, failures);
        if reset && let UnitKey::Producer(id) = key {
            self.reset_channels_for(id);
        }
    }

    fn teardown(&mut self, key: &UnitKey) {
        self.halt(key);
        self.units.remove(key);
    }

    fn remove(&mut self, key: &UnitKey) {
        self.teardown(key);
        // A Producer's transport record belongs to its own key: deleting the spec keeps it for a later build.
        // Only a deleted/failed transport key forgets it (`transport`).
        self.write(Write::Delete {
            key: key.status_key(),
        });
    }

    /// Hands a running consumer to the WHEP registry (a new build replaces the old one, keeping sessions
    /// whose own tees did not change).
    fn publish_webrtc(&self, key: &UnitKey) {
        let UnitKey::Consumer(id) = key else {
            return;
        };
        let Some(unit) = self.units.get(key) else {
            return;
        };
        if let (Some(pipeline), Some(elements)) = (unit.pipeline(), unit.elements()) {
            self.webrtc.publish(id, &pipeline, elements);
        }
    }

    fn timeline(&self) -> Option<Timeline> {
        Timeline::new(*self.clock.borrow(), crate::engine_context::base_time())
    }

    /// A message from the bus of one build. Messages of an older build, or of a failed unit, are ignored.
    fn pipeline_message(&mut self, key: &UnitKey, generation: u64, message: PipelineMessage) {
        let Some(unit) = self.units.get(key) else {
            return;
        };
        if unit.generation != generation || unit.errored || unit.idle {
            return;
        }
        match message {
            PipelineMessage::State(state) => {
                let prerolled = matches!(state, gst::State::Playing | gst::State::Paused);
                if prerolled && let Some(unit) = self.units.get_mut(key) {
                    unit.failures = 0;
                }
                if prerolled
                    && let UnitKey::Producer(id) = key
                    && self.transports.get(id).is_some_and(|follow| follow.pending)
                {
                    self.seek_transport(id);
                }
                self.settled(key, state_name(state));
            }
            PipelineMessage::Delivers => {
                if let UnitKey::Producer(id) = key
                    && self.transports.get(id).is_some_and(|follow| follow.pending)
                {
                    self.seek_transport(id);
                }
            }
            PipelineMessage::SegmentDone { seqnum, position } => {
                if let UnitKey::Producer(id) = key {
                    self.round_read(id, seqnum, position);
                }
            }
            PipelineMessage::Eos => self.eos(key),
            PipelineMessage::Warning { message, element } => {
                tracing::info!(unit = %key.spec_key(), %message, ?element, "unit warning");
                self.event(key, "warning", Some(&message), element.as_deref());
            }
            PipelineMessage::Error { message, element } => {
                self.fail(key, generation, message, element)
            }
        }
    }

    /// Reports a unit as playing now, with the state its status last recorded.
    fn report_state(&mut self, key: &UnitKey) {
        let since = self.since();
        let state = self
            .units
            .get(key)
            .and_then(|unit| unit.status.as_ref())
            .and_then(|status| status["state"].as_str())
            .unwrap_or("playing")
            .to_string();
        self.report(key, state_status(&state, since, true));
    }

    fn eos(&mut self, key: &UnitKey) {
        if let UnitKey::Producer(id) = key
            && self.transports.contains_key(id)
        {
            if self
                .transports
                .get(id)
                .is_some_and(|follow| transport::truthy(follow.record.get("loop")))
            {
                // The end of a round that the next one should have followed: this source has no segments.
                if let Some(follow) = self.transports.get_mut(id) {
                    follow.plain |= follow.playing.is_some();
                }
                self.seek_transport(id);
                return;
            }
            if let Some(follow) = self.transports.get_mut(id) {
                follow.at_end = true;
                follow.playing = None;
            }
            if let Some(unit) = self.units.get_mut(key)
                && let Some(pipeline) = unit.pipeline()
            {
                let _ = pipeline.set_state(gst::State::Paused);
            }
            self.report_state(key);
            return;
        }
        self.report_state(key);
    }

    /// A running unit failed: it goes to NULL, its error is reported and it is retried after the backoff.
    fn fail(&mut self, key: &UnitKey, generation: u64, message: String, element: Option<String>) {
        let Some(unit) = self.units.get_mut(key) else {
            return;
        };
        if unit.generation != generation {
            return;
        }
        unit.errored = true;
        unit.failures += 1;
        let failures = unit.failures;
        self.halt(key);
        tracing::warn!(unit = %key.spec_key(), %message, ?element, failures, "unit failed; retrying");
        self.event(key, "error", Some(&message), element.as_deref());
        let since = self.since();
        self.report(key, error_status(message, element, since));
        self.schedule_retry(key, generation, failures);
    }

    /// Monitors came, went or moved: a screen output whose monitor is not where it was leaves the screen at once and is
    /// built again, which is an error while the monitor is away, and one that waits is tried now.
    fn displays_changed(&mut self) {
        let now = crate::screen::screens();
        tracing::info!(monitors = now.len(), "the monitors have changed");
        let screens: Vec<(UnitKey, u64)> = self
            .units
            .iter()
            .filter(|(key, unit)| matches!(key, UnitKey::Consumer(_)) && unit.spec["kind"]["type"] == "screen")
            .map(|(key, unit)| (key.clone(), unit.generation))
            .collect();
        for (key, generation) in screens {
            let Some(unit) = self.units.get(&key) else { continue };
            if unit.errored {
                self.retry(&key, generation);
            } else if let Some(Live::Consumer(consumer)) = &unit.live
                && let Some(window) = consumer.window()
                && !window.stands(&now)
            {
                window.hide();
                let spec = unit.spec.clone();
                self.halt(&key);
                self.start(key, spec, 0);
            }
        }
    }

    fn retry(&mut self, key: &UnitKey, generation: u64) {
        let Some(unit) = self.units.get(key) else {
            return;
        };
        if unit.generation != generation || !unit.errored || unit.idle {
            return;
        }
        let spec = unit.spec.clone();
        let failures = unit.failures;
        self.start(key.clone(), spec, failures);
    }

    fn schedule_retry(&self, key: &UnitKey, generation: u64, failures: u32) {
        let inputs = self.inputs.clone();
        let key = key.clone();
        let delay = retry_delay(failures);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(Input::Retry {
                unit: key,
                generation,
            });
        });
    }

    /// Reports a settled state and applies the mixer pad geometry (it needs the negotiated sizes).
    fn settled(&mut self, key: &UnitKey, state: &str) {
        if matches!(state, "playing" | "paused")
            && let Some(unit) = self.units.get(key)
        {
            let elements: Option<BTreeMap<String, gst::Element>> = unit.elements().cloned();
            let timeline = self.timeline();
            if let Some(elements) = elements {
                self.holds
                    .apply_mixers(&key.spec_key(), &elements, timeline.as_ref());
            }
        }
        self.publish_webrtc(key);
        let since = self.since();
        self.report(key, state_status(state, since, false));
    }

    /// A new spec that left the unit's status as it was (the same spec again, a channel changed in place) still
    /// gets a status naming it.
    fn restamp(&mut self, key: &UnitKey) {
        let Some(status) = self.units.get(key).and_then(|unit| unit.status.clone()) else {
            return;
        };
        if self.revisions.get(key).map(|r| json!(r.to_string())) != Some(status["revision"].clone()) {
            self.report(key, status);
        }
    }

    /// Writes a status unless it says what the last one said; returns whether it wrote.
    fn report(&mut self, key: &UnitKey, mut status: Json) -> bool {
        self.decorate(key, &mut status);
        if let Some(revision) = self.revisions.get(key) {
            status["revision"] = json!(revision.to_string());
        }
        if let Some(unit) = self.units.get_mut(key) {
            if unit
                .status
                .as_ref()
                .is_some_and(|last| same_status(last, &status))
            {
                return false;
            }
            unit.status = Some(status.clone());
        }
        if let UnitKey::Producer(id) = key
            && let Some(follow) = self.transports.get_mut(id)
        {
            follow.written = status["position"].as_f64();
            follow.duration = status["duration"].as_f64();
        }
        self.write(Write::Put {
            key: key.status_key(),
            value: status,
        });
        true
    }

    // ---- transport (producers) -------------------------------------------------------------------------

    fn transport(&mut self, producer: &str, value: Option<Json>) {
        let Some(record) = value else {
            // The key is gone: forget the record and leave the Producer running exactly as it is. No seek and
            // no state change, which is what the README promises (a later status carries no position).
            self.transports.remove(producer);
            return;
        };
        let old = self.transports.get(producer).map(|follow| &follow.record);
        if old == Some(&record) {
            return;
        }
        let seek = transport::seeks(old, &record);
        self.transports
            .entry(producer.to_string())
            .and_modify(|follow| follow.record = record.clone())
            .or_insert_with(|| Follow::new(record));
        if seek {
            self.seek_transport(producer);
        }
    }

    /// The source has read a round of the loop to its end: the next one follows it, or, when the record does not ask for the
    /// same again, the end of stream, where `eos` goes on with what it asks for.
    fn round_read(&mut self, producer: &str, seqnum: gst::Seqnum, position: Option<f64>) {
        let Some(unit) = self.units.get(&UnitKey::Producer(producer.to_string())) else {
            return;
        };
        let Some(Live::Producer(live)) = &unit.live else {
            return;
        };
        let Some(follow) = self.transports.get_mut(producer) else {
            return;
        };
        let Some(playing) = follow.playing.filter(|playing| seqnum >= playing.seqnum) else {
            return;
        };
        let round = playing.round;
        let result = if position.is_none_or(|position| (position - round.stop).abs() > 5e-3) {
            Err(anyhow::anyhow!("the round ended at {position:?} s, not at {} s", round.stop))
        } else if transport::Round::of(&follow.record, unit.duration().unwrap_or(0.0)).is_some_and(|next| next.same(&round)) {
            live.play_round(&round).map(|seqnum| {
                let left = playing.due.saturating_duration_since(tokio::time::Instant::now()).as_secs_f64();
                Some(transport::Playing::new(round, seqnum, left - transport::ROUND_GRACE))
            })
        } else {
            live.end_rounds(&round).map(|()| None)
        };
        match result {
            Ok(playing) => follow.playing = playing,
            Err(err) => {
                tracing::info!(producer, %err, "this clip loops with a pause");
                follow.plain = true;
                self.seek_transport(producer);
            }
        }
    }

    fn seek_transport(&mut self, producer: &str) {
        let result = self.try_seek(producer);
        let Some(follow) = self.transports.get_mut(producer) else {
            return;
        };
        match result {
            Ok(true) => {
                follow.pending = false;
                follow.refused = 0;
            }
            Ok(false) => follow.pending = true,
            Err(err) => {
                // A pipeline may refuse a seek for a moment: retry it soon, not at the next tick, so a clip on a timed take is
                // not late. A source that keeps refusing (a live one) is tried on each tick.
                if follow.pending {
                    tracing::debug!(producer, %err, "the transport seek failed again");
                } else {
                    tracing::info!(producer, %err, "the transport seek failed; retrying");
                }
                follow.pending = true;
                follow.refused += 1;
                if follow.refused <= SEEK_RETRIES {
                    return self.restart_ticks_after(producer, Duration::from_millis(SEEK_RETRY_MS));
                }
            }
        }
        self.restart_ticks(producer);
    }

    fn try_seek(&mut self, producer: &str) -> anyhow::Result<bool> {
        let Some(timeline) = self.timeline() else {
            return Ok(false);
        };
        let key = UnitKey::Producer(producer.to_string());
        let Some(unit) = self.units.get(&key) else {
            return Ok(false);
        };
        if unit.errored || unit.idle {
            return Ok(false);
        }
        let Some(Live::Producer(live)) = &unit.live else {
            return Ok(false);
        };
        if !live.delivers() {
            return Ok(false);
        }
        let pipeline = live.pipeline().clone();
        let (_, current, _) = pipeline.state(gst::ClockTime::ZERO);
        if !matches!(current, gst::State::Paused | gst::State::Playing) {
            return Ok(false);
        }
        let duration = unit.duration().unwrap_or(0.0);
        let Some(follow) = self.transports.get_mut(producer) else {
            return Ok(false);
        };
        let now = local_ms() + timeline.offset_ms;
        let seek = transport::plan(&follow.record, now, duration, &timeline);
        let state = transport::effective(gst::State::Playing, seek.held || seek.at_end);
        if state == gst::State::Paused && current == gst::State::Playing {
            pipeline.set_state(gst::State::Paused)?;
        }
        follow.playing = None;
        let round = transport::Round::of(&follow.record, duration).filter(|_| !follow.plain && live.plays_rounds());
        match round.map(|round| (round, live.start_rounds(&seek))) {
            Some((round, Ok(seqnum))) => {
                // The first round begins where the seek goes.
                let first = transport::LEAD_MS / 1000.0 - (seek.position - round.start) / round.rate;
                follow.playing = Some(transport::Playing::new(round, seqnum, first));
            }
            Some((_, Err(err))) => {
                tracing::info!(producer, %err, "this clip loops with a pause");
                follow.plain = true;
                transport::seek(&pipeline, &seek)?;
            }
            None => transport::seek(&pipeline, &seek)?,
        }
        tracing::debug!(
            producer,
            position = seek.position,
            rate = seek.rate,
            ?state,
            "transport seek"
        );
        follow.offset = Some(seek.offset);
        follow.at_end = seek.at_end;
        follow.written_since_seek = false;
        if state == gst::State::Playing && current != gst::State::Playing {
            pipeline.set_state(gst::State::Playing)?;
        }
        Ok(true)
    }

    fn restart_ticks(&mut self, producer: &str) {
        self.restart_ticks_after(producer, Duration::from_millis(transport::CHECK_MS));
    }

    fn restart_ticks_after(&mut self, producer: &str, delay: Duration) {
        self.epochs += 1;
        let epoch = self.epochs;
        let Some(follow) = self.transports.get_mut(producer) else {
            return;
        };
        follow.epoch = epoch;
        follow.next_tick = tokio::time::Instant::now() + delay;
        let at = follow.next_tick;
        self.spawn_tick(producer, epoch, at);
    }

    fn continue_ticks(&mut self, producer: &str) {
        let Some(follow) = self.transports.get_mut(producer) else {
            return;
        };
        let period = Duration::from_millis(transport::CHECK_MS);
        let now = tokio::time::Instant::now();
        follow.next_tick += period;
        if follow.next_tick <= now {
            follow.next_tick = now + period;
        }
        let (epoch, at) = (follow.epoch, follow.next_tick);
        self.spawn_tick(producer, epoch, at);
    }

    fn spawn_tick(&self, producer: &str, epoch: u64, at: tokio::time::Instant) {
        let inputs = self.inputs.clone();
        let producer = producer.to_string();
        tokio::spawn(async move {
            tokio::time::sleep_until(at).await;
            let _ = inputs.send(Input::Tick { producer, epoch });
        });
    }

    fn tick(&mut self, producer: &str, epoch: u64) {
        let Some(follow) = self.transports.get(producer) else {
            return;
        };
        if follow.epoch != epoch {
            return;
        }
        if follow.pending {
            self.seek_transport(producer);
            return;
        }
        if follow.playing.is_some_and(|playing| playing.due <= tokio::time::Instant::now()) {
            tracing::warn!(producer, "the next round of the loop did not come; this clip loops with a pause");
            if let Some(follow) = self.transports.get_mut(producer) {
                follow.plain = true;
            }
            self.seek_transport(producer);
            return;
        }
        self.continue_ticks(producer);
        let Some(timeline) = self.timeline() else {
            return;
        };
        let key = UnitKey::Producer(producer.to_string());
        let Some(unit) = self.units.get(&key) else {
            return;
        };
        if unit.errored || unit.idle {
            return;
        }
        let Some(pipeline) = unit.pipeline() else {
            return;
        };
        let (_, current, pending) = pipeline.state(gst::ClockTime::ZERO);
        if pending != gst::State::VoidPending
            || !matches!(current, gst::State::Paused | gst::State::Playing)
        {
            return;
        }
        let Some(actual) = unit.position() else {
            return;
        };
        let duration = unit.duration();
        let known = duration.unwrap_or(0.0);
        let now = local_ms() + timeline.offset_ms;
        let follow = &self.transports[producer];
        let record = &follow.record;
        // The periodic drift check is opt-in (`config.transportDrift`): a position query that lands late
        // would otherwise seek a playing show backwards. A record change still seeks at once; the check
        // only catches a pipeline that fell behind or ran ahead on its own.
        let resync = if follow.at_end {
            transport::media_limit(record, known) > 0.0 && !transport::at_limit(record, now, known)
        } else if self.transport_drift {
            let target = transport::media_elapsed(record, now, known);
            let drift = transport::drift(record, target, actual, known);
            if drift.abs() > transport::DRIFT_LIMIT {
                tracing::info!(
                    producer,
                    target,
                    actual,
                    drift,
                    "transport drift; seeking again"
                );
                true
            } else {
                false
            }
        } else {
            false
        };
        if resync {
            self.seek_transport(producer);
            return;
        }
        self.report_position(producer, actual, duration);
    }

    fn report_position(&mut self, producer: &str, position: f64, duration: Option<f64>) {
        let since = self.since();
        let Some(follow) = self.transports.get_mut(producer) else {
            return;
        };
        let moved = follow
            .written
            .is_none_or(|written| (position - written).abs() >= transport::STATUS_STEP);
        let lengthened = match (duration, follow.duration) {
            (Some(new), Some(old)) => (new - old).abs() > 1e-3,
            (new, old) => new.is_some() != old.is_some(),
        };
        if follow.written_since_seek && !moved && !lengthened {
            return;
        }
        let key = UnitKey::Producer(producer.to_string());
        let Some(unit) = self.units.get_mut(&key) else {
            return;
        };
        let Some(mut status) = unit.status.clone() else {
            return;
        };
        if !matches!(status["state"].as_str(), Some("playing" | "paused")) {
            return;
        }
        set_position(&mut status, Some(position), duration, follow.at_end);
        if !follow.at_end
            && let Some(object) = status.as_object_mut()
        {
            object.remove("eos");
        }
        status["since"] = since;
        unit.status = Some(status.clone());
        follow.written = Some(position);
        follow.duration = duration;
        follow.written_since_seek = true;
        self.write(Write::Put {
            key: key.status_key(),
            value: status,
        });
    }

    /// Adds a transport's `position`, `duration` and end of stream to a playing or paused status, and what a Capture says
    /// of itself to its own.
    fn decorate(&self, key: &UnitKey, status: &mut Json) {
        if let Some(Live::Capture(capture)) = self.units.get(key).and_then(|unit| unit.live.as_ref()) {
            status["capture"] = capture.report();
        }
        let UnitKey::Producer(id) = key else {
            return;
        };
        let Some(follow) = self.transports.get(id) else {
            return;
        };
        if !matches!(status["state"].as_str(), Some("playing" | "paused")) {
            return;
        }
        let Some(unit) = self.units.get(key) else {
            return;
        };
        set_position(status, unit.position(), unit.duration(), follow.at_end);
    }

    // ---- owners -----------------------------------------------------------------------------------------

    /// Idles the units of owners that went idle and starts those of owners that came back.
    fn owners_changed(&mut self) {
        let keys: Vec<UnitKey> = self.units.keys().cloned().collect();
        for key in keys {
            let Some(unit) = self.units.get(&key) else {
                continue;
            };
            let Some(owner) = unit.owner.clone() else {
                continue;
            };
            if self.owners.is_idle(&owner) {
                if !unit.idle {
                    self.go_idle(&key);
                }
            } else if unit.idle {
                let spec = unit.spec.clone();
                self.start(key, spec, 0);
            }
        }
    }

    fn go_idle(&mut self, key: &UnitKey) {
        let Some(unit) = self.units.get_mut(key) else {
            return;
        };
        if unit.idle {
            return;
        }
        self.halt(key);
        if let Some(unit) = self.units.get_mut(key) {
            unit.idle = true;
            unit.errored = false;
            unit.failures = 0;
        }
        let since = self.since();
        self.report(key, state_status("idle", since, false));
    }

    /// Every pipeline to NULL before the process exits: inline, not on retire threads.
    fn shutdown(&mut self) {
        let keys: Vec<UnitKey> = self.units.keys().cloned().collect();
        for key in keys {
            if let Some(live) = self.detach(&key) {
                retire(live);
            }
        }
    }

    // ---- telemetry ---------------------------------------------------------------------------------------

    /// Logs a unit's error or warning (its status carries the error; nothing listens for a warning).
    fn event(&self, key: &UnitKey, kind: &str, message: Option<&str>, element: Option<&str>) {
        tracing::warn!(unit = %key.spec_key(), kind, message = message.unwrap_or(""), element = element.unwrap_or(""), "unit {kind}");
    }

    fn write(&self, write: Write) {
        let _ = self.writes.send(write);
    }

    fn since(&self) -> Json {
        match *self.clock.borrow() {
            Some(sample) => json!(local_ms() + sample.offset_ms),
            None => Json::Null,
        }
    }
}

/// This machine's wall clock in ms (for events written before the hub clock is sampled).
pub fn wall_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// The hub's engine error event shape (`public/events.js`).
pub fn engine_error(message: &str, code: &str, address: Option<&str>, time: f64) -> Json {
    let mut event = json!({ "level": "error", "message": message, "code": code, "time": time });
    if let Some(address) = address {
        event["address"] = json!(address);
    }
    event
}

fn set_null(pipeline: &gst::Pipeline) {
    if let Err(err) = pipeline.set_state(gst::State::Null) {
        tracing::warn!(%err, "pipeline did not go to NULL");
    }
}

fn state_name(state: gst::State) -> &'static str {
    match state {
        gst::State::Playing => "playing",
        gst::State::Paused => "paused",
        _ => "null",
    }
}

fn state_status(state: &str, since: Json, eos: bool) -> Json {
    let mut status = json!({ "state": state, "since": since });
    if eos {
        status["eos"] = json!(true);
    }
    status
}

fn error_status(message: String, element: Option<String>, since: Json) -> Json {
    let mut error = json!({ "message": message });
    if let Some(element) = element {
        error["element"] = json!(element);
    }
    json!({ "state": "error", "since": since, "error": error })
}

fn set_position(status: &mut Json, position: Option<f64>, duration: Option<f64>, at_end: bool) {
    let ms = |seconds: f64| (seconds * 1000.0).round() / 1000.0;
    let Some(object) = status.as_object_mut() else {
        return;
    };
    for (name, value) in [("position", position), ("duration", duration)] {
        match value {
            Some(value) => object.insert(name.into(), json!(ms(value))),
            None => object.remove(name),
        };
    }
    if at_end {
        object.insert("eos".into(), json!(true));
    }
}

fn same_status(a: &Json, b: &Json) -> bool {
    ["state", "error", "eos", "revision", "capture"].iter().all(|field| a[field] == b[field])
}

/// The bus watch of one build: state changes, EOS, errors, warnings; the level meters and the loudness
/// streams. A thread because the bus blocks.
#[allow(clippy::too_many_arguments)]
fn watch_bus(
    pipeline: &gst::Pipeline,
    unit: UnitKey,
    generation: u64,
    stop: Arc<AtomicBool>,
    inputs: mpsc::UnboundedSender<Input>,
    meters: Arc<Mutex<Vec<Meter>>>,
    loudness: Arc<Mutex<Vec<Loudness>>>,
    stats: Option<Arc<Mutex<FrameStats>>>,
    streams: Streams,
    clock: watch::Receiver<Option<ClockSample>>,
) {
    let pipeline = pipeline.clone();
    let name = format!("bus-{}-{}", unit.kind(), unit.id());
    let spawned = std::thread::Builder::new().name(name).spawn(move || {
        let Some(bus) = pipeline.bus() else {
            return;
        };
        let types = [
            gst::MessageType::Error,
            gst::MessageType::Warning,
            gst::MessageType::Eos,
            gst::MessageType::SegmentDone,
            gst::MessageType::Application,
            gst::MessageType::StateChanged,
            gst::MessageType::Element,
            gst::MessageType::Latency,
        ];
        let lock = || {
            meters
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        };
        let pipeline_object = pipeline.upcast_ref::<gst::Object>();
        let mut next_frame = Instant::now() + METER_PERIOD;
        let mut next_stats = Instant::now() + STATS_PERIOD;
        while !stop.load(Ordering::SeqCst) {
            let mut wait = Duration::from_millis(100);
            let mut meters = lock();
            if !meters.is_empty() {
                let now = Instant::now();
                if now >= next_frame {
                    for meter in meters.iter_mut() {
                        if let Some(frame) = meter.frame(now) {
                            send_stream(&streams, frame);
                        }
                    }
                    next_frame += METER_PERIOD;
                    if next_frame <= now {
                        next_frame = now + METER_PERIOD;
                    }
                }
                wait = wait.min(next_frame.saturating_duration_since(now));
            }
            drop(meters);
            // The programme frame gauge: one JSON record a second on `gst/channel/<id>/@stats`, a bus key
            // (`@stats` is never stored) so a station can watch the channel's health without a KV write.
            if let Some(gauge) = &stats {
                let now = Instant::now();
                if now >= next_stats {
                    let snapshot = gauge
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .snapshot(now);
                    send_stream(
                        &streams,
                        Publish::json(format!("{}/@stats", unit.spec_key()), &snapshot),
                    );
                    next_stats = now + STATS_PERIOD;
                }
                wait = wait.min(next_stats.saturating_duration_since(Instant::now()));
            }
            let timeout = gst::ClockTime::from_nseconds(wait.as_nanos() as u64);
            let Some(msg) = bus.timed_pop_filtered(timeout, &types) else {
                continue;
            };
            let from_pipeline = msg.src() == Some(pipeline_object);
            let element = || {
                msg.src()
                    .filter(|_| !from_pipeline)
                    .map(|src| src.name().to_string())
            };
            let message = match msg.view() {
                gst::MessageView::Element(element_message) => {
                    if let Some(structure) = element_message.structure() {
                        let now = Instant::now();
                        if structure.name() == "level"
                            && let Some(src) = msg.src()
                            && let Some(levels) = level_db(structure)
                        {
                            for meter in lock().iter_mut() {
                                meter.update(src.name().as_str(), levels, now);
                            }
                        } else if structure.name() == "stromdsp-meter"
                            && let Some(src) = msg.src()
                        {
                            let hub = clock
                                .borrow()
                                .as_ref()
                                .map_or_else(local_ms, |sample| local_ms() + sample.offset_ms);
                            let payloads: Vec<_> = loudness
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .iter()
                                .filter(|stream| stream.element == src.name().as_str())
                                .filter_map(|stream| {
                                    stream
                                        .payload(structure, hub)
                                        .map(|value| (stream.subject.clone(), value))
                                })
                                .collect();
                            for (subject, value) in payloads {
                                send_stream(&streams, Publish::json(subject, &value));
                            }
                        }
                    }
                    continue;
                }
                gst::MessageView::Error(err) => PipelineMessage::Error {
                    message: err.error().message().to_string(),
                    element: element(),
                },
                gst::MessageView::Warning(warning) => PipelineMessage::Warning {
                    message: warning.error().message().to_string(),
                    element: element(),
                },
                // A source that joins a running pipeline, or learns of its delay only now, is later than the mixers and sinks were
                // told to wait for: they would drop all it sends. GStreamer leaves telling them to the application.
                gst::MessageView::Latency(_) => {
                    let _ = pipeline.recalculate_latency();
                    continue;
                }
                gst::MessageView::Application(message)
                    if message.structure().is_some_and(|structure| structure.name() == DELIVERS) =>
                {
                    PipelineMessage::Delivers
                }
                gst::MessageView::SegmentDone(done) => PipelineMessage::SegmentDone {
                    seqnum: msg.seqnum(),
                    position: match done.get() {
                        gst::GenericFormattedValue::Time(time) => time.map(|time| time.nseconds() as f64 / 1e9),
                        _ => None,
                    },
                },
                gst::MessageView::Eos(_) => PipelineMessage::Eos,
                gst::MessageView::StateChanged(change)
                    if from_pipeline && change.pending() == gst::State::VoidPending =>
                {
                    PipelineMessage::State(change.current())
                }
                _ => continue,
            };
            let input = Input::Pipeline {
                unit: unit.clone(),
                generation,
                message,
            };
            if inputs.send(input).is_err() {
                break;
            }
        }
    });
    if let Err(err) = spawned {
        tracing::error!(%err, "cannot start the bus watch of a unit");
    }
}

/// Applies the inputs in order until the queue closes or the shutdown is done.
pub async fn run(
    mut inputs: mpsc::UnboundedReceiver<Input>,
    mut engine: Engine,
    ready: oneshot::Sender<()>,
) {
    let mut ready = Some(ready);
    while let Some(input) = inputs.recv().await {
        let started = Instant::now();
        let what = input.describe();
        let more = engine.handle(input, &mut ready).await;
        let took = started.elapsed();
        if took >= SLOW_INPUT {
            tracing::warn!(input = %what, ms = took.as_millis() as u64, "an input held the engine queue");
        }
        if !more {
            break;
        }
    }
}

#[cfg(test)]
#[path = "tests/domain.rs"]
mod tests;
