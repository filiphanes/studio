//! The launch list of one agent (docs/MESH.md "Local launch"): the document `config/agent/<name>`, which says which
//! extensions' backends this machine runs. `config/ext/<id>` still says whether an extension is on in the show; the
//! list only says where:
//!
//!   config/agent/video-a = { "launch": ["gst"] }        this machine runs gst's backend and no other
//!   config/agent/foh     = { "skip": ["gst", "dmx"] }   every enabled backend but these
//!
//! No record (or an empty object): every enabled backend, as a one-machine show expects. An extension left out is
//! `elsewhere` in this agent's status record; its domain is still stored here.
//!
//! `config` sets an extension's configuration on this machine, over its manifest's `config` (field by field), for
//! the backend this agent launches: a gst engine's node name, so engines on two machines are two nodes.
//!
//!   config/agent/video-b = { "launch": ["gst"], "config": { "gst": { "node": "video-b" } } }

use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Launch {
    /// `launch`: only these run here (None: every one).
    only: Option<BTreeSet<String>>,
    /// `skip`: these never run here.
    skip: BTreeSet<String>,
    /// `config`: each extension's configuration on this machine.
    config: BTreeMap<String, Map<String, Value>>,
}

impl Launch {
    /// Reads the record; an error names what is wrong (the agent keeps its last good list).
    pub fn parse(value: &Value) -> Result<Self, String> {
        let Some(obj) = value.as_object() else { return Err("not an object".into()) };
        let ids = |field: &str| -> Result<Option<BTreeSet<String>>, String> {
            match obj.get(field) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|v| v.as_str().filter(|s| crate::manifest::is_valid_id(s)).map(str::to_owned).ok_or_else(|| format!("{field}: {v} is no extension id")))
                    .collect::<Result<BTreeSet<_>, _>>()
                    .map(Some),
                Some(other) => Err(format!("{field}: {other} is not a list of extension ids")),
            }
        };
        let config = match obj.get("config") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(Value::Object(by_id)) => by_id
                .iter()
                .map(|(id, cfg)| match cfg {
                    Value::Object(cfg) if crate::manifest::is_valid_id(id) => Ok((id.clone(), cfg.clone())),
                    _ => Err(format!("config.{id}: not an object for an extension id")),
                })
                .collect::<Result<_, _>>()?,
            Some(other) => return Err(format!("config: {other} is not an object by extension id")),
        };
        Ok(Self { only: ids("launch")?, skip: ids("skip")?.unwrap_or_default(), config })
    }

    /// The configuration a backend of `id` launched here gets: the manifest's, with this machine's fields over it.
    pub fn config(&self, id: &str, manifest: &Value) -> Value {
        let mut merged = manifest.as_object().cloned().unwrap_or_default();
        if let Some(own) = self.config.get(id) {
            merged.extend(own.clone());
        }
        Value::Object(merged)
    }

    /// The extensions whose launch or configuration differs between two lists: their backends start, stop or
    /// restart. `restart` is true for a changed configuration.
    pub fn changes(&self, next: &Self, ids: impl IntoIterator<Item = String>) -> Vec<(String, bool)> {
        ids.into_iter()
            .filter_map(|id| {
                let restart = self.config.get(&id) != next.config.get(&id);
                (restart || self.allows(&id) != next.allows(&id)).then_some((id, restart))
            })
            .collect()
    }

    /// Whether extension `id`'s backend runs on this machine.
    pub fn allows(&self, id: &str) -> bool {
        self.only.as_ref().is_none_or(|only| only.contains(id)) && !self.skip.contains(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn no_list_runs_everything() {
        let all = Launch::default();
        assert!(all.allows("gst") && all.allows("lyrics"));
        assert_eq!(Launch::parse(&json!({})).unwrap(), all);
        assert_eq!(Launch::parse(&json!({ "launch": null })).unwrap(), all);
    }

    #[test]
    fn launch_runs_only_those_and_skip_runs_all_but_those() {
        let only = Launch::parse(&json!({ "launch": ["gst"] })).unwrap();
        assert!(only.allows("gst"));
        assert!(!only.allows("lyrics"));
        let skip = Launch::parse(&json!({ "skip": ["gst"] })).unwrap();
        assert!(!skip.allows("gst"));
        assert!(skip.allows("lyrics"));
        let both = Launch::parse(&json!({ "launch": ["gst", "dmx"], "skip": ["dmx"] })).unwrap();
        assert!(both.allows("gst") && !both.allows("dmx"));
        assert!(!Launch::parse(&json!({ "launch": [] })).unwrap().allows("gst"), "an empty list runs nothing");
    }

    #[test]
    fn this_machines_config_goes_over_the_manifests() {
        let list = Launch::parse(&json!({ "config": { "gst": { "node": "video-b" } } })).unwrap();
        assert_eq!(list.config("gst", &json!({ "node": "main", "rtspPort": 8554 })), json!({ "node": "video-b", "rtspPort": 8554 }));
        assert_eq!(list.config("lyrics", &json!({ "a": 1 })), json!({ "a": 1 }));
        assert_eq!(list.config("gst", &Value::Null), json!({ "node": "video-b" }));
    }

    #[test]
    fn changes_name_what_starts_stops_or_restarts() {
        let before = Launch::parse(&json!({ "skip": ["dmx"], "config": { "gst": { "node": "a" } } })).unwrap();
        let after = Launch::parse(&json!({ "config": { "gst": { "node": "b" } } })).unwrap();
        let ids = ["dmx", "gst", "lyrics"].map(String::from);
        assert_eq!(before.changes(&after, ids), vec![("dmx".to_string(), false), ("gst".to_string(), true)]);
    }

    #[test]
    fn an_invalid_record_is_refused() {
        assert!(Launch::parse(&json!(["gst"])).is_err());
        assert!(Launch::parse(&json!({ "launch": "gst" })).is_err());
        assert!(Launch::parse(&json!({ "skip": [1] })).is_err());
        assert!(Launch::parse(&json!({ "launch": ["no/slash"] })).is_err());
        assert!(Launch::parse(&json!({ "config": { "gst": "video-b" } })).is_err());
        assert!(Launch::parse(&json!({ "config": [] })).is_err());
    }
}
