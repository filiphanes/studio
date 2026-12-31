//! WHEP sessions on the engine (the queryables `gst/@webrtc/offer` / `gst/@webrtc/close`).
//!
//! A WHEP graph (`playout=wr=<target>`) ends in a video `tee` (`t`) and optionally an audio `tee`
//! (`ta`). For each viewer this module adds one `webrtcbin` to that graph's running pipeline, attaches a
//! leaky queue to every named tee, applies the viewer's offer, answers it, and releases everything when
//! the viewer closes the session or ICE fails.
//!
//! The order is the WHEP recipe (`ext/gst/README.md`), and every step of it is a trap:
//!
//! 1. **set-remote-description first**, then take the transceiver of each m-line. A sink pad requested
//!    before the remote description belongs to a transceiver with a NULL mid, and `create-answer`
//!    intersects the offered formats to `inactive` (m-port 0).
//! 2. Flip each transceiver to `sendonly` and set codec preferences **without the encoder's SPS-derived
//!    profile fields**: `payload=<offer pt>`, `packetization-mode=(string)1` (the type matters). The
//!    in-band SPS configures the viewer's decoder.
//! 3. Request `sink_<mline>` and link the queue's src to it. **`set-local-description` wires the pad**:
//!    it is a ghost pad whose target is set from the local description, and webrtcbin blocks it until
//!    then. Waiting for RTP caps before answering therefore never completes — answer first.
//! 4. Bring the queue up and link the tee last. Linking a tee into a NULL queue kills the tee's flow,
//!    and a synced queue whose src is unlinked stops on `NOT_LINKED` and does not resume.
//! 5. `rtph264pay`/`rtpopuspay` do not let webrtcbin rewrite the payload type: the packets must carry a
//!    PT the viewer's offer lists. The first session sets the payloader's `pt` to the offer's value (the
//!    graph is fresh, so no other viewer depends on it); a later offer that asks for a different PT is
//!    refused with 415 instead of breaking the stream.
//! 6. The per-viewer queue counts RTP buffers, not frames: 5 buffers dropped most of the stream when
//!    webrtcbin's send path fell a few milliseconds behind. 200 buffers ≈ 250 ms at 720p50.
//!
//! The engine publishes each running Consumer's pipeline and elements here (`Registry::publish`) and
//! forgets them when the Consumer is torn down, rebuilt, idled or fails. Sessions belong to the build they
//! were attached to: publishing the same build changes nothing, a new build closes them, and the viewers
//! reconnect. A session that ICE fails or disconnects on is closed from the service task, never from the
//! GStreamer signal thread.
//!
//! An answered session holds a liveliness token (`SESSION_TOKENS`), which goes with it however it ends: closed on
//! request, its viewer crashed, its graph rebuilt, the engine gone. Playout follows the tokens, so it knows when a
//! graph has no viewer left.
//!
//! One negotiation is bounded as a whole (`NEGOTIATION_TIMEOUT`): the promises webrtcbin fires for the
//! descriptions cannot hold the graph lock forever, and every failure path releases the elements and tee
//! pads the handshake added.
//!
//! Errors are studio service errors (a Zenoh error reply `{ message, code }`): `invalid` for a malformed request or
//! SDP, or an offer that lists no H264 (or Opus for the audio tee), `not-found` for an unknown graph or tee, `busy`
//! when the graph changes under a handshake, `failed` for a GStreamer failure and `timeout` for a handshake step that
//! times out.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::anyhow;
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_sdp as gst_sdp;
use gstreamer_video as gst_video;
use gstreamer_webrtc as gst_webrtc;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use zenoh::liveliness::LivelinessToken;

/// A service rejection: its code (public/codes.js) and message, the `{ message, code }` of the error reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceFailure {
    pub code: &'static str,
    pub message: String,
}

impl std::fmt::Display for ServiceFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ServiceFailure {}

/// The offer request: `{ graph, video, audio?, sdp }`.
pub const OFFER_SUBJECT: &str = "gst/@webrtc/offer";
/// The close request: `{ session }`.
pub const CLOSE_SUBJECT: &str = "gst/@webrtc/close";
/// Where each session's liveliness token is: `gst/@webrtc/session/<id>`.
const SESSION_TOKENS: &str = "gst/@webrtc/session";

/// ICE gathering before the answer is sent (host candidates only, at most 2 s).
const ICE_GATHERING_TIMEOUT: Duration = Duration::from_secs(2);

/// A whole negotiation (remote description, answer, local description and ICE gathering) must finish
/// within this. A webrtcbin promise that never fires would otherwise hold the graph lock — and every
/// viewer behind it — forever.
const NEGOTIATION_TIMEOUT: Duration = Duration::from_secs(5);

/// How long an answered viewer may take to connect. ICE never fails for one that crashed first and whose offer named no
/// address that can be reached (a browser may hide them).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// RTP buffers a viewer's queue may hold before it drops: about 250 ms at 720p50.
const VIEWER_QUEUE_BUFFERS: u32 = 200;

/// One running Consumer as the engine knows it: its pipeline and its elements by spec name.
struct GraphTees {
    pipeline: gst::Pipeline,
    elements: BTreeMap<String, gst::Element>,
}

/// One viewer: its webrtcbin, its queues and the tee pads it holds.
struct Session {
    graph: String,
    pipeline: gst::Pipeline,
    webrtc: gst::Element,
    queues: Vec<gst::Element>,
    /// The video tee and the request pad this session holds on it.
    video: (gst::Element, gst::Pad),
    /// The audio tee and pad, when the graph has an audio branch and the offer offered audio.
    audio: Option<(gst::Element, gst::Pad)>,
    /// Says on the bus that this session exists, from its answer on. Dropping it withdraws it.
    token: Option<LivelinessToken>,
}

impl Session {
    fn uses(&self, tee: &gst::Element) -> bool {
        self.video.0.as_ptr() == tee.as_ptr()
            || self
                .audio
                .as_ref()
                .is_some_and(|(slot, _)| slot.as_ptr() == tee.as_ptr())
    }
}

#[derive(Default)]
struct State {
    graphs: HashMap<String, GraphTees>,
    sessions: HashMap<String, Session>,
    /// The last session's number. It starts at the wall clock, so an id is never one of an earlier engine run.
    counter: u64,
}

/// The Consumers the engine runs and the WHEP sessions attached to them, shared by the engine task
/// and the service task. GStreamer objects are thread-safe; the mutex only guards the two maps.
pub struct Registry {
    state: Mutex<State>,
    /// One async lock per graph, so two viewers joining at once cannot both align the payload type or
    /// race for the same sink pads. A `std::sync::Mutex` only guards the map; the per-graph lock is held
    /// across the awaits of a handshake.
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// How long one handshake may hold its graph lock.
    negotiation_timeout: Duration,
}

impl Registry {
    pub fn new() -> Self {
        Self::with_negotiation_timeout(NEGOTIATION_TIMEOUT)
    }

    fn with_negotiation_timeout(negotiation_timeout: Duration) -> Self {
        Self {
            state: Mutex::new(State {
                counter: crate::domain::wall_ms() as u64,
                ..State::default()
            }),
            locks: Mutex::new(HashMap::new()),
            negotiation_timeout,
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Records a running graph, or replaces an older build of it. Consumers are always replaced as a
    /// whole, so publishing the pipeline that already runs is a no-op; a new pipeline closes every
    /// session of the old build and replaces the recorded graph.
    pub fn publish(
        &self,
        graph: &str,
        pipeline: &gst::Pipeline,
        elements: &BTreeMap<String, gst::Element>,
    ) {
        let mut state = self.state();
        if state
            .graphs
            .get(graph)
            .is_some_and(|old| old.pipeline.as_ptr() == pipeline.as_ptr())
        {
            return;
        }
        let stale: Vec<String> = state
            .sessions
            .iter()
            .filter(|(_, session)| session.graph == graph)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            if let Some(session) = state.sessions.remove(&id) {
                tracing::info!(graph, session = %id, "closing a WHEP session: its graph was rebuilt");
                teardown(&session);
            }
        }
        state.graphs.insert(
            graph.to_string(),
            GraphTees {
                pipeline: pipeline.clone(),
                elements: elements.clone(),
            },
        );
    }

    /// Forgets a graph that stopped running (torn down, idle or failed), closing its sessions.
    pub fn forget(&self, graph: &str) {
        let mut state = self.state();
        state.graphs.remove(graph);
        let stale: Vec<String> = state
            .sessions
            .iter()
            .filter(|(_, session)| session.graph == graph)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            if let Some(session) = state.sessions.remove(&id) {
                tracing::info!(graph, session = %id, "closing a WHEP session: its graph stopped");
                teardown(&session);
            }
        }
    }

    /// Releases one session. True when it existed.
    pub fn close(&self, id: &str) -> bool {
        let session = self.state().sessions.remove(id);
        match session {
            Some(session) => {
                teardown(&session);
                true
            }
            None => false,
        }
    }

    /// Gives a session its token. Fails when the session has ended meanwhile: the token is withdrawn then.
    fn hold(&self, id: &str, token: LivelinessToken) -> Result<(), ServiceFailure> {
        let mut state = self.state();
        let session = state.sessions.get_mut(id).ok_or_else(viewer_left)?;
        session.token = Some(token);
        Ok(())
    }

    /// Whether a session is still waiting for its viewer to connect.
    fn connecting(&self, id: &str) -> bool {
        let webrtc = self.state().sessions.get(id).map(|session| session.webrtc.clone());
        webrtc.is_some_and(|webrtc| {
            matches!(
                webrtc.property("connection-state"),
                gst_webrtc::WebRTCPeerConnectionState::New | gst_webrtc::WebRTCPeerConnectionState::Connecting
            )
        })
    }

    fn graph(&self, name: &str) -> Option<(gst::Pipeline, BTreeMap<String, gst::Element>)> {
        self.state()
            .graphs
            .get(name)
            .map(|graph| (graph.pipeline.clone(), graph.elements.clone()))
    }

    fn sessions_on(&self, tee: &gst::Element) -> bool {
        self.state()
            .sessions
            .values()
            .any(|session| session.uses(tee))
    }

    async fn graph_lock(&self, graph: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(graph.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    /// The WHEP handshake for one offer: attach a viewer to the named tees of `graph` and answer it.
    async fn negotiate(
        &self,
        request: &OfferRequest,
        expired: &mpsc::UnboundedSender<String>,
    ) -> Result<Negotiated, ServiceFailure> {
        let lock = self.graph_lock(&request.graph).await;
        let _guard = lock.lock().await;

        let Some((pipeline, elements)) = self.graph(&request.graph) else {
            return Err(failure("not-found", format!("no graph {}", request.graph)));
        };
        if pipeline.current_state() == gst::State::Null {
            return Err(failure(
                "busy",
                format!("graph {} is not running", request.graph),
            ));
        }
        let Some(video_tee) = elements.get(&request.video).cloned() else {
            return Err(failure(
                "not-found",
                format!(
                    "graph {} has no tee {:?} (the video tee)",
                    request.graph, request.video
                ),
            ));
        };
        if video_tee
            .factory()
            .is_none_or(|factory| factory.name() != "tee")
        {
            return Err(failure("invalid", format!("{:?} is not a tee", request.video)));
        }

        let sdp = gst_sdp::SDPMessage::parse_buffer(request.sdp.as_bytes())
            .map_err(|err| failure("invalid", format!("not an SDP offer: {err}")))?;
        let video_mline = sdp
            .medias()
            .position(|media| media.media() == Some("video"))
            .ok_or_else(|| failure("invalid", "the offer has no video m-line"))?;
        let video_pt = offer_payload_type(&request.sdp, "H264")
            .ok_or_else(|| failure("invalid", "the offer lists no H264 format; the graph sends H264"))?;
        let audio_mline = request.audio.as_ref().and_then(|_| {
            sdp.medias()
                .position(|media| media.media() == Some("audio"))
        });
        let audio_pt = audio_mline.and_then(|_| offer_payload_type(&request.sdp, "opus"));
        let audio_tee = match (&request.audio, audio_mline, audio_pt) {
            (Some(name), Some(_), Some(_)) => match elements.get(name).cloned() {
                Some(tee) => Some(tee),
                None => {
                    return Err(failure(
                        "not-found",
                        format!("graph {} has no audio tee {name:?}", request.graph),
                    ));
                }
            },
            // An offer with no audio m-line, or one with no Opus, gets video only; webrtcbin rejects
            // that m-line (port 0), which is the valid answer to a codec we cannot send.
            _ => None,
        };

        // The payload type is fixed by the payloader, and webrtcbin does not rewrite it. Align it with
        // the offer while no viewer is attached to the tee; with a viewer on it, the offer has to use
        // what the graph already sends.
        let video_pt = align_payload_type(&video_tee, video_pt, self.sessions_on(&video_tee))?;
        let audio_pt = match (&audio_tee, audio_pt) {
            (Some(tee), Some(pt)) => Some(align_payload_type(tee, pt, self.sessions_on(tee))?),
            _ => None,
        };

        let number = {
            let mut state = self.state();
            state.counter += 1;
            state.counter
        };
        let id = format!("s{number}");

        let webrtc = gst::ElementFactory::make("webrtcbin")
            .name(format!("wb-{number}"))
            .property_from_str("bundle-policy", "max-bundle")
            .build()
            .map_err(|err| failure("failed", format!("cannot make webrtcbin: {err}")))?;

        // A viewer that fails or disconnects is closed from the service task: the signal runs on a
        // GStreamer thread, and tearing down a webrtcbin from inside its own state change is not safe.
        {
            let expired = expired.clone();
            let id = id.clone();
            webrtc.connect("notify::ice-connection-state", false, move |values| {
                let element = values
                    .first()
                    .and_then(|value| value.get::<gst::Element>().ok())?;
                let state: gst_webrtc::WebRTCICEConnectionState =
                    element.property("ice-connection-state");
                if matches!(
                    state,
                    gst_webrtc::WebRTCICEConnectionState::Failed
                        | gst_webrtc::WebRTCICEConnectionState::Closed
                ) {
                    let _ = expired.send(id.clone());
                }
                None
            });
        }
        {
            let expired = expired.clone();
            let id = id.clone();
            webrtc.connect("notify::connection-state", false, move |values| {
                let element = values
                    .first()
                    .and_then(|value| value.get::<gst::Element>().ok())?;
                let state: gst_webrtc::WebRTCPeerConnectionState =
                    element.property("connection-state");
                if matches!(
                    state,
                    gst_webrtc::WebRTCPeerConnectionState::Disconnected
                        | gst_webrtc::WebRTCPeerConnectionState::Failed
                        | gst_webrtc::WebRTCPeerConnectionState::Closed
                ) {
                    let _ = expired.send(id.clone());
                }
                None
            });
        }

        let video_queue = viewer_queue(number, "qv")?;
        let audio_queue = match &audio_tee {
            Some(_) => Some(viewer_queue(number, "qa")?),
            None => None,
        };
        let mut chains = vec![video_queue.clone()];
        if let Some(queue) = &audio_queue {
            chains.push(queue.clone());
        }
        chains.push(webrtc.clone());

        // Everything added to the graph from here on is owned by the guard. `add_many`/`sync_state`
        // fail before the viewer has a session, and a `?` must still take those elements back out.
        let mut pending = PendingViewer::new(self, pipeline.clone(), webrtc.clone(), {
            let mut queues = vec![video_queue.clone()];
            if let Some(queue) = &audio_queue {
                queues.push(queue.clone());
            }
            queues
        });
        pipeline
            .add_many(chains.iter())
            .map_err(|err| failure("failed", format!("cannot add the viewer to the graph: {err}")))?;
        // The transceivers (and the offer's m-lines) exist once the element is at least in READY.
        webrtc
            .sync_state_with_parent()
            .map_err(|err| failure("failed", format!("cannot start webrtcbin: {err}")))?;

        let deadline = tokio::time::Instant::now() + self.negotiation_timeout;
        // Local ICE candidates, collected from before the offer is applied (the answer carries them:
        // non-trickle, host candidates only).
        let candidates_seen = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let seen = candidates_seen.clone();
            webrtc.connect("on-ice-candidate", false, move |values| {
                if let Ok(candidate) = values[2].get::<String>()
                    && !candidate.is_empty()
                {
                    seen.lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(format!("a={candidate}"));
                }
                None
            });
        }

        let answer = match tokio::time::timeout_at(
            deadline,
            attach_viewer(
                &webrtc,
                &video_tee,
                audio_tee.as_ref(),
                &video_queue,
                audio_queue.as_ref(),
                &sdp,
                video_mline,
                video_pt,
                audio_mline,
                audio_pt,
                deadline,
                &mut pending.pads,
            ),
        )
        .await
        {
            Ok(Ok(answer)) => answer,
            Ok(Err(err)) => return Err(err),
            Err(_) => return Err(timed_out("the offer handshake")),
        };

        // The session exists before ICE gathering so a failure during it can close it; the guard closes
        // the session from here on instead of releasing the same elements directly.
        {
            let mut pads = std::mem::take(&mut pending.pads);
            let video = pads.remove(0);
            let audio = pads.pop();
            self.state().sessions.insert(
                id.clone(),
                Session {
                    graph: request.graph.clone(),
                    pipeline: pipeline.clone(),
                    webrtc: webrtc.clone(),
                    queues: pending.queues.clone(),
                    video,
                    audio,
                    token: None,
                },
            );
        }
        pending.recorded(&id);

        let mut candidates = Vec::new();
        let ice_deadline = (tokio::time::Instant::now() + ICE_GATHERING_TIMEOUT).min(deadline);
        while webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")
            != gst_webrtc::WebRTCICEGatheringState::Complete
            && tokio::time::Instant::now() < ice_deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // A whole negotiation that runs into its deadline is not answered with a partial candidate list.
        if tokio::time::Instant::now() >= deadline
            && webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")
                != gst_webrtc::WebRTCICEGatheringState::Complete
        {
            return Err(timed_out("ICE gathering"));
        }
        candidates.append(
            &mut *candidates_seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );

        // A graph rebuilt during the handshake leaves this webrtcbin on a pipeline that is going away.
        if !self.is_current(&request.graph, &pipeline, &video_tee, audio_tee.as_ref()) {
            return Err(failure(
                "busy",
                format!("graph {} changed during the handshake", request.graph),
            ));
        }
        // A viewer that disconnected before the answer needs no reply.
        if !self.state().sessions.contains_key(&id) {
            return Err(viewer_left());
        }

        let text = with_candidates(&answer, &candidates);
        tracing::info!(
            graph = %request.graph,
            session = %id,
            video_pt,
            audio_pt = audio_pt.unwrap_or(0),
            candidates = candidates.len(),
            "WHEP answer ready"
        );
        pending.commit();
        Ok(Negotiated {
            reply: OfferReply {
                session: id,
                sdp: text,
            },
            keyframe: Some(video_tee),
        })
    }

    fn is_current(
        &self,
        graph: &str,
        pipeline: &gst::Pipeline,
        video: &gst::Element,
        audio: Option<&gst::Element>,
    ) -> bool {
        let state = self.state();
        let Some(current) = state.graphs.get(graph) else {
            return false;
        };
        current.pipeline.as_ptr() == pipeline.as_ptr()
            && current
                .elements
                .values()
                .any(|tee| tee.as_ptr() == video.as_ptr())
            && match audio {
                Some(audio) => current
                    .elements
                    .values()
                    .any(|tee| tee.as_ptr() == audio.as_ptr()),
                None => true,
            }
    }
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

/// The elements and tee pads a handshake holds before it becomes a session. Dropping it releases them,
/// so an early `?`, an elapsed negotiation and the success path all share one cleanup.
struct PendingViewer<'a> {
    registry: &'a Registry,
    pipeline: gst::Pipeline,
    webrtc: gst::Element,
    queues: Vec<gst::Element>,
    /// The tee request pads the viewer holds: video first, then audio when the offer asked for it.
    pads: Vec<(gst::Element, gst::Pad)>,
    /// The session id once recorded; dropping then closes the session, which tears the same elements down.
    session: Option<String>,
    committed: bool,
}

impl<'a> PendingViewer<'a> {
    fn new(
        registry: &'a Registry,
        pipeline: gst::Pipeline,
        webrtc: gst::Element,
        queues: Vec<gst::Element>,
    ) -> Self {
        Self {
            registry,
            pipeline,
            webrtc,
            queues,
            pads: Vec::new(),
            session: None,
            committed: false,
        }
    }

    /// The viewer is in the registry from now on; cleanup goes through its session.
    fn recorded(&mut self, id: &str) {
        self.session = Some(id.to_string());
    }

    /// The answer was built and sent: the session stays, so the guard has nothing to clean.
    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingViewer<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if let Some(id) = &self.session {
            // The session may already have been closed by an ICE event; `close` is a no-op then.
            self.registry.close(id);
            return;
        }
        let _ = self.webrtc.set_state(gst::State::Null);
        for queue in &self.queues {
            let _ = queue.set_state(gst::State::Null);
        }
        for (tee, pad) in self.pads.drain(..) {
            tee.release_request_pad(&pad);
        }
        let _ = self.pipeline.remove(&self.webrtc);
        for queue in &self.queues {
            let _ = self.pipeline.remove(queue);
        }
    }
}

/// An SDP text with the gathered candidates in its first media section. `a=candidate` is a media-level
/// attribute: appended at the very end, it would belong to the last m-line only (fine for a
/// single video m-line, wrong for a bundled video + audio answer). Max-bundle shares one ICE transport, so
/// the first m-line's candidates serve every m-line.
fn with_candidates(text: &str, candidates: &[String]) -> String {
    let mut out = String::new();
    let mut inserted = false;
    for line in text.lines() {
        out.push_str(line);
        out.push_str("\r\n");
        if !inserted && line.starts_with("a=ice-pwd:") {
            for candidate in candidates {
                out.push_str(candidate);
                out.push_str("\r\n");
            }
            inserted = true;
        }
    }
    if !inserted {
        for candidate in candidates {
            out.push_str(candidate);
            out.push_str("\r\n");
        }
    }
    out
}

fn failure(code: &'static str, message: impl Into<String>) -> ServiceFailure {
    ServiceFailure {
        code,
        message: message.into(),
    }
}

fn viewer_left() -> ServiceFailure {
    failure("busy", "the viewer disconnected before the answer")
}

fn timed_out(step: &str) -> ServiceFailure {
    failure("timeout", format!("{step} timed out"))
}

/// A leaky per-viewer queue: RTP buffers, not frames, and enough of them for about 250 ms at 720p50.
fn viewer_queue(number: u64, prefix: &str) -> Result<gst::Element, ServiceFailure> {
    gst::ElementFactory::make("queue")
        .name(format!("{prefix}-{number}"))
        .property_from_str("leaky", "downstream")
        .property("max-size-buffers", VIEWER_QUEUE_BUFFERS)
        .property("max-size-bytes", 0u32)
        .property("max-size-time", 0u64)
        .build()
        .map_err(|err| failure("failed", format!("cannot make the viewer queue: {err}")))
}

/// The payload type of the first `encoding-name` format in an SDP text (the offer's `a=rtpmap:` line).
fn offer_payload_type(sdp: &str, encoding: &str) -> Option<u32> {
    sdp.lines().find_map(|line| {
        let rest = line.strip_prefix("a=rtpmap:")?;
        let (pt, name) = rest.split_once(' ')?;
        let name = name.split('/').next().unwrap_or(name);
        name.eq_ignore_ascii_case(encoding)
            .then(|| pt.parse::<u32>().ok())
            .flatten()
    })
}

/// The element feeding a tee (the payloader for the WHEP graphs).
fn upstream_of(tee: &gst::Element) -> Option<gst::Element> {
    let sink = tee.static_pad("sink")?;
    let peer = sink.peer()?;
    peer.parent_element()
}

/// The payload type the graph sends on a tee, and whether it could be set to `wanted`.
///
/// A payloader that is already carrying a stream cannot change its `pt` (it re-pushes caps and breaks
/// the sink-pad/transceiver association), so the first viewer of a fresh graph picks the PT and every
/// later offer must list it. A tee with no `pt` upstream (not a playout WHEP graph) keeps the offer's PT.
fn align_payload_type(
    tee: &gst::Element,
    wanted: u32,
    in_use: bool,
) -> Result<u32, ServiceFailure> {
    let Some(payloader) = upstream_of(tee) else {
        return Ok(wanted);
    };
    if payloader.find_property("pt").is_none() {
        return Ok(wanted);
    }
    let current = payloader.property::<u32>("pt");
    if !in_use && current != wanted {
        payloader.set_property("pt", wanted);
        tracing::info!(
            tee = %tee.name(),
            from = current,
            to = wanted,
            "aligned the payload type with the first offer"
        );
        return Ok(wanted);
    }
    if current != wanted {
        return Err(failure(
            "invalid",
            format!(
                "the graph sends payload type {current}, the offer lists {wanted}; only the first \
                 viewer of a graph can pick the payload type"
            ),
        ));
    }
    Ok(current)
}

/// Applies the offer to a fresh webrtcbin: remote description, one sendonly transceiver and sink pad per
/// m-line, answer, local description, then the queues and tee links. The tee request pads it takes are
/// pushed into `pads` as soon as they exist, so the caller's guard can release them on any failure.
#[allow(clippy::too_many_arguments)]
async fn attach_viewer(
    webrtc: &gst::Element,
    video_tee: &gst::Element,
    audio_tee: Option<&gst::Element>,
    video_queue: &gst::Element,
    audio_queue: Option<&gst::Element>,
    sdp: &gst_sdp::SDPMessage,
    video_mline: usize,
    video_pt: u32,
    audio_mline: Option<usize>,
    audio_pt: Option<u32>,
    deadline: tokio::time::Instant,
    pads: &mut Vec<(gst::Element, gst::Pad)>,
) -> Result<String, ServiceFailure> {
    // webrtcbin holds a blocking probe on the sink pad until the local description is set, so the pad
    // can exist while the queue is still in NULL. Link the queue's src now; the queue stays unstarted.
    let offer =
        gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Offer, sdp.clone());
    set_remote_description(webrtc, &offer, deadline).await?;

    let video_transceiver = transceiver(webrtc, video_mline)?;
    video_transceiver.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
    let video_prefs: gst::Caps = format!(
        "application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={video_pt},\
         packetization-mode=(string)1"
    )
    .parse()
    .map_err(|err| failure("failed", format!("bad video codec preferences: {err}")))?;
    video_transceiver.set_codec_preferences(Some(&video_prefs));

    let video_pad = request_sink(webrtc, video_mline)?;
    link_queue(video_queue, &video_pad)?;

    if let (Some(_), Some(mline), Some(pt)) = (audio_tee, audio_mline, audio_pt) {
        let transceiver = transceiver(webrtc, mline)?;
        transceiver.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
        let prefs: gst::Caps = format!(
            "application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={pt}"
        )
        .parse()
        .map_err(|err| failure("failed", format!("bad audio codec preferences: {err}")))?;
        transceiver.set_codec_preferences(Some(&prefs));
        let pad = request_sink(webrtc, mline)?;
        let queue = audio_queue
            .ok_or_else(|| failure("failed", "no audio queue for the audio tee".to_string()))?;
        link_queue(queue, &pad)?;
    }

    let answer = create_answer(webrtc, deadline).await?;
    set_local_description(webrtc, &answer, deadline).await?;

    // The queues come up now that both their pads are linked; only then may the tees feed them.
    start_queue(video_queue)?;
    let video_tee_pad = link_tee(video_tee, video_queue)?;
    pads.push((video_tee.clone(), video_tee_pad));
    if let (Some(tee), Some(queue)) = (audio_tee, audio_queue) {
        start_queue(queue)?;
        let pad = link_tee(tee, queue)?;
        pads.push((tee.clone(), pad));
    }
    Ok(answer)
}

/// Waits for a webrtcbin promise callback, but never past the negotiation deadline: a promise that never
/// fires (a wedged element) must not keep the graph lock — and the viewers behind it — waiting forever.
async fn promise_result<T>(
    receiver: tokio::sync::oneshot::Receiver<T>,
    deadline: tokio::time::Instant,
    step: &str,
) -> Result<T, ServiceFailure> {
    match tokio::time::timeout_at(deadline, receiver).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(_)) => Err(failure("failed", format!("{step} failed"))),
        Err(_) => Err(failure("timeout", format!("{step} timed out"))),
    }
}

async fn set_remote_description(
    webrtc: &gst::Element,
    description: &gst_webrtc::WebRTCSessionDescription,
    deadline: tokio::time::Instant,
) -> Result<(), ServiceFailure> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |result| {
        let _ = tx.send(result.is_ok());
    });
    webrtc.emit_by_name::<()>("set-remote-description", &[description, &promise]);
    match promise_result(rx, deadline, "set-remote-description").await? {
        true => Ok(()),
        false => Err(failure("failed", "set-remote-description failed")),
    }
}

async fn set_local_description(
    webrtc: &gst::Element,
    answer: &str,
    deadline: tokio::time::Instant,
) -> Result<(), ServiceFailure> {
    let parsed = gst_sdp::SDPMessage::parse_buffer(answer.as_bytes())
        .map_err(|err| failure("failed", format!("the answer does not parse: {err}")))?;
    let local =
        gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Answer, parsed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |result| {
        let _ = tx.send(result.is_ok());
    });
    webrtc.emit_by_name::<()>("set-local-description", &[&local, &promise]);
    match promise_result(rx, deadline, "set-local-description").await? {
        true => Ok(()),
        false => Err(failure("failed", "set-local-description failed")),
    }
}

async fn create_answer(
    webrtc: &gst::Element,
    deadline: tokio::time::Instant,
) -> Result<String, ServiceFailure> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let promise = gst::Promise::with_change_func(move |result| {
        let text = result
            .ok()
            .flatten()
            .and_then(|structure| {
                structure
                    .get::<gst_webrtc::WebRTCSessionDescription>("answer")
                    .ok()
            })
            .and_then(|answer| answer.sdp().as_text().ok());
        let _ = tx.send(text);
    });
    webrtc.emit_by_name::<()>("create-answer", &[&None::<gst::Structure>, &promise]);
    match promise_result(rx, deadline, "create-answer").await? {
        Some(text) => {
            if !text.lines().any(|line| line.starts_with("m=")) {
                return Err(failure("failed", "create-answer returned no m-line"));
            }
            Ok(text)
        }
        None => Err(failure("failed", "create-answer failed")),
    }
}

fn transceiver(
    webrtc: &gst::Element,
    mline: usize,
) -> Result<gst_webrtc::WebRTCRTPTransceiver, ServiceFailure> {
    let index = i32::try_from(mline).map_err(|_| failure("invalid", "m-line index too large"))?;
    let transceiver = webrtc
        .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&index])
        .ok_or_else(|| {
            failure(
                "failed",
                format!("webrtcbin has no transceiver for m-line {mline}"),
            )
        })?;
    if transceiver.mlineindex() != u32::try_from(mline).unwrap_or(u32::MAX) {
        return Err(failure(
            "failed",
            format!(
                "transceiver {mline} belongs to m-line {}",
                transceiver.mlineindex()
            ),
        ));
    }
    Ok(transceiver)
}

fn request_sink(webrtc: &gst::Element, mline: usize) -> Result<gst::Pad, ServiceFailure> {
    let name = format!("sink_{mline}");
    let pad = webrtc
        .request_pad_simple(&name)
        .ok_or_else(|| failure("failed", format!("webrtcbin gave no {name} pad")))?;
    if pad.name().as_str() != name {
        webrtc.release_request_pad(&pad);
        return Err(failure(
            "failed",
            format!("webrtcbin pad {} does not match m-line {mline}", pad.name()),
        ));
    }
    Ok(pad)
}

fn link_queue(queue: &gst::Element, sink: &gst::Pad) -> Result<(), ServiceFailure> {
    let src = queue
        .static_pad("src")
        .ok_or_else(|| failure("failed", "the viewer queue has no src pad"))?;
    src.link(sink)
        .map_err(|err| failure("failed", format!("cannot link the viewer queue: {err}")))?;
    Ok(())
}

fn start_queue(queue: &gst::Element) -> Result<(), ServiceFailure> {
    queue
        .sync_state_with_parent()
        .map_err(|err| failure("failed", format!("cannot start the viewer queue: {err}")))
}

/// Links a new tee branch into a queue and returns the request pad the session holds (it must be released
/// on the tee before the elements go).
fn link_tee(tee: &gst::Element, queue: &gst::Element) -> Result<gst::Pad, ServiceFailure> {
    let sink = queue
        .static_pad("sink")
        .ok_or_else(|| failure("failed", "the viewer queue has no sink pad"))?;
    let src = tee
        .request_pad_simple("src_%u")
        .ok_or_else(|| failure("failed", "the tee gave no request pad"))?;
    if let Err(err) = src.link(&sink) {
        tee.release_request_pad(&src);
        return Err(failure("failed", format!("cannot link the tee: {err}")));
    }
    Ok(src)
}

fn teardown(session: &Session) {
    let _ = session.webrtc.set_state(gst::State::Null);
    for queue in &session.queues {
        let _ = queue.set_state(gst::State::Null);
    }
    session.video.0.release_request_pad(&session.video.1);
    if let Some((tee, pad)) = &session.audio {
        tee.release_request_pad(pad);
    }
    let _ = session.pipeline.remove(&session.webrtc);
    for queue in &session.queues {
        let _ = session.pipeline.remove(queue);
    }
}

/// The queryables `gst/@webrtc/offer` / `gst/@webrtc/close` (the engine's service token is main.rs's ready token).
/// Keep it alive while the endpoints are served.
pub struct WebRtcService {
    offer: zenoh::query::Queryable<zenoh::handlers::FifoChannelHandler<zenoh::query::Query>>,
    close: zenoh::query::Queryable<zenoh::handlers::FifoChannelHandler<zenoh::query::Query>>,
    registry: Arc<Registry>,
    bus: crate::kv::Bus,
}

/// Declares the queryables, so a request after the engine is ready finds them.
pub async fn start(bus: crate::kv::Bus, registry: Arc<Registry>) -> anyhow::Result<WebRtcService> {
    let declare = |key: String| {
        let session = bus.session.clone();
        async move {
            session
                .declare_queryable(&key)
                .await
                .map_err(|err| anyhow!("cannot declare the {key} queryable: {err}"))
        }
    };
    let (offer_key, close_key) = (bus.wire(OFFER_SUBJECT), bus.wire(CLOSE_SUBJECT));
    let offer = declare(offer_key.clone()).await?;
    let close = declare(close_key.clone()).await?;
    tracing::info!(offer = %offer_key, close = %close_key, "WebRTC service ready");
    Ok(WebRtcService { offer, close, registry, bus })
}

/// Declares the token of a negotiated session. A session that cannot have one, or that has ended meanwhile, is not
/// answered: nobody would hear of its end.
async fn announce(bus: &crate::kv::Bus, registry: &Registry, id: &str) -> Result<(), ServiceFailure> {
    let key = bus.wire(&format!("{SESSION_TOKENS}/{id}"));
    match bus.session.liveliness().declare_token(&key).await {
        Ok(token) => registry.hold(id, token),
        Err(err) => {
            registry.close(id);
            Err(failure("failed", format!("cannot declare {key}: {err}")))
        }
    }
}

/// Answers a query with JSON, or with the studio's error reply `{ message, code }`.
async fn answer(query: &zenoh::query::Query, result: Result<Vec<u8>, ServiceFailure>) {
    let sent = match result {
        Ok(body) => query
            .reply(query.key_expr().clone(), body)
            .encoding(zenoh::bytes::Encoding::APPLICATION_JSON)
            .await,
        Err(failure) => query
            .reply_err(serde_json::json!({ "message": failure.message, "code": failure.code }).to_string())
            .encoding(zenoh::bytes::Encoding::APPLICATION_JSON)
            .await,
    };
    if let Err(err) = sent {
        tracing::warn!(%err, key = %query.key_expr(), "cannot reply");
    }
}

fn payload_of(query: &zenoh::query::Query) -> Vec<u8> {
    query.payload().map(|p| p.to_bytes().to_vec()).unwrap_or_default()
}

impl WebRtcService {
    /// Serves both endpoints and the session-expiry events for the life of the engine.
    pub async fn run(self) -> anyhow::Result<()> {
        let WebRtcService { offer, close, registry, bus } = self;
        let (expired_tx, mut expired_rx) = mpsc::unbounded_channel::<String>();
        let offer_registry = registry.clone();
        let offer_expired = expired_tx.clone();
        let offer_task: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
            while let Ok(query) = offer.recv_async().await {
                let registry = offer_registry.clone();
                let expired = offer_expired.clone();
                let bus = bus.clone();
                tokio::spawn(async move {
                    let negotiate = async |parsed: OfferRequest| {
                        let negotiated = registry.negotiate(&parsed, &expired).await?;
                        announce(&bus, &registry, &negotiated.reply.session).await?;
                        Ok::<_, ServiceFailure>(negotiated)
                    };
                    match serde_json::from_slice::<OfferRequest>(&payload_of(&query)) {
                        Ok(parsed) => match negotiate(parsed).await {
                            Ok(negotiated) => {
                                let body = serde_json::to_vec(&negotiated.reply).expect("an OfferReply always serializes");
                                answer(&query, Ok(body)).await;
                                // The answer goes first, then the encoder is asked for a keyframe,
                                // so the viewer has a picture from its first decoded frame.
                                if let Some(tee) = negotiated.keyframe {
                                    force_key_unit(&tee);
                                }
                                tokio::time::sleep(CONNECT_TIMEOUT).await;
                                let id = negotiated.reply.session;
                                if registry.connecting(&id) {
                                    let _ = expired.send(id);
                                }
                            }
                            Err(failure) => {
                                answer(&query, Err(failure)).await;
                            }
                        },
                        Err(err) => {
                            let failure = ServiceFailure { code: "invalid", message: format!("invalid request: {err}") };
                            answer(&query, Err(failure)).await;
                        }
                    }
                });
            }
            anyhow::bail!("the {OFFER_SUBJECT} queryable closed")
        });

        let close_registry = registry.clone();
        let close_task: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
            while let Ok(query) = close.recv_async().await {
                let result = match serde_json::from_slice::<CloseRequest>(&payload_of(&query)) {
                    Ok(CloseRequest { session }) => {
                        let released = close_registry.close(&session);
                        tracing::info!(session = %session, released, "WHEP session closed");
                        Ok(serde_json::json!({ "released": released }).to_string().into_bytes())
                    }
                    Err(err) => Err(ServiceFailure { code: "invalid", message: format!("invalid request: {err}") }),
                };
                answer(&query, result).await;
            }
            anyhow::bail!("the {CLOSE_SUBJECT} queryable closed")
        });

        let mut offer_task = offer_task;
        let mut close_task = close_task;
        let _keepalive = expired_tx;
        loop {
            tokio::select! {
                id = expired_rx.recv() => {
                    let Some(id) = id else { break };
                    if registry.close(&id) {
                        tracing::info!(session = %id, "WHEP session ended: ICE failed, or the viewer left or never connected");
                    }
                }
                joined = &mut offer_task => {
                    anyhow::bail!("the {OFFER_SUBJECT} service stopped: {joined:?}");
                }
                joined = &mut close_task => {
                    anyhow::bail!("the {CLOSE_SUBJECT} service stopped: {joined:?}");
                }
            }
        }
        Ok(())
    }
}

/// Asks the encoder upstream of a tee for a keyframe.
fn force_key_unit(tee: &gst::Element) {
    let event = gst_video::UpstreamForceKeyUnitEvent::builder()
        .all_headers(true)
        .count(1)
        .build();
    // An upstream event is injected on a src pad; gst_element_send_event picks a linked one,
    // and the tee forwards it through its sink pad to the encoder. Sending it straight on the
    // sink pad is the wrong direction and GStreamer drops it with a warning.
    if !tee.send_event(event) {
        tracing::debug!(tee = %tee.name(), "the keyframe request did not travel upstream");
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct OfferRequest {
    graph: String,
    video: String,
    #[serde(default)]
    audio: Option<String>,
    sdp: String,
}

#[derive(Debug, Clone, Serialize)]
struct OfferReply {
    session: String,
    sdp: String,
}

#[derive(Debug, Deserialize)]
struct CloseRequest {
    session: String,
}

struct Negotiated {
    reply: OfferReply,
    keyframe: Option<gst::Element>,
}

#[cfg(test)]
#[path = "tests/webrtc.rs"]
mod tests;
