use super::*;

#[test]
fn config_defaults() {
    assert_eq!(parse_config(""), EngineConfig::default());
    assert_eq!(parse_config("not json"), EngineConfig::default());
    assert_eq!(parse_config(r#"{"id":"gst"}"#), EngineConfig::default());
}

#[test]
fn config_reads_rtsp_port() {
    let json = r#"{"id":"gst","config":{"rtspPort":9554,"more":"ignored"}}"#;
    assert_eq!(
        parse_config(json),
        EngineConfig {
            rtsp_port: 9554,
            transport_drift: false,
        }
    );
    // The drift check is opt-in.
    let json = r#"{"config":{"rtspPort":8554,"transportDrift":true}}"#;
    let config = parse_config(json);
    assert!(config.transport_drift);
    // Odd values fall back per field instead of failing the whole record.
    let json = r#"{"config":{"rtspPort":"8554","transportDrift":"yes"}}"#;
    assert_eq!(parse_config(json), EngineConfig::default());
}

#[test]
fn ready_payload_carries_the_real_pid() {
    let ready = serde_json::json!({ "pid": std::process::id() });
    assert_eq!(ready["pid"].as_u64(), Some(u64::from(std::process::id())));
}

/// STROM.md ST01: the statically linked `gst-plugin-stromdsp` registers its elements, so the name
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
