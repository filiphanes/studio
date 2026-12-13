use super::*;

#[test]
fn only_a_status_key_names_an_owner() {
    assert_eq!(owner_of("ext/gst/foh"), Some(("gst", "foh")));
    assert_eq!(owner_of("ext/gst"), None);
    assert_eq!(owner_of("ext/gst/@http"), None);
    assert_eq!(owner_of("ext/gst/foh/ready"), None);
    assert_eq!(owner_of("ext/"), None);
    assert_eq!(owner_of("gst/producer/main"), None);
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
    owners.set("playout", "foh", Some("stopped".into()));
    assert!(owners.is_idle("playout"));
    owners.set("playout", "foh", Some("running".into()));
    assert!(!owners.is_idle("playout"));
    owners.set("playout", "foh", None);
    assert!(!owners.is_idle("playout"));
}

#[test]
fn a_tracked_status_record_updates_the_owner() {
    let mut owners = Owners::default();
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext/playout/foh".into(),
            revision: 7,
            value: Some(serde_json::json!({ "status": "stopped" })),
        }),
    );
    assert!(owners.is_idle("playout"));
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext/playout/@ready".into(),
            revision: 8,
            value: Some(serde_json::json!({ "status": "running" })),
        }),
    );
    assert!(
        owners.is_idle("playout"),
        "a ready key must not overwrite the owner's status"
    );
}

#[test]
fn a_leading_owner_is_not_idle_whatever_its_record_says() {
    let mut owners = Owners::default();
    owners.set("playout", "foh", Some("stopped".into()));
    owners.set_leading("playout", true);
    assert!(!owners.is_idle("playout"), "another agent's standby stopped; the leader runs");
    owners.set_leading("playout", false);
    assert!(owners.is_idle("playout"));
}

#[test]
fn an_owner_is_idle_only_when_every_agent_that_runs_it_says_so() {
    let mut owners = Owners::default();
    owners.set("playout", "foh", Some("running".into()));
    owners.set("playout", "backup", Some("stopped".into()));
    assert!(!owners.is_idle("playout"), "the backup stopped; foh still runs it");
    owners.set("playout", "foh", Some("disabled".into()));
    assert!(owners.is_idle("playout"));
    owners.set("playout", "remote-desk", Some("remote".into()));
    assert!(owners.is_idle("playout"), "a remote agent runs no instance");
    owners.set("playout", "foh", None);
    owners.set("playout", "backup", None);
    assert!(!owners.is_idle("playout"), "only a remote record: no word on the owner");
}
