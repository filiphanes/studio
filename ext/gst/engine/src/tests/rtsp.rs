use super::*;

#[test]
fn a_mount_builds_a_pipeline_with_its_entry_elements_and_payloaders() {
    gst::init().unwrap();
    let pipeline = build(&MountSpec {
        pipeline: "videoconvert name=in_v ! fakesink name=pay0 audioconvert name=in_a ! fakesink name=pay1".into(),
        source: "ch=main".into(),
        audio_source: Some("ch=clean".into()),
        video: true,
        audio: true,
    })
    .unwrap();
    assert!(pipeline.by_name("in_v").is_some());
    assert!(pipeline.by_name("pay0").is_some());
    assert!(pipeline.by_name("v_src").is_some(), "the channel input");
    assert_eq!(
        pipeline
            .by_name("a_src")
            .unwrap()
            .property::<String>("producer-name"),
        "ch=clean=a",
        "a range's audio comes from the full channel mix"
    );
    pipeline.set_state(gst::State::Null).unwrap();
}

/// A mount reading a layer producer appends the media kind after the layer's side, and with no audio
/// override the audio reads that same producer (the mounted Consumer fallback).
#[test]
fn a_mount_keeps_a_layer_side_and_falls_back_to_the_explicit_audio_source() {
    gst::init().unwrap();
    for (source, video, audio) in [
        (
            "prod=ly=main=10=a",
            "prod=ly=main=10=a=v",
            "prod=ly=main=10=a=a",
        ),
        (
            "prod=ly=main=10=b",
            "prod=ly=main=10=b=v",
            "prod=ly=main=10=b=a",
        ),
        ("prod=in=cam1", "prod=in=cam1=v", "prod=in=cam1=a"),
    ] {
        let pipeline = build(&MountSpec {
            pipeline: "videoconvert name=in_v ! fakesink name=pay0 audioconvert name=in_a ! fakesink name=pay1".into(),
            source: source.into(),
            audio_source: None,
            video: true,
            audio: true,
        })
        .unwrap();
        assert_eq!(
            pipeline
                .by_name("v_src")
                .unwrap()
                .property::<String>("producer-name"),
            video,
            "{source} video"
        );
        assert_eq!(
            pipeline
                .by_name("a_src")
                .unwrap()
                .property::<String>("producer-name"),
            audio,
            "{source} audio"
        );
        pipeline.set_state(gst::State::Null).unwrap();
    }
}

/// Buffers of each kind (video, audio) a client of `url` gets in `time`, over `protocols`.
fn watch(url: &str, protocols: &str, time: std::time::Duration) -> (usize, usize) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let client = gst::Pipeline::new();
    let src = gst::ElementFactory::make("rtspsrc")
        .property("location", url)
        .property("latency", 100u32)
        .property_from_str("protocols", protocols)
        .build()
        .unwrap();
    client.add(&src).unwrap();
    let counts = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    let (pipeline, counted) = (client.downgrade(), counts.clone());
    src.connect_pad_added(move |_, pad| {
        let Some(pipeline) = pipeline.upgrade() else {
            return;
        };
        let caps = pad.current_caps().or_else(|| pad.allowed_caps()).unwrap();
        let kind = usize::from(caps.structure(0).unwrap().get::<&str>("media").unwrap() == "audio");
        let sink = gst::ElementFactory::make("fakesink")
            .property("sync", false)
            .property("async", false)
            .build()
            .unwrap();
        pipeline.add(&sink).unwrap();
        sink.sync_state_with_parent().unwrap();
        let target = sink.static_pad("sink").unwrap();
        let counts = counted.clone();
        target.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
            // The last packet of a picture has the marker bit of its RTP header set, so a picture counts once.
            let picture = info
                .buffer()
                .and_then(|b| b.map_readable().ok())
                .is_some_and(|packet| packet.get(1).is_some_and(|byte| byte & 0x80 != 0));
            if kind == 1 || picture {
                counts[kind].fetch_add(1, Ordering::SeqCst);
            }
            gst::PadProbeReturn::Ok
        });
        pad.link(&target).unwrap();
    });
    client.set_state(gst::State::Playing).unwrap();
    std::thread::sleep(time);
    client.set_state(gst::State::Null).unwrap();
    (
        counts[0].load(Ordering::SeqCst),
        counts[1].load(Ordering::SeqCst),
    )
}

/// Every client of a mount gets the picture and the sound at their full rate: the first one, the ones after it
/// (the media is built again once nobody watches), two at once, over TCP and over UDP. The media must run on the
/// engine's clock and base time, because the channel's buffers arrive with the engine's timestamps.
#[test]
fn every_client_of_a_mount_gets_all_of_it() {
    gst::init().unwrap();
    let _ = gstrsinter::plugin_register_static();
    let channel = gst::parse::launch(
        "videotestsrc is-live=true ! video/x-raw,width=160,height=90,framerate=25/1 ! intersink producer-name=ch=rtsp-test=v \
         audiotestsrc is-live=true samplesperbuffer=960 ! audio/x-raw,rate=48000,channels=2 ! intersink producer-name=ch=rtsp-test=a",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    crate::engine_context::configure_pipeline(&channel);
    channel.set_state(gst::State::Playing).unwrap();
    // The engine has been up for a while when somebody connects.
    std::thread::sleep(std::time::Duration::from_secs(3));

    let server = start(0).unwrap();
    let spec = MountSpec {
        pipeline: "videoconvert name=in_v ! jpegenc ! rtpjpegpay name=pay0 pt=26 \
                   audioconvert name=in_a ! audio/x-raw,format=S16BE ! rtpL16pay name=pay1 pt=97"
            .into(),
        source: "ch=rtsp-test".into(),
        audio_source: None,
        video: true,
        audio: true,
    };
    server.mount("/main/cam", &spec, Arc::new(|_| {})).unwrap();
    let url = format!("rtsp://127.0.0.1:{}/main/cam", server.port);
    let time = std::time::Duration::from_secs(3);
    let mut seen = Vec::new();
    for (client, protocols) in [("first", "tcp"), ("second", "tcp"), ("third", "udp")] {
        seen.push((client, watch(&url, protocols, time)));
    }
    let other = {
        let url = url.clone();
        std::thread::spawn(move || watch(&url, "udp", time))
    };
    seen.push(("one of two", watch(&url, "tcp", time)));
    seen.push(("the other", other.join().unwrap()));
    channel.set_state(gst::State::Null).unwrap();
    // 25 pictures a second; half of the three seconds is left for connecting.
    assert!(
        seen.iter()
            .all(|(_, (video, audio))| *video >= 38 && *audio >= 75),
        "(pictures, sound packets) per client: {seen:?}"
    );
}
