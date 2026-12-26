//! Every setting of the hub; main.rs fills it from flags and environment variables.
use std::path::PathBuf;
use std::time::Duration;

/// The site that holds what the show depends on (docs/MESH.md "Sites").
pub const VENUE: &str = "venue";

#[derive(Clone, Debug)]
pub struct Config {
    pub version: String,
    /// The app: public/, ext/, sdk/ (a checkout, or the unpacked payload of a release build).
    pub root: PathBuf,
    /// Where the hub writes and where relative extension paths resolve (STUDIO_HOME).
    pub home: PathBuf,
    pub data_dir: PathBuf,
    pub files_dir: PathBuf,
    pub ext_dir: PathBuf,
    /// The user's own extensions, `ext/` in the working folder: beside those of `ext_dir`, and in place of one with the
    /// same id. An update replaces the app and never touches it. None where the two are one folder (a checkout).
    pub own_ext_dir: Option<PathBuf>,
    /// Running from the payload embedded in a release executable.
    pub packaged: bool,

    pub port: u16,
    pub bind: String,
    pub mdns: bool,
    pub mdns_name: String,

    /// Zenoh: the router's listen address and TCP port (extension backends, devices, other hubs).
    pub zenoh_host: String,
    pub zenoh_port: u16,
    /// The router's WebSocket listener (native Zenoh, one batch per message): browsers.
    pub ws_port: u16,
    /// The REST plugin's port (curl GET/PUT/DELETE on keys); 0 = off.
    pub rest_port: u16,
    /// Other routers (hubs) to connect to: Zenoh endpoints such as tcp/10.0.0.5:7447.
    pub connect: Vec<String>,
    /// A JSON5 file of Zenoh settings merged over the generated router config (transport, scouting, timeouts,
    /// access control…); the hub keeps its own listen/connect endpoints and plugins.
    pub zenoh_config: Option<PathBuf>,
    /// Multicast scouting: devices and clients on the LAN find the hub without configuration.
    pub scouting: bool,
    /// The Zenoh session namespace (None: keys as written). Every session in the hub process, and every client
    /// that sets it, prefixes its keys with it on the wire and strips it on receipt: hubs with the same namespace
    /// share one key space (their KV aligns unless --no-replicate), different namespaces never see each other.
    pub namespace: Option<String>,
    /// Align this hub's storage with other hubs' storages in the same namespace (Zenoh storage replication). On by
    /// default; --no-replicate (STUDIO_KV_REPLICATE=0) turns it off.
    pub kv_replicate: bool,
    /// This agent's name (--name, STUDIO_NAME; default: the host name as one key chunk): what it signs in the
    /// catalog records of the extensions it installed, and how its launch list and `config/files` name it.
    pub name: String,
    /// This agent's site (--site, STUDIO_SITE; default `venue`, docs/MESH.md "Sites"). An agent at another site holds
    /// operators only: no clock, no backends, no storage of an extension's or a node's domain.
    pub site: String,
    /// This agent's place in the show's elections: the lowest rank serves `clock/time` (clock.rs) and runs the leader of each
    /// controller (STUDIO_RANK to its backends).
    pub rank: u32,
    /// Extra state domains this hub stores (`<id>/**`, --domain): the keys of a client that is no extension.
    pub domains: Vec<String>,
    /// How long a deletion is remembered, and, with replication, how old saved state may be and still be
    /// restored (--retention <days>): a replica that was away longer starts empty and takes the others' state.
    pub retention: Duration,

    pub files_max_bytes: u64,
    /// How long a changed key may wait to be written to data/state (short: see persist.rs).
    pub save_every: Duration,
    /// How often dev mode polls the extensions folder for hot reload (0: never, even in dev mode).
    pub watch_every: Duration,
    /// How long an agent is gone before the others delete its status records (STUDIO_DEPARTED_MS, default 60 s):
    /// longer than a restart and its reconnect wait, so a crash and a quick return never lose them.
    pub departed_after: Duration,
    /// --dev / STUDIO_DEV=1: turn dev mode (hot reload) on at start; otherwise the saved config/hub/dev decides.
    pub dev: bool,
    pub node_bin: Option<String>,
}


impl Config {
    /// Whether this agent is at a remote site (not `venue`): see `site`.
    pub fn remote(&self) -> bool {
        self.site != VENUE
    }
}
