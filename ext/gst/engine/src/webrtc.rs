//! WHEP sessions on the engine (`gst.webrtc.offer` / `gst.webrtc.close`, PLAYOUT §2.3, T30).
//!
//! A WHEP graph (`playout=wr=<target>`, §2.5) ends in a video `tee` (`t`) and optionally an audio `tee`
//! (`ta`). For each viewer this module adds one `webrtcbin` to that graph's running pipeline, attaches a
//! leaky queue to every named tee, applies the viewer's offer, answers it, and releases everything when
//! the viewer closes the session or ICE fails.
//!
//! The order is the S6 recipe (`ext/gst/README.md`, "S6"), and every step of it is a trap:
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
//!    webrtcbin's send path fell a few milliseconds behind (S6). 200 buffers ≈ 250 ms at 720p50.
//!
//! The engine publishes each running Consumer's pipeline and elements here (`Registry::publish`) and
//! forgets them when the Consumer is torn down, rebuilt, idled or fails. Sessions belong to the build they
//! were attached to: a new build closes them, and the viewers reconnect. A session that ICE fails or
//! disconnects on is closed from the service task, never from the GStreamer signal thread.
//!
//! Errors are the Services Framework's standard errors: 400 for a malformed request or SDP, 404 for an
//! unknown graph or tee, 415 when the offer lists no H264 (or Opus for the audio tee), 409 when the graph
//! changes under a handshake, 500 for a GStreamer failure.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::anyhow;
use async_nats::service::ServiceExt;
use futures_util::StreamExt;
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_sdp as gst_sdp;
use gstreamer_video as gst_video;
use gstreamer_webrtc as gst_webrtc;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

/// A service rejection: the HTTP-like code and the message that go in the standard service error headers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceFailure {
    pub code: u16,
    pub message: String,
}

impl std::fmt::Display for ServiceFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ServiceFailure {}

/// The offer request: `{ graph, video, audio?, sdp }` (§2.3).
pub const OFFER_SUBJECT: &str = "gst.webrtc.offer";
/// The close request: `{ session }` (§2.3).
pub const CLOSE_SUBJECT: &str = "gst.webrtc.close";
/// The NATS service name the engine registers its requests under (the extension id).
pub const SERVICE_NAME: &str = "gst";

/// ICE gathering before the answer is sent (§2.3: host candidates only, at most 2 s).
const ICE_GATHERING_TIMEOUT: Duration = Duration::from_secs(2);

/// RTP buffers a viewer's queue may hold before it drops: about 250 ms at 720p50 (S6).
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
}

impl Session {
    fn uses(&self, tee: &gst::Element) -> bool {
        self.video.0.as_ptr() == tee.as_ptr()
            || self
                .audio
                .as_ref()
                .is_some_and(|(slot, _)| slot.as_ptr() == tee.as_ptr())
    }

    /// Whether the tees this session attached to are still the graph's (`publish` keeps a session through
    /// an unrelated element change: a new layer must not drop a viewer).
    fn tees_present(&self, elements: &BTreeMap<String, gst::Element>) -> bool {
        let present =
            |tee: &gst::Element| elements.values().any(|now| now.as_ptr() == tee.as_ptr());
        present(&self.video.0) && self.audio.as_ref().is_none_or(|(tee, _)| present(tee))
    }
}

#[derive(Default)]
struct State {
    graphs: HashMap<String, GraphTees>,
    sessions: HashMap<String, Session>,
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
}

impl Registry {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            locks: Mutex::new(HashMap::new()),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Records a running graph, or replaces an older build of it. Sessions belong to the build they were
    /// attached to: a new pipeline closes them all, and a rebuilt tee closes the sessions on that tee. An
    /// unrelated element change (a layer added or removed) keeps the viewers: only their own tees matter.
    pub fn publish(
        &self,
        graph: &str,
        pipeline: &gst::Pipeline,
        elements: &BTreeMap<String, gst::Element>,
    ) {
        let mut state = self.state();
        let same_pipeline = state
            .graphs
            .get(graph)
            .is_some_and(|old| old.pipeline.as_ptr() == pipeline.as_ptr());
        if !same_pipeline {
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
        } else {
            let stale: Vec<String> = state
                .sessions
                .iter()
                .filter(|(_, session)| session.graph == graph && !session.tees_present(elements))
                .map(|(id, _)| id.clone())
                .collect();
            for id in stale {
                if let Some(session) = state.sessions.remove(&id) {
                    tracing::info!(graph, session = %id, "closing a WHEP session: its tee was rebuilt");
                    teardown(&session);
                }
            }
        }
        let current = state.graphs.get(graph);
        let changed = current.is_none_or(|old| {
            old.pipeline.as_ptr() != pipeline.as_ptr() || !same_elements(&old.elements, elements)
        });
        if changed {
            state.graphs.insert(
                graph.to_string(),
                GraphTees {
                    pipeline: pipeline.clone(),
                    elements: elements.clone(),
                },
            );
        }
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
            return Err(failure(404, format!("no graph {}", request.graph)));
        };
        if pipeline.current_state() == gst::State::Null {
            return Err(failure(
                409,
                format!("graph {} is not running", request.graph),
            ));
        }
        let Some(video_tee) = elements.get(&request.video).cloned() else {
            return Err(failure(
                404,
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
            return Err(failure(400, format!("{:?} is not a tee", request.video)));
        }

        let sdp = gst_sdp::SDPMessage::parse_buffer(request.sdp.as_bytes())
            .map_err(|err| failure(400, format!("not an SDP offer: {err}")))?;
        let video_mline = sdp
            .medias()
            .position(|media| media.media() == Some("video"))
            .ok_or_else(|| failure(415, "the offer has no video m-line"))?;
        let video_pt = offer_payload_type(&request.sdp, "H264")
            .ok_or_else(|| failure(415, "the offer lists no H264 format; the graph sends H264"))?;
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
                        404,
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
            .map_err(|err| failure(500, format!("cannot make webrtcbin: {err}")))?;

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
        pipeline
            .add_many(chains.iter())
            .map_err(|err| failure(500, format!("cannot add the viewer to the graph: {err}")))?;
        // The transceivers (and the offer's m-lines) exist once the element is at least in READY.
        webrtc
            .sync_state_with_parent()
            .map_err(|err| failure(500, format!("cannot start webrtcbin: {err}")))?;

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

        let result = attach_viewer(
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
        )
        .await;

        let (video_pad, audio_pad, answer) = match result {
            Ok(setup) => setup,
            Err(err) => {
                let _ = webrtc.set_state(gst::State::Null);
                let _ = video_queue.set_state(gst::State::Null);
                if let Some(queue) = &audio_queue {
                    let _ = queue.set_state(gst::State::Null);
                }
                let _ = pipeline.remove(&webrtc);
                let _ = pipeline.remove(&video_queue);
                if let Some(queue) = &audio_queue {
                    let _ = pipeline.remove(queue);
                }
                return Err(err);
            }
        };
        let audio_pad = audio_tee.clone().zip(audio_pad);

        // The session exists before ICE gathering so a failure during it can close it; the handshake
        // still holds the last references to its elements and finishes or bails below.
        self.state().sessions.insert(
            id.clone(),
            Session {
                graph: request.graph.clone(),
                pipeline: pipeline.clone(),
                webrtc: webrtc.clone(),
                queues: {
                    let mut queues = vec![video_queue.clone()];
                    if let Some(queue) = &audio_queue {
                        queues.push(queue.clone());
                    }
                    queues
                },
                video: (video_tee.clone(), video_pad),
                audio: audio_pad,
            },
        );

        let mut candidates = Vec::new();
        let deadline = tokio::time::Instant::now() + ICE_GATHERING_TIMEOUT;
        while webrtc.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")
            != gst_webrtc::WebRTCICEGatheringState::Complete
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        candidates.append(
            &mut *candidates_seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );

        // A graph rebuilt during the handshake leaves this webrtcbin on a pipeline that is going away.
        if !self.is_current(&request.graph, &pipeline, &video_tee, audio_tee.as_ref()) {
            self.close(&id);
            return Err(failure(
                409,
                format!("graph {} changed during the handshake", request.graph),
            ));
        }
        // A viewer that disconnected before the answer needs no reply.
        if !self.state().sessions.contains_key(&id) {
            return Err(failure(
                409,
                "the viewer disconnected before the answer".to_string(),
            ));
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

/// An SDP text with the gathered candidates in its first media section. `a=candidate` is a media-level
/// attribute: appended at the very end, it would belong to the last m-line only (fine for the S6 spike's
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

fn same_elements(
    old: &BTreeMap<String, gst::Element>,
    new: &BTreeMap<String, gst::Element>,
) -> bool {
    old.len() == new.len()
        && old.iter().all(|(name, element)| {
            new.get(name)
                .is_some_and(|now| now.as_ptr() == element.as_ptr())
        })
}

fn failure(code: u16, message: impl Into<String>) -> ServiceFailure {
    ServiceFailure {
        code,
        message: message.into(),
    }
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
        .map_err(|err| failure(500, format!("cannot make the viewer queue: {err}")))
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
/// A payloader that is already carrying a stream cannot change its `pt` (S6: it re-pushes caps and breaks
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
            415,
            format!(
                "the graph sends payload type {current}, the offer lists {wanted}; only the first \
                 viewer of a graph can pick the payload type"
            ),
        ));
    }
    Ok(current)
}

/// Applies the offer to a fresh webrtcbin: remote description, one sendonly transceiver and sink pad per
/// m-line, answer, local description, then the queues and tee links. Returns the video and audio tee
/// request pads (the session holds them).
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
) -> Result<(gst::Pad, Option<gst::Pad>, String), ServiceFailure> {
    // webrtcbin holds a blocking probe on the sink pad until the local description is set, so the pad
    // can exist while the queue is still in NULL. Link the queue's src now; the queue stays unstarted.
    let offer =
        gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Offer, sdp.clone());
    set_remote_description(webrtc, &offer).await?;

    let video_transceiver = transceiver(webrtc, video_mline)?;
    video_transceiver.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
    let video_prefs: gst::Caps = format!(
        "application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload={video_pt},\
         packetization-mode=(string)1"
    )
    .parse()
    .map_err(|err| failure(500, format!("bad video codec preferences: {err}")))?;
    video_transceiver.set_codec_preferences(Some(&video_prefs));

    let video_pad = request_sink(webrtc, video_mline)?;
    link_queue(video_queue, &video_pad)?;

    let _audio_pad = match (audio_tee, audio_mline, audio_pt) {
        (Some(_), Some(mline), Some(pt)) => {
            let transceiver = transceiver(webrtc, mline)?;
            transceiver.set_direction(gst_webrtc::WebRTCRTPTransceiverDirection::Sendonly);
            let prefs: gst::Caps = format!(
                "application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload={pt}"
            )
            .parse()
            .map_err(|err| failure(500, format!("bad audio codec preferences: {err}")))?;
            transceiver.set_codec_preferences(Some(&prefs));
            let pad = request_sink(webrtc, mline)?;
            let queue = audio_queue
                .ok_or_else(|| failure(500, "no audio queue for the audio tee".to_string()))?;
            link_queue(queue, &pad)?;
            Some(pad)
        }
        _ => None,
    };

    let answer = create_answer(webrtc).await?;
    set_local_description(webrtc, &answer).await?;

    // The queues come up now that both their pads are linked; only then may the tees feed them.
    start_queue(video_queue)?;
    let video_tee_pad = link_tee(video_tee, video_queue)?;
    let audio_tee_pad = match (audio_tee, audio_queue) {
        (Some(tee), Some(queue)) => {
            if let Err(err) = start_queue(queue) {
                video_tee.release_request_pad(&video_tee_pad);
                return Err(err);
            }
            match link_tee(tee, queue) {
                Ok(pad) => Some(pad),
                Err(err) => {
                    video_tee.release_request_pad(&video_tee_pad);
                    return Err(err);
                }
            }
        }
        _ => None,
    };
    Ok((video_tee_pad, audio_tee_pad, answer))
}

async fn set_remote_description(
    webrtc: &gst::Element,
    description: &gst_webrtc::WebRTCSessionDescription,
) -> Result<(), ServiceFailure> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |result| {
        let _ = tx.send(result.is_ok());
    });
    webrtc.emit_by_name::<()>("set-remote-description", &[description, &promise]);
    match rx.await {
        Ok(true) => Ok(()),
        _ => Err(failure(500, "set-remote-description failed")),
    }
}

async fn set_local_description(webrtc: &gst::Element, answer: &str) -> Result<(), ServiceFailure> {
    let parsed = gst_sdp::SDPMessage::parse_buffer(answer.as_bytes())
        .map_err(|err| failure(500, format!("the answer does not parse: {err}")))?;
    let local =
        gst_webrtc::WebRTCSessionDescription::new(gst_webrtc::WebRTCSDPType::Answer, parsed);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let promise = gst::Promise::with_change_func(move |result| {
        let _ = tx.send(result.is_ok());
    });
    webrtc.emit_by_name::<()>("set-local-description", &[&local, &promise]);
    match rx.await {
        Ok(true) => Ok(()),
        _ => Err(failure(500, "set-local-description failed")),
    }
}

async fn create_answer(webrtc: &gst::Element) -> Result<String, ServiceFailure> {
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
    match rx.await {
        Ok(Some(text)) => {
            if !text.lines().any(|line| line.starts_with("m=")) {
                return Err(failure(500, "create-answer returned no m-line"));
            }
            Ok(text)
        }
        _ => Err(failure(500, "create-answer failed")),
    }
}

fn transceiver(
    webrtc: &gst::Element,
    mline: usize,
) -> Result<gst_webrtc::WebRTCRTPTransceiver, ServiceFailure> {
    let index = i32::try_from(mline).map_err(|_| failure(400, "m-line index too large"))?;
    let transceiver = webrtc
        .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>("get-transceiver", &[&index])
        .ok_or_else(|| {
            failure(
                500,
                format!("webrtcbin has no transceiver for m-line {mline}"),
            )
        })?;
    if transceiver.mlineindex() != u32::try_from(mline).unwrap_or(u32::MAX) {
        return Err(failure(
            500,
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
        .ok_or_else(|| failure(500, format!("webrtcbin gave no {name} pad")))?;
    if pad.name().as_str() != name {
        webrtc.release_request_pad(&pad);
        return Err(failure(
            500,
            format!("webrtcbin pad {} does not match m-line {mline}", pad.name()),
        ));
    }
    Ok(pad)
}

fn link_queue(queue: &gst::Element, sink: &gst::Pad) -> Result<(), ServiceFailure> {
    let src = queue
        .static_pad("src")
        .ok_or_else(|| failure(500, "the viewer queue has no src pad"))?;
    src.link(sink)
        .map_err(|err| failure(500, format!("cannot link the viewer queue: {err}")))?;
    Ok(())
}

fn start_queue(queue: &gst::Element) -> Result<(), ServiceFailure> {
    queue
        .sync_state_with_parent()
        .map_err(|err| failure(500, format!("cannot start the viewer queue: {err}")))
}

/// Links a new tee branch into a queue and returns the request pad the session holds (it must be released
/// on the tee before the elements go).
fn link_tee(tee: &gst::Element, queue: &gst::Element) -> Result<gst::Pad, ServiceFailure> {
    let sink = queue
        .static_pad("sink")
        .ok_or_else(|| failure(500, "the viewer queue has no sink pad"))?;
    let src = tee
        .request_pad_simple("src_%u")
        .ok_or_else(|| failure(500, "the tee gave no request pad"))?;
    if let Err(err) = src.link(&sink) {
        tee.release_request_pad(&src);
        return Err(failure(500, format!("cannot link the tee: {err}")));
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

/// Requests `gst.webrtc.offer` / `gst.webrtc.close` (§2.3). Keep it alive while the endpoints are served.
pub struct WebRtcService {
    _service: async_nats::service::Service,
    offer: async_nats::service::endpoint::Endpoint,
    close: async_nats::service::endpoint::Endpoint,
    registry: Arc<Registry>,
}

/// Registers the two endpoints and waits for their subscriptions, so a request after `ext.gst.ready` finds
/// them.
pub async fn start(
    client: async_nats::Client,
    registry: Arc<Registry>,
) -> anyhow::Result<WebRtcService> {
    // A per-process queue group: in a leafnode subject space every hub's engine receives a request, and
    // its own hub's playout has to be answered locally. async-nats rejects an empty group, so the engine
    // uses one no other process shares.
    let queue_group = format!("gst-webrtc-{}", std::process::id());
    let service = client
        .service_builder()
        .description("WHEP sessions on the graph tees (PLAYOUT §2.3)")
        .queue_group(queue_group)
        .start(SERVICE_NAME, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(|err| anyhow!("cannot start the {SERVICE_NAME} service: {err}"))?;
    let offer = service
        .endpoint(OFFER_SUBJECT)
        .await
        .map_err(|err| anyhow!("cannot add the {OFFER_SUBJECT} endpoint: {err}"))?;
    let close = service
        .endpoint(CLOSE_SUBJECT)
        .await
        .map_err(|err| anyhow!("cannot add the {CLOSE_SUBJECT} endpoint: {err}"))?;
    client
        .flush()
        .await
        .map_err(|err| anyhow!("cannot flush the WebRTC subscriptions: {err}"))?;
    tracing::info!(
        offer = OFFER_SUBJECT,
        close = CLOSE_SUBJECT,
        "WebRTC service ready"
    );
    Ok(WebRtcService {
        _service: service,
        offer,
        close,
        registry,
    })
}

impl WebRtcService {
    /// Serves both endpoints and the session-expiry events for the life of the engine.
    pub async fn run(self) -> anyhow::Result<()> {
        let WebRtcService {
            _service,
            mut offer,
            mut close,
            registry,
        } = self;
        let (expired_tx, mut expired_rx) = mpsc::unbounded_channel::<String>();
        let offer_registry = registry.clone();
        let offer_expired = expired_tx.clone();
        let offer_task: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
            while let Some(request) = offer.next().await {
                let registry = offer_registry.clone();
                let expired = offer_expired.clone();
                tokio::spawn(async move {
                    let reply =
                        match serde_json::from_slice::<OfferRequest>(&request.message.payload) {
                            Ok(parsed) => match registry.negotiate(&parsed, &expired).await {
                                Ok(negotiated) => {
                                    let body = serde_json::to_vec(&negotiated.reply)
                                        .expect("an OfferReply always serializes");
                                    let response = request.respond(Ok(body.into())).await;
                                    // §2.3: the answer goes first, then the encoder is asked for a keyframe,
                                    // so the viewer has a picture from its first decoded frame.
                                    if let Some(tee) = negotiated.keyframe {
                                        force_key_unit(&tee);
                                    }
                                    response
                                }
                                Err(failure) => {
                                    request
                                        .respond(Err(async_nats::service::error::Error {
                                            status: failure.message,
                                            code: usize::from(failure.code),
                                        }))
                                        .await
                                }
                            },
                            Err(err) => {
                                request
                                    .respond(Err(async_nats::service::error::Error {
                                        status: format!("invalid request: {err}"),
                                        code: 400,
                                    }))
                                    .await
                            }
                        };
                    if let Err(err) = reply {
                        tracing::warn!(%err, "cannot reply to a WebRTC offer");
                    }
                });
            }
            anyhow::bail!("the {OFFER_SUBJECT} endpoint closed")
        });

        let close_registry = registry.clone();
        let close_task: tokio::task::JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
            while let Some(request) = close.next().await {
                let reply = match serde_json::from_slice::<CloseRequest>(&request.message.payload) {
                    Ok(CloseRequest { session }) => {
                        let released = close_registry.close(&session);
                        tracing::info!(session = %session, released, "WHEP session closed");
                        Ok(serde_json::json!({ "released": released })
                            .to_string()
                            .into())
                    }
                    Err(err) => Err(async_nats::service::error::Error {
                        status: format!("invalid request: {err}"),
                        code: 400,
                    }),
                };
                if let Err(err) = request.respond(reply).await {
                    tracing::warn!(%err, "cannot reply to a WebRTC close");
                }
            }
            anyhow::bail!("the {CLOSE_SUBJECT} endpoint closed")
        });

        let mut offer_task = offer_task;
        let mut close_task = close_task;
        let _keepalive = expired_tx;
        loop {
            tokio::select! {
                id = expired_rx.recv() => {
                    let Some(id) = id else { break };
                    if registry.close(&id) {
                        tracing::info!(session = %id, "WHEP session ended: ICE failed or the viewer left");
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

/// Asks the encoder upstream of a tee for a keyframe (§2.3, "forces a keyframe upstream").
fn force_key_unit(tee: &gst::Element) {
    let Some(sink) = tee.static_pad("sink") else {
        return;
    };
    let event = gst_video::UpstreamForceKeyUnitEvent::builder()
        .all_headers(true)
        .count(1)
        .build();
    if !sink.send_event(event) {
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
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn factories() -> bool {
        gst::init().expect("GStreamer initialises");
        [
            "webrtcbin",
            "videotestsrc",
            "videoconvert",
            "x264enc",
            "h264parse",
            "rtph264pay",
            "tee",
            "queue",
            "fakesink",
        ]
        .iter()
        .all(|name| gst::ElementFactory::find(name).is_some())
    }

    fn audio_factories() -> bool {
        [
            "audiotestsrc",
            "audioconvert",
            "audioresample",
            "opusenc",
            "rtpopuspay",
        ]
        .iter()
        .all(|name| gst::ElementFactory::find(name).is_some())
    }

    /// A live H.264 + Opus graph shaped like playout's `wr` graph.
    fn whep_graph(audio: bool) -> (gst::Pipeline, BTreeMap<String, gst::Element>) {
        let pipeline = gst::Pipeline::new();
        let mut elements = BTreeMap::new();
        let src = gst::ElementFactory::make("videotestsrc")
            .property("is-live", true)
            .property_from_str("pattern", "smpte")
            .build()
            .unwrap();
        let conv = gst::ElementFactory::make("videoconvert").build().unwrap();
        let enc = gst::ElementFactory::make("x264enc")
            .property_from_str("tune", "zerolatency")
            .property_from_str("speed-preset", "ultrafast")
            .property("key-int-max", 50u32)
            .property("bitrate", 2000u32)
            .build()
            .unwrap();
        let parse = gst::ElementFactory::make("h264parse").build().unwrap();
        let profile_caps: gst::Caps = "video/x-h264,profile=constrained-baseline".parse().unwrap();
        let profile = gst::ElementFactory::make("capsfilter")
            .property("caps", profile_caps)
            .build()
            .unwrap();
        let pay = gst::ElementFactory::make("rtph264pay")
            .property("config-interval", -1i32)
            .property("pt", 96u32)
            .build()
            .unwrap();
        let tee = gst::ElementFactory::make("tee")
            .name("t")
            .property("allow-not-linked", true)
            .build()
            .unwrap();
        let video_chain = [&src, &conv, &enc, &parse, &profile, &pay, &tee];
        pipeline.add_many(video_chain).unwrap();
        gst::Element::link_many(video_chain).unwrap();
        elements.insert("t".to_string(), tee);

        if audio {
            let asrc = gst::ElementFactory::make("audiotestsrc")
                .property("is-live", true)
                .build()
                .unwrap();
            let aconv = gst::ElementFactory::make("audioconvert").build().unwrap();
            let ares = gst::ElementFactory::make("audioresample").build().unwrap();
            let aenc = gst::ElementFactory::make("opusenc").build().unwrap();
            let apay = gst::ElementFactory::make("rtpopuspay")
                .property("pt", 111u32)
                .build()
                .unwrap();
            let atee = gst::ElementFactory::make("tee")
                .name("ta")
                .property("allow-not-linked", true)
                .build()
                .unwrap();
            let audio_chain = [&asrc, &aconv, &ares, &aenc, &apay, &atee];
            pipeline.add_many(audio_chain).unwrap();
            gst::Element::link_many(audio_chain).unwrap();
            elements.insert("ta".to_string(), atee);
        }
        pipeline
            .set_state(gst::State::Playing)
            .expect("the graph plays");
        (pipeline, elements)
    }

    /// A peer webrtcbin that offers video (H264) and optionally audio (Opus), non-trickle: the offer text
    /// carries its gathered host candidates.
    async fn peer_offer(
        audio: bool,
    ) -> (
        gst::Pipeline,
        gst::Element,
        String,
        Arc<AtomicU64>,
        Arc<AtomicU64>,
    ) {
        let pipeline = gst::Pipeline::new();
        let peer = gst::ElementFactory::make("webrtcbin")
            .property_from_str("bundle-policy", "max-bundle")
            .build()
            .unwrap();
        pipeline.add(&peer).unwrap();

        let video_caps: gst::Caps = "application/x-rtp,media=video,encoding-name=H264,payload=102,\
            clock-rate=90000,packetization-mode=(string)1"
            .parse()
            .unwrap();
        let video = peer
            .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>(
                "add-transceiver",
                &[
                    &gst_webrtc::WebRTCRTPTransceiverDirection::Recvonly,
                    &None::<gst::Caps>,
                ],
            )
            .expect("a video transceiver");
        video.set_codec_preferences(Some(&video_caps));
        if audio {
            let audio_caps: gst::Caps =
                "application/x-rtp,media=audio,encoding-name=OPUS,payload=111,clock-rate=48000"
                    .parse()
                    .unwrap();
            let transceiver = peer
                .emit_by_name::<Option<gst_webrtc::WebRTCRTPTransceiver>>(
                    "add-transceiver",
                    &[
                        &gst_webrtc::WebRTCRTPTransceiverDirection::Recvonly,
                        &None::<gst::Caps>,
                    ],
                )
                .expect("an audio transceiver");
            transceiver.set_codec_preferences(Some(&audio_caps));
        }

        // Count the RTP buffers that arrive, to prove ICE and DTLS carried media — no decoder needed.
        let video_count = Arc::new(AtomicU64::new(0));
        let audio_count = Arc::new(AtomicU64::new(0));
        let vsink = gst::ElementFactory::make("fakesink")
            .property("sync", false)
            .build()
            .unwrap();
        let asink = gst::ElementFactory::make("fakesink")
            .property("sync", false)
            .build()
            .unwrap();
        pipeline.add_many([&vsink, &asink]).unwrap();
        vsink.sync_state_with_parent().unwrap();
        asink.sync_state_with_parent().unwrap();
        for (sink, count, media) in [
            (&vsink, video_count.clone(), "video"),
            (&asink, audio_count.clone(), "audio"),
        ] {
            let pad = sink.static_pad("sink").unwrap();
            pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                count.fetch_add(1, Ordering::Relaxed);
                gst::PadProbeReturn::Ok
            });
            let _ = media;
        }
        {
            let vsink = vsink.clone();
            let asink = asink.clone();
            peer.connect_pad_added(move |_, pad| {
                let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
                let Some(structure) = caps.structure(0) else {
                    return;
                };
                if structure.name() != "application/x-rtp" {
                    return;
                }
                let media = structure.get::<&str>("media").unwrap_or("");
                let sink = if media == "video" {
                    vsink.static_pad("sink")
                } else if media == "audio" {
                    asink.static_pad("sink")
                } else {
                    None
                };
                if let Some(sink) = sink {
                    let _ = pad.link(&sink);
                }
            });
        }

        pipeline.set_state(gst::State::Playing).unwrap();
        let candidates = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let seen = candidates.clone();
            peer.connect("on-ice-candidate", false, move |values| {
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
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
        let promise = gst::Promise::with_change_func(move |result| {
            let text = result
                .ok()
                .flatten()
                .and_then(|structure| {
                    structure
                        .get::<gst_webrtc::WebRTCSessionDescription>("offer")
                        .ok()
                })
                .and_then(|offer| offer.sdp().as_text().ok());
            let _ = tx.send(text);
        });
        peer.emit_by_name::<()>("create-offer", &[&None::<gst::Structure>, &promise]);
        let text = rx.await.unwrap().expect("the peer creates an offer");
        let offer = gst_webrtc::WebRTCSessionDescription::new(
            gst_webrtc::WebRTCSDPType::Offer,
            gst_sdp::SDPMessage::parse_buffer(text.as_bytes()).expect("a parsed offer"),
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let promise = gst::Promise::with_change_func(move |result| {
            let _ = tx.send(result.is_ok());
        });
        peer.emit_by_name::<()>("set-local-description", &[&offer, &promise]);
        assert!(rx.await.unwrap(), "the peer sets its local description");

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while peer.property::<gst_webrtc::WebRTCICEGatheringState>("ice-gathering-state")
            != gst_webrtc::WebRTCICEGatheringState::Complete
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let offer_text = with_candidates(
            &text,
            &candidates
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone(),
        );
        (pipeline, peer, offer_text, video_count, audio_count)
    }

    #[test]
    fn an_offer_payload_type_is_found_by_encoding() {
        let sdp = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96 102\r\na=rtpmap:96 VP8/90000\r\na=rtpmap:102 H264/90000\r\n";
        assert_eq!(offer_payload_type(sdp, "H264"), Some(102));
        assert_eq!(offer_payload_type(sdp, "VP8"), Some(96));
        assert_eq!(offer_payload_type(sdp, "opus"), None);
    }

    #[test]
    fn publish_and_forget_track_the_graphs() {
        gst::init().unwrap();
        let registry = Registry::new();
        let pipeline = gst::Pipeline::new();
        let elements = BTreeMap::new();
        registry.publish("playout=wr=main", &pipeline, &elements);
        assert!(registry.graph("playout=wr=main").is_some());
        registry.forget("playout=wr=main");
        assert!(registry.graph("playout=wr=main").is_none());
    }

    #[test]
    fn a_session_keeps_its_viewer_through_an_unrelated_element_change() {
        gst::init().unwrap();
        let tee = gst::ElementFactory::make("tee").build().unwrap();
        let pad = tee.request_pad_simple("src_%u").unwrap();
        let session = Session {
            graph: "playout=wr=main".into(),
            pipeline: gst::Pipeline::new(),
            webrtc: tee.clone(),
            queues: Vec::new(),
            video: (tee.clone(), pad),
            audio: None,
        };
        let pipeline = gst::Pipeline::new();
        let mut elements = BTreeMap::from([
            ("t".to_string(), tee.clone()),
            (
                "q".to_string(),
                gst::ElementFactory::make("queue").build().unwrap(),
            ),
        ]);
        assert!(
            session.tees_present(&elements),
            "the session's tee is the graph's"
        );
        let registry = Registry::new();
        registry.publish("playout=wr=main", &pipeline, &elements);
        registry
            .state()
            .sessions
            .insert("viewer".to_string(), session);

        // A layer added or removed changes other elements only: the viewer stays attached.
        elements.insert(
            "q".to_string(),
            gst::ElementFactory::make("queue").build().unwrap(),
        );
        registry.publish("playout=wr=main", &pipeline, &elements);
        assert!(
            registry.state().sessions.contains_key("viewer"),
            "an unrelated element change closed the viewer"
        );

        // The tee itself is replaced: that session belongs to the old build.
        elements.insert(
            "t".to_string(),
            gst::ElementFactory::make("tee").build().unwrap(),
        );
        registry.publish("playout=wr=main", &pipeline, &elements);
        assert!(
            !registry.state().sessions.contains_key("viewer"),
            "a rebuilt tee left the viewer on a dead pad"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_offer_gets_an_answer_and_rtp_and_close_releases_it() {
        if !factories() {
            eprintln!("skipped: webrtcbin, x264enc or the RTP/tee elements are not installed");
            return;
        }
        let audio = audio_factories();
        let registry = Arc::new(Registry::new());
        let (graph, elements) = whep_graph(audio);
        registry.publish("playout=wr=main", &graph, &elements);
        let (_peer_pipeline, peer, offer, video_count, audio_count) = peer_offer(audio).await;

        let (expired_tx, _expired_rx) = mpsc::unbounded_channel();
        let request = OfferRequest {
            graph: "playout=wr=main".to_string(),
            video: "t".to_string(),
            audio: audio.then(|| "ta".to_string()),
            sdp: offer,
        };
        let negotiated = registry
            .negotiate(&request, &expired_tx)
            .await
            .expect("the offer is answered");
        assert!(negotiated.reply.session.starts_with('s'));
        assert!(
            negotiated
                .reply
                .sdp
                .lines()
                .any(|line| line.starts_with("m=video") && !line.contains(" 0 "))
        );
        if audio {
            assert!(
                negotiated
                    .reply
                    .sdp
                    .lines()
                    .any(|line| line.starts_with("m=audio")),
                "an audio m-line is answered"
            );
        }

        let answer = gst_webrtc::WebRTCSessionDescription::new(
            gst_webrtc::WebRTCSDPType::Answer,
            gst_sdp::SDPMessage::parse_buffer(negotiated.reply.sdp.as_bytes())
                .expect("a parsed answer"),
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        let promise = gst::Promise::with_change_func(move |result| {
            let _ = tx.send(result.is_ok());
        });
        peer.emit_by_name::<()>("set-remote-description", &[&answer, &promise]);
        assert!(rx.await.unwrap(), "the peer accepts the answer");

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while video_count.load(Ordering::Relaxed) == 0 && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            video_count.load(Ordering::Relaxed) > 0,
            "no video RTP arrived: {:?}",
            peer.property::<gst_webrtc::WebRTCPeerConnectionState>("connection-state")
        );
        if audio {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while audio_count.load(Ordering::Relaxed) == 0 && std::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(
                audio_count.load(Ordering::Relaxed) > 0,
                "no audio RTP arrived"
            );
        }
        assert_eq!(registry.state().sessions.len(), 1);
        assert!(registry.close(&negotiated.reply.session));
        assert_eq!(registry.state().sessions.len(), 0);
        let _ = _peer_pipeline.set_state(gst::State::Null);
        let _ = graph.set_state(gst::State::Null);
    }
}
