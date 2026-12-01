//! The owners' status records (`ext.<id>`, the hub's live status of each extension), watched so the
//! engine knows which owners are idle. An owner whose status is `disabled` or `stopped` takes its units
//! to NULL (PLAYOUT §2.3, "Owner idling").

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use tokio::sync::mpsc;

use crate::kv::Event;

/// The last status of each owner, by owner id.
#[derive(Clone, Default)]
pub struct Owners(Arc<RwLock<HashMap<String, String>>>);

impl Owners {
    fn set(&self, owner: &str, status: Option<String>) {
        let mut map = self
            .0
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match status {
            Some(status) => map.insert(owner.to_owned(), status),
            None => map.remove(owner),
        };
    }

    /// Whether the owner's record says it is not running. An owner with no record is not idle.
    pub fn is_idle(&self, owner: &str) -> bool {
        let map = self
            .0
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.get(owner).is_some_and(|status| is_idle_status(status))
    }
}

/// Whether an owner status means its units go idle.
pub fn is_idle_status(status: &str) -> bool {
    matches!(status, "disabled" | "stopped")
}

/// The owner id of an `ext.<id>` status key. Keys such as `ext.<id>.ready` name no owner.
pub fn owner_of(key: &str) -> Option<&str> {
    key.strip_prefix("ext.")
        .filter(|id| !id.is_empty() && !id.contains('.'))
}

/// Applies one `ext.>` event to `owners` now (the engine calls this for the record it just received).
pub fn track(owners: &Owners, event: Event) {
    let Event::Change(change) = event else {
        return;
    };
    let Some(owner) = owner_of(&change.key) else {
        return;
    };
    let status = change
        .value
        .as_ref()
        .and_then(|record| record.get("status"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    owners.set(owner, status);
}

/// Keeps `owners` in step with the status records delivered on `events`.
pub async fn run(mut events: mpsc::UnboundedReceiver<Event>, owners: Owners) {
    while let Some(event) = events.recv().await {
        let Event::Change(change) = event else {
            continue;
        };
        let Some(owner) = owner_of(&change.key) else {
            continue;
        };
        let status = change
            .value
            .as_ref()
            .and_then(|record| record.get("status"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        owners.set(owner, status);
    }
}

#[cfg(test)]
mod tests {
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
        let owners = Owners::default();
        assert!(!owners.is_idle("playout"));
        owners.set("playout", Some("stopped".into()));
        assert!(owners.is_idle("playout"));
        owners.set("playout", Some("running".into()));
        assert!(!owners.is_idle("playout"));
        owners.set("playout", None);
        assert!(!owners.is_idle("playout"));
    }
}
