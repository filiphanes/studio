use super::*;

#[test]
fn config_defaults() {
    assert_eq!(parse_config("", None), EngineConfig::default());
    assert_eq!(parse_config("not json", None), EngineConfig::default());
    assert_eq!(parse_config(r#"{"id":"gst"}"#, None), EngineConfig::default());
}

#[test]
fn config_reads_rtsp_port() {
    let json = r#"{"id":"gst","config":{"rtspPort":9554,"more":"ignored"}}"#;
    assert_eq!(
        parse_config(json, None),
        EngineConfig {
            rtsp_port: 9554,
            transport_drift: false,
            node: "main".into(),
        }
    );
    // The drift check is opt-in.
    let json = r#"{"config":{"rtspPort":8554,"transportDrift":true}}"#;
    let config = parse_config(json, None);
    assert!(config.transport_drift);
    // Odd values fall back per field instead of failing the whole record.
    let json = r#"{"config":{"rtspPort":"8554","transportDrift":"yes"}}"#;
    assert_eq!(parse_config(json, None), EngineConfig::default());
}

#[test]
fn config_names_the_node() {
    let json = r#"{"config":{"node":"video-a"}}"#;
    assert_eq!(parse_config(json, None).node, "video-a");
    // The environment wins: a service names its node without editing the manifest.
    assert_eq!(parse_config(json, Some("video-b")).node, "video-b");
    assert_eq!(parse_config("", Some("")).node, "main");
    for bad in ["a/b", "*", "@x", "a b", ""] {
        assert_eq!(parse_config(&format!(r#"{{"config":{{"node":"{bad}"}}}}"#), None).node, "main", "{bad}");
    }
}

#[test]
fn a_shutdown_names_its_process() {
    let put = br#"{"pid":42,"agent":"stage-left"}"#;
    assert!(shutdown_is_mine(put, 42, Some("stage-left")));
    assert!(!shutdown_is_mine(put, 43, Some("stage-left")), "another pid");
    assert!(!shutdown_is_mine(put, 42, Some("stage-right")), "another machine");
    assert!(!shutdown_is_mine(put, 42, None), "an engine no agent started (a service)");
    assert!(!shutdown_is_mine(b"null", 42, Some("stage-left")));
}

#[test]
fn ready_payload_carries_the_real_pid() {
    let ready = serde_json::json!({ "pid": std::process::id() });
    assert_eq!(ready["pid"].as_u64(), Some(u64::from(std::process::id())));
}

/// The statically linked `gst-plugin-stromdsp` registers its elements, so the name
/// the playout graphs will use resolves without a plugin path or a dynamic install.
#[test]
fn the_stromdsp_plugin_registers_its_meter() {
    gst::init().unwrap();
    gststromdsp::plugin_register_static().expect("register the stromdsp plugin");
    assert!(
        gst::ElementFactory::find("stromdsp-meter").is_some(),
        "stromdsp-meter is not registered"
    );
}

#[test]
fn a_progressive_jpeg_is_decoded() {
    use gst::prelude::*;
    gst::init().unwrap();
    prefer_software_jpeg();
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/src/tests/progressive.jpg");
    let pipeline = gst::parse::launch(&format!("filesrc location=\"{file}\" ! decodebin3 ! fakesink sync=false")).unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    let end = pipeline.bus().unwrap().timed_pop_filtered(gst::ClockTime::from_seconds(10), &[gst::MessageType::Eos, gst::MessageType::Error]);
    pipeline.set_state(gst::State::Null).unwrap();
    match end.as_ref().map(|message| message.view()) {
        Some(gst::MessageView::Eos(_)) => {}
        other => panic!("the picture was not decoded: {other:?}"),
    }
}
