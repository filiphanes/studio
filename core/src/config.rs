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
    /// The remote-api WebSocket port browsers and Node backends connect to (zenoh-ts).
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
    /// The key-expression prefix of the KV storage ("kv": keys live at kv/<key>). Hubs that share a prefix
    /// share one key space (their storages align); a different prefix keeps a hub's state its own.
    pub kv_prefix: String,
    /// Align this hub's storage with other hubs' storages of the same prefix (Zenoh storage replication).
    pub kv_replicate: bool,

    pub files_max_bytes: u64,
    pub save_every: Duration,
    pub watch_every: Duration,
    pub node_bin: Option<String>,
}

impl Config {
    /// The wire key of a KV key: <prefix>/<key>.
    pub fn kv_key(&self, key: &str) -> String {
        format!("{}/{}", self.kv_prefix, key)
    }
}
