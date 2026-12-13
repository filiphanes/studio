//! Fencing (docs/MESH.md "Controller leadership"): the engine takes a set request only from the current leader of
//! the controller that owns the spec. Each instance of a controller holds the liveliness token
//! `lead/<id>/<rank>/<zid>`; the leader is the lowest rank, then the lowest zid (the agents' own rule). A spec names
//! its controller in `owner`, and the leader's requests carry `lead=<zid>`. After a split, an old leader that still
//! sends is refused by every engine that sees the new one.
//!
//! An owner with no leader tokens (a test, a script) is not fenced.
//!
//! The same tokens tell the engine that an owner runs somewhere (`domain::Input::Leading`), whatever the
//! `ext/<id>/<agent>` records of the show's agents say (owner.rs).

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use zenoh::sample::SampleKind;

/// The leader tokens this engine sees, kept current by a liveliness subscriber.
pub struct Leaders {
    tokens: Arc<Mutex<BTreeSet<String>>>,
    _subscriber: Box<dyn std::any::Any + Send + Sync>,
}

impl Leaders {
    /// Follows `lead/*/*/*` from now on, the tokens that exist already first. `leading` gets each change of
    /// whether an owner has any leader token.
    pub async fn follow(bus: &crate::kv::Bus, leading: tokio::sync::mpsc::UnboundedSender<crate::domain::Input>) -> anyhow::Result<Self> {
        let tokens: Arc<Mutex<BTreeSet<String>>> = Arc::default();
        let seen = tokens.clone();
        let subscriber = bus
            .session
            .liveliness()
            .declare_subscriber("lead/*/*/*")
            .history(true)
            .callback(move |sample| {
                let key = sample.key_expr().as_str().to_string();
                let Some(owner) = owner_of_token(&key) else { return };
                let mut tokens = seen.lock().unwrap();
                let before = elected(tokens.iter(), &owner).is_some();
                if sample.kind() == SampleKind::Put {
                    tokens.insert(key);
                } else {
                    tokens.remove(&key);
                }
                let after = elected(tokens.iter(), &owner).is_some();
                if before != after {
                    let _ = leading.send(crate::domain::Input::Leading { owner, leading: after });
                }
            })
            .await
            .map_err(|err| anyhow::anyhow!("cannot follow the leader tokens: {err}"))?;
        Ok(Self { tokens, _subscriber: Box::new(subscriber) })
    }

    /// The zid of `owner`'s current leader, or None when it has no leader tokens.
    pub fn leader(&self, owner: &str) -> Option<String> {
        elected(self.tokens.lock().unwrap().iter(), owner)
    }
}

/// The owner a `lead/<id>/<rank>/<zid>` token names.
fn owner_of_token(key: &str) -> Option<String> {
    let mut chunks = key.split('/');
    (chunks.next() == Some("lead")).then_some(())?;
    chunks.next().map(str::to_string)
}

/// The zid of `owner`'s leader among `lead/<id>/<rank>/<zid>` token keys.
pub fn elected<'a>(tokens: impl IntoIterator<Item = &'a String>, owner: &str) -> Option<String> {
    tokens
        .into_iter()
        .filter_map(|key| {
            let mut chunks = key.split('/');
            let (Some("lead"), Some(id), Some(rank), Some(zid), None) = (chunks.next(), chunks.next(), chunks.next(), chunks.next(), chunks.next()) else {
                return None;
            };
            (id == owner).then_some(())?;
            Some((rank.parse::<u64>().ok()?, zid))
        })
        .min()
        .map(|(_, zid)| zid.to_string())
}

/// Whether a request carrying `lead` may change a spec of `owner`, whose leader is `leader`: `Ok`, or the refusal.
pub fn check(owner: Option<&str>, leader: Option<&str>, lead: Option<&str>) -> Result<(), crate::kv::Refusal> {
    match (owner, leader) {
        (Some(owner), Some(leader)) if lead != Some(leader) => Err((
            "not-leader",
            format!("not from the leader of {owner} ({leader}): {}", lead.map_or("no lead given".to_string(), |zid| format!("{zid} does not lead"))),
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_leader_is_the_lowest_rank_then_zid() {
        let tokens: Vec<String> = ["lead/playout/100/bb", "lead/playout/100/aa", "lead/playout/50/zz", "lead/rundown/1/cc", "lead/playout/x/yy", "lead/playout/1"]
            .map(String::from)
            .into();
        assert_eq!(elected(&tokens, "playout").as_deref(), Some("zz"));
        assert_eq!(elected(&tokens, "rundown").as_deref(), Some("cc"));
        assert_eq!(elected(&tokens, "test"), None);
    }

    #[test]
    fn only_the_leader_passes_once_there_is_one() {
        assert!(check(Some("playout"), Some("aa"), Some("aa")).is_ok());
        assert_eq!(check(Some("playout"), Some("aa"), Some("bb")).unwrap_err().0, "not-leader");
        assert_eq!(check(Some("playout"), Some("aa"), None).unwrap_err().0, "not-leader");
        // No leader tokens for the owner, or no owner: not fenced.
        assert!(check(Some("test"), None, None).is_ok());
        assert!(check(None, Some("aa"), Some("bb")).is_ok());
    }
}
