use super::*;

#[test]
fn a_wildcard_pattern_matches_the_keys_below_its_prefix() {
    assert!(matches_pattern("gst.producer.>", "gst.producer.main"));
    assert!(matches_pattern(
        "gst.producer.>",
        "gst.producer.main.status"
    ));
    assert!(!matches_pattern("gst.producer.>", "gst.producer."));
    assert!(!matches_pattern("gst.producer.>", "gst.status"));
    assert!(matches_pattern("gst.status", "gst.status"));
    assert!(!matches_pattern("gst.status", "gst.statuses"));
}
