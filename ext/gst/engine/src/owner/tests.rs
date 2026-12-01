use super::*;

#[test]
fn only_a_status_key_names_an_owner() {
    assert_eq!(owner_of("ext.gst"), Some("gst"));
    assert_eq!(owner_of("ext.gst.ready"), None);
    assert_eq!(owner_of("ext."), None);
    assert_eq!(owner_of("gst.producer.main"), None);
}

#[test]
fn disabled_and_stopped_owners_are_idle() {
    assert!(is_idle_status("disabled"));
    assert!(is_idle_status("stopped"));
    assert!(!is_idle_status("running"));
    assert!(!is_idle_status("starting"));
}

#[test]
fn an_owner_without_a_record_is_not_idle() {
    let mut owners = Owners::default();
    assert!(!owners.is_idle("playout"));
    owners.set("playout", Some("stopped".into()));
    assert!(owners.is_idle("playout"));
    owners.set("playout", Some("running".into()));
    assert!(!owners.is_idle("playout"));
    owners.set("playout", None);
    assert!(!owners.is_idle("playout"));
}

#[test]
fn a_tracked_status_record_updates_the_owner() {
    let mut owners = Owners::default();
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext.playout".into(),
            revision: 7,
            value: Some(serde_json::json!({ "status": "stopped" })),
        }),
    );
    assert!(owners.is_idle("playout"));
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext.playout.ready".into(),
            revision: 8,
            value: Some(serde_json::json!({ "status": "running" })),
        }),
    );
    assert!(
        owners.is_idle("playout"),
        "a ready key must not overwrite the owner's status"
    );
}
