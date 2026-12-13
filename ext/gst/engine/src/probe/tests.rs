use super::*;

fn statics(gpu: Option<GpuInfo>) -> EngineStatic {
    EngineStatic {
        version: "0.1.0",
        gstreamer: "1.28.9".into(),
        gpu,
        browser: None,
        http_url: None,
        elements: BTreeMap::from([("videotestsrc", true), ("glvideomixer", true)]),
        encoders_video: vec!["x264enc"],
        encoders_audio: vec![],
    }
}

#[test]
fn the_mixer_is_listed() {
    assert!(ELEMENTS.contains(&"glvideomixer"));
}

/// The twelve `stromdsp-*` factories are in the probe list, so `gst/status#elements`
/// reports them.
#[test]
fn the_stromdsp_elements_are_all_probed() {
    for name in [
        "stromdsp-gate",
        "stromdsp-compressor",
        "stromdsp-equalizer",
        "stromdsp-limiter",
        "stromdsp-ducker",
        "stromdsp-deesser",
        "stromdsp-delay",
        "stromdsp-stereo",
        "stromdsp-cleanup",
        "stromdsp-declipper",
        "stromdsp-meter",
        "stromdsp-broadcastprocessor",
    ] {
        assert!(ELEMENTS.contains(&name), "{name} is not probed");
    }
}

#[test]
fn the_element_lists_name_each_factory_once() {
    let mut names: Vec<&str> = ELEMENTS
        .iter()
        .chain(VIDEO_ENCODERS)
        .chain(AUDIO_ENCODERS)
        .copied()
        .collect();
    let total = names.len();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), total);
}

#[test]
fn status_has_the_spec_shape_before_and_after_the_first_clock_sample() {
    let gpu = Some(GpuInfo {
        backend: "gl",
        adapter: "Apple M5 Pro".into(),
        version: "4.1 Metal - 91.7".into(),
        software: false,
    });
    let st = statics(gpu);
    let display = serde_json::json!({ "available": false, "placement": "native", "screens": [] });
    let before = engine_status(&st, None, &display);
    assert!(before["clock"].is_null());
    assert_eq!(before["gpu"]["backend"], "gl");
    assert_eq!(before["gpu"]["adapter"], "Apple M5 Pro");
    assert_eq!(before["gpu"]["version"], "4.1 Metal - 91.7");
    assert_eq!(before["gpu"]["software"], false);
    assert_eq!(before["encoders"]["video"][0], "x264enc");
    assert_eq!(before["elements"]["videotestsrc"], true);
    assert_eq!(before["elements"]["glvideomixer"], true);

    assert_eq!(before["display"]["available"], false);
    let after = engine_status(
        &st,
        Some(ClockSample {
            offset_ms: 895.0,
            rtt_ms: 10.0,
        }),
        &display,
    );
    assert_eq!(after["clock"]["offset"], 895.0);
    assert_eq!(after["clock"]["rtt"], 10.0);
}

#[test]
fn no_adapter_reports_gpu_as_null() {
    let status = engine_status(&statics(None), None, &serde_json::Value::Null);
    assert!(status["gpu"].is_null());
}
