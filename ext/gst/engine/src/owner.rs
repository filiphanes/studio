//! The owners' status records (`ext/<id>/<agent>`, each agent's live status of an extension), watched so the
//! engine knows which owners are idle. An owner whose every live agent says `disabled` or `stopped` takes its units
//! to NULL, unless an instance of it leads (its token `lead/<id>/<rank>/<zid>`, fence.rs): the agent of a standby
//! that stops writes `stopped` while the leader runs elsewhere. A `remote` or `elsewhere` record (an agent at a
//! remote site, or one whose launch list leaves the owner out, runs no instance) says nothing about the owner, and neither does the record of an agent that is gone: a record names its
//! agent's session (`zid`), and counts while that agent's token `svc/studio-agent/<zid>` is up (`follow_agents`).

use std::collections::{HashMap, HashSet};

use zenoh::sample::SampleKind;

use crate::kv::Event;

/// One agent's record of an owner: its status and the session of the agent that wrote it.
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub status: String,
    pub zid: Option<String>,
}

/// Each owner's record by agent, by owner id, and the live agents. The engine is the only reader and writer (one
/// event queue), so a plain map is enough; no lock or shared handle is needed.
#[derive(Clone, Default)]
pub struct Owners {
    records: HashMap<String, HashMap<String, Record>>,
    /// Owners with a live leader token.
    leading: HashSet<String>,
    /// The zids of the live agents (`svc/studio-agent/<zid>`).
    agents: HashSet<String>,
}

impl Owners {
    fn set(&mut self, owner: &str, agent: &str, record: Option<Record>) {
        match record {
            Some(record) => {
                self.records.entry(owner.to_owned()).or_default().insert(agent.to_owned(), record);
            }
            None => {
                if let Some(agents) = self.records.get_mut(owner) {
                    agents.remove(agent);
                    if agents.is_empty() {
                        self.records.remove(owner);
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

    /// Whether the agent with session `zid` is up: its records count only while it is.
    pub fn set_agent(&mut self, zid: &str, alive: bool) {
        if alive {
            self.agents.insert(zid.to_owned());
        } else {
            self.agents.remove(zid);
        }
    }

    /// Whether every live agent that runs the owner says it is not running, and no instance of it leads. An owner
    /// with no such record (none, only `remote` ones, or only departed agents') is not idle.
    pub fn is_idle(&self, owner: &str) -> bool {
        if self.leading.contains(owner) {
            return false;
        }
        let Some(agents) = self.records.get(owner) else { return false };
        let mut runs = agents
            .values()
            .filter(|rec| !runs_none(&rec.status) && rec.zid.as_ref().is_some_and(|zid| self.agents.contains(zid)))
            .peekable();
        runs.peek().is_some() && runs.all(|rec| is_idle_status(&rec.status))
    }
}

/// Follows the agents' tokens `svc/studio-agent/<zid>` from now on: each change goes to the engine as
/// `Input::Agent`. The tokens that exist already are sent before this returns, so the records replayed after it never
/// meet an agent the engine has not heard of yet. Dropping the returned handle ends it.
pub async fn follow_agents(
    bus: &crate::kv::Bus,
    tx: tokio::sync::mpsc::UnboundedSender<crate::domain::Input>,
) -> anyhow::Result<Box<dyn std::any::Any + Send + Sync>> {
    const TOKENS: &str = "svc/studio-agent/*";
    let send = |tx: &tokio::sync::mpsc::UnboundedSender<crate::domain::Input>, key: &str, alive: bool| {
        if let Some(zid) = key.strip_prefix("svc/studio-agent/") {
            let _ = tx.send(crate::domain::Input::Agent { zid: zid.to_owned(), alive });
        }
    };
    let changes = tx.clone();
    let subscriber = bus
        .session
        .liveliness()
        .declare_subscriber(TOKENS)
        .callback(move |sample| send(&changes, sample.key_expr().as_str(), sample.kind() == SampleKind::Put))
        .await
        .map_err(|err| anyhow::anyhow!("cannot follow the agents' tokens: {err}"))?;
    let replies = bus
        .session
        .liveliness()
        .get(TOKENS)
        .timeout(std::time::Duration::from_secs(2))
        .await
        .map_err(|err| anyhow::anyhow!("cannot read the agents' tokens: {err}"))?;
    while let Ok(reply) = replies.recv_async().await {
        if let Ok(token) = reply.result() {
            send(&tx, token.key_expr().as_str(), true);
        }
    }
    Ok(Box::new(subscriber))
}

/// Whether a status says the agent runs no instance of the owner, and so nothing about it: `remote` (an agent at a
/// remote site) or `elsewhere` (left out of that agent's launch list, config/agent/<name>).
pub fn runs_none(status: &str) -> bool {
    matches!(status, "remote" | "elsewhere")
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
    let record = change.value.as_ref().and_then(|record| {
        Some(Record {
            status: record.get("status")?.as_str()?.to_owned(),
            zid: record.get("zid").and_then(serde_json::Value::as_str).map(str::to_owned),
        })
    });
    owners.set(owner, agent, record);
}

#[cfg(test)]
#[path = "tests/owner.rs"]
mod tests;
