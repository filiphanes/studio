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
fn publishing_the_same_build_is_a_no_op_and_a_new_build_closes_its_sessions() {
    gst::init().unwrap();
    let registry = Registry::new();
    let pipeline = gst::Pipeline::new();
    let tee = gst::ElementFactory::make("tee").name("t").build().unwrap();
    let elements = BTreeMap::from([("t".to_string(), tee.clone())]);
    registry.publish("playout=wr=main", &pipeline, &elements);
    let pad = tee.request_pad_simple("src_%u").expect("a tee request pad");
    registry.state().sessions.insert(
        "viewer".to_string(),
        Session {
            graph: "playout=wr=main".into(),
            pipeline: pipeline.clone(),
            webrtc: tee.clone(),
            queues: Vec::new(),
            video: (tee.clone(), pad),
            audio: None,
            token: None,
        },
    );

    // Consumers are replaced whole: republishing the running build changes nothing, not even the
    // element map the sessions were validated against.
    let mut other = elements.clone();
    other.insert(
        "q".to_string(),
        gst::ElementFactory::make("queue").build().unwrap(),
    );
    registry.publish("playout=wr=main", &pipeline, &other);
    assert!(
        registry.state().sessions.contains_key("viewer"),
        "the same build dropped the viewer"
    );
    assert!(
        !registry
            .graph("playout=wr=main")
            .unwrap()
            .1
            .contains_key("q"),
        "the same build replaced the graph"
    );

    // A new pipeline replaces the graph and closes the old build's session.
    let replacement = gst::Pipeline::new();
    registry.publish("playout=wr=main", &replacement, &elements);
    assert!(
        !registry.state().sessions.contains_key("viewer"),
        "a new build left the old viewer attached"
    );
    assert_eq!(
        registry.graph("playout=wr=main").unwrap().0.as_ptr(),
        replacement.as_ptr()
    );
}

#[test]
fn a_pending_viewer_releases_its_elements_and_tee_pads_when_dropped() {
    gst::init().unwrap();
    let registry = Registry::new();
    let pipeline = gst::Pipeline::new();
    let tee = gst::ElementFactory::make("tee").name("t").build().unwrap();
    let video = gst::ElementFactory::make("queue")
        .name("qv")
        .build()
        .unwrap();
    let audio = gst::ElementFactory::make("queue")
        .name("qa")
        .build()
        .unwrap();
    pipeline
        .add_many([&tee, &video, &audio])
        .expect("the test graph takes the elements");
    let video_pad = tee.request_pad_simple("src_%u").expect("a tee request pad");
    assert_eq!(
        tee.pads().len(),
        2,
        "the tee has its sink pad and one request pad"
    );

    {
        let mut pending = PendingViewer::new(
            &registry,
            pipeline.clone(),
            video.clone(),
            vec![video.clone(), audio.clone()],
        );
        pending.pads.push((tee.clone(), video_pad));
    }

    assert_eq!(tee.pads().len(), 1, "drop released the tee request pad");
    assert!(
        pipeline.by_name("qv").is_none(),
        "drop removed the viewer queue"
    );
    assert!(
        pipeline.by_name("qa").is_none(),
        "drop removed the audio queue"
    );
}

#[test]
fn a_recorded_pending_viewer_closes_its_session_when_dropped() {
    gst::init().unwrap();
    let registry = Registry::new();
    let pipeline = gst::Pipeline::new();
    let tee = gst::ElementFactory::make("tee").name("t").build().unwrap();
    let pad = tee.request_pad_simple("src_%u").expect("a tee request pad");
    registry.state().sessions.insert(
        "viewer".to_string(),
        Session {
            graph: "playout=wr=main".into(),
            pipeline: pipeline.clone(),
            webrtc: tee.clone(),
            queues: Vec::new(),
            video: (tee.clone(), pad),
            audio: None,
            token: None,
        },
    );

    {
        let mut pending = PendingViewer::new(&registry, pipeline.clone(), tee.clone(), Vec::new());
        pending.recorded("viewer");
    }

    assert!(
        !registry.state().sessions.contains_key("viewer"),
        "a failed handshake left its recorded session behind"
    );
}

/// Playout learns from the tokens that a viewer is gone, so one must go with its session.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_has_its_token_for_as_long_as_it_lives() {
    gst::init().unwrap();
    let config = zenoh::Config::from_json5(
        r#"{ mode: "peer", listen: { endpoints: [] }, scouting: { multicast: { enabled: false }, gossip: { enabled: false } } }"#,
    )
    .unwrap();
    let session = zenoh::open(config).await.expect("a session on its own");
    let declare = async || session.liveliness().declare_token("gst/main/@webrtc/session/viewer").await.unwrap();
    let live = async || {
        let replies = session.liveliness().get("gst/main/@webrtc/session/*").await.unwrap();
        let mut count = 0;
        while replies.recv_async().await.is_ok() {
            count += 1;
        }
        count
    };
    let registry = Registry::new();
    let pipeline = gst::Pipeline::new();
    let tee = gst::ElementFactory::make("tee").name("t").build().unwrap();
    let elements = BTreeMap::from([("t".to_string(), tee.clone())]);

    for end in ["close", "rebuild", "forget"] {
        registry.publish("playout=wr=main", &pipeline, &elements);
        let pad = tee.request_pad_simple("src_%u").expect("a tee request pad");
        registry.state().sessions.insert(
            "viewer".to_string(),
            Session {
                graph: "playout=wr=main".into(),
                pipeline: pipeline.clone(),
                webrtc: gst::ElementFactory::make("identity").build().unwrap(),
                queues: Vec::new(),
                video: (tee.clone(), pad),
                audio: None,
                token: None,
            },
        );
        registry.hold("viewer", declare().await).expect("the session is there");
        assert_eq!(live().await, 1, "before {end}");
        match end {
            "close" => assert!(registry.close("viewer")),
            "rebuild" => registry.publish("playout=wr=main", &gst::Pipeline::new(), &elements),
            _ => registry.forget("playout=wr=main"),
        }
        assert_eq!(live().await, 0, "after {end}");
    }

    assert_eq!(registry.hold("viewer", declare().await).unwrap_err().code, "busy");
    assert_eq!(live().await, 0, "a session that has ended keeps no token");
}

/// An id of an earlier run may still be in playout's table, and in the page of a viewer that will close it.
#[test]
fn session_numbers_go_on_from_one_engine_run_to_the_next() {
    let earlier = Registry::new();
    earlier.state().counter += 3;
    std::thread::sleep(Duration::from_millis(10));
    assert!(Registry::new().state().counter > earlier.state().counter);
}

#[tokio::test]
async fn a_promise_that_never_fires_times_out_within_the_negotiation_deadline() {
    // Keep the sender alive: the receiver must wait (and hit the deadline), not observe a cancellation.
    let (_never, receiver) = tokio::sync::oneshot::channel::<bool>();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(20);
    let started = std::time::Instant::now();

    let error = promise_result(receiver, deadline, "set-remote-description")
        .await
        .expect_err("a promise that never fires must time out");

    assert_eq!(error.code, "timeout");
    assert!(error.message.contains("timed out"), "{error}");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "the wait was not bounded: {:?}",
        started.elapsed()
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
    assert!(registry.connecting(&negotiated.reply.session), "the viewer has not even the answer yet");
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
    assert!(!registry.connecting(&negotiated.reply.session), "a viewer that gets RTP is connected");
    assert!(registry.close(&negotiated.reply.session));
    assert_eq!(registry.state().sessions.len(), 0);
    let _ = _peer_pipeline.set_state(gst::State::Null);
    let _ = graph.set_state(gst::State::Null);
}
