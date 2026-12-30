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

#[test]
fn the_aes67_elements_are_listed() {
    for name in ["udpsrc", "rtpjitterbuffer", "rtpL16depay", "rtpL24depay"] {
        assert!(ELEMENTS.contains(&name), "{name} is not probed");
    }
}

#[test]
fn the_screen_capture_elements_are_listed() {
    for name in ["avfvideosrc", "d3d11screencapturesrc", "ximagesrc"] {
        assert!(ELEMENTS.contains(&name), "{name} is not probed");
    }
}

#[test]
fn the_status_names_the_platform() {
    let status = engine_status(&statics(None), None, &serde_json::Value::Null);
    assert_eq!(status["platform"], PLATFORM);
    assert!(matches!(PLATFORM, "darwin" | "win32" | "linux"));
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

/// The start's own path: the GPU is known exactly when the engine has its shared GL context, at the first read.
#[test]
fn the_gpu_is_the_one_of_the_shared_gl_context() {
    gst::init().unwrap();
    let context = crate::engine_context::gl_context();
    let gpu = gpu_info(context);
    assert_eq!(gpu.is_some(), context.is_some());
    // Every Mac has a GL renderer, so here a missing GPU is a fault and not a machine without GL.
    #[cfg(target_os = "macos")]
    assert!(gpu.is_some(), "no GPU on macOS");
    if let Some(gpu) = gpu {
        assert_eq!(gpu.backend, "gl");
        assert!(!gpu.adapter.is_empty());
        assert!(!gpu.version.is_empty());
    }
}

/// For a GL platform it does not have, GStreamer makes no context object at all, as on a machine without GL. The
/// platform comes from the environment and the shared pair is made once per process, so the test runs itself again in a
/// process of its own.
#[test]
fn without_gl_there_is_no_gpu() {
    if std::env::var("GST_GL_PLATFORM").as_deref() == Ok("none") {
        gst::init().unwrap();
        assert!(!crate::engine_context::init(), "a shared context without a GL platform");
        assert_eq!(gpu_info(crate::engine_context::gl_context()), None);
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "probe::tests::without_gl_there_is_no_gpu"])
        .env("GST_GL_PLATFORM", "none")
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&output.stdout);
    let err = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success() && out.contains("1 passed"), "{out}\n{err}");
}
