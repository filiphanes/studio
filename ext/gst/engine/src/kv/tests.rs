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
    for key in ["gst/producer/a/status", "gst/channel/main/status", "gst/consumer/out/status", "gst/status", "gst/rtsp/x"] {
        assert_eq!(settable(key).map_err(|e| e.0), Err(403), "{key}");
    }
    for key in ["gst/producer", "lyrics/index/x", "gst/producer/a b", "gst/producer/*", "gst//a"] {
        assert_eq!(settable(key).map_err(|e| e.0), Err(400), "{key}");
    }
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
