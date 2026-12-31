use super::*;

#[test]
fn a_wildcard_pattern_matches_the_keys_below_its_prefix() {
    assert!(matches_pattern("gst/producer/**", "gst/producer/main"));
    assert!(matches_pattern("gst/producer/**", "gst/producer/main/status"));
    assert!(!matches_pattern("gst/producer/**", "gst/producer/"));
    assert!(!matches_pattern("gst/producer/**", "gst/status"));
    assert!(matches_pattern("gst/status", "gst/status"));
    assert!(!matches_pattern("gst/status", "gst/statuses"));
}

#[test]
fn a_set_request_may_change_only_the_specs_and_their_runtime_records() {
    for key in ["gst/producer/a", "gst/producer/a/transport", "gst/channel/main", "gst/channel/main/layer/10", "gst/consumer/out"] {
        assert_eq!(settable(key), Ok(()), "{key}");
    }
    for key in ["gst/producer/a/status", "gst/channel/main/status", "gst/consumer/out/status", "gst/status"] {
        assert_eq!(settable(key).map_err(|e| e.0), Err("read-only"), "{key}");
    }
    for key in ["gst/producer", "lyrics/index/x", "gst/producer/a b", "gst/producer/*", "gst//a"] {
        assert_eq!(settable(key).map_err(|e| e.0), Err("invalid"), "{key}");
    }
    for key in ["gst/producr/a", "gst/rtsp/x", "gst/producer/a/pipelin", "gst/consumer/out/volume", "gst/channel/main/layer", "gst/channel/main/layer/10/x"] {
        assert_eq!(settable(key).map_err(|e| e.0), Err("invalid"), "{key}: not declared");
    }
}

#[test]
fn a_set_request_may_change_what_the_manifest_declares_and_nothing_else() {
    let manifest: serde_json::Value = serde_json::from_str(include_str!("../../../manifest.json")).unwrap();
    for (pattern, schema) in manifest["properties"].as_object().unwrap() {
        let key = local_key("main", &pattern.replacen('*', "main", 1)).replace('*', "x");
        let want = if schema["readOnly"] == serde_json::json!(true) { Err("read-only") } else { Ok(()) };
        assert_eq!(settable(&key).map_err(|e| e.0), want, "{pattern}");
    }
}

#[test]
fn an_event_names_its_node() {
    let event = |payload: serde_json::Value| -> serde_json::Value {
        serde_json::from_slice(&wire_event("video-a", "event/gst/error", payload.to_string().into_bytes())).unwrap()
    };
    assert_eq!(event(serde_json::json!({ "level": "error", "address": "gst/consumer/out" }))["address"], "gst/video-a/consumer/out");
    assert_eq!(event(serde_json::json!({ "level": "error", "code": "rtsp-port" }))["address"], "gst/video-a");
    // A stream frame (not an event) and a payload that is not an object go as they are.
    let meter = br#"{"m":1}"#.to_vec();
    assert_eq!(wire_event("video-a", "playout/main/@meter", meter.clone()), meter);
    assert_eq!(wire_event("video-a", "event/gst/error", b"42".to_vec()), b"42".to_vec());
}

#[test]
fn node_keys_map_at_the_edge() {
    assert_eq!(wire_key("main", "gst/producer/a"), "gst/main/producer/a");
    assert_eq!(wire_key("main", "gst/**"), "gst/main/**");
    assert_eq!(wire_key("main", "gst/@webrtc/offer"), "gst/main/@webrtc/offer");
    assert_eq!(wire_key("main", "ext/*"), "ext/*");
    assert_eq!(wire_key("main", "playout/main/@meter"), "playout/main/@meter");
    assert_eq!(local_key("main", "gst/main/producer/a/status"), "gst/producer/a/status");
    assert_eq!(local_key("main", "gst/mainx/status"), "gst/mainx/status");
    assert_eq!(local_key("video-a", "gst/main/status"), "gst/main/status");
    assert_eq!(local_key("main", "ext/gst"), "ext/gst");
}

#[test]
fn a_merge_patch_merges_objects_removes_nulls_and_replaces_the_rest() {
    let mut value = serde_json::json!({ "a": 1, "b": { "c": 2, "d": 3 }, "e": [1, 2] });
    merge_patch(&mut value, &serde_json::json!({ "a": null, "b": { "c": 5 }, "e": [3], "f": "new" }));
    assert_eq!(value, serde_json::json!({ "b": { "c": 5, "d": 3 }, "e": [3], "f": "new" }));
    let mut scalar = serde_json::json!(7);
    merge_patch(&mut scalar, &serde_json::json!({ "x": 1 }));
    assert_eq!(scalar, serde_json::json!({ "x": 1 }));
}

#[test]
fn a_set_runs_on_arrival_or_at_its_start_at() {
    assert_eq!(starts_at(None, 1000.0), Ok(None));
    assert_eq!(starts_at(Some("1250.5"), 1000.0), Ok(Some(1250.5)));
    assert_eq!(starts_at(Some("900"), 1000.0), Ok(None), "a time already past runs at once");
    for bad in ["soon", "", "NaN", "inf", "61001"] {
        assert_eq!(starts_at(Some(bad), 1000.0).unwrap_err().0, "invalid", "{bad:?}");
    }
}
