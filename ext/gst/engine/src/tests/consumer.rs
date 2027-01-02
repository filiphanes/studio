use super::*;
use crate::channel::{Channel, ChannelSpec};

fn channel() -> Channel {
    let spec: ChannelSpec = serde_json::from_value(serde_json::json!({
        "id": "main",
        "width": 320,
        "height": 180,
        "fps": "25/1",
        "background": "#000000",
        "layers": [{ "layer": 1, "a": { "source": "color=#ff0000" } }]
    }))
    .unwrap();
    Channel::new(&spec).unwrap()
}

fn spec(value: serde_json::Value) -> ConsumerSpec {
    serde_json::from_value(value).unwrap()
}

#[test]
fn a_pipeline_consumer_links_the_channels_entry_elements() {
    gst::init().unwrap();
    let channel = channel();
    // The link is what this test checks; starting the GL channel is best-effort on a headless test run.
    let _ = channel.start();
    let consumer = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=test",
        "channel": "main",
        "kind": {
            "type": "pipeline",
            "pipeline": "videoconvert name=in_v ! fakesink sync=false videoconvert name=in_a ! fakesink sync=false"
        }
    })))
    .unwrap();
    consumer.start().unwrap();
    assert!(
        consumer.elements()["in_v"]
            .static_pad("sink")
            .unwrap()
            .is_linked(),
        "in_v receives the channel video"
    );
    consumer.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();
}

/// The pictures come early (the channel does not hold them), and this sink shows them 200 ms late, as one beside an
/// audio device does.
#[test]
fn a_sink_that_waits_for_the_clock_gets_every_picture() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    gst::init().unwrap();
    let producer = crate::producer::Producer::spawn(
        &serde_json::from_value(serde_json::json!({
            "id": "in=waiting",
            "pipeline": "videotestsrc is-live=true ! video/x-raw,width=320,height=180,framerate=50/1 ! queue",
            "has_video": true,
            "has_audio": false
        }))
        .unwrap(),
    )
    .unwrap();
    producer.start().unwrap();
    let consumer = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=waiting",
        "channel": "main",
        "source": "prod=in=waiting",
        "kind": {
            "type": "pipeline",
            "pipeline": "videoconvert name=in_v ! fakesink name=shown processing-deadline=200000000 sync=true audioconvert name=in_a ! fakesink sync=true"
        }
    })))
    .unwrap();
    let shown = Arc::new(AtomicUsize::new(0));
    let count = shown.clone();
    consumer.elements()["shown"]
        .static_pad("sink")
        .unwrap()
        .add_probe(gst::PadProbeType::BUFFER, move |_, _| {
            count.fetch_add(1, Ordering::Relaxed);
            gst::PadProbeReturn::Ok
        });
    consumer.start().unwrap();
    std::thread::sleep(std::time::Duration::from_secs(1));
    let before = shown.load(Ordering::Relaxed);
    std::thread::sleep(std::time::Duration::from_secs(2));
    let frames = shown.load(Ordering::Relaxed) - before;
    consumer.set_state(gst::State::Null).unwrap();
    producer.set_state(gst::State::Null).unwrap();
    assert!(frames > 80, "{frames} of 100 pictures shown");
}

#[test]
fn the_stream_mode_selects_the_branches() {
    gst::init().unwrap();
    let channel = channel();
    let video = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=v",
        "channel": "main",
        "stream": "video",
        "kind": { "type": "pipeline", "pipeline": "videoconvert name=in_v ! fakesink" }
    })))
    .unwrap();
    assert!(video.pipeline().is_some());
    let err = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=bad",
        "channel": "main",
        "stream": "video",
        "kind": { "type": "pipeline", "pipeline": "fakesink" }
    })))
    .err()
    .expect("a video consumer needs in_v");
    assert!(format!("{err:#}").contains("in_v"), "{err:#}");
    video.set_state(gst::State::Null).unwrap();
    channel.set_state(gst::State::Null).unwrap();
}

#[test]
fn an_invalid_pipeline_reports_gstreamers_error() {
    gst::init().unwrap();
    let err = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=bad",
        "channel": "main",
        "kind": { "type": "pipeline", "pipeline": "no-such-element ! fakesink" }
    })))
    .err()
    .expect("an unknown factory fails");
    assert!(format!("{err:#}").contains("cannot parse"), "{err:#}");
}

#[test]
fn a_mount_consumer_builds_nothing_until_the_server_serves_it() {
    gst::init().unwrap();
    let consumer = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=mount",
        "channel": "main",
        "kind": {
            "type": "pipeline",
            "pipeline": "videoconvert name=in_v ! rtph264pay name=pay0",
            "mount": "/main/out"
        }
    })))
    .unwrap();
    assert!(consumer.is_mounted());
    assert_eq!(
        consumer.mount_pipeline(),
        Some(("/main/out", "videoconvert name=in_v ! rtph264pay name=pay0"))
    );
    assert!(consumer.pipeline().is_none());
}

/// An explicit source is the audio source too unless `audio_source` overrides it, and a layer producer's
/// side survives the appended media kind (`ly=main=10=a` → `prod=ly=main=10=a=v` / `=a`). A mounted RTSP
/// consumer resolves its sources the same way.
#[test]
fn explicit_sources_feed_both_media_and_keep_a_layer_side() {
    let explicit = spec(serde_json::json!({
        "id": "out=main=input",
        "channel": "main",
        "source": "prod=in=cam1",
        "kind": { "type": "pipeline", "pipeline": "fakesink name=in_v fakesink name=in_a" }
    }));
    assert_eq!(
        sources(&explicit),
        ("prod=in=cam1=v".to_string(), "prod=in=cam1=a".to_string()),
        "an explicit source is both media"
    );

    let layer = spec(serde_json::json!({
        "id": "out=main=layer",
        "channel": "main",
        "source": "prod=ly=main=10=a",
        "kind": { "type": "pipeline", "pipeline": "fakesink name=in_v fakesink name=in_a" }
    }));
    assert_eq!(
        sources(&layer),
        (
            "prod=ly=main=10=a=v".to_string(),
            "prod=ly=main=10=a=a".to_string()
        ),
        "the layer side is not a media kind"
    );

    let clean = spec(serde_json::json!({
        "id": "out=main=clean",
        "channel": "main",
        "source": "prod=in=cam1",
        "audio_source": "ch=main",
        "kind": { "type": "pipeline", "pipeline": "fakesink name=in_v fakesink name=in_a" }
    }));
    assert_eq!(
        sources(&clean),
        ("prod=in=cam1=v".to_string(), "ch=main=a".to_string()),
        "an audio override reads the channel mix"
    );

    let mix = spec(serde_json::json!({
        "id": "out=main=mix",
        "channel": "main",
        "kind": { "type": "pipeline", "pipeline": "fakesink name=in_v fakesink name=in_a" }
    }));
    assert_eq!(
        sources(&mix),
        ("ch=main=v".to_string(), "ch=main=a".to_string()),
        "no source reads the channel mix"
    );
}

#[test]
fn a_screen_spec_names_its_window() {
    let s = spec(serde_json::json!({
        "id": "out=main=wall",
        "channel": "main",
        "stream": "video",
        "kind": { "type": "screen", "mode": "window", "display": 1, "width": 960, "height": 540, "title": "Program" }
    }));
    s.validate().unwrap();
    let ConsumerKind::Screen { window } = &s.kind else {
        panic!("a screen kind");
    };
    assert_eq!(window.mode, screen::Mode::Window);
    assert_eq!((&window.display, window.width, window.height), (&screen::Display::Index(1), 960, 540));
    assert_eq!(window.title, "Program");
    // A screen without video has nothing to show.
    let audio_only = spec(serde_json::json!({
        "id": "out=main=wall", "channel": "main", "stream": "audio", "kind": { "type": "screen" }
    }));
    assert!(audio_only.validate().is_err());
}

#[test]
fn a_screen_chain_is_glimagesink_and_the_default_audio_device() {
    gst::init().unwrap();
    assert_eq!(
        screen_chain(false),
        "glimagesink name=in_v force-aspect-ratio=true"
    );
    let with_audio = screen_chain(true);
    assert!(
        with_audio.contains("name=in_a") && with_audio.ends_with("autoaudiosink"),
        "{with_audio}"
    );
    // Both chains parse with the installed GStreamer.
    for chain in [screen_chain(false), screen_chain(true)] {
        gst::parse::launch(&chain).unwrap_or_else(|err| panic!("{chain}: {err}"));
    }
}

#[test]
fn a_screen_consumer_without_a_window_server_is_an_error() {
    gst::init().unwrap();
    if screen::available() {
        return; // a Linux test run inside a desktop session
    }
    let err = Consumer::spawn(&spec(serde_json::json!({
        "id": "out=main=wall",
        "channel": "main",
        "stream": "video",
        "kind": { "type": "screen" }
    })))
    .err()
    .expect("the test has no window event loop");
    assert!(format!("{err:#}").contains("window server"), "{err:#}");
}
