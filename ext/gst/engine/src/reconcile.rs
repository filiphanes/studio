//! The reconciler (PLAYOUT §2.3, T11, T12). It consumes the `gst.graph.*` changes in order and keeps one
//! pipeline per graph in step with its GraphSpec, reporting each graph under `gst.graph.<g>.status`. A
//! changed spec is applied to the running pipeline element by element (`diff.rs`), so the elements it does
//! not touch keep running as the same objects; a change the diff cannot apply rebuilds the graph.
//!
//! Errors stay inside their graph: a graph that fails goes to NULL and is retried after 2, 5, then 10 s
//! (capped), while the other graphs keep running. Prop groups (`.prop.<el>[.<pad>].<group>`, T13) are held
//! in `Holds`, applied at once to an element that runs and to each element as it appears. A transport
//! (`.transport`, T14) is followed by seeks, a drift check and the limit (`transport.rs`); the graph's status
//! then also carries `position` and `duration`. Any other key below a graph (`.status`) is not read here.
//!
//! Owner idling (§2.3): the owners' status records (`ext.<id>`) come in on the same queue. When an owner's
//! status is `disabled` or `stopped`, its graphs go to NULL and report `idle`; they are built again when the
//! status becomes `running` (or the record goes).
//!
//! Telemetry (T15): every error, warning, end of stream and state change of a graph is published on the
//! stream `gst.event`; an engine-level failure (a missing element factory) is also `event.gst.error`. Each
//! graph's bus watch collects its meters. A graph with a `mount` (T16) is served by the RTSP server instead
//! of being run here; its status follows the media the server makes for it, and a changed spec mounts it
//! again.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;
use serde_json::{Value as Json, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::clock::{ClockSample, local_ms};
use crate::diff;
use crate::graph::{self, GraphSpec, Live, MissingFactory};
use crate::holds::{Holds, PropTarget};
use crate::kv::{Change, Event, Publish, Streams, send_stream};
use crate::owner::{self, Owners};
use crate::rtsp;
use crate::streams::{Loudness, LoudnessSpec, METER_PERIOD, Meter, MeterSpec, level_db};
use crate::transport::{self, Follow};
use crate::tween::Timeline;
use crate::webrtc;

/// Everything the reconciler reacts to, in one queue: the KV watch of the graphs and of the owners' status
/// records, what the pipelines' buses report, the retry timers and the shutdown request.
#[derive(Debug)]
pub enum Input {
    Kv(Event),
    /// A change of the `ext.>` watch (an owner's status record).
    Owner(Event),
    /// A message from the bus of one build of one graph. Messages of any other build are ignored.
    Pipeline {
        graph: String,
        generation: u64,
        message: PipelineMessage,
    },
    /// A retry timer of one build has run out.
    Retry {
        graph: String,
        generation: u64,
    },
    /// The drift check of a graph's transport (T14), every 500 ms. A tick of an older chain is ignored.
    Tick {
        graph: String,
        epoch: u64,
    },
    /// Sets every pipeline to NULL, then answers on `done`.
    Shutdown {
        done: oneshot::Sender<()>,
    },
}

/// What a pipeline's bus reports: its own state changes, end of stream, and errors and warnings (from any
/// element).
#[derive(Debug, Clone, PartialEq)]
pub enum PipelineMessage {
    State(gst::State),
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

/// A write of one of the engine's own keys, or a message it publishes. The writer applies them in order
/// (`kv::write_all`).
#[derive(Debug, Clone, PartialEq)]
pub enum Write {
    Put { key: String, value: Json },
    Delete { key: String },
    Publish(Publish),
}

/// The stream of every graph's errors, warnings, ends of stream and state changes.
pub const EVENT_SUBJECT: &str = "gst.event";

/// The engine's own failures (a missing plugin), in the hub's event shape (`public/events.js`).
pub const ENGINE_ERROR_SUBJECT: &str = "event.gst.error";

/// The retry delays after the first, second and later failures in a row.
const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
];

fn retry_delay(failures: u32) -> Duration {
    RETRY_DELAYS[(failures.max(1) as usize - 1).min(RETRY_DELAYS.len() - 1)]
}

fn status_key(graph: &str) -> String {
    format!("gst.graph.{graph}.status")
}

/// A graph as the reconciler holds it: the spec its pipeline runs and that build.
struct Running {
    spec: Json,
    /// The spec's `owner`, for telemetry and owner idling.
    owner: Option<String>,
    /// The parsed spec the pipeline runs (what the next change is diffed against). `None` without a pipeline.
    parsed: Option<GraphSpec>,
    /// `None` while the build has failed and its retry is pending, for a mounted graph and for an idle one.
    pipeline: Option<gst::Pipeline>,
    /// The pipeline's elements and links, as the diff changes them.
    live: Live,
    /// The meters the bus watch publishes, replaced when a change alters them.
    meters: Arc<Mutex<Vec<Meter>>>,
    /// The loudness streams the bus watch publishes, replaced when a change alters them (ST03).
    loudness: Arc<Mutex<Vec<Loudness>>>,
    /// The RTSP path a mounted graph is served at.
    mount: Option<String>,
    generation: u64,
    /// Ends this build's bus watch.
    stop: Arc<AtomicBool>,
    /// Consecutive failures, for the retry delay. Reset when the graph reaches PLAYING or PAUSED.
    failures: u32,
    /// After a failure, the messages of this build are not reported until its retry.
    errored: bool,
    /// The owner is idle: nothing runs, the spec waits for the owner to be back.
    idle: bool,
    /// The last status written, so an unchanged state writes nothing.
    status: Option<Json>,
}

impl Running {
    /// A graph with nothing running yet.
    fn new(spec: Json, owner: Option<String>, generation: u64, failures: u32) -> Self {
        Self {
            spec,
            owner,
            parsed: None,
            pipeline: None,
            live: Live::default(),
            meters: Arc::default(),
            loudness: Arc::default(),
            mount: None,
            generation,
            stop: Arc::new(AtomicBool::new(false)),
            failures,
            errored: false,
            idle: false,
            status: None,
        }
    }

    /// Stops what runs (the bus watch, the pipeline at NULL, the mount) and forgets it.
    fn halt(&mut self, rtsp: Option<&rtsp::Server>) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(pipeline) = self.pipeline.take() {
            set_null(&pipeline);
        }
        if let (Some(path), Some(rtsp)) = (self.mount.take(), rtsp) {
            rtsp.unmount(&path);
        }
        self.parsed = None;
        self.live = Live::default();
    }
}

/// The state of the graphs. Its pipelines and timers report back through `inputs`.
pub struct Reconciler {
    graphs: BTreeMap<String, Running>,
    generation: u64,
    inputs: mpsc::UnboundedSender<Input>,
    writes: mpsc::UnboundedSender<Write>,
    streams: Streams,
    clock: watch::Receiver<Option<ClockSample>>,
    /// The RTSP server mounts are served by; `None` when it could not start.
    rtsp: Option<Arc<rtsp::Server>>,
    /// Prop groups by graph, applied to elements as they appear.
    holds: Holds,
    /// The owners' last status records (`owner.rs`).
    owners: Owners,
    /// The owners whose graphs are idle: set on `disabled` or `stopped`, cleared on `running` or when the
    /// record goes, kept through the statuses between (`starting`, `restarting`, `crashed`).
    idle_owners: BTreeSet<String>,
    /// The transports by graph (T14), kept whether or not the graph runs, like the held prop groups.
    transports: BTreeMap<String, Follow>,
    /// The last tick chain started (`Follow::epoch`).
    epochs: u64,
    /// The running tees a WHEP viewer may attach to (T30). Sessions belong to one build of a graph.
    webrtc: Arc<webrtc::Registry>,
}

impl Reconciler {
    pub fn new(
        inputs: mpsc::UnboundedSender<Input>,
        writes: mpsc::UnboundedSender<Write>,
        streams: Streams,
        clock: watch::Receiver<Option<ClockSample>>,
        rtsp: Option<Arc<rtsp::Server>>,
        owners: Owners,
        webrtc: Arc<webrtc::Registry>,
    ) -> Self {
        Self {
            graphs: BTreeMap::new(),
            generation: 0,
            inputs,
            writes,
            streams,
            clock,
            rtsp,
            holds: Holds::default(),
            owners,
            idle_owners: BTreeSet::new(),
            transports: BTreeMap::new(),
            epochs: 0,
            webrtc,
        }
    }

    /// A change of the KV watch: `gst.graph.<g>` is a graph, `gst.graph.<g>.prop.<el>[.<pad>].<group>` a
    /// prop group (T13), `gst.graph.<g>.transport` its transport (T14). Other keys below a graph (`.status`)
    /// are not read here.
    fn change(&mut self, change: Change) {
        let Some(name) = change.key.strip_prefix("gst.graph.") else {
            return;
        };
        let (graph, below) = match name.split_once('.') {
            Some((graph, below)) => (graph, Some(below)),
            None => (name, None),
        };
        if graph.is_empty() {
            return;
        }
        match below {
            None => match change.value {
                Some(spec) => self.set(graph, spec),
                None => self.remove(graph),
            },
            Some("transport") => self.transport(graph, change.value),
            Some(below) => {
                if let Some(target) = PropTarget::parse(below) {
                    self.prop_group(graph, target, change.revision, change.value);
                }
            }
        }
    }

    /// A prop group was written or deleted. A write is held (so every later build of its element gets it)
    /// and applied now when its element runs; a group for an element or pad that does not exist yet waits.
    /// A deletion only forgets the group: the properties keep their last values.
    fn prop_group(&mut self, graph: &str, target: PropTarget, revision: u64, value: Option<Json>) {
        let Some(group) = value else {
            self.holds.remove(graph, &target);
            return;
        };
        self.holds.put(graph, target.clone(), revision, group);
        let timeline = self.timeline();
        let Some(running) = self.graphs.get(graph) else {
            return;
        };
        if running.pipeline.is_none() || running.errored || running.idle {
            return;
        }
        if let Some(element) = running.live.elements.get(&target.element) {
            self.holds
                .apply_target(graph, &target, element, timeline.as_ref());
        }
    }

    /// Where hub time lands on the pipelines' running time (`None` before the hub clock is sampled).
    /// Hands the graph's running pipeline and elements to the WHEP registry. It drops the graph's
    /// sessions when this is a new build (a different pipeline or tee).
    fn publish_webrtc(&self, graph: &str) {
        if let Some(running) = self.graphs.get(graph)
            && let Some(pipeline) = &running.pipeline
        {
            self.webrtc.publish(graph, pipeline, &running.live.elements);
        }
    }

    fn timeline(&self) -> Option<Timeline> {
        Timeline::new(*self.clock.borrow(), graph::base_time())
    }

    /// A new value of a graph's key: applied to the running pipeline when the diff can, built from scratch
    /// otherwise; held without running while its owner is idle.
    fn set(&mut self, graph: &str, spec: Json) {
        if self
            .graphs
            .get(graph)
            .is_some_and(|running| running.spec == spec)
        {
            return;
        }
        if let Some(owner) = spec["owner"].as_str()
            && self.idle_owners.contains(owner)
        {
            self.hold_idle(graph, spec);
            return;
        }
        if self.change_in_place(graph, &spec) {
            return;
        }
        self.teardown(graph);
        self.start(graph, spec, 0);
    }

    /// Applies a new spec to the graph's running pipeline with the element-level diff. Returns false when
    /// the graph has to be built from scratch instead: nothing runs (it failed, is idle, or is mounted), the
    /// new spec does not parse or is mounted, or the diff failed (its pipeline is then thrown away).
    fn change_in_place(&mut self, graph: &str, spec: &Json) -> bool {
        // A transport that holds (paused, or stopped at its limit) keeps a playing spec at PAUSED.
        let held = self.transports.get(graph).is_some_and(Follow::holds);
        let offset = self.transports.get(graph).and_then(|follow| follow.offset);
        let Some(running) = self.graphs.get_mut(graph) else {
            return false;
        };
        let (Some(pipeline), Some(old)) = (running.pipeline.clone(), running.parsed.clone()) else {
            return false;
        };
        if running.errored || running.idle {
            return false;
        }
        let Ok(new) = serde_json::from_value::<GraphSpec>(spec.clone()) else {
            return false;
        };
        if new.mount.is_some() {
            return false;
        }
        let (Ok(was), Ok(target)) = (
            graph::target_state(old.state.as_deref()),
            graph::target_state(new.state.as_deref()),
        ) else {
            return false;
        };
        let (was, target) = (
            transport::effective(was, held),
            transport::effective(target, held),
        );
        let timeline = Timeline::new(*self.clock.borrow(), graph::base_time());
        let holds = &mut self.holds;
        let applied = diff::apply(
            pipeline.upcast_ref(),
            &mut running.live,
            &old,
            &new,
            &self.streams,
            &mut |name, element| holds.apply(graph, name, element, timeline.as_ref()),
        );
        if let Err(err) = applied {
            let err = format!("{err:#}");
            tracing::warn!(graph, %err, "the change cannot be applied in place; rebuilding the graph");
            return false;
        }
        // Groups that waited for a pad the change has made (a request pad on an element that stays).
        holds.apply_waiting(graph, &running.live.elements, timeline.as_ref());
        // A sink the change added gets the transport's running-time offset too.
        if let Some(offset) = offset {
            transport::set_offset(&pipeline, offset);
        }
        if meter_specs(&old) != meter_specs(&new) {
            let meters = meter_specs(&new).into_iter().map(Meter::new).collect();
            *running.meters.lock().unwrap_or_else(|p| p.into_inner()) = meters;
        }
        if loudness_specs(&old) != loudness_specs(&new) {
            let loudness = loudness_specs(&new)
                .into_iter()
                .map(|(name, spec)| Loudness::new(name, spec))
                .collect();
            *running.loudness.lock().unwrap_or_else(|p| p.into_inner()) = loudness;
        }
        running.spec = spec.clone();
        running.owner = new.owner.clone();
        running.parsed = Some(new);
        self.publish_webrtc(graph);
        if target != was {
            if let Err(err) = pipeline.set_state(target) {
                tracing::warn!(graph, %err, "the graph cannot change its state in place; rebuilding it");
                return false;
            }
            // A state reached at once is reported now; one still under way is reported by the bus.
            let (_, current, pending) = pipeline.state(gst::ClockTime::ZERO);
            if pending == gst::State::VoidPending {
                self.settled(graph, state_name(current));
            }
        }
        true
    }

    fn remove(&mut self, graph: &str) {
        self.teardown(graph);
        self.write(Write::Delete {
            key: status_key(graph),
        });
    }

    /// Stops a graph's pipeline (or unmounts it) and forgets it. Its status key is left to the caller.
    fn teardown(&mut self, graph: &str) {
        if let Some(mut running) = self.graphs.remove(graph) {
            running.halt(self.rtsp.as_deref());
        }
        self.webrtc.forget(graph);
    }

    /// Keeps `spec` for a graph whose owner is idle: nothing runs, and the status says `idle`.
    fn hold_idle(&mut self, graph: &str, spec: Json) {
        let owner = spec["owner"].as_str().map(str::to_string);
        if let Some(running) = self.graphs.get_mut(graph)
            && running.idle
        {
            running.spec = spec;
            running.owner = owner;
            return;
        }
        self.teardown(graph);
        let mut running = Running::new(spec, owner, 0, 0);
        running.idle = true;
        self.graphs.insert(graph.to_string(), running);
        self.settled(graph, "idle");
    }

    /// A change of an owner's status record (`ext.<id>`). The owners tracker takes it first; then the
    /// owner's graphs go idle on `disabled` or `stopped`, and come back on `running` or when the record goes.
    async fn owner_record(&mut self, event: Event) {
        let Event::Change(change) = &event else {
            return;
        };
        let Some(owner) = owner::owner_of(&change.key).map(str::to_string) else {
            return;
        };
        let back = change.value.is_none()
            || change
                .value
                .as_ref()
                .and_then(|record| record.get("status"))
                .and_then(Json::as_str)
                == Some("running");
        track(&self.owners, event).await;
        if self.owners.is_idle(&owner) {
            if self.idle_owners.insert(owner.clone()) {
                tracing::info!(owner, "the owner is idle: its graphs go to NULL");
                for graph in self.graphs_of(&owner) {
                    self.go_idle(&graph);
                }
            }
        } else if back {
            let idle_graphs: Vec<String> = self
                .graphs_of(&owner)
                .into_iter()
                .filter(|graph| self.graphs.get(graph).is_some_and(|running| running.idle))
                .collect();
            self.idle_owners.remove(&owner);
            // A graph can arrive between the owner's record and this task: start every graph that is idle, not
            // only the ones held when the idle transition happened.
            if !idle_graphs.is_empty() {
                tracing::info!(owner, "the owner is back: its graphs run again");
            }
            for graph in idle_graphs {
                if let Some(spec) = self.graphs.get(&graph).map(|running| running.spec.clone()) {
                    self.start(&graph, spec, 0);
                }
            }
        }
    }

    fn graphs_of(&self, owner: &str) -> Vec<String> {
        self.graphs
            .iter()
            .filter(|(_, running)| running.owner.as_deref() == Some(owner))
            .map(|(graph, _)| graph.clone())
            .collect()
    }

    /// Takes a graph to NULL (dropping its pipeline or mount) and reports it `idle`. Its spec stays, and a
    /// pending retry finds nothing to retry.
    fn go_idle(&mut self, graph: &str) {
        let Some(running) = self.graphs.get_mut(graph) else {
            return;
        };
        if running.idle {
            return;
        }
        running.halt(self.rtsp.as_deref());
        self.webrtc.forget(graph);
        running.idle = true;
        running.errored = false;
        running.failures = 0;
        self.settled(graph, "idle");
    }

    /// Builds `spec` as a new build of `graph` and starts it (or mounts it). A spec that does not parse is
    /// reported and not retried: only a new value of the key can fix it. A build that fails is reported and
    /// retried; a missing element factory is also an engine-level failure, announced once per spec value
    /// (not on each retry).
    fn start(&mut self, graph: &str, spec: Json, failures: u32) {
        let parsed = match serde_json::from_value::<GraphSpec>(spec.clone()) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::warn!(graph, %err, "graph spec does not parse");
                let message = format!("invalid spec: {err}");
                let owner = spec["owner"].as_str().map(str::to_string);
                self.event(graph, owner.as_deref(), "error", Some(&message), None);
                let since = self.since();
                self.report(graph, error_status(message, None, since));
                return;
            }
        };
        self.generation += 1;
        let generation = self.generation;
        // A replaced build's bus watch must end with it (a retry replaces the failed build's record).
        if let Some(old) = self.graphs.get(graph) {
            old.stop.store(true, Ordering::SeqCst);
        }
        let built = match &parsed.mount {
            Some(path) => self.mount(graph, generation, path, &parsed).map(|()| None),
            None => self.build(graph, &parsed).map(Some),
        };
        let mut running = Running::new(spec, parsed.owner.clone(), generation, failures);
        // The bus watch goes in before the first state change and the pipeline starts after it: a GL
        // pipeline reports ASYNC and can settle before `set_state` returns, so a watch attached afterwards
        // would miss the message that says the graph is playing. Messages sent during the start wait in
        // the input queue until the graph is inserted below.
        let prepared = match built {
            Ok(pipeline) => match pipeline {
                Some((pipeline, live, target)) => {
                    let meters = meter_specs(&parsed).into_iter().map(Meter::new).collect();
                    *running.meters.lock().unwrap_or_else(|p| p.into_inner()) = meters;
                    let loudness = loudness_specs(&parsed)
                        .into_iter()
                        .map(|(name, spec)| Loudness::new(name, spec))
                        .collect();
                    *running.loudness.lock().unwrap_or_else(|p| p.into_inner()) = loudness;
                    watch_bus(
                        &pipeline,
                        graph,
                        generation,
                        running.stop.clone(),
                        self.inputs.clone(),
                        running.meters.clone(),
                        running.loudness.clone(),
                        self.streams.clone(),
                        self.clock.clone(),
                    );
                    if let Err(err) = graph::start(&pipeline, target) {
                        let _ = pipeline.set_state(gst::State::Null);
                        running.stop.store(true, Ordering::SeqCst);
                        self.failed(graph, parsed.owner.as_deref(), running, err, failures);
                        return;
                    }
                    Some((pipeline, live))
                }
                // A mount runs nothing until a client asks for it.
                None => None,
            },
            Err(err) => {
                self.failed(graph, parsed.owner.as_deref(), running, err, failures);
                return;
            }
        };
        // The bus watch is the one source of the pipeline's state: it was attached before the start, so its
        // first state change is queued and arrives after the graph is inserted below. A settled state read
        // here would race that message, and the event that belongs to the state change would be lost.
        let mounted = prepared.is_none();
        if let Some((pipeline, live)) = prepared {
            running.pipeline = Some(pipeline);
            running.live = live;
        }
        running.mount = parsed.mount.clone();
        running.parsed = Some(parsed);
        self.graphs.insert(graph.to_string(), running);
        self.publish_webrtc(graph);
        // A mount runs nothing until a client asks for it; it has no pipeline state to report.
        if mounted {
            let since = self.since();
            self.report(graph, state_status("null", since, false));
        }
    }

    /// Reports a build that failed: the graph's status and event, the engine error a missing factory also is,
    /// and its retry. The graph's spec is kept so a retry can build it again.
    fn failed(
        &mut self,
        graph: &str,
        owner: Option<&str>,
        mut running: Running,
        err: anyhow::Error,
        failures: u32,
    ) {
        let message = format!("{err:#}");
        if failures == 0
            && let Some(missing) = err.downcast_ref::<MissingFactory>()
        {
            let code = "missing-factory";
            self.engine_error(&missing.to_string(), code, graph);
        }
        running.failures = failures + 1;
        running.errored = true;
        let failures = running.failures;
        let generation = running.generation;
        tracing::warn!(graph, %message, failures, "graph failed to build; retrying");
        self.graphs.insert(graph.to_string(), running);
        self.event(graph, owner, "error", Some(&message), None);
        let since = self.since();
        self.report(graph, error_status(message, None, since));
        self.schedule_retry(graph, generation, failures);
    }

    /// Builds a graph's pipeline: its elements and links, the held prop groups of every element, and the
    /// state it should run at. It is still at NULL; `start` attaches the bus watch and then starts it.
    fn build(
        &mut self,
        graph: &str,
        spec: &GraphSpec,
    ) -> anyhow::Result<(gst::Pipeline, Live, gst::State)> {
        let mut target = graph::target_state(spec.state.as_deref())?;
        // With a transport, a playing graph starts at PAUSED: its first seek runs once it has prerolled
        // (`pipeline_message`), then it plays, so the media never runs from 0 on the shared timeline.
        if let Some(follow) = self.transports.get_mut(graph) {
            follow.pending = true;
            target = transport::effective(target, true);
        }
        let (pipeline, live) = graph::assemble(spec, &self.streams)?;
        let timeline = self.timeline();
        for (name, element) in &live.elements {
            self.holds.apply(graph, name, element, timeline.as_ref());
        }
        // The caller starts it after the bus watch is in place: the first state change is not lost.
        Ok((pipeline, live, target))
    }

    /// Mounts a graph on the RTSP server. The states of the media the server makes for it come back as
    /// this build's state messages.
    fn mount(
        &self,
        graph: &str,
        generation: u64,
        path: &str,
        spec: &GraphSpec,
    ) -> anyhow::Result<()> {
        let rtsp = self
            .rtsp
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("the RTSP server is not running"))?;
        if let Some((other, _)) = self
            .graphs
            .iter()
            .find(|(name, running)| *name != graph && running.mount.as_deref() == Some(path))
        {
            anyhow::bail!("mount {path} is already served by graph {other}");
        }
        let inputs = self.inputs.clone();
        let name = graph.to_string();
        let on_state: rtsp::OnState = Arc::new(move |state| {
            let _ = inputs.send(Input::Pipeline {
                graph: name.clone(),
                generation,
                message: PipelineMessage::State(state),
            });
        });
        rtsp.mount(path, spec, &self.streams, on_state)
    }

    /// A message from the bus of one build. Messages of an older build, or of a build that has failed,
    /// are ignored.
    fn pipeline_message(&mut self, graph: &str, generation: u64, message: PipelineMessage) {
        let Some(running) = self.graphs.get_mut(graph) else {
            return;
        };
        if running.generation != generation || running.errored || running.idle {
            return;
        }
        let mount = running.mount.is_some();
        match message {
            PipelineMessage::State(state) => {
                let prerolled = matches!(state, gst::State::Playing | gst::State::Paused);
                if prerolled {
                    running.failures = 0;
                }
                // A seek of the transport that waited for the pipeline runs once it has prerolled.
                if prerolled
                    && !mount
                    && self
                        .transports
                        .get(graph)
                        .is_some_and(|follow| follow.pending)
                {
                    self.seek_transport(graph);
                }
                // A pipeline of our own reports the state its spec asks for once it gets there (PAUSED for a
                // playing spec while its transport holds). A state its spec no longer asks for is a message
                // from before a change of `state` applied in place (the build, and so the bus watch, is the
                // same), and is not reported. A mount reports whatever its media does.
                if !mount
                    && self
                        .effective_target(graph)
                        .is_some_and(|target| target != state)
                {
                    return;
                }
                self.settled(graph, state_name(state));
            }
            PipelineMessage::Eos if !mount && self.transports.contains_key(graph) => {
                // The end of the media under a transport: a loop wraps to `start` (the seek to the looped
                // target), otherwise the graph pauses on its last frame and reports the end of stream.
                let looped = self
                    .transports
                    .get(graph)
                    .is_some_and(|follow| transport::truthy(follow.record.get("loop")));
                if looped {
                    self.seek_transport(graph);
                    return;
                }
                if let Some(follow) = self.transports.get_mut(graph) {
                    follow.at_end = true;
                }
                let owner = running.owner.clone();
                if let Some(pipeline) = &running.pipeline
                    && let Err(err) = pipeline.set_state(gst::State::Paused)
                {
                    tracing::warn!(graph, %err, "the graph cannot pause on its last frame");
                }
                self.event(graph, owner.as_deref(), "eos", None, None);
                let since = self.since();
                let state = self
                    .graphs
                    .get(graph)
                    .and_then(|running| running.status.as_ref())
                    .and_then(|status| status["state"].as_str())
                    .unwrap_or("playing")
                    .to_string();
                self.report(graph, state_status(&state, since, true));
            }
            PipelineMessage::Eos => {
                let state = running
                    .status
                    .as_ref()
                    .and_then(|status| status["state"].as_str())
                    .unwrap_or("playing")
                    .to_string();
                let owner = running.owner.clone();
                self.event(graph, owner.as_deref(), "eos", None, None);
                let since = self.since();
                self.report(graph, state_status(&state, since, true));
            }
            PipelineMessage::Warning { message, element } => {
                let owner = running.owner.clone();
                tracing::info!(graph, %message, ?element, "graph warning");
                self.event(
                    graph,
                    owner.as_deref(),
                    "warning",
                    Some(&message),
                    element.as_deref(),
                );
            }
            PipelineMessage::Error { message, element } => {
                self.fail(graph, generation, message, element)
            }
        }
    }

    /// A build failed while it ran: it goes to NULL, its error is reported, and it is retried after the
    /// backoff for the number of failures in a row.
    fn fail(&mut self, graph: &str, generation: u64, message: String, element: Option<String>) {
        let Some(running) = self.graphs.get_mut(graph) else {
            return;
        };
        running.errored = true;
        running.failures += 1;
        running.halt(self.rtsp.as_deref());
        self.webrtc.forget(graph);
        let failures = running.failures;
        tracing::warn!(graph, %message, ?element, failures, "graph failed; retrying");
        let owner = running.owner.clone();
        self.event(
            graph,
            owner.as_deref(),
            "error",
            Some(&message),
            element.as_deref(),
        );
        let since = self.since();
        self.report(graph, error_status(message, element, since));
        self.schedule_retry(graph, generation, failures);
    }

    /// The retry timer of a build. The graph is rebuilt from its spec if it is still that failed build.
    fn retry(&mut self, graph: &str, generation: u64) {
        let Some(running) = self.graphs.get(graph) else {
            return;
        };
        if running.generation != generation || !running.errored || running.idle {
            return;
        }
        let spec = running.spec.clone();
        let failures = running.failures;
        self.start(graph, spec, failures);
    }

    /// Sets every pipeline to NULL, unmounts every mount and forgets them.
    fn shutdown(&mut self) {
        let graphs: Vec<String> = self.graphs.keys().cloned().collect();
        for graph in graphs {
            self.teardown(&graph);
        }
    }

    fn schedule_retry(&self, graph: &str, generation: u64, failures: u32) {
        let inputs = self.inputs.clone();
        let graph = graph.to_string();
        let delay = retry_delay(failures);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = inputs.send(Input::Retry { graph, generation });
        });
    }

    /// Reports a state the graph has settled in (`playing`, `paused`, `null`, `idle`) and, when that is news,
    /// publishes it as a `gst.event`. The channel mixer's pad groups are applied again here, because a
    /// transform needs the negotiated output and source sizes and they exist once the graph has prerolled.
    fn settled(&mut self, graph: &str, state: &str) {
        let owner = self
            .graphs
            .get(graph)
            .and_then(|running| running.owner.clone());
        if matches!(state, "playing" | "paused") {
            let elements = self
                .graphs
                .get(graph)
                .map(|running| running.live.elements.clone());
            let timeline = self.timeline();
            if let Some(elements) = elements {
                self.holds.apply_mixers(graph, &elements, timeline.as_ref());
            }
        }
        let since = self.since();
        if self.report(graph, state_status(state, since, false)) {
            self.event(graph, owner.as_deref(), "state", Some(state), None);
        }
    }

    /// Writes a graph's status unless it says what the last one said (the state, the error, the end of
    /// stream), and tells whether it wrote. A graph that has no build (its spec does not parse) is always
    /// written.
    fn report(&mut self, graph: &str, mut status: Json) -> bool {
        self.decorate(graph, &mut status);
        if let Some(running) = self.graphs.get_mut(graph) {
            if running
                .status
                .as_ref()
                .is_some_and(|last| same_status(last, &status))
            {
                return false;
            }
            running.status = Some(status.clone());
        }
        if let Some(follow) = self.transports.get_mut(graph) {
            follow.written = status["position"].as_f64();
            follow.duration = status["duration"].as_f64();
        }
        self.write(Write::Put {
            key: status_key(graph),
            value: status,
        });
        true
    }

    // ---- T14: transport following ---------------------------------------------------------------------

    /// A transport key was written or deleted. A first record, or a change of `paused`, `position`,
    /// `startedAt` or `speed`, seeks; a change of another field (`loop`, `start`, `end`, `duration`) is only
    /// kept, for the drift check and the limit. A deletion forgets the transport and leaves the graph as it
    /// is: no seek and no change of state.
    fn transport(&mut self, graph: &str, value: Option<Json>) {
        let Some(record) = value else {
            self.transports.remove(graph);
            return;
        };
        let old = self.transports.get(graph).map(|follow| &follow.record);
        if old == Some(&record) {
            return;
        }
        let seek = transport::seeks(old, &record);
        self.transports
            .entry(graph.to_string())
            .and_modify(|follow| follow.record = record.clone())
            .or_insert_with(|| Follow::new(record));
        if seek {
            self.seek_transport(graph);
        }
    }

    /// Seeks a graph to its transport now, or marks the seek pending when the graph cannot take it yet (it
    /// does not run, it is on its way to a state, or the hub clock has no sample); a pending seek runs when
    /// the pipeline prerolls or on the next tick. Either way a new tick chain starts, 500 ms from now.
    fn seek_transport(&mut self, graph: &str) {
        let result = self.try_seek(graph);
        let Some(follow) = self.transports.get_mut(graph) else {
            return;
        };
        match result {
            Ok(true) => follow.pending = false,
            Ok(false) => follow.pending = true,
            Err(err) => {
                if follow.pending {
                    tracing::debug!(graph, %err, "the transport seek failed again");
                } else {
                    tracing::warn!(graph, %err, "the transport seek failed; retrying on the next tick");
                }
                follow.pending = true;
            }
        }
        self.restart_ticks(graph);
    }

    /// The seek itself: true when it ran, false when the graph cannot take it yet.
    fn try_seek(&mut self, graph: &str) -> anyhow::Result<bool> {
        let Some(timeline) = self.timeline() else {
            return Ok(false);
        };
        let Some(running) = self.graphs.get(graph) else {
            return Ok(false);
        };
        let (Some(pipeline), Some(spec)) = (running.pipeline.clone(), running.parsed.as_ref())
        else {
            return Ok(false);
        };
        if running.errored || running.idle || running.mount.is_some() {
            return Ok(false);
        }
        let target = graph::target_state(spec.state.as_deref())?;
        let (_, current, _) = pipeline.state(gst::ClockTime::ZERO);
        if target == gst::State::Null
            || !matches!(current, gst::State::Paused | gst::State::Playing)
        {
            return Ok(false);
        }
        let Some(follow) = self.transports.get_mut(graph) else {
            return Ok(false);
        };
        let duration = transport::duration(&pipeline).unwrap_or(0.0);
        let now = local_ms() + timeline.offset_ms;
        let seek = transport::plan(&follow.record, now, duration, &timeline);
        let state = transport::effective(target, seek.held || seek.at_end);
        if state == gst::State::Paused && current == gst::State::Playing {
            pipeline.set_state(gst::State::Paused)?;
        }
        transport::seek(&pipeline, &seek)?;
        tracing::debug!(
            graph,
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

    /// Starts a new tick chain for a graph's transport (the older chain's ticks are then ignored).
    fn restart_ticks(&mut self, graph: &str) {
        self.epochs += 1;
        let epoch = self.epochs;
        let Some(follow) = self.transports.get_mut(graph) else {
            return;
        };
        follow.epoch = epoch;
        follow.next_tick = tokio::time::Instant::now() + Duration::from_millis(transport::CHECK_MS);
        let at = follow.next_tick;
        self.spawn_tick(graph, epoch, at);
    }

    /// Schedules the next tick of the current chain, 500 ms after the last one was due.
    fn continue_ticks(&mut self, graph: &str) {
        let Some(follow) = self.transports.get_mut(graph) else {
            return;
        };
        let period = Duration::from_millis(transport::CHECK_MS);
        let now = tokio::time::Instant::now();
        follow.next_tick += period;
        if follow.next_tick <= now {
            follow.next_tick = now + period;
        }
        let (epoch, at) = (follow.epoch, follow.next_tick);
        self.spawn_tick(graph, epoch, at);
    }

    fn spawn_tick(&self, graph: &str, epoch: u64, at: tokio::time::Instant) {
        let inputs = self.inputs.clone();
        let graph = graph.to_string();
        tokio::spawn(async move {
            tokio::time::sleep_until(at).await;
            let _ = inputs.send(Input::Tick { graph, epoch });
        });
    }

    /// The drift check (every 500 ms while the transport key exists). A pending seek is tried again. A
    /// graph that has settled is compared with its target: past 0.25 s of drift it seeks again, and a graph
    /// held at its limit seeks once the record no longer puts it there (a loop or a later out point written
    /// since). Otherwise the position goes into the status when it is news (`report_position`).
    fn tick(&mut self, graph: &str, epoch: u64) {
        let Some(follow) = self.transports.get(graph) else {
            return;
        };
        if follow.epoch != epoch {
            return;
        }
        if follow.pending {
            self.seek_transport(graph);
            return;
        }
        self.continue_ticks(graph);
        let Some(timeline) = self.timeline() else {
            return;
        };
        let Some(running) = self.graphs.get(graph) else {
            return;
        };
        if running.errored || running.idle {
            return;
        }
        let Some(pipeline) = running.pipeline.clone() else {
            return;
        };
        let (_, current, pending) = pipeline.state(gst::ClockTime::ZERO);
        if pending != gst::State::VoidPending
            || !matches!(current, gst::State::Paused | gst::State::Playing)
        {
            return;
        }
        let Some(actual) = transport::position(&pipeline) else {
            return;
        };
        let duration = transport::duration(&pipeline);
        let known = duration.unwrap_or(0.0);
        let now = local_ms() + timeline.offset_ms;
        let follow = &self.transports[graph];
        let record = &follow.record;
        let resync = if follow.at_end {
            transport::media_limit(record, known) > 0.0 && !transport::at_limit(record, now, known)
        } else {
            let target = transport::media_elapsed(record, now, known);
            let drift = transport::drift(record, target, actual, known);
            if drift.abs() > transport::DRIFT_LIMIT {
                tracing::info!(
                    graph,
                    target,
                    actual,
                    drift,
                    "transport drift; seeking again"
                );
                true
            } else {
                false
            }
        };
        if resync {
            self.seek_transport(graph);
            return;
        }
        self.report_position(graph, actual, duration);
    }

    /// Writes the status with the position a tick read, when that is news: the first tick after a seek,
    /// a position 0.25 s or more from the one last written, or a new duration. A paused graph's position
    /// does not move, so it writes nothing after the first tick.
    fn report_position(&mut self, graph: &str, position: f64, duration: Option<f64>) {
        let since = self.since();
        let Some(follow) = self.transports.get_mut(graph) else {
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
        let Some(running) = self.graphs.get_mut(graph) else {
            return;
        };
        let Some(mut status) = running.status.clone() else {
            return;
        };
        if !matches!(status["state"].as_str(), Some("playing" | "paused")) {
            return;
        }
        set_position(&mut status, Some(position), duration, follow.at_end);
        if !follow.at_end
            && let Some(object) = status.as_object_mut()
        {
            // An end of stream reported before the last seek is over.
            object.remove("eos");
        }
        status["since"] = since;
        running.status = Some(status.clone());
        follow.written = Some(position);
        follow.duration = duration;
        follow.written_since_seek = true;
        self.write(Write::Put {
            key: status_key(graph),
            value: status,
        });
    }

    /// The GStreamer state a graph runs at: its spec's, at PAUSED while a transport holds a playing spec.
    fn effective_target(&self, graph: &str) -> Option<gst::State> {
        let running = self.graphs.get(graph)?;
        let target = graph::target_state(running.parsed.as_ref()?.state.as_deref()).ok()?;
        Some(match self.transports.get(graph) {
            Some(follow) => transport::effective(target, follow.holds()),
            None => target,
        })
    }

    /// Adds a transport's `position`, `duration` and end of stream to a playing or paused status, read
    /// from the pipeline now. A graph without a transport keeps its status as it was.
    fn decorate(&self, graph: &str, status: &mut Json) {
        let Some(follow) = self.transports.get(graph) else {
            return;
        };
        if !matches!(status["state"].as_str(), Some("playing" | "paused")) {
            return;
        }
        let Some(pipeline) = self
            .graphs
            .get(graph)
            .and_then(|running| running.pipeline.as_ref())
        else {
            return;
        };
        set_position(
            status,
            transport::position(pipeline),
            transport::duration(pipeline),
            follow.at_end,
        );
    }

    /// Publishes one `gst.event`: `{ graph, owner, type, message?, element?, time }`.
    fn event(
        &self,
        graph: &str,
        owner: Option<&str>,
        kind: &str,
        message: Option<&str>,
        element: Option<&str>,
    ) {
        let event = graph_event(graph, owner, kind, message, element, self.now());
        self.write(Write::Publish(Publish::json(EVENT_SUBJECT, &event)));
    }

    /// Publishes `event.gst.error` about a graph, in the hub's event shape.
    fn engine_error(&self, message: &str, code: &str, graph: &str) {
        let event = engine_error(
            message,
            code,
            Some(&format!("gst.graph.{graph}")),
            self.now(),
        );
        self.write(Write::Publish(Publish::json(ENGINE_ERROR_SUBJECT, &event)));
    }

    fn write(&self, write: Write) {
        let _ = self.writes.send(write);
    }

    /// The hub time now, from the best clock sample (`null` until the first sample arrives).
    fn since(&self) -> Json {
        match *self.clock.borrow() {
            Some(sample) => json!(local_ms() + sample.offset_ms),
            None => Json::Null,
        }
    }

    /// The hub time now for an event, which always carries a time: this machine's wall clock until the
    /// first clock sample arrives.
    fn now(&self) -> f64 {
        match *self.clock.borrow() {
            Some(sample) => local_ms() + sample.offset_ms,
            None => wall_ms(),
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

/// A `gst.event` record (PLAYOUT §2.3): `{ graph, owner, type, message?, element?, time }`.
pub fn graph_event(
    graph: &str,
    owner: Option<&str>,
    kind: &str,
    message: Option<&str>,
    element: Option<&str>,
    time: f64,
) -> Json {
    let mut event = json!({ "graph": graph, "owner": owner, "type": kind, "time": time });
    if let Some(message) = message {
        event["message"] = json!(message);
    }
    if let Some(element) = element {
        event["element"] = json!(element);
    }
    event
}

/// An `event.gst.error` record in the hub's event shape (`public/events.js`):
/// `{ level: "error", message, code, address?, time }`.
pub fn engine_error(message: &str, code: &str, address: Option<&str>, time: f64) -> Json {
    let mut event = json!({ "level": "error", "message": message, "code": code, "time": time });
    if let Some(address) = address {
        event["address"] = json!(address);
    }
    event
}

/// The meters of a spec, in element order (the order the bus watch publishes them in).
fn meter_specs(spec: &GraphSpec) -> Vec<&MeterSpec> {
    spec.elements
        .values()
        .filter_map(|element| element.meter.as_ref())
        .collect()
}

/// The loudness streams of a spec, with the element each belongs to (ST03).
fn loudness_specs(spec: &GraphSpec) -> Vec<(&str, &LoudnessSpec)> {
    spec.elements
        .iter()
        .filter_map(|(name, element)| element.loudness.as_ref().map(|spec| (name.as_str(), spec)))
        .collect()
}

/// Hands one `ext.>` event to the owners tracker: `owner::run` applies the events of its queue and returns
/// once the queue is closed, so the tracker has the record before the reconciler reads it.
async fn track(owners: &Owners, event: Event) {
    let (events, queue) = mpsc::unbounded_channel();
    let _ = events.send(event);
    drop(events);
    owner::run(queue, owners.clone()).await;
}

fn set_null(pipeline: &gst::Pipeline) {
    if let Err(err) = pipeline.set_state(gst::State::Null) {
        tracing::warn!(%err, "pipeline did not go to NULL");
    }
}

/// The name a status reports for a GStreamer state.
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

/// Sets a status's `position` and `duration` (seconds, to the ms; a value not known is left out) and its
/// end of stream when the transport holds at its limit.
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

/// Whether two statuses say the same thing (the time they were written is not part of it).
fn same_status(a: &Json, b: &Json) -> bool {
    a["state"] == b["state"] && a["error"] == b["error"] && a["eos"] == b["eos"]
}

/// Watches the bus of one build until `stop` is set: the pipeline's own state changes, end of stream, and
/// errors and warnings from any element go to the reconciler. The `level` messages of the graph's meters
/// are collected here and a frame of each meter is published every 40 ms; the meters are shared with the
/// reconciler, which replaces them when a change alters them (a level element that is no longer listed is
/// no longer read). The bus blocks, so the watch is a thread.
#[allow(clippy::too_many_arguments)] // the bus thread's handles: one per stream kind plus the reconciler's queue
fn watch_bus(
    pipeline: &gst::Pipeline,
    graph: &str,
    generation: u64,
    stop: Arc<AtomicBool>,
    inputs: mpsc::UnboundedSender<Input>,
    meters: Arc<Mutex<Vec<Meter>>>,
    loudness: Arc<Mutex<Vec<Loudness>>>,
    streams: Streams,
    clock: watch::Receiver<Option<ClockSample>>,
) {
    let pipeline = pipeline.clone();
    let graph = graph.to_string();
    let name = format!("bus-{graph}");
    let spawned = std::thread::Builder::new().name(name).spawn(move || {
        let Some(bus) = pipeline.bus() else {
            return;
        };
        let types = [
            gst::MessageType::Error,
            gst::MessageType::Warning,
            gst::MessageType::Eos,
            gst::MessageType::StateChanged,
            gst::MessageType::Element,
        ];
        let lock = || {
            meters
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        };
        let pipeline_object = pipeline.upcast_ref::<gst::Object>();
        let mut next_frame = Instant::now() + METER_PERIOD;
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
                gst::MessageView::Eos(_) => PipelineMessage::Eos,
                // Only a completed transition is a state: the steps on the way (READY, PAUSED) are not reported.
                gst::MessageView::StateChanged(change)
                    if from_pipeline && change.pending() == gst::State::VoidPending =>
                {
                    PipelineMessage::State(change.current())
                }
                _ => continue,
            };
            let input = Input::Pipeline {
                graph: graph.clone(),
                generation,
                message,
            };
            if inputs.send(input).is_err() {
                break;
            }
        }
    });
    if let Err(err) = spawned {
        tracing::error!(%err, "cannot start the bus watch of a graph");
    }
}

impl Reconciler {
    /// Applies one input. `ready` fires at the graphs' replay marker, once every change of the initial replay
    /// has been applied (so its graphs are built). Returns false once the shutdown is done.
    pub async fn handle(&mut self, input: Input, ready: &mut Option<oneshot::Sender<()>>) -> bool {
        match input {
            Input::Kv(Event::Change(change)) => self.change(change),
            Input::Kv(Event::Replayed) => {
                tracing::info!(
                    graphs = self.graphs.len(),
                    "initial replay handed to the reconciler"
                );
                if let Some(ready) = ready.take() {
                    let _ = ready.send(());
                }
            }
            Input::Owner(event) => self.owner_record(event).await,
            Input::Pipeline {
                graph,
                generation,
                message,
            } => self.pipeline_message(&graph, generation, message),
            Input::Retry { graph, generation } => self.retry(&graph, generation),
            Input::Tick { graph, epoch } => self.tick(&graph, epoch),
            Input::Shutdown { done } => {
                self.shutdown();
                let _ = done.send(());
                return false;
            }
        }
        true
    }
}

/// Applies the inputs in order until the queue closes or the shutdown is done.
pub async fn run(
    mut inputs: mpsc::UnboundedReceiver<Input>,
    mut reconciler: Reconciler,
    ready: oneshot::Sender<()>,
) {
    let mut ready = Some(ready);
    while let Some(input) = inputs.recv().await {
        if !reconciler.handle(input, &mut ready).await {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    const WAIT: Duration = Duration::from_secs(10);

    struct Harness {
        inputs: mpsc::UnboundedSender<Input>,
        writes: mpsc::UnboundedReceiver<Write>,
        streams: mpsc::Receiver<Publish>,
        _clock: watch::Sender<Option<ClockSample>>,
    }

    fn harness() -> Harness {
        harness_with(None)
    }

    fn harness_with(rtsp: Option<Arc<rtsp::Server>>) -> Harness {
        gst::init().unwrap();
        let (inputs_tx, inputs_rx) = mpsc::unbounded_channel();
        let (writes_tx, writes_rx) = mpsc::unbounded_channel();
        let (streams_tx, streams_rx) = mpsc::channel(crate::kv::STREAM_QUEUE);
        let (clock_tx, clock_rx) = watch::channel(Some(ClockSample {
            offset_ms: 1000.0,
            rtt_ms: 2.0,
        }));
        let (ready_tx, _ready_rx) = oneshot::channel();
        let reconciler = Reconciler::new(
            inputs_tx.clone(),
            writes_tx,
            streams_tx,
            clock_rx,
            rtsp,
            Owners::default(),
            Arc::new(webrtc::Registry::new()),
        );
        tokio::spawn(run(inputs_rx, reconciler, ready_tx));
        Harness {
            inputs: inputs_tx,
            writes: writes_rx,
            streams: streams_rx,
            _clock: clock_tx,
        }
    }

    impl Harness {
        fn put(&self, graph: &str, spec: Json) {
            self.inputs
                .send(Input::Kv(Event::Change(Change {
                    key: format!("gst.graph.{graph}"),
                    revision: 1,
                    value: Some(spec),
                })))
                .unwrap();
        }

        fn delete(&self, graph: &str) {
            self.inputs
                .send(Input::Kv(Event::Change(Change {
                    key: format!("gst.graph.{graph}"),
                    revision: 2,
                    value: None,
                })))
                .unwrap();
        }

        /// The next write of `graph`'s status that the predicate accepts, failing after WAIT.
        async fn status(
            &mut self,
            graph: &str,
            what: &str,
            accept: impl Fn(&Json) -> bool,
        ) -> Json {
            let key = status_key(graph);
            let deadline = tokio::time::Instant::now() + WAIT;
            loop {
                let write = tokio::time::timeout_at(deadline, self.writes.recv())
                    .await
                    .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
                    .expect("the writer is alive");
                if let Write::Put { key: k, value } = write
                    && k == key
                    && accept(&value)
                {
                    return value;
                }
            }
        }

        /// The next message published on `subject` that the predicate accepts, failing after WAIT.
        async fn published(
            &mut self,
            subject: &str,
            what: &str,
            accept: impl Fn(&Json) -> bool,
        ) -> Json {
            let deadline = tokio::time::Instant::now() + WAIT;
            loop {
                let write = tokio::time::timeout_at(deadline, self.writes.recv())
                    .await
                    .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
                    .expect("the writer is alive");
                if let Write::Publish(message) = write
                    && message.subject == subject
                {
                    assert!(!message.bytes, "telemetry is JSON");
                    let value: Json = serde_json::from_slice(&message.payload).unwrap();
                    if accept(&value) {
                        return value;
                    }
                }
            }
        }
    }

    fn source(factory: &str, props: Json) -> Json {
        json!({ "factory": factory, "props": props })
    }

    fn playing_tone() -> Json {
        json!({
            "state": "playing",
            "elements": {
                "src": source("audiotestsrc", json!({ "is-live": true })),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["src", "out"]]
        })
    }

    #[test]
    fn retries_back_off_two_five_then_ten_seconds() {
        assert_eq!(retry_delay(1), Duration::from_secs(2));
        assert_eq!(retry_delay(2), Duration::from_secs(5));
        assert_eq!(retry_delay(3), Duration::from_secs(10));
        assert_eq!(retry_delay(9), Duration::from_secs(10));
        assert_eq!(retry_delay(0), Duration::from_secs(2));
    }

    #[test]
    fn statuses_compare_by_state_error_and_end_of_stream_only() {
        let playing = state_status("playing", json!(1.0), false);
        assert!(same_status(
            &playing,
            &state_status("playing", json!(2.0), false)
        ));
        assert!(!same_status(
            &playing,
            &state_status("paused", json!(1.0), false)
        ));
        assert!(!same_status(
            &playing,
            &state_status("playing", json!(1.0), true)
        ));
        let error = error_status("boom".into(), Some("src".into()), json!(1.0));
        assert_eq!(error["error"]["element"], "src");
        assert!(
            error_status("boom".into(), None, json!(1.0))["error"]
                .get("element")
                .is_none()
        );
    }

    #[tokio::test]
    async fn a_graph_reports_its_state_and_its_removal_deletes_the_status() {
        let mut h = harness();
        h.put("tone", playing_tone());
        h.status("tone", "playing", |s| s["state"] == "playing")
            .await;
        h.delete("tone");
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let write = tokio::time::timeout_at(deadline, h.writes.recv())
                .await
                .unwrap()
                .unwrap();
            if write
                == (Write::Delete {
                    key: "gst.graph.tone.status".into(),
                })
            {
                break;
            }
        }
    }

    #[tokio::test]
    async fn a_failing_graph_is_isolated_from_a_playing_one() {
        let mut h = harness();
        h.put("tone", playing_tone());
        h.status("tone", "tone playing", |s| s["state"] == "playing")
            .await;

        // A file that does not exist fails while the pipeline starts: its own status says so, and the
        // other graph keeps playing.
        h.put(
            "broken",
            json!({
                "elements": {
                    "src": source("filesrc", json!({ "location": "/nonexistent/gst-host-test.wav" })),
                    "dec": source("decodebin", json!({})),
                    "out": source("fakesink", json!({}))
                },
                "links": [["src", "dec"], ["dec.audio", "out"]]
            }),
        );
        let status = h
            .status("broken", "the broken graph's error", |s| {
                s["state"] == "error"
            })
            .await;
        assert!(
            status["error"]["message"]
                .as_str()
                .is_some_and(|m| !m.is_empty()),
            "{status}"
        );

        h.put("tone", json!({ "state": "paused", "elements": playing_tone()["elements"].clone(), "links": [["src", "out"]] }));
        h.status("tone", "the other graph paused on its own change", |s| {
            s["state"] == "paused"
        })
        .await;
    }

    #[tokio::test]
    async fn a_runtime_error_is_reported_and_the_graph_is_rebuilt() {
        let mut h = harness();
        h.put("tone", playing_tone());
        h.status("tone", "playing", |s| s["state"] == "playing")
            .await;
        // The first build of this reconciler has generation 1.
        h.inputs
            .send(Input::Pipeline {
                graph: "tone".into(),
                generation: 1,
                message: PipelineMessage::Error {
                    message: "boom".into(),
                    element: Some("src".into()),
                },
            })
            .unwrap();
        let error = h
            .status("tone", "the error", |s| s["state"] == "error")
            .await;
        assert_eq!(error["error"]["message"], "boom");
        assert_eq!(error["error"]["element"], "src");
        // The retry (2 s) rebuilds the same spec, which plays again.
        h.status("tone", "the rebuild after the retry", |s| {
            s["state"] == "playing"
        })
        .await;
    }

    #[tokio::test]
    async fn a_changed_spec_rebuilds_the_graph_and_other_keys_below_a_graph_are_ignored() {
        let mut h = harness();
        h.put("tone", playing_tone());
        h.status("tone", "playing", |s| s["state"] == "playing")
            .await;
        // Keys below a graph are not the graph: nothing is written for them.
        h.inputs
            .send(Input::Kv(Event::Change(Change {
                key: "gst.graph.tone.prop.src.values".into(),
                revision: 3,
                value: Some(json!({ "values": {} })),
            })))
            .unwrap();
        h.inputs
            .send(Input::Kv(Event::Change(Change {
                key: "gst.graph.tone.other".into(),
                revision: 4,
                value: Some(json!({ "paused": true })),
            })))
            .unwrap();
        let mut paused = playing_tone();
        paused["state"] = json!("paused");
        h.put("tone", paused);
        h.status("tone", "the paused rebuild", |s| s["state"] == "paused")
            .await;
    }

    #[tokio::test]
    async fn shutdown_sets_every_pipeline_to_null_and_answers() {
        let h = harness();
        h.put("tone", playing_tone());
        let (done_tx, done_rx) = oneshot::channel();
        h.inputs.send(Input::Shutdown { done: done_tx }).unwrap();
        tokio::time::timeout(WAIT, done_rx)
            .await
            .expect("the shutdown is answered")
            .unwrap();
    }

    #[tokio::test]
    async fn a_missing_factory_is_a_graph_error_and_an_engine_event() {
        let mut h = harness();
        h.put(
            "broken",
            json!({ "owner": "tests", "elements": { "x": source("no-such-element-factory", json!({})) } }),
        );
        let engine = h
            .published(ENGINE_ERROR_SUBJECT, "event.gst.error", |_| true)
            .await;
        assert_eq!(engine["level"], "error");
        assert_eq!(engine["code"], "missing-factory");
        assert_eq!(engine["address"], "gst.graph.broken");
        assert!(
            engine["message"]
                .as_str()
                .unwrap()
                .contains("no-such-element-factory")
        );
        assert!(engine["time"].is_f64());
        let event = h
            .published(EVENT_SUBJECT, "the graph's error event", |e| {
                e["type"] == "error"
            })
            .await;
        assert_eq!(event["graph"], "broken");
        assert_eq!(event["owner"], "tests");
        let status = h
            .status("broken", "the error status", |s| s["state"] == "error")
            .await;
        assert!(
            status["error"]["message"]
                .as_str()
                .unwrap()
                .contains("x: no element factory")
        );
        // The retry fails the same way but announces no second engine event.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while let Ok(Some(write)) = tokio::time::timeout_at(deadline, h.writes.recv()).await {
            if let Write::Publish(message) = write {
                assert_ne!(
                    message.subject, ENGINE_ERROR_SUBJECT,
                    "only once per spec value"
                );
            }
        }
    }

    #[tokio::test]
    async fn state_changes_and_the_end_of_stream_are_telemetry() {
        let mut h = harness();
        h.put(
            "short",
            json!({
                "owner": "tests",
                "elements": {
                    "src": source("audiotestsrc", json!({ "num-buffers": 5 })),
                    "out": source("fakesink", json!({ "sync": false }))
                },
                "links": [["src", "out"]]
            }),
        );
        let state = h
            .published(EVENT_SUBJECT, "a state event", |e| e["type"] == "state")
            .await;
        assert_eq!(state["graph"], "short");
        assert_eq!(state["owner"], "tests");
        assert!(state["message"].is_string() && state["time"].is_f64());
        let eos = h
            .published(EVENT_SUBJECT, "the eos event", |e| e["type"] == "eos")
            .await;
        assert_eq!(eos["graph"], "short");
    }

    #[test]
    fn telemetry_records_have_their_shapes() {
        let event = graph_event("g", None, "warning", Some("careful"), Some("src"), 5.0);
        assert_eq!(
            event,
            json!({ "graph": "g", "owner": null, "type": "warning", "message": "careful", "element": "src", "time": 5.0 })
        );
        assert_eq!(
            engine_error("boom", "missing-factory", Some("gst.graph.g"), 7.0),
            json!({ "level": "error", "message": "boom", "code": "missing-factory", "address": "gst.graph.g", "time": 7.0 })
        );
    }

    #[tokio::test]
    async fn a_meter_publishes_four_bytes_per_level_element_at_25_hz() {
        let mut h = harness();
        h.put(
            "meter",
            json!({
                "elements": {
                    "src": source("audiotestsrc", json!({ "is-live": true, "volume": 0.5 })),
                    "a": source("level", json!({})),
                    "b": source("level", json!({})),
                    "out": {
                        "factory": "fakesink",
                        "props": { "sync": true },
                        "meter": { "subject": "test.meter", "elements": ["a", "b"] }
                    }
                },
                "links": [["src", "a"], ["a", "b"], ["b", "out"]]
            }),
        );
        // Wait for the first frame, then count a second of them.
        let first = tokio::time::timeout(WAIT, h.streams.recv())
            .await
            .expect("a meter frame")
            .unwrap();
        assert_eq!(first.subject, "test.meter");
        assert!(first.bytes);
        let start = tokio::time::Instant::now();
        let mut frames = 0;
        while start.elapsed() < Duration::from_secs(1) {
            let frame = tokio::time::timeout(Duration::from_millis(200), h.streams.recv())
                .await
                .expect("frames keep coming")
                .unwrap();
            assert_eq!(frame.payload.len(), 8, "4 bytes × 2 level elements");
            // A sine at half volume peaks near -6 dBFS: a byte near 230 on both meters.
            assert!(
                frame.payload[0] > 200 && frame.payload[4] > 200,
                "{:?}",
                frame.payload
            );
            frames += 1;
        }
        assert!((20..=30).contains(&frames), "{frames} frames in 1 s");
        h.delete("meter");
    }

    #[tokio::test]
    async fn a_mount_is_served_over_rtsp_and_unmounted_with_its_key() {
        gst::init().unwrap();
        let server = Arc::new(rtsp::start(0).expect("an RTSP server on a free port"));
        let port = server.port;
        let mut h = harness_with(Some(server));
        h.put(
            "cam",
            json!({
                "owner": "tests",
                "mount": "/cam",
                "elements": {
                    "src": source("videotestsrc", json!({ "is-live": true })),
                    "enc": source("jpegenc", json!({})),
                    "pay0": source("rtpjpegpay", json!({}))
                },
                "links": [["src", "enc"], ["enc", "pay0"]]
            }),
        );
        h.status("cam", "the mount's idle status", |s| s["state"] == "null")
            .await;
        let url = format!("rtsp://127.0.0.1:{port}/cam");
        let client = tokio::task::spawn_blocking({
            let url = url.clone();
            move || receive_rtsp(&url)
        });
        h.status("cam", "playing while a client watches", |s| {
            s["state"] == "playing"
        })
        .await;
        assert!(client.await.unwrap(), "the client received a buffer");
        h.status("cam", "null again once the client has left", |s| {
            s["state"] == "null"
        })
        .await;

        // A client that is watching when the key goes is closed: rtspsrc warns that the server closed the
        // connection.
        let watching = tokio::task::spawn_blocking({
            let url = url.clone();
            move || {
                let pipeline = gst::parse::launch(&format!(
                    "rtspsrc location={url} latency=0 ! fakesink sync=false"
                ))
                .unwrap();
                pipeline.set_state(gst::State::Playing).unwrap();
                let bus = pipeline.bus().unwrap();
                // The first warning or error that says the server closed the connection, and when.
                let deadline = std::time::Instant::now() + Duration::from_secs(10);
                let mut closed = None;
                while closed.is_none() && std::time::Instant::now() < deadline {
                    let Some(msg) = bus.timed_pop_filtered(
                        gst::ClockTime::from_mseconds(100),
                        &[gst::MessageType::Warning, gst::MessageType::Error],
                    ) else {
                        continue;
                    };
                    let debug = match msg.view() {
                        gst::MessageView::Warning(w) => w.debug(),
                        gst::MessageView::Error(e) => e.debug(),
                        _ => None,
                    };
                    if debug.is_some_and(|d| d.contains("closed the connection")) {
                        closed = Some(std::time::Instant::now());
                    }
                }
                pipeline.set_state(gst::State::Null).unwrap();
                closed
            }
        });
        h.status("cam", "playing for the second client", |s| {
            s["state"] == "playing"
        })
        .await;
        let deleted = std::time::Instant::now();
        h.delete("cam");
        let closed = watching.await.unwrap();
        assert!(
            closed.is_some_and(|at| at >= deleted),
            "the watching client is closed when the key goes"
        );
        let received = tokio::task::spawn_blocking(move || receive_rtsp(&url))
            .await
            .unwrap();
        assert!(!received, "nothing is served once the key is gone");
    }

    /// Whether an RTSP client receives a buffer from `url` within 5 s.
    fn receive_rtsp(url: &str) -> bool {
        let pipeline = gst::parse::launch(&format!(
            "rtspsrc location={url} latency=0 ! appsink name=sink sync=false"
        ))
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let sink = pipeline
            .by_name("sink")
            .unwrap()
            .downcast::<gstreamer_app::AppSink>()
            .unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        let received = sink
            .try_pull_sample(gst::ClockTime::from_seconds(5))
            .is_some();
        pipeline.set_state(gst::State::Null).unwrap();
        received
    }

    // ---- T12: the element-level diff, owner idling, held prop groups ----------------------------------

    /// The reconciler driven by the test itself: the test hands it each input (the KV changes, the owners'
    /// records, what the buses report), so it can look at the pipelines between them.
    struct Direct {
        rec: Reconciler,
        inputs: mpsc::UnboundedReceiver<Input>,
        writes: mpsc::UnboundedReceiver<Write>,
        streams: mpsc::Receiver<Publish>,
        /// Every write so far, in order.
        seen: Vec<Write>,
        _clock: watch::Sender<Option<ClockSample>>,
    }

    fn direct() -> Direct {
        gst::init().unwrap();
        let (inputs_tx, inputs_rx) = mpsc::unbounded_channel();
        let (writes_tx, writes_rx) = mpsc::unbounded_channel();
        let (streams_tx, streams_rx) = mpsc::channel(crate::kv::STREAM_QUEUE);
        let (clock_tx, clock_rx) = watch::channel(Some(ClockSample {
            offset_ms: 1000.0,
            rtt_ms: 2.0,
        }));
        Direct {
            rec: Reconciler::new(
                inputs_tx,
                writes_tx,
                streams_tx,
                clock_rx,
                None,
                Owners::default(),
                Arc::new(webrtc::Registry::new()),
            ),
            inputs: inputs_rx,
            writes: writes_rx,
            streams: streams_rx,
            seen: Vec::new(),
            _clock: clock_tx,
        }
    }

    impl Direct {
        async fn input(&mut self, input: Input) {
            assert!(self.rec.handle(input, &mut None).await);
            self.collect();
        }

        async fn put(&mut self, graph: &str, spec: Json) {
            let change = Change {
                key: format!("gst.graph.{graph}"),
                revision: 1,
                value: Some(spec),
            };
            self.input(Input::Kv(Event::Change(change))).await;
        }

        /// Writes (or with `None` deletes) a fake `ext.<owner>` status record.
        async fn owner(&mut self, owner: &str, status: Option<&str>) {
            let change = Change {
                key: format!("ext.{owner}"),
                revision: 1,
                value: status.map(|status| json!({ "enabled": true, "status": status })),
            };
            self.input(Input::Owner(Event::Change(change))).await;
        }

        fn collect(&mut self) {
            while let Ok(write) = self.writes.try_recv() {
                self.seen.push(write);
            }
        }

        /// Applies what the pipelines report for `time`.
        async fn pump(&mut self, time: Duration) {
            let deadline = tokio::time::Instant::now() + time;
            while let Ok(Some(input)) = tokio::time::timeout_at(deadline, self.inputs.recv()).await
            {
                assert!(self.rec.handle(input, &mut None).await);
            }
            self.collect();
        }

        /// The states `graph`'s status went through, in order (`deleted` for a deleted status).
        fn statuses(&self, graph: &str) -> Vec<String> {
            let key = status_key(graph);
            self.seen
                .iter()
                .filter_map(|write| match write {
                    Write::Put { key: k, value } if *k == key => {
                        Some(value["state"].as_str().unwrap_or("?").to_string())
                    }
                    Write::Delete { key: k } if *k == key => Some("deleted".to_string()),
                    _ => None,
                })
                .collect()
        }

        /// Pumps until `graph`'s last status is `state`.
        async fn until(&mut self, graph: &str, state: &str) {
            let deadline = tokio::time::Instant::now() + WAIT;
            while self.statuses(graph).last().map(String::as_str) != Some(state) {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "timed out waiting for {graph} to be {state}: {:?}",
                    self.statuses(graph)
                );
                self.pump(Duration::from_millis(20)).await;
            }
        }

        /// The `gst.event` records published so far of one type.
        fn events(&self, kind: &str) -> Vec<Json> {
            self.seen
                .iter()
                .filter_map(|write| match write {
                    Write::Publish(message) if message.subject == EVENT_SUBJECT => {
                        serde_json::from_slice::<Json>(&message.payload).ok()
                    }
                    _ => None,
                })
                .filter(|event| event["type"] == kind)
                .collect()
        }

        fn pipeline(&self, graph: &str) -> gst::Pipeline {
            self.rec.graphs[graph]
                .pipeline
                .clone()
                .expect("the graph runs")
        }

        fn element(&self, graph: &str, name: &str) -> gst::Element {
            self.pipeline(graph)
                .by_name(name)
                .unwrap_or_else(|| panic!("{graph} has no element {name}"))
        }

        /// The running element objects of `names`.
        fn elements(&self, graph: &str, names: &[&str]) -> BTreeMap<String, gst::Element> {
            names
                .iter()
                .map(|name| (name.to_string(), self.element(graph, name)))
                .collect()
        }

        /// Asserts that each of `before` is still the same GStreamer object in the running pipeline.
        fn same(&self, graph: &str, before: &BTreeMap<String, gst::Element>, step: &str) {
            for (name, element) in before {
                assert!(
                    &self.element(graph, name) == element,
                    "{step}: {name} is not the same object any more"
                );
            }
        }

        /// The next stream frame on `subject`, pumping the reconciler meanwhile.
        async fn frame(&mut self, subject: &str) -> Publish {
            let deadline = tokio::time::Instant::now() + WAIT;
            loop {
                while let Ok(frame) = self.streams.try_recv() {
                    if frame.subject == subject {
                        return frame;
                    }
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "timed out waiting for a frame on {subject}"
                );
                self.pump(Duration::from_millis(10)).await;
            }
        }

        /// Drops the stream frames queued so far.
        fn drain_frames(&mut self) {
            while self.streams.try_recv().is_ok() {}
        }
    }

    /// The PTS of the last buffer a fakesink rendered.
    fn last_pts(sink: &gst::Element) -> Option<gst::ClockTime> {
        sink.property::<Option<gst::Sample>>("last-sample")
            .and_then(|sample| sample.buffer().and_then(|buffer| buffer.pts()))
    }

    fn linked_sinks(element: &gst::Element) -> usize {
        element
            .sink_pads()
            .iter()
            .filter(|pad| pad.is_linked())
            .count()
    }

    fn pattern(element: &gst::Element) -> i32 {
        element
            .property_value("pattern")
            .transform_with_type(gst::glib::Type::I32)
            .unwrap()
            .get::<i32>()
            .unwrap()
    }

    fn mix_graph() -> Json {
        json!({
            "owner": "tests",
            "elements": {
                "a": source("videotestsrc", json!({ "is-live": true })),
                "qa": source("queue", json!({})),
                "b": source("videotestsrc", json!({ "is-live": true, "pattern": "ball" })),
                "qb": source("queue", json!({})),
                "mix": source("compositor", json!({})),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["a", "qa"], ["b", "qb"], ["qa", "mix.sink_%u"], ["qb", "mix.sink_%u"], ["mix", "out"]]
        })
    }

    /// Waits until the output has rendered a buffer newer than `after`, so the data still flows.
    async fn flows(d: &mut Direct, graph: &str, step: &str) {
        let out = d.element(graph, "out");
        let after = last_pts(&out);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            d.pump(Duration::from_millis(50)).await;
            if let Some(pts) = last_pts(&out)
                && Some(pts) > after
            {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{step}: the output stalled"
            );
        }
    }

    #[tokio::test]
    async fn a_replayed_sequence_of_specs_changes_only_what_changed() {
        let mut d = direct();
        // A pad group held before the graph exists applies when the build makes the pad.
        d.rec.holds.put(
            "seq",
            PropTarget {
                element: "mix".into(),
                pad: Some("sink_0".into()),
                group: "look".into(),
            },
            3,
            json!({ "values": { "alpha": 0.5 } }),
        );
        // A group for an element that does not exist yet waits for it.
        d.rec.holds.put(
            "seq",
            PropTarget {
                element: "c".into(),
                pad: None,
                group: "look".into(),
            },
            4,
            json!({ "values": { "pattern": "snow" } }),
        );

        let mut spec = mix_graph();
        d.put("seq", spec.clone()).await;
        d.until("seq", "playing").await;
        flows(&mut d, "seq", "start").await;
        let mix = d.element("seq", "mix");
        let first = mix.static_pad("sink_0").unwrap();
        assert_eq!(first.property::<f64>("alpha"), 0.5, "the held pad group");
        let all = ["a", "qa", "b", "qb", "mix", "out"];
        let before = d.elements("seq", &all);

        // Add: a third branch.
        spec["elements"]["c"] = source("videotestsrc", json!({ "is-live": true }));
        spec["elements"]["qc"] = source("queue", json!({}));
        let links = spec["links"].as_array_mut().unwrap();
        links.push(json!(["c", "qc"]));
        links.push(json!(["qc", "mix.sink_%u"]));
        d.put("seq", spec.clone()).await;
        d.same("seq", &before, "add");
        let c = d.element("seq", "c");
        assert_eq!(
            c.state(gst::ClockTime::from_seconds(5)).1,
            gst::State::Playing,
            "the added branch runs"
        );
        assert_eq!(
            pattern(&c),
            1,
            "the group held for c applied when c appeared (snow)"
        );
        assert_eq!(linked_sinks(&mix), 3);
        flows(&mut d, "seq", "add").await;
        let before = d.elements("seq", &["a", "qa", "b", "qb", "mix", "out", "c", "qc"]);

        // Props: set in place, and a dropped prop goes back to its default.
        spec["elements"]["qa"]["props"] = json!({ "max-size-buffers": 5 });
        spec["elements"]["b"]["props"] = json!({ "is-live": true });
        d.put("seq", spec.clone()).await;
        d.same("seq", &before, "props");
        assert_eq!(
            d.element("seq", "qa").property::<u32>("max-size-buffers"),
            5
        );
        assert_eq!(pattern(&d.element("seq", "b")), 0, "pattern back to smpte");
        flows(&mut d, "seq", "props").await;

        // Factory: qb is made again as an identity; everything else stays.
        spec["elements"]["qb"] = source("identity", json!({}));
        d.put("seq", spec.clone()).await;
        let mut kept = before.clone();
        let old_qb = kept.remove("qb").unwrap();
        d.same("seq", &kept, "factory");
        let qb = d.element("seq", "qb");
        assert!(qb != old_qb, "a changed factory makes a new element");
        assert_eq!(qb.factory().unwrap().name(), "identity");
        assert_eq!(linked_sinks(&mix), 3);
        flows(&mut d, "seq", "factory").await;
        let before = d.elements("seq", &["a", "qa", "b", "qb", "mix", "out", "c", "qc"]);

        // Links: a and b swap their branches (both pads held while they relink).
        let links: Vec<Json> = spec["links"]
            .as_array()
            .unwrap()
            .iter()
            .map(|link| match (link[0].as_str(), link[1].as_str()) {
                (Some("a"), Some("qa")) => json!(["a", "qb"]),
                (Some("b"), Some("qb")) => json!(["b", "qa"]),
                _ => link.clone(),
            })
            .collect();
        spec["links"] = json!(links);
        d.put("seq", spec.clone()).await;
        d.same("seq", &before, "links");
        let peer = |from: &str| {
            d.element("seq", from)
                .static_pad("src")
                .and_then(|pad| pad.peer())
                .and_then(|pad| pad.parent_element())
                .map(|element| element.name().to_string())
        };
        assert_eq!(peer("a").as_deref(), Some("qb"));
        assert_eq!(peer("b").as_deref(), Some("qa"));
        flows(&mut d, "seq", "links").await;

        // Remove: the third branch goes, its compositor pad is released.
        let elements = spec["elements"].as_object_mut().unwrap();
        elements.remove("c");
        elements.remove("qc");
        let links: Vec<Json> = spec["links"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|link| link[0] != "c" && link[0] != "qc")
            .cloned()
            .collect();
        spec["links"] = json!(links);
        d.put("seq", spec.clone()).await;
        let kept: BTreeMap<String, gst::Element> = before
            .into_iter()
            .filter(|(name, _)| name != "c" && name != "qc")
            .collect();
        d.same("seq", &kept, "remove");
        assert!(d.pipeline("seq").by_name("c").is_none());
        assert_eq!(
            c.current_state(),
            gst::State::Null,
            "the removed source is at NULL"
        );
        assert_eq!(linked_sinks(&mix), 2);
        assert_eq!(mix.sink_pads().len(), 2, "the released pad is gone");
        flows(&mut d, "seq", "remove").await;

        // State: paused, then playing again, in place.
        spec["state"] = json!("paused");
        d.put("seq", spec.clone()).await;
        d.until("seq", "paused").await;
        d.same("seq", &kept, "paused");
        spec["state"] = json!("playing");
        d.put("seq", spec.clone()).await;
        d.until("seq", "playing").await;
        d.same("seq", &kept, "playing");
        flows(&mut d, "seq", "playing again").await;

        assert_eq!(
            d.statuses("seq"),
            ["playing", "paused", "playing"],
            "only settled states, no rebuild, no error"
        );
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn a_change_the_diff_cannot_apply_rebuilds_and_reports_the_error() {
        let mut d = direct();
        let mut spec = mix_graph();
        d.put("bad", spec.clone()).await;
        d.until("bad", "playing").await;
        spec["elements"]["x"] = source("no-such-element-factory", json!({}));
        d.put("bad", spec.clone()).await;
        d.until("bad", "error").await;
        spec["elements"].as_object_mut().unwrap().remove("x");
        d.put("bad", spec).await;
        d.until("bad", "playing").await;
        d.rec.shutdown();
    }

    fn owned_tone(owner: &str, pattern: &str) -> Json {
        json!({
            "owner": owner,
            "elements": {
                "src": source("videotestsrc", json!({ "is-live": true, "pattern": pattern })),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["src", "out"]]
        })
    }

    #[tokio::test]
    async fn an_idle_owner_takes_its_graphs_to_null_and_running_brings_them_back() {
        let mut d = direct();
        d.owner("playout", Some("running")).await;
        d.put("pgm", owned_tone("playout", "smpte")).await;
        d.put("other", owned_tone("tests", "smpte")).await;
        d.until("pgm", "playing").await;
        d.until("other", "playing").await;

        for (idle, pattern) in [("disabled", "ball"), ("stopped", "snow")] {
            let pipeline = d.pipeline("pgm");
            d.owner("playout", Some(idle)).await;
            assert_eq!(d.statuses("pgm").last().unwrap(), "idle", "{idle}");
            assert_eq!(
                pipeline.current_state(),
                gst::State::Null,
                "{idle}: at NULL"
            );
            assert!(d.rec.graphs["pgm"].pipeline.is_none());
            assert_eq!(
                d.pipeline("other").current_state(),
                gst::State::Playing,
                "another owner's graph keeps playing"
            );
            // Statuses between (the hub's `starting`) keep it idle; a changed spec waits too.
            let written = d.statuses("pgm").len();
            d.owner("playout", Some("starting")).await;
            d.put("pgm", owned_tone("playout", pattern)).await;
            d.pump(Duration::from_millis(200)).await;
            assert_eq!(d.statuses("pgm").len(), written, "nothing more is written");
            assert!(d.rec.graphs["pgm"].pipeline.is_none());

            d.owner("playout", Some("running")).await;
            d.until("pgm", "playing").await;
            assert_eq!(
                pattern_of(&d.element("pgm", "src")),
                pattern,
                "the spec written while idle runs"
            );
        }

        // A graph written while its owner is idle is idle at once; a deleted record brings it back.
        d.owner("playout", Some("disabled")).await;
        d.put("late", owned_tone("playout", "smpte")).await;
        assert_eq!(d.statuses("late"), ["idle"]);
        assert!(d.rec.graphs["late"].pipeline.is_none());
        d.owner("playout", None).await;
        d.until("late", "playing").await;
        d.until("pgm", "playing").await;

        assert_eq!(
            d.statuses("pgm"),
            [
                "playing", "idle", "playing", "idle", "playing", "idle", "playing"
            ]
        );
        assert_eq!(d.statuses("other"), ["playing"]);
        assert!(
            d.events("state")
                .iter()
                .any(|event| event["graph"] == "pgm" && event["message"] == "idle")
        );
        d.rec.shutdown();
    }

    fn pattern_of(element: &gst::Element) -> String {
        let value = element.property_value("pattern");
        let (_, enum_value) = gst::glib::EnumValue::from_value(&value).unwrap();
        enum_value.nick().to_string()
    }

    #[tokio::test]
    async fn taps_and_meters_keep_working_through_unrelated_changes() {
        let mut d = direct();
        let mut spec = json!({
            "elements": {
                "vsrc": source("videotestsrc", json!({ "is-live": true })),
                "th": { "factory": "appsink", "tap": { "subject": "test.tap", "fps": 10, "width": 80 } },
                "asrc": source("audiotestsrc", json!({ "is-live": true, "volume": 0.5 })),
                "la": source("level", json!({})),
                "lb": source("level", json!({})),
                "out": {
                    "factory": "fakesink",
                    "props": { "sync": true },
                    "meter": { "subject": "test.meter", "elements": ["la", "lb"] }
                }
            },
            "links": [["vsrc", "th"], ["asrc", "la"], ["la", "lb"], ["lb", "out"]]
        });
        d.put("av", spec.clone()).await;
        d.until("av", "playing").await;
        assert_eq!(&d.frame("test.tap").await.payload[..2], &[0xFF, 0xD8]);
        assert_eq!(d.frame("test.meter").await.payload.len(), 8);
        let before = d.elements("av", &["vsrc", "th", "asrc", "la", "lb", "out"]);

        // An unrelated change: the video source's pattern.
        spec["elements"]["vsrc"]["props"]["pattern"] = json!("ball");
        d.put("av", spec.clone()).await;
        d.same("av", &before, "pattern");
        d.drain_frames();
        assert_eq!(&d.frame("test.tap").await.payload[..2], &[0xFF, 0xD8]);
        assert_eq!(d.frame("test.meter").await.payload.len(), 8);

        // The second level element goes, and the meter lists only the first.
        spec["elements"].as_object_mut().unwrap().remove("lb");
        spec["elements"]["out"]["meter"]["elements"] = json!(["la"]);
        spec["links"] = json!([["vsrc", "th"], ["asrc", "la"], ["la", "out"]]);
        d.put("av", spec.clone()).await;
        let mut kept = before.clone();
        kept.remove("lb");
        d.same("av", &kept, "remove a level element");
        d.drain_frames();
        for _ in 0..5 {
            let frame = d.frame("test.meter").await;
            assert_eq!(frame.payload.len(), 4, "one level element left");
            assert!(frame.payload[0] > 200, "{:?}", frame.payload);
        }
        assert_eq!(&d.frame("test.tap").await.payload[..2], &[0xFF, 0xD8]);

        // No meter: no frames.
        spec["elements"]["out"]
            .as_object_mut()
            .unwrap()
            .remove("meter");
        d.put("av", spec.clone()).await;
        d.drain_frames();
        d.pump(Duration::from_millis(300)).await;
        let mut meter_frames = 0;
        while let Ok(frame) = d.streams.try_recv() {
            meter_frames += usize::from(frame.subject == "test.meter");
        }
        assert_eq!(meter_frames, 0, "a removed meter publishes nothing");

        // A meter that lists a removed level element is the graph's error, as in a fresh build.
        spec["elements"]["out"]["meter"] = json!({ "subject": "test.meter", "elements": ["lb"] });
        d.put("av", spec).await;
        d.until("av", "error").await;
        assert_eq!(d.statuses("av"), ["playing", "error"]);
        d.rec.shutdown();
    }

    // ---- the S3 method through the diff: a compositor branch added and removed -----------------------

    const WIDTH: i32 = 1280;
    const HEIGHT: i32 = 720;
    const FPS: i32 = 50;
    /// One output frame period in ns.
    const PERIOD: u64 = 1_000_000_000 / FPS as u64;

    /// A playing compositor with three live branches (`videotestsrc ! capsfilter ! queue`, 1280×720 at 50
    /// fps) into an appsink; `with_fourth` adds the branch the cycles add and remove.
    fn compositor_graph(with_fourth: bool) -> Json {
        let caps = format!("video/x-raw,width={WIDTH},height={HEIGHT},framerate={FPS}/1");
        let mut elements = serde_json::Map::new();
        let mut links = Vec::new();
        let branches = [
            ("c0", "smpte"),
            ("c1", "ball"),
            ("c2", "snow"),
            ("c3", "circular"),
        ];
        for (name, pattern) in branches.iter().take(if with_fourth { 4 } else { 3 }) {
            elements.insert(
                name.to_string(),
                source(
                    "videotestsrc",
                    json!({ "is-live": true, "pattern": pattern }),
                ),
            );
            elements.insert(
                format!("{name}_cap"),
                source("capsfilter", json!({ "caps": caps })),
            );
            elements.insert(format!("{name}_q"), source("queue", json!({})));
            links.push(json!([name, format!("{name}_cap")]));
            links.push(json!([format!("{name}_cap"), format!("{name}_q")]));
            links.push(json!([format!("{name}_q"), "mix.sink_%u"]));
        }
        elements.insert("mix".into(), source("compositor", json!({})));
        // Nobody pulls from the appsink: it keeps only the newest frame (README, S3 note 3).
        elements.insert(
            "out".into(),
            source("appsink", json!({ "max-buffers": 1, "drop": true })),
        );
        links.push(json!(["mix", "out"]));
        json!({ "owner": "tests", "elements": elements, "links": links })
    }

    /// Adds and removes the fourth branch `cycles` times (120 ms on, 80 ms off, as S3) through spec changes,
    /// measuring the output PTS on the appsink's sink pad. Asserts no output gap over one frame and prints the measurement.
    async fn add_remove_cycles(cycles: u32) {
        let mut d = direct();
        d.put("mix", compositor_graph(false)).await;
        d.until("mix", "playing").await;
        d.pump(Duration::from_millis(500)).await; // warm up to steady state
        let names: Vec<String> = compositor_graph(false)["elements"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let base = d.elements("mix", &names);

        let pts: Arc<Mutex<Vec<u64>>> = Arc::default();
        let log = pts.clone();
        let out = d.element("mix", "out");
        out.static_pad("sink")
            .unwrap()
            .add_probe(gst::PadProbeType::BUFFER, move |_, info| {
                if let Some(t) = info.buffer().and_then(|buffer| buffer.pts()) {
                    log.lock().unwrap().push(t.nseconds());
                }
                gst::PadProbeReturn::Ok
            });

        let mut slowest = Duration::ZERO;
        let started = std::time::Instant::now();
        for _ in 0..cycles {
            for (with, hold) in [(true, 120), (false, 80)] {
                let at = std::time::Instant::now();
                d.put("mix", compositor_graph(with)).await;
                slowest = slowest.max(at.elapsed());
                d.pump(Duration::from_millis(hold)).await;
            }
            d.same("mix", &base, "cycle");
        }
        let elapsed = started.elapsed();
        d.pump(Duration::from_millis(300)).await; // the tail of output frames
        let mix = d.element("mix", "mix");
        assert!(d.pipeline("mix").by_name("c3").is_none());
        assert_eq!(mix.sink_pads().len(), 3, "every released pad is gone");
        let negotiated = out
            .static_pad("sink")
            .and_then(|pad| pad.current_caps())
            .map(|caps| caps.to_string());
        d.rec.shutdown();

        let list = pts.lock().unwrap().clone();
        let deltas: Vec<u64> = list.windows(2).map(|pair| pair[1] - pair[0]).collect();
        let max = deltas.iter().copied().max().unwrap_or(0);
        let gaps = deltas.iter().filter(|delta| **delta > 2 * PERIOD).count();
        println!(
            "T12 add/remove: {cycles} cycles in {:.1} s, {} output buffers ({}), PTS delta min {:.3} / max {:.3} ms \
             (frame {:.3} ms), deltas over 1.5 frames: {}, gaps over 1 frame: {gaps}, slowest change {:.1} ms",
            elapsed.as_secs_f64(),
            list.len(),
            negotiated.as_deref().unwrap_or("?"),
            deltas.iter().copied().min().unwrap_or(0) as f64 / 1e6,
            max as f64 / 1e6,
            PERIOD as f64 / 1e6,
            deltas
                .iter()
                .filter(|delta| **delta > PERIOD + PERIOD / 2)
                .count(),
            slowest.as_secs_f64() * 1e3,
        );
        assert!(list.len() as u32 >= cycles * 8, "{} buffers", list.len());
        assert_eq!(gaps, 0, "no output gap over 1 frame (max delta {max} ns)");
        assert_eq!(d.statuses("mix"), ["playing"], "no rebuild, no error");
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        assert!(d.events("warning").is_empty(), "{:?}", d.events("warning"));
    }

    /// The short default run of the T12 acceptance (10 cycles, about 2 s).
    #[tokio::test]
    async fn a_compositor_branch_comes_and_goes_without_an_output_gap() {
        add_remove_cycles(10).await;
    }

    /// The T12 acceptance in full: 100 cycles (about 20 s). Run it with
    /// `cargo test hundred_add_remove_cycles -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn hundred_add_remove_cycles_without_an_output_gap() {
        add_remove_cycles(100).await;
    }

    /// A removal while the compositor is paused. Paused, its sink chain holds the branch's frames until the compositor
    /// runs again, so the branch's push does not return and the removal's idle wait cannot finish by itself. The
    /// removal must still be applied in place, with no rebuild: the branch's request pad is released while its probe
    /// is in place, which flushes the held frame.
    #[tokio::test]
    async fn a_removal_is_applied_in_place_while_the_compositor_holds_the_branch_frame() {
        let mut d = direct();
        d.put("mix", compositor_graph(false)).await;
        d.until("mix", "playing").await;
        d.pump(Duration::from_millis(500)).await; // warm up to steady state
        let names: Vec<String> = compositor_graph(false)["elements"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let base = d.elements("mix", &names);
        d.put("mix", compositor_graph(true)).await;
        d.pump(Duration::from_millis(120)).await;
        let mix = d.element("mix", "mix");
        mix.set_state(gst::State::Paused).unwrap();
        d.pump(Duration::from_millis(400)).await; // the branch's frames queue up behind the paused compositor
        d.put("mix", compositor_graph(false)).await;
        d.same("mix", &base, "removal while held");
        assert_eq!(
            d.statuses("mix").last().map(String::as_str),
            Some("playing"),
            "{:?}",
            d.statuses("mix")
        );
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        mix.set_state(gst::State::Playing).unwrap();
        d.pump(Duration::from_millis(300)).await;
        d.same("mix", &base, "after the compositor runs again");
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    // ---- T13: prop groups and tweens --------------------------------------------------------------------

    impl Direct {
        /// Writes (or with `None` deletes) `gst.graph.<graph>.<below>` at `revision`.
        async fn key(&mut self, graph: &str, below: &str, revision: u64, value: Option<Json>) {
            let change = Change {
                key: format!("gst.graph.{graph}.{below}"),
                revision,
                value,
            };
            self.input(Input::Kv(Event::Change(change))).await;
        }
    }

    /// A frame's pixel at `(x, y)` from an RGBA sample.
    fn pixel(bytes: &[u8], width: usize, x: usize, y: usize) -> [u8; 4] {
        let i = (y * width + x) * 4;
        [bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]
    }

    /// The pictures the mapping produces, read back from the mixer: a mix of two full-frame colours and a
    /// boxed layer over a transparent background (T17's reference-frame criterion, at the pixel level).
    #[tokio::test]
    async fn the_mixer_mapping_produces_the_expected_pixels() {
        let mut d = direct();
        let spec = json!({
            "owner": "tests",
            "elements": {
                "red": source("videotestsrc", json!({ "is-live": true, "pattern": "solid-color", "foreground-color": 0xFFFF0000u32 })),
                "blue": source("videotestsrc", json!({ "is-live": true, "pattern": "solid-color", "foreground-color": 0xFF0000FFu32 })),
                "mix": source("glvideomixer", json!({ "background": "transparent" })),
                "caps": source("capsfilter", json!({ "caps": "video/x-raw,format=RGBA,width=320,height=180,framerate=50/1" })),
                "out": source("fakesink", json!({ "sync": false }))
            },
            "links": [["red", "mix.sink_%u"], ["blue", "mix.sink_%u"], ["mix", "caps"], ["caps", "out"]]
        });
        d.put("pixels", spec).await;
        d.until("pixels", "playing").await;
        flows(&mut d, "pixels", "start").await;

        // Two full-frame layers of one layer's two sides, mixed half way: red under blue at 50 %.
        for (pad, side, transform) in [
            (
                "sink_0",
                "a",
                json!({ "values": { "x": 0, "y": 0, "width": 1, "height": 1 } }),
            ),
            (
                "sink_1",
                "b",
                json!({ "values": { "x": 0, "y": 0, "width": 1, "height": 1 } }),
            ),
        ] {
            d.key(
                "pixels",
                &format!("prop.mix.{pad}.identity"),
                1,
                Some(json!({ "values": { "layer": 1, "side": side } })),
            )
            .await;
            d.key(
                "pixels",
                &format!("prop.mix.{pad}.transform"),
                2,
                Some(transform),
            )
            .await;
            d.key(
                "pixels",
                &format!("prop.mix.{pad}.look"),
                3,
                Some(json!({ "values": { "opacity": 1, "blend": "normal" } })),
            )
            .await;
        }
        d.key("pixels", "prop.mix.sink_0.transition", 4, Some(json!({
            "values": { "transition-style": "mix", "transition-position": 0.5, "transition-color": 0u32 }
        }))).await;
        d.pump(Duration::from_millis(300)).await;
        let (_, bytes) = shown(&d.element("pixels", "out"));
        let centre = pixel(&bytes, 320, 160, 90);
        assert!(
            (i32::from(centre[0]) - 127).abs() <= 4
                && centre[1] <= 2
                && (i32::from(centre[2]) - 127).abs() <= 4,
            "half red and half blue: {centre:?}"
        );

        // A boxed red layer over nothing: the centre is red, the corner transparent.
        d.key("pixels", "prop.mix.sink_0.transform", 5, Some(json!({
            "values": { "x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5, "anchor-x": 0, "anchor-y": 0 }
        }))).await;
        d.key("pixels", "prop.mix.sink_0.transition", 6, Some(json!({
            "values": { "transition-style": "cut", "transition-position": 0, "transition-color": 0u32 }
        }))).await;
        d.pump(Duration::from_millis(300)).await;
        let (_, bytes) = shown(&d.element("pixels", "out"));
        let centre = pixel(&bytes, 320, 160, 90);
        let corner = pixel(&bytes, 320, 5, 5);
        assert!(
            centre[0] > 240 && centre[1] < 6 && centre[2] < 6,
            "the box is red: {centre:?}"
        );
        assert_eq!(corner[3], 0, "outside the box is transparent: {corner:?}");
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    /// STROM.md ST07: the post-mix master FX shader. A known RGBA frame goes through the real `glshader` and
    /// is read back at p = 0.5, one effect at a time, against the CPU reference of `master_fx.glsl`; `none`
    /// is the identity. The hashed glitch is checked structurally because its per-frame hash is the
    /// driver's `sin`, which is not bit-identical across GPUs and CPUs (see the reference's note).
    #[tokio::test]
    async fn the_master_fx_shader_matches_its_reference_frames() {
        gst::init().unwrap();
        for factory in ["glshader", "glupload"] {
            if gst::ElementFactory::find(factory).is_none() {
                eprintln!("skipping the master FX readback: no {factory}");
                return;
            }
        }
        let width = 64usize;
        let height = 36usize;
        let caps = format!("video/x-raw,format=RGBA,width={width},height={height},framerate=25/1");
        let mut d = direct();
        let spec = json!({
            "owner": "tests",
            "elements": {
                "src": source("videotestsrc", json!({ "is-live": true, "pattern": "checkers-8" })),
                "vconv": source("videoconvert", json!({})),
                "incaps": source("capsfilter", json!({ "caps": caps })),
                "tee": source("tee", json!({})),
                // The same frame the shader gets, for the CPU reference (a static test pattern).
                "insink": source("appsink", json!({ "sync": false, "max-buffers": 1, "drop": true })),
                "mix": source("glvideomixer", json!({ "background": "transparent" })),
                "vfx": { "factory": "glshader", "master-fx": true },
                "down": source("gldownload", json!({})),
                "caps": source("capsfilter", json!({ "caps": caps })),
                "out": source("fakesink", json!({ "sync": false }))
            },
            "links": [
                ["src", "vconv"], ["vconv", "incaps"], ["incaps", "tee"],
                ["tee.src_%u", "insink"], ["tee.src_%u", "mix.sink_%u"],
                ["mix", "vfx"], ["vfx", "down"], ["down", "caps"], ["caps", "out"]
            ]
        });
        d.put("fx", spec).await;
        d.until("fx", "playing").await;
        flows(&mut d, "fx", "start").await;
        d.pump(Duration::from_millis(200)).await;

        let (_, rgba) = shown(&d.element("fx", "insink"));
        let input = crate::mixer::master_fx::Image::from_rgba(&rgba, width, height);
        let check = |name: &str, expected: &[u8], gpu: &[u8]| {
            assert_eq!(gpu.len(), expected.len(), "{name}: frame size");
            let mut worst = 0i32;
            let mut where_worst = 0usize;
            for (i, (a, b)) in expected.iter().zip(gpu).enumerate() {
                let d = (i32::from(*a) - i32::from(*b)).abs();
                if d > worst {
                    worst = d;
                    where_worst = i;
                }
            }
            assert!(
                worst <= 2,
                "{name}: the GPU differs from the reference by {worst}/255 at byte {where_worst} (expected {} got {})",
                expected[where_worst],
                gpu[where_worst]
            );
        };

        // The identity first: the pass must be pixel-identical while no effect runs.
        let (_, bytes) = shown(&d.element("fx", "out"));
        assert_eq!(bytes, rgba, "none: the identity pass changed a pixel");

        for (i, kind) in [
            crate::mixer::master_fx::FxKind::Flash,
            crate::mixer::master_fx::FxKind::Negative,
            crate::mixer::master_fx::FxKind::WhipLeft,
            crate::mixer::master_fx::FxKind::WhipRight,
            crate::mixer::master_fx::FxKind::Punch,
            crate::mixer::master_fx::FxKind::Pixelate,
            crate::mixer::master_fx::FxKind::ZoomBlur,
            crate::mixer::master_fx::FxKind::Spin,
            crate::mixer::master_fx::FxKind::Roll,
            crate::mixer::master_fx::FxKind::Ripple,
        ]
        .into_iter()
        .enumerate()
        {
            d.key(
                "fx",
                "prop.vfx.fx",
                2 + i as u64,
                Some(json!({
                    "values": {
                        "master-fx": kind.name(),
                        "master-fx-progress": 0.5,
                        "master-fx-duration": 0,
                        "master-fx-intensity": 1
                    }
                })),
            )
            .await;
            d.pump(Duration::from_millis(250)).await;
            let (_, bytes) = shown(&d.element("fx", "out"));
            let expected = crate::mixer::master_fx::reference(kind, &input, 0.5).to_rgba();
            check(kind.name(), &expected, &bytes);
        }

        // Glitch: at the peak the pass is no longer the identity, and a red/blue split appears at an edge.
        d.key(
            "fx",
            "prop.vfx.fx",
            2,
            Some(json!({
                "values": {
                    "master-fx": "glitch",
                    "master-fx-progress": 0.5,
                    "master-fx-duration": 0,
                    "master-fx-intensity": 1
                }
            })),
        )
        .await;
        d.pump(Duration::from_millis(250)).await;
        let (_, bytes) = shown(&d.element("fx", "out"));
        let changed = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .zip(rgba.as_chunks::<4>().0)
            .filter(|(a, b)| a[0] != b[0] || a[1] != b[1] || a[2] != b[2])
            .count();
        assert!(changed > 100, "glitch changed only {changed} pixels");
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    /// STROM.md ST06: the wipe `glshader` in front of the incoming side masks it over the outgoing one.
    /// The mask is read back from the mixer's output at p = 0, 0.5 and 1 for a linear, a box and a barn
    /// doors pattern; the animated path is checked through the engine's first-buffer start latch.
    #[tokio::test]
    async fn the_wipe_shader_masks_the_incoming_side_and_its_progress_comes_from_the_branch() {
        // The same hardware GL requirement as the other mixer tests; without the opengl plugin there is no
        // pass to read back, and the graph would fail for a reason the test does not measure.
        gst::init().unwrap();
        for factory in ["glvideomixer", "glupload", "glshader"] {
            if gst::ElementFactory::find(factory).is_none() {
                eprintln!("skipping the wipe readback: no {factory}");
                return;
            }
        }
        let mut d = direct();
        let spec = json!({
            "owner": "tests",
            "elements": {
                "a": source("videotestsrc", json!({ "is-live": true, "pattern": "solid-color", "foreground-color": 0xFFFF0000u32 })),
                "b": source("videotestsrc", json!({ "is-live": true, "pattern": "solid-color", "foreground-color": 0xFF0000FFu32 })),
                "bconv": source("videoconvert", json!({})),
                "glup": source("glupload", json!({})),
                "wipe_b": json!({ "factory": "glshader", "wipe": true }),
                "mix": source("glvideomixer", json!({ "background": "transparent" })),
                "caps": source("capsfilter", json!({ "caps": "video/x-raw,format=RGBA,width=320,height=180,framerate=50/1" })),
                "out": source("fakesink", json!({ "sync": false }))
            },
            "links": [["a", "mix.sink_%u"], ["b", "bconv"], ["bconv", "glup"], ["glup", "wipe_b"], ["wipe_b", "mix.sink_%u"], ["mix", "caps"], ["caps", "out"]]
        });
        d.put("wipe", spec).await;
        d.until("wipe", "playing").await;
        flows(&mut d, "wipe", "start").await;

        // Both pads are the layer's sides; the transition style `wipe` leaves their alphas to the shader.
        for (pad, side) in [("sink_0", "a"), ("sink_1", "b")] {
            d.key(
                "wipe",
                &format!("prop.mix.{pad}.identity"),
                1,
                Some(json!({ "values": { "layer": 1, "side": side } })),
            )
            .await;
            d.key(
                "wipe",
                &format!("prop.mix.{pad}.transform"),
                2,
                Some(json!({ "values": { "x": 0, "y": 0, "width": 1, "height": 1 } })),
            )
            .await;
        }
        let style = |position: f64| json!({ "values": { "transition-style": "wipe", "transition-position": position, "transition-color": 0u32 } });
        let shader = |pattern: i64, position: f64| {
            json!({ "values": {
                "u_pattern": pattern, "u_softness": 0, "u_border": 0, "u_border_color": 0x000000ffu32,
                "u_start": 0, "u_duration": 0, "u_invert": 0, "u_position": position
            } })
        };
        let frame = |d: &mut Direct| {
            let (_, bytes) = shown(&d.element("wipe", "out"));
            (
                pixel(&bytes, 320, 40, 90),
                pixel(&bytes, 320, 160, 90),
                pixel(&bytes, 320, 280, 90),
            )
        };

        // SMPTE 1, left to right: at 0 nothing of b, at 1 all of it, at 0.5 the left half.
        for (position, expected_left, expected_right) in [
            (0.0, [255, 0, 0, 255], [255, 0, 0, 255]),
            (0.5, [0, 0, 255, 255], [255, 0, 0, 255]),
            (1.0, [0, 0, 255, 255], [0, 0, 255, 255]),
        ] {
            d.key(
                "wipe",
                "prop.mix.sink_0.transition",
                3,
                Some(style(position)),
            )
            .await;
            d.key("wipe", "prop.wipe_b.wipe", 4, Some(shader(1, position)))
                .await;
            d.pump(Duration::from_millis(250)).await;
            let (left, _, right) = frame(&mut d);
            assert_eq!(left, expected_left, "linear at {position}: left");
            assert_eq!(right, expected_right, "linear at {position}: right");
        }

        // A border is a line at the moving edge: white over the seam at p = 0.5, not a second mask.
        d.key(
            "wipe",
            "prop.wipe_b.wipe",
            6,
            Some(json!({ "values": {
            "u_pattern": 1, "u_softness": 0, "u_border": 0.02, "u_border_color": 0xffffffffu32,
            "u_start": 0, "u_duration": 0, "u_invert": 0, "u_position": 0.5
        } })),
        )
        .await;
        d.pump(Duration::from_millis(250)).await;
        let (_, bytes) = shown(&d.element("wipe", "out"));
        let edge = pixel(&bytes, 320, 160, 90);
        assert!(
            edge[0] > 240 && edge[1] > 230 && edge[2] > 240 && edge[3] == 255,
            "the border line is white at the edge: {edge:?} (the soft band leaves a little of b)"
        );
        assert_eq!(
            pixel(&bytes, 320, 40, 90),
            [0, 0, 255, 255],
            "inside the border is b"
        );
        assert_eq!(
            pixel(&bytes, 320, 280, 90),
            [255, 0, 0, 255],
            "outside the border is a"
        );

        // SMPTE 3, a box from the top-left corner: at the half only the top-left quadrant is b.
        d.key("wipe", "prop.mix.sink_0.transition", 5, Some(style(0.5)))
            .await;
        d.key("wipe", "prop.wipe_b.wipe", 6, Some(shader(3, 0.5)))
            .await;
        d.pump(Duration::from_millis(250)).await;
        let (_, centre, right) = frame(&mut d);
        assert_eq!(
            centre,
            [255, 0, 0, 255],
            "box: the centre is at the edge (a)"
        );
        assert_eq!(right, [255, 0, 0, 255], "box: the right is outside (a)");
        let (_, bytes) = shown(&d.element("wipe", "out"));
        assert_eq!(
            pixel(&bytes, 320, 140, 80),
            [0, 0, 255, 255],
            "box: inside the top-left quadrant is b"
        );

        // SMPTE 21, barn doors: at the half the middle is b, the edges are a.
        d.key("wipe", "prop.wipe_b.wipe", 7, Some(shader(21, 0.5)))
            .await;
        d.pump(Duration::from_millis(250)).await;
        let (left, centre, right) = frame(&mut d);
        assert_eq!(left, [255, 0, 0, 255], "barn doors: the left edge is a");
        assert_eq!(centre, [0, 0, 255, 255], "barn doors: the centre is b");
        assert_eq!(right, [255, 0, 0, 255], "barn doors: the right edge is a");

        // The two radial masks: a clock from 12 o'clock (105) and an opening iris (106).
        d.key("wipe", "prop.wipe_b.wipe", 8, Some(shader(105, 0.5)))
            .await;
        d.pump(Duration::from_millis(250)).await;
        let (_, bytes) = shown(&d.element("wipe", "out"));
        assert_eq!(
            pixel(&bytes, 320, 80, 4),
            [0, 0, 255, 255],
            "clock: just past 12 o'clock is b"
        );
        assert_eq!(
            pixel(&bytes, 320, 240, 176),
            [255, 0, 0, 255],
            "clock: just before 12 o'clock is a"
        );
        d.key("wipe", "prop.wipe_b.wipe", 9, Some(shader(106, 0.5)))
            .await;
        d.pump(Duration::from_millis(250)).await;
        let (_, bytes) = shown(&d.element("wipe", "out"));
        assert_eq!(
            pixel(&bytes, 320, 160, 90),
            [0, 0, 255, 255],
            "iris: the centre is b"
        );
        assert_eq!(
            pixel(&bytes, 320, 3, 3),
            [255, 0, 0, 255],
            "iris: the corner is a"
        );

        // An animated run: the engine parks `u_start` and the shader's first buffer latches it, so the
        // wipe starts at the take and completes a duration later, whatever the branch's PTS origin is.
        let start = hub_now();
        d.key("wipe", "prop.mix.sink_0.transition", 10, Some(json!({
            "values": { "transition-style": "wipe", "transition-position": 1, "transition-color": 0u32 },
            "tween": { "startedAt": start, "duration": 400, "easing": "linear" }
        }))).await;
        d.key(
            "wipe",
            "prop.wipe_b.wipe",
            11,
            Some(json!({ "values": {
            "u_pattern": 1, "u_softness": 0, "u_border": 0, "u_border_color": 0x000000ffu32,
            "u_start": start, "u_duration": 400, "u_invert": 0, "u_position": 1
        } })),
        )
        .await;
        d.pump(Duration::from_millis(80)).await;
        let (_, _, early) = frame(&mut d);
        assert_eq!(
            early,
            [255, 0, 0, 255],
            "the wipe has not reached the right yet"
        );
        d.pump_until(start + 520.0).await;
        let (_, _, late) = frame(&mut d);
        assert_eq!(late, [0, 0, 255, 255], "the wipe completed");

        // Reverse: `u_invert` makes p run from 1 to 0, so the take starts on b and ends on a.
        d.key("wipe", "prop.mix.sink_0.transition", 12, Some(json!({
            "values": { "transition-style": "wipe", "transition-position": 1, "transition-color": 0u32 }
        }))).await;
        d.key(
            "wipe",
            "prop.wipe_b.wipe",
            13,
            Some(json!({ "values": {
            "u_pattern": 1, "u_softness": 0, "u_border": 0, "u_border_color": 0x000000ffu32,
            "u_start": 0, "u_duration": 0, "u_invert": 1, "u_position": 0.25
        } })),
        )
        .await;
        d.pump(Duration::from_millis(250)).await;
        let (left, centre, right) = frame(&mut d);
        assert_eq!(left, [0, 0, 255, 255], "reverse at 0.25: the left is b");
        assert_eq!(centre, [0, 0, 255, 255], "reverse at 0.25: the centre is b");
        assert_eq!(right, [255, 0, 0, 255], "reverse at 0.25: the right is a");

        // Every pattern's endpoints, read back from GL: p = 0 is the outgoing picture everywhere and
        // p = 1 the incoming one. (The p = 0.5 readback above covers the shapes that have no hash noise;
        // the CPU reference in `mixer::wipe` covers every shape at 0.5.)
        for code in [
            1, 2, 3, 4, 5, 6, 7, 8, 21, 22, 23, 24, 101, 102, 103, 104, 105, 106, 107, 108, 109,
            110, 111, 112, 113, 114, 115, 116,
        ] {
            d.key("wipe", "prop.wipe_b.wipe", 14, Some(shader(code, 0.0)))
                .await;
            d.pump(Duration::from_millis(100)).await;
            let (_, bytes) = shown(&d.element("wipe", "out"));
            for pixel in
                [(40, 90), (280, 90), (40, 20), (280, 160)].map(|(x, y)| pixel(&bytes, 320, x, y))
            {
                assert_eq!(pixel, [255, 0, 0, 255], "{code} at p=0 shows a");
            }
            d.key("wipe", "prop.wipe_b.wipe", 15, Some(shader(code, 1.0)))
                .await;
            d.pump(Duration::from_millis(100)).await;
            let (_, bytes) = shown(&d.element("wipe", "out"));
            for pixel in
                [(40, 90), (280, 90), (40, 20), (280, 160)].map(|(x, y)| pixel(&bytes, 320, x, y))
            {
                assert_eq!(pixel, [0, 0, 255, 255], "{code} at p=1 shows b");
            }
        }

        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    /// PLAYOUT §2.4 on `glvideomixer` (A11): playout's semantic layer groups become the element's own pad
    /// properties, and a transition's alpha is a curve of its progress, not a linear value.
    #[tokio::test]
    async fn a_mixer_pad_maps_the_layer_groups_to_element_properties() {
        let mut d = direct();
        let spec = json!({
            "owner": "tests",
            "elements": {
                "a": source("videotestsrc", json!({ "is-live": true })),
                "qa": source("queue", json!({})),
                "b": source("videotestsrc", json!({ "is-live": true, "pattern": "ball" })),
                "qb": source("queue", json!({})),
                "mix": source("glvideomixer", json!({ "background": "transparent" })),
                "caps": source("capsfilter", json!({ "caps": "video/x-raw,format=RGBA,width=320,height=180,framerate=50/1" })),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["a", "qa"], ["b", "qb"], ["qa", "mix.sink_%u"], ["qb", "mix.sink_%u"], ["mix", "caps"], ["caps", "out"]]
        });
        d.put("mixmap", spec).await;
        d.until("mixmap", "playing").await;
        flows(&mut d, "mixmap", "start").await;

        // The identity, transform, look and transition groups of both sides.
        for (pad, side) in [("sink_0", "a"), ("sink_1", "b")] {
            d.key(
                "mixmap",
                &format!("prop.mix.{pad}.identity"),
                1,
                Some(json!({ "values": { "layer": 2, "side": side } })),
            )
            .await;
        }
        d.key("mixmap", "prop.mix.sink_0.transform", 2, Some(json!({
            "values": { "x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5, "anchor-x": 0, "anchor-y": 0,
                        "crop-left": 0, "crop-top": 0, "crop-right": 0, "crop-bottom": 0 }
        }))).await;
        d.key(
            "mixmap",
            "prop.mix.sink_0.look",
            3,
            Some(json!({ "values": { "opacity": 1, "blend": "screen" } })),
        )
        .await;
        d.key("mixmap", "prop.mix.sink_0.transition", 4, Some(json!({
            "values": { "transition-style": "mix", "transition-position": 0.5, "transition-color": 0u32 }
        }))).await;
        d.pump(Duration::from_millis(100)).await;

        let mix = d.element("mixmap", "mix");
        let a = mix.static_pad("sink_0").unwrap();
        let b = mix.static_pad("sink_1").unwrap();
        assert_eq!(a.property::<u32>("zorder"), 8);
        assert_eq!(b.property::<u32>("zorder"), 10);
        assert_eq!(
            (a.property::<i32>("xpos"), a.property::<i32>("ypos")),
            (80, 45)
        );
        assert_eq!(
            (a.property::<i32>("width"), a.property::<i32>("height")),
            (160, 90)
        );
        assert_eq!(a.property::<f64>("alpha"), 1.0, "mix: a stays under b");
        assert_eq!(
            b.property::<f64>("alpha"),
            0.5,
            "mix: b comes in with the position"
        );
        // screen: the pair S1 measured as exact at full opacity (src-alpha = 6, one-minus-src-color = 3).
        let pair = |pad: &gst::Pad, prop: &str| {
            pad.property_value(prop)
                .transform_with_type(gst::glib::Type::I32)
                .unwrap()
                .get::<i32>()
                .unwrap()
        };
        assert_eq!(pair(&a, "blend-function-src-rgb"), 6);
        assert_eq!(pair(&a, "blend-function-dst-rgb"), 3);
        assert_eq!(
            pair(&b, "blend-function-src-rgb"),
            6,
            "b keeps the default pair"
        );

        // A cut hides b until the position reaches 1.
        d.key("mixmap", "prop.mix.sink_0.transition", 5, Some(json!({
            "values": { "transition-style": "cut", "transition-position": 0, "transition-color": 0u32 }
        }))).await;
        d.pump(Duration::from_millis(100)).await;
        assert_eq!(a.property::<f64>("alpha"), 1.0);
        assert_eq!(b.property::<f64>("alpha"), 0.0);

        // A running mix (AUTO, T24): the incoming side's alpha follows the tween, not a jump.
        let start = hub_now() + 200.0;
        d.key("mixmap", "prop.mix.sink_0.transition", 6, Some(json!({
            "values": { "transition-style": "mix", "transition-position": 1, "transition-color": 0u32 },
            "tween": { "startedAt": start, "duration": 400, "easing": "linear" }
        }))).await;
        d.pump_until(start + 200.0).await;
        let mid = b.property::<f64>("alpha");
        assert!(
            mid > 0.1 && mid < 0.9,
            "b is on its way at the middle of the mix: {mid} (the output buffers lag the wall clock)"
        );
        d.pump_until(start + 500.0).await;
        assert!(
            (b.property::<f64>("alpha") - 1.0).abs() < 0.01,
            "the mix completed"
        );

        // push: the incoming pad enters from the right on an integer property (`xpos`), through the same curve.
        let start = hub_now() + 200.0;
        d.key("mixmap", "prop.mix.sink_0.transition", 7, Some(json!({
            "values": { "transition-style": "push", "transition-position": 1, "transition-color": 0u32 },
            "tween": { "startedAt": start, "duration": 400, "easing": "linear" }
        }))).await;
        d.pump_until(start + 200.0).await;
        let x = b.property::<i32>("xpos");
        assert!(
            x > 20 && x < 300,
            "the incoming pad is on its way in: xpos {x}"
        );
        d.pump_until(start + 500.0).await;
        assert_eq!(b.property::<i32>("xpos"), 0, "the push completed");
        assert!(d.events("error").is_empty(), "{:?}", d.events("error"));
        d.rec.shutdown();
    }

    /// The hub time now in the Direct harness (its clock offset is 1000 ms).
    fn hub_now() -> f64 {
        local_ms() + 1000.0
    }

    /// A live 50 fps source through a `videobalance` named `vb`.
    fn balance_graph() -> Json {
        json!({
            "owner": "tests",
            "elements": {
                "src": source("videotestsrc", json!({ "is-live": true })),
                "caps": source("capsfilter", json!({ "caps": "video/x-raw,format=I420,width=64,height=36,framerate=50/1" })),
                "vb": source("videobalance", json!({})),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["src", "caps"], ["caps", "vb"], ["vb", "out"]]
        })
    }

    /// Records (running time ns, saturation) for every buffer that leaves `vb`: the value the element
    /// synced for that buffer.
    fn record_saturation(vb: &gst::Element) -> Arc<Mutex<Vec<(u64, f64)>>> {
        let samples = Arc::new(Mutex::new(Vec::new()));
        let out = samples.clone();
        let element = vb.clone();
        vb.static_pad("src")
            .unwrap()
            .add_probe(gst::PadProbeType::BUFFER, move |pad, info| {
                if let Some(pts) = info.buffer().and_then(|buffer| buffer.pts())
                    && let Some(segment) = pad.sticky_event::<gst::event::Segment>(0)
                    && let Some(rt) = segment
                        .segment()
                        .downcast_ref::<gst::ClockTime>()
                        .and_then(|segment| segment.to_running_time(pts))
                {
                    let saturation = element.property::<f64>("saturation");
                    out.lock().unwrap().push((rt.nseconds(), saturation));
                }
                gst::PadProbeReturn::Ok
            });
        samples
    }

    /// The acceptance test of T13 on a live pipeline built through the reconciler: a tween of `saturation`
    /// (0 → 2, easeInOutSine, 1 s) written while the graph plays, sampled at the buffers nearest 25 %, 50 %
    /// and 75 % of the tween against the easing at each buffer's running time.
    #[tokio::test]
    async fn a_tween_animates_a_videobalance_saturation_on_the_running_time() {
        let mut d = direct();
        d.put("bal", balance_graph()).await;
        d.until("bal", "playing").await;
        let vb = d.element("bal", "vb");
        let samples = record_saturation(&vb);
        let started_at = hub_now() + 200.0;
        let group = json!({
            "values": { "saturation": 2.0 },
            "tween": { "startedAt": started_at, "duration": 1000, "easing": "easeInOutSine", "from": { "saturation": 0 } }
        });
        d.key("bal", "prop.vb.look", 5, Some(group)).await;
        d.pump(Duration::from_millis(1500)).await;

        let start =
            crate::clock::hub_ms_to_running_time(started_at, 1000.0, graph::base_time().nseconds());
        let samples = samples.lock().unwrap().clone();
        let progress = |rt: u64| (rt as i64 - start) as f64 / 1e9;
        const TOLERANCE: f64 = 0.01;
        for target in [0.25, 0.5, 0.75] {
            let (rt, got) = samples
                .iter()
                .copied()
                .min_by(|a, b| {
                    (progress(a.0) - target)
                        .abs()
                        .total_cmp(&(progress(b.0) - target).abs())
                })
                .unwrap();
            let p = progress(rt);
            assert!((p - target).abs() < 0.03, "a buffer near {target}: {p}");
            let want = 2.0 * crate::easing::ease("easeInOutSine", p);
            println!(
                "T13 tween sample: running time {:.3} s, t = {p:.4}, saturation {got:.5}, easing {want:.5}",
                rt as f64 / 1e9
            );
            assert!(
                (got - want).abs() <= TOLERANCE,
                "at t = {p}: {got}, the easing says {want}"
            );
        }
        let before: Vec<f64> = samples
            .iter()
            .filter(|(rt, _)| progress(*rt) < -0.02 && progress(*rt) > -0.15)
            .map(|(_, v)| *v)
            .collect();
        assert!(
            !before.is_empty() && before.iter().all(|v| *v == 0.0),
            "`from` holds until the start: {before:?}"
        );
        assert_eq!(
            samples.last().unwrap().1,
            2.0,
            "it lands on the final value"
        );
        assert_eq!(d.statuses("bal"), ["playing"]);
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn a_tween_that_has_run_out_at_replay_lands_on_its_final_value() {
        let mut d = direct();
        // The replay brings the group before its graph: it is held, and the build applies its final value.
        let group = json!({
            "values": { "saturation": 1.75, "brightness": -0.25 },
            "tween": { "startedAt": hub_now() - 5000.0, "duration": 1000, "easing": "easeOutBounce", "from": { "saturation": 0 } }
        });
        d.key("bal", "prop.vb.look", 3, Some(group.clone())).await;
        d.put("bal", balance_graph()).await;
        let vb = d.element("bal", "vb");
        assert_eq!(vb.property::<f64>("saturation"), 1.75);
        assert_eq!(vb.property::<f64>("brightness"), -0.25);
        assert!(
            vb.control_binding("saturation").is_none(),
            "nothing left to animate"
        );
        d.until("bal", "playing").await;
        d.pump(Duration::from_millis(200)).await;
        assert_eq!(vb.property::<f64>("saturation"), 1.75);

        // The same group replayed onto a running element lands on its final value too.
        let mut again = group;
        again["values"]["saturation"] = json!(0.5);
        d.key("bal", "prop.vb.look", 4, Some(again)).await;
        assert_eq!(vb.property::<f64>("saturation"), 0.5);
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn the_higher_revision_wins_per_property_and_a_deletion_keeps_the_value() {
        let mut d = direct();
        d.put("bal", balance_graph()).await;
        d.until("bal", "playing").await;
        let vb = d.element("bal", "vb");
        let value = |name: &str| vb.property::<f64>(name);

        d.key(
            "bal",
            "prop.vb.a",
            10,
            Some(json!({ "values": { "saturation": 1.5, "brightness": 0.2 } })),
        )
        .await;
        // Written after it, but at a lower revision: it loses `saturation` and still sets `contrast`.
        d.key(
            "bal",
            "prop.vb.b",
            7,
            Some(json!({ "values": { "saturation": 0.5, "contrast": 1.3 } })),
        )
        .await;
        assert_eq!(value("saturation"), 1.5, "revision 10 wins over 7");
        assert_eq!(value("contrast"), 1.3);
        assert_eq!(value("brightness"), 0.2);

        // Deleting the winner leaves its values where they are; the other group is not re-applied.
        d.key("bal", "prop.vb.a", 11, None).await;
        assert_eq!(value("saturation"), 1.5);
        assert_eq!(value("brightness"), 0.2);
        d.pump(Duration::from_millis(100)).await;
        assert_eq!(value("saturation"), 1.5);

        // A newer write of the other group wins.
        d.key(
            "bal",
            "prop.vb.b",
            12,
            Some(json!({ "values": { "saturation": 0.5, "contrast": 1.3 } })),
        )
        .await;
        assert_eq!(value("saturation"), 0.5);

        // A newer direct value stops a tween of the same property; deleting the tween's key changes nothing.
        let long = json!({
            "values": { "saturation": 2.0 },
            "tween": { "startedAt": hub_now(), "duration": 10000, "easing": "linear" }
        });
        d.key("bal", "prop.vb.t", 13, Some(long)).await;
        assert!(vb.control_binding("saturation").is_some());
        d.key(
            "bal",
            "prop.vb.u",
            14,
            Some(json!({ "values": { "saturation": 1.0 } })),
        )
        .await;
        assert!(vb.control_binding("saturation").is_none());
        d.key("bal", "prop.vb.t", 15, None).await;
        d.pump(Duration::from_millis(200)).await;
        assert_eq!(value("saturation"), 1.0);

        // Keys below a graph that are not prop groups (or the transport) are not read here.
        d.key("bal", "other", 16, Some(json!({ "paused": true })))
            .await;
        d.key(
            "bal",
            "prop.vb.a.b.c",
            17,
            Some(json!({ "values": { "saturation": 0.0 } })),
        )
        .await;
        assert_eq!(value("saturation"), 1.0);
        assert_eq!(d.statuses("bal"), ["playing"]);
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn a_held_group_applies_when_its_element_or_pad_appears() {
        let mut d = direct();
        d.put("mixg", mix_graph()).await;
        d.until("mixg", "playing").await;
        // Neither the element `c` nor the pad `sink_2` exists yet.
        d.key(
            "mixg",
            "prop.c.look",
            20,
            Some(json!({ "values": { "pattern": "snow" } })),
        )
        .await;
        d.key(
            "mixg",
            "prop.mix.sink_2.look",
            21,
            Some(json!({ "values": { "alpha": 0.3, "xpos": 16 } })),
        )
        .await;
        let mix = d.element("mixg", "mix");
        assert!(d.pipeline("mixg").by_name("c").is_none());
        assert!(mix.static_pad("sink_2").is_none());

        let mut spec = mix_graph();
        spec["elements"]["c"] = source("videotestsrc", json!({ "is-live": true }));
        spec["elements"]["qc"] = source("queue", json!({}));
        spec["links"]
            .as_array_mut()
            .unwrap()
            .extend([json!(["c", "qc"]), json!(["qc", "mix.sink_%u"])]);
        d.put("mixg", spec).await;
        assert_eq!(d.element("mixg", "mix"), mix, "the mixer stays");
        assert_eq!(
            pattern(&d.element("mixg", "c")),
            1,
            "the element's group (snow)"
        );
        let pad = mix.static_pad("sink_2").expect("the diff made the pad");
        assert_eq!(pad.property::<f64>("alpha"), 0.3, "the pad's group");
        assert_eq!(pad.property::<i32>("xpos"), 16);
        flows(&mut d, "mixg", "after the held groups").await;
        assert_eq!(d.statuses("mixg"), ["playing"]);
        d.rec.shutdown();
    }

    // ---- T14: transport following -----------------------------------------------------------------------

    /// A generated clip; its temporary directory goes with it.
    struct Clip {
        path: std::path::PathBuf,
    }

    impl Drop for Clip {
        fn drop(&mut self) {
            if let Some(dir) = self.path.parent() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }

    /// A 10 s H.264 clip in MP4 (500 frames at 50 fps of the moving `ball` pattern, so every frame differs, a
    /// keyframe every 10 frames), written into a fresh temporary directory.
    fn make_clip(name: &str) -> Clip {
        gst::init().unwrap();
        assert!(
            gst::ElementFactory::find("x264enc").is_some(),
            "x264enc is needed to generate the clip"
        );
        let dir = std::env::temp_dir().join(format!(
            "gst-host-t14-{name}-{}-{}",
            std::process::id(),
            local_ms() as u64
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("clip.mp4");
        let launch = format!(
            "videotestsrc num-buffers=500 pattern=ball ! video/x-raw,format=I420,width=160,height=90,framerate=50/1 \
             ! x264enc key-int-max=10 speed-preset=ultrafast tune=zerolatency ! mp4mux ! filesink location={}",
            path.display()
        );
        let pipeline = gst::parse::launch(&launch).unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        let bus = pipeline.bus().unwrap();
        let msg = bus
            .timed_pop_filtered(
                gst::ClockTime::from_seconds(30),
                &[gst::MessageType::Eos, gst::MessageType::Error],
            )
            .expect("the clip is written");
        assert!(
            matches!(msg.view(), gst::MessageView::Eos(_)),
            "writing the clip failed: {msg:?}"
        );
        pipeline.set_state(gst::State::Null).unwrap();
        Clip { path }
    }

    /// The clip decoded into a `fakesink` that syncs on the clock (its last sample is the frame shown).
    fn clip_graph(path: &std::path::Path) -> Json {
        json!({
            "owner": "tests",
            "elements": {
                "src": source("filesrc", json!({ "location": path.display().to_string() })),
                "dec": source("decodebin", json!({})),
                "conv": source("videoconvert", json!({})),
                "out": source("fakesink", json!({ "sync": true }))
            },
            "links": [["src", "dec"], ["dec.video", "conv"], ["conv", "out"]]
        })
    }

    fn playing_from(position: f64, started_at: f64) -> Json {
        json!({ "paused": false, "position": position, "startedAt": started_at, "speed": 1, "loop": false, "start": 0, "end": 0 })
    }

    /// The frame the sink shows: its PTS and its bytes.
    fn shown(sink: &gst::Element) -> (Option<gst::ClockTime>, Vec<u8>) {
        let sample = sink
            .property::<Option<gst::Sample>>("last-sample")
            .expect("the sink has shown a frame");
        let buffer = sample.buffer().unwrap();
        (
            buffer.pts(),
            buffer.map_readable().unwrap().as_slice().to_vec(),
        )
    }

    impl Direct {
        /// The status writes of `graph` that carry a position.
        fn positions(&self, graph: &str) -> Vec<Json> {
            let key = status_key(graph);
            self.seen
                .iter()
                .filter_map(|write| match write {
                    Write::Put { key: k, value }
                        if *k == key && value.get("position").is_some() =>
                    {
                        Some(value.clone())
                    }
                    _ => None,
                })
                .collect()
        }

        /// Pumps until the hub clock reaches `hub_ms`.
        async fn pump_until(&mut self, hub_ms: f64) {
            while hub_now() < hub_ms {
                self.pump(Duration::from_millis(5)).await;
            }
        }

        fn media_position(&self, graph: &str) -> f64 {
            transport::position(&self.pipeline(graph)).expect("the pipeline knows its position")
        }
    }

    /// The acceptance test of T14: `{ position: 3, startedAt: now, paused: false }` on a 10 s clip, and the
    /// status 1 s later says 4 ± 0.1 s.
    #[tokio::test]
    async fn a_transport_plays_from_its_position_on_the_hub_clock() {
        let clip = make_clip("follow");
        let mut d = direct();
        d.put("clip", clip_graph(&clip.path)).await;
        d.until("clip", "playing").await;
        let started_at = hub_now();
        d.key("clip", "transport", 1, Some(playing_from(3.0, started_at)))
            .await;
        d.pump_until(started_at + 1050.0).await;

        let positions = d.positions("clip");
        let last = positions.last().expect("a status with a position");
        let position = last["position"].as_f64().unwrap();
        let since = last["since"].as_f64().unwrap() - started_at;
        println!(
            "T14 status 1 s after the write: {last} ({since:.1} ms after startedAt); all: {:?}",
            positions
                .iter()
                .map(|s| (
                    s["position"].clone(),
                    s["since"].as_f64().unwrap() - started_at
                ))
                .collect::<Vec<_>>()
        );
        assert_eq!(last["state"], "playing");
        assert!(
            (position - 4.0).abs() <= 0.1,
            "the status position 1 s after the write: {position}"
        );
        assert!(
            (since - 1000.0).abs() < 60.0,
            "written by the tick at 1 s: {since}"
        );
        assert!((last["duration"].as_f64().unwrap() - 10.0).abs() < 0.05);
        assert!(last.get("eos").is_none());
        // The pipeline itself is where the hub clock says, too.
        let actual = d.media_position("clip");
        let target = 3.0 + (hub_now() - started_at) / 1000.0;
        println!("T14 pipeline position {actual:.3} s, target {target:.3} s");
        assert!((actual - target).abs() <= 0.1, "{actual} vs {target}");
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn pausing_holds_the_frame_and_playing_again_follows_the_clock() {
        let clip = make_clip("pause");
        let mut d = direct();
        d.put("clip", clip_graph(&clip.path)).await;
        d.until("clip", "playing").await;
        d.key("clip", "transport", 1, Some(playing_from(2.0, hub_now())))
            .await;
        d.pump(Duration::from_millis(600)).await;

        let paused_at = hub_now();
        let mut paused = playing_from(5.0, paused_at);
        paused["paused"] = json!(true);
        d.key("clip", "transport", 2, Some(paused)).await;
        d.until("clip", "paused").await;
        d.pump(Duration::from_millis(600)).await;
        let sink = d.element("clip", "out");
        let (pts, frame) = shown(&sink);
        let position = d.media_position("clip");
        let written = d.positions("clip").len();
        d.pump(Duration::from_millis(1000)).await;
        let (pts_later, frame_later) = shown(&sink);
        let position_later = d.media_position("clip");
        println!(
            "T14 paused: position {position:.3} → {position_later:.3} s, frame pts {pts:?} → {pts_later:?}, {} bytes",
            frame.len()
        );
        assert!((position - 5.0).abs() < 0.03, "paused at 5: {position}");
        assert_eq!(position, position_later, "the position stops moving");
        assert_eq!(pts, pts_later, "the same frame");
        assert!(frame == frame_later, "the same picture");
        assert_eq!(
            d.pipeline("clip").current_state(),
            gst::State::Paused,
            "the pipeline is paused"
        );
        let last = d.positions("clip").last().unwrap().clone();
        assert_eq!(last["state"], "paused");
        assert!((last["position"].as_f64().unwrap() - 5.0).abs() < 0.03);
        assert_eq!(
            d.positions("clip").len(),
            written,
            "a paused graph writes no position updates"
        );

        // Playing again from there follows the clock.
        let resumed_at = hub_now();
        d.key("clip", "transport", 3, Some(playing_from(5.0, resumed_at)))
            .await;
        d.pump_until(resumed_at + 800.0).await;
        let actual = d.media_position("clip");
        let target = 5.0 + (hub_now() - resumed_at) / 1000.0;
        println!("T14 resumed: position {actual:.3} s, target {target:.3} s");
        assert!((actual - target).abs() <= 0.1);
        assert_eq!(
            d.statuses("clip").last().map(String::as_str),
            Some("playing")
        );
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn a_loop_wraps_to_its_start_and_a_single_play_holds_its_last_frame() {
        let clip = make_clip("loop");
        let mut d = direct();
        d.put("clip", clip_graph(&clip.path)).await;
        d.until("clip", "playing").await;

        // Playing over the end with `loop`: the end of the media seeks back to the start.
        let started_at = hub_now();
        let mut looped = playing_from(9.5, started_at);
        looped["loop"] = json!(true);
        d.key("clip", "transport", 1, Some(looped)).await;
        d.pump_until(started_at + 1100.0).await;
        let actual = d.media_position("clip");
        let target = (9.5 + (hub_now() - started_at) / 1000.0) % 10.0;
        println!("T14 loop over the end: position {actual:.3} s, target {target:.3} s");
        assert!(actual < 1.0, "it wrapped: {actual}");
        assert!((actual - target).abs() <= 0.1, "{actual} vs {target}");
        assert!(d.events("eos").is_empty(), "a wrap is not an end of stream");

        // A looped position past the end lands on the wrapped position (23 s of a 10 s clip is 3 s).
        let started_at = hub_now();
        let mut past = playing_from(23.0, started_at);
        past["loop"] = json!(true);
        d.key("clip", "transport", 2, Some(past)).await;
        d.pump_until(started_at + 500.0).await;
        let actual = d.media_position("clip");
        println!("T14 loop past the end: position {actual:.3} s");
        assert!((actual - 3.5).abs() <= 0.1, "{actual}");

        // Without `loop`, the end holds the last frame: paused, with the end of stream in the status.
        let started_at = hub_now();
        d.key("clip", "transport", 3, Some(playing_from(9.6, started_at)))
            .await;
        d.pump_until(started_at + 1200.0).await;
        d.until("clip", "paused").await;
        let sink = d.element("clip", "out");
        let (pts, frame) = shown(&sink);
        d.pump(Duration::from_millis(600)).await;
        let (pts_later, frame_later) = shown(&sink);
        let status = d.positions("clip").last().unwrap().clone();
        println!("T14 single play at the end: {status}, last frame pts {pts:?}");
        assert_eq!(status["state"], "paused");
        assert_eq!(status["eos"], true);
        assert!(status["position"].as_f64().unwrap() > 9.9);
        assert!(
            pts.is_some_and(|pts| pts.nseconds() >= 9_960_000_000),
            "the last frame"
        );
        assert_eq!(pts, pts_later);
        assert!(frame == frame_later);
        assert_eq!(d.events("eos").len(), 1);
        d.rec.shutdown();
    }

    #[tokio::test]
    async fn a_transport_before_its_graph_starts_it_at_the_target_and_a_deletion_changes_nothing() {
        let clip = make_clip("replay");
        let mut d = direct();
        // The replay brings the transport before the graph: the build prerolls, seeks, then plays.
        let started_at = hub_now();
        d.key("clip", "transport", 1, Some(playing_from(6.0, started_at)))
            .await;
        d.put("clip", clip_graph(&clip.path)).await;
        d.until("clip", "playing").await;
        d.pump_until(started_at + 700.0).await;
        let actual = d.media_position("clip");
        let target = 6.0 + (hub_now() - started_at) / 1000.0;
        println!("T14 transport before the graph: position {actual:.3} s, target {target:.3} s");
        assert!((actual - target).abs() <= 0.1, "{actual} vs {target}");
        // Position updates repeat `playing`; the PAUSED of the preroll is never reported.
        let states = d.statuses("clip");
        assert!(
            !states.is_empty() && states.iter().all(|state| state == "playing"),
            "the preroll is not reported: {states:?}"
        );

        // Paused, then the key deleted: the graph stays as it is.
        let mut paused = playing_from(2.0, hub_now());
        paused["paused"] = json!(true);
        d.key("clip", "transport", 2, Some(paused)).await;
        d.until("clip", "paused").await;
        d.pump(Duration::from_millis(300)).await;
        let before = d.media_position("clip");
        let writes = d.seen.len();
        d.key("clip", "transport", 3, None).await;
        d.pump(Duration::from_millis(1200)).await;
        assert_eq!(d.pipeline("clip").current_state(), gst::State::Paused);
        assert_eq!(d.media_position("clip"), before, "no seek");
        assert_eq!(d.seen.len(), writes, "nothing written");
        d.rec.shutdown();
    }
}
