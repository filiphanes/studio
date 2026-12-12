//! Every setting of the hub; main.rs fills it from flags and environment variables.
use std::path::PathBuf;
use std::time::Duration;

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
    /// Running from the payload embedded in a release executable.
    pub packaged: bool,

    pub port: u16,
    pub bind: String,
    pub mdns: bool,
    pub mdns_name: String,

    /// Zenoh: the router's listen address and TCP port (extension backends, devices, other hubs).
    pub zenoh_host: String,
    pub zenoh_port: u16,
    /// The router's WebSocket listener (native Zenoh, one batch per message): browsers without WebTransport.
    pub ws_port: u16,
    /// The WebTransport (HTTP/3, UDP) port browsers open native Zenoh sessions on (webtransport.rs); 0 = off.
    pub wt_port: u16,
    /// The REST plugin's port (curl GET/PUT/DELETE on keys); 0 = off.
    pub rest_port: u16,
    /// The router's UDP listener (native clients, devices, hub-to-hub links); 0 = off.
    pub udp_port: u16,
    /// Other routers (hubs) to connect to: Zenoh endpoints such as tcp/10.0.0.5:7447.
    pub connect: Vec<String>,
    /// A JSON5 file of Zenoh settings merged over the generated router config (transport, scouting, timeouts,
    /// access control…); the hub keeps its own listen/connect endpoints and plugins.
    pub zenoh_config: Option<PathBuf>,
    /// Multicast scouting: devices and clients on the LAN find the hub without configuration.
    pub scouting: bool,
    /// The Zenoh session namespace (None: keys as written). Every session in the hub process, and every client
    /// that sets it, prefixes its keys with it on the wire and strips it on receipt: hubs with the same namespace
    /// share one key space (their KV aligns with --kv-replicate), different namespaces never see each other.
    pub namespace: Option<String>,
    /// Align this hub's storage with other hubs' storages in the same namespace (Zenoh storage replication).
    pub kv_replicate: bool,

    pub files_max_bytes: u64,
    /// How long a changed key may wait to be written to data/state (short: see persist.rs).
    pub save_every: Duration,
    /// How often dev mode polls the extensions folder for hot reload (0: never, even in dev mode).
    pub watch_every: Duration,
    /// --dev / STUDIO_DEV=1: turn dev mode (hot reload) on at start; otherwise the saved config/hub/dev decides.
    pub dev: bool,
    pub node_bin: Option<String>,
}

/// The KV storage's subtree: stored state lives at kv/<key>, everything else is ephemeral or a queryable.
pub const KV_PREFIX: &str = "kv";
