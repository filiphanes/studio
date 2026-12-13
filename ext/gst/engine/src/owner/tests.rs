use super::*;

/// A record written by the agent with session `zid`.
fn rec(status: &str, zid: &str) -> Option<Record> {
    Some(Record { status: status.into(), zid: Some(zid.into()) })
}

/// Owners with the given agents up.
fn with_agents(zids: &[&str]) -> Owners {
    let mut owners = Owners::default();
    for zid in zids {
        owners.set_agent(zid, true);
    }
    owners
}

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
    let mut owners = with_agents(&["z1"]);
    assert!(!owners.is_idle("playout"));
    owners.set("playout", "foh", rec("stopped", "z1"));
    assert!(owners.is_idle("playout"));
    owners.set("playout", "foh", rec("running", "z1"));
    assert!(!owners.is_idle("playout"));
    owners.set("playout", "foh", None);
    assert!(!owners.is_idle("playout"));
}

#[test]
fn a_tracked_status_record_updates_the_owner() {
    let mut owners = with_agents(&["z1"]);
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext/playout/foh".into(),
            revision: 7,
            value: Some(serde_json::json!({ "status": "stopped", "zid": "z1" })),
        }),
    );
    assert!(owners.is_idle("playout"));
    track(
        &mut owners,
        Event::Change(crate::kv::Change {
            key: "ext/playout/@ready".into(),
            revision: 8,
            value: Some(serde_json::json!({ "status": "running", "zid": "z1" })),
        }),
    );
    assert!(
        owners.is_idle("playout"),
        "a ready key must not overwrite the owner's status"
    );
}

#[test]
fn a_leading_owner_is_not_idle_whatever_its_record_says() {
    let mut owners = with_agents(&["z1"]);
    owners.set("playout", "foh", rec("stopped", "z1"));
    owners.set_leading("playout", true);
    assert!(!owners.is_idle("playout"), "another agent's standby stopped; the leader runs");
    owners.set_leading("playout", false);
    assert!(owners.is_idle("playout"));
}

#[test]
fn an_owner_is_idle_only_when_every_agent_that_runs_it_says_so() {
    let mut owners = with_agents(&["z1", "z2", "z3"]);
    owners.set("playout", "foh", rec("running", "z1"));
    owners.set("playout", "backup", rec("stopped", "z2"));
    assert!(!owners.is_idle("playout"), "the backup stopped; foh still runs it");
    owners.set("playout", "foh", rec("disabled", "z1"));
    assert!(owners.is_idle("playout"));
    owners.set("playout", "remote-desk", rec("remote", "z3"));
    assert!(owners.is_idle("playout"), "a remote agent runs no instance");
    owners.set("playout", "lighting", rec("elsewhere", "z3"));
    assert!(owners.is_idle("playout"), "an agent whose launch list leaves it out runs no instance");
    owners.set("playout", "foh", None);
    owners.set("playout", "backup", None);
    assert!(!owners.is_idle("playout"), "only a remote record: no word on the owner");
}

#[test]
fn a_departed_agents_record_says_nothing() {
    let mut owners = with_agents(&["z1", "z2"]);
    owners.set("playout", "foh", rec("disabled", "z1"));
    owners.set("playout", "laptop", rec("running", "z2"));
    assert!(!owners.is_idle("playout"), "the laptop still runs it");
    owners.set_agent("z2", false);
    assert!(owners.is_idle("playout"), "the laptop left the show: its last `running` keeps nothing on air");
    owners.set_agent("z1", false);
    assert!(!owners.is_idle("playout"), "no live agent's word: not idle");
    owners.set_agent("z1", true);
    owners.set("playout", "old", Some(Record { status: "running".into(), zid: None }));
    assert!(owners.is_idle("playout"), "a record that names no agent counts for nothing");
}
