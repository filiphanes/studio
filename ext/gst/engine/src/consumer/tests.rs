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
