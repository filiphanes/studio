//! The owners' status records (`ext/<id>/<agent>`, each agent's live status of an extension), watched so the
//! engine knows which owners are idle. An owner whose every agent says `disabled` or `stopped` takes its units to
//! NULL, unless an instance of it leads (its token `lead/<id>/<rank>/<zid>`, fence.rs): the agent of a standby that
//! stops writes `stopped` while the leader runs elsewhere. A `remote` record (an agent at a remote site runs no
//! instance) says nothing about the owner.

use std::collections::{HashMap, HashSet};

use crate::kv::Event;

/// Each owner's status by agent, by owner id. The engine is the only reader and writer (one event queue),
/// so a plain map is enough; no lock or shared handle is needed.
#[derive(Clone, Default)]
pub struct Owners {
    status: HashMap<String, HashMap<String, String>>,
    /// Owners with a live leader token.
    leading: HashSet<String>,
}

impl Owners {
    fn set(&mut self, owner: &str, agent: &str, status: Option<String>) {
        match status {
            Some(status) => {
                self.status.entry(owner.to_owned()).or_default().insert(agent.to_owned(), status);
            }
            None => {
                if let Some(agents) = self.status.get_mut(owner) {
                    agents.remove(agent);
                    if agents.is_empty() {
                        self.status.remove(owner);
                    }
                }
            }
        }
    }

    /// Whether an instance of `owner` leads somewhere in the show.
    pub fn set_leading(&mut self, owner: &str, leading: bool) {
        if leading {
            self.leading.insert(owner.to_owned());
        } else {
            self.leading.remove(owner);
        }
    }

    /// Whether every agent that runs the owner says it is not running, and no instance of it leads. An owner with
    /// no record (or only `remote` ones) is not idle.
    pub fn is_idle(&self, owner: &str) -> bool {
        if self.leading.contains(owner) {
            return false;
        }
        let Some(agents) = self.status.get(owner) else { return false };
        let mut runs = agents.values().filter(|status| status.as_str() != "remote").peekable();
        runs.peek().is_some() && runs.all(|status| is_idle_status(status))
    }
}

/// Whether an owner status means its units go idle.
pub fn is_idle_status(status: &str) -> bool {
    matches!(status, "disabled" | "stopped")
}

/// The owner id and the agent of an `ext/<id>/<agent>` status key. Other keys (`ext/<id>`, `ext/<id>/@http`,
/// deeper keys) name no owner.
pub fn owner_of(key: &str) -> Option<(&str, &str)> {
    let (owner, agent) = key.strip_prefix("ext/")?.split_once('/')?;
    (!owner.is_empty() && !agent.is_empty() && !agent.contains('/') && !agent.starts_with('@')).then_some((owner, agent))
}

/// Applies one `ext/*/*` event to `owners` now (the engine calls this for the record it just received).
pub fn track(owners: &mut Owners, event: Event) {
    let Event::Change(change) = event else {
        return;
    };
    let Some((owner, agent)) = owner_of(&change.key) else {
        return;
    };
    let status = change
        .value
        .as_ref()
        .and_then(|record| record.get("status"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    owners.set(owner, agent, status);
}

#[cfg(test)]
mod tests;
