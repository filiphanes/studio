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
