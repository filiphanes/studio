//! studio-agent runs the Studio Hub core: an embedded Zenoh router (pub/sub, queryables, liveliness, the KV
//! storage), the web UI, file storage and the extension process manager.
//!
//!   cargo hub                                       from a checkout: serves ./public, runs ./ext
//!   studio-agent --port 8090                        a release executable carries the app and unpacks it once
mod catalog;
mod clock;
mod cbor;
mod config;
mod control;
mod events;
mod ext;
mod files;
mod gone;
mod home;
mod http;
mod hub;
mod keyexpr;
mod kv;
mod launch;
mod log;
mod manifest;
mod mdns;
mod payload;
mod persist;
mod router;
mod runtime;
mod services;
mod show;
mod supervisor;
mod ui;
mod watch;

use config::Config;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The workspace version (core/Cargo.toml); the release tool may override it with STUDIO_VERSION at build time.
const VERSION: Option<&str> = option_env!("STUDIO_VERSION");

const USAGE: &str = "Studio Hub {v}: broadcast and show-control hub
Usage: studio-agent [options]
  --port <n>             HTTP port (default 8080, env PORT)
  --data <dir>           layouts, settings and extension state (default ./data, env STUDIO_DATA_DIR)
  --files <dir>          uploaded and bundled files (default ./files, env STUDIO_FILES_DIR)
  --ext <dir>            extensions folder (default: the bundled ones, env STUDIO_EXT_DIR). Your own go into ./ext,
                         beside them: updates leave it alone, and one with the id of a bundled one takes its place
  --export-ext <dir>     copy the bundled extensions to <dir> to customise them, then exit
  --zenoh-port <n>       Zenoh router TCP port for backends, devices and other hubs (default 7447, 0 random, env ZENOH_PORT)
  --zenoh-host <addr>    Zenoh listen address (default 0.0.0.0, env ZENOH_HOST)
  --ws-port <n>          Zenoh WebSocket (native protocol) for browsers (default 10000, 0 random, env ZENOH_WS_PORT)
  --rest-port <n>        Zenoh REST API: curl GET/PUT/DELETE on keys (default 8000, 0 off, env ZENOH_REST_PORT)
  --connect <endpoint>   link to another hub's router, e.g. tcp/10.0.0.5:7447 (repeatable, env ZENOH_CONNECT)
  --zenoh-config <file>  Zenoh router settings (JSON5) merged over the generated config, e.g. transport
                         compression or access control (env ZENOH_CONFIG); the hub keeps its ports, plugins and KV
  --namespace <ns>      Zenoh session namespace (default none, env STUDIO_NAMESPACE): keys are prefixed with it
                         on the wire; hubs with the same namespace share one key space and one KV, and find
                         each other (router autoconnect, gossip), a different namespace keeps a hub's traffic its own
  --name <name>         this agent's name (env STUDIO_NAME; default: the host name)
  --site <site>         this agent's site (env STUDIO_SITE; default venue): an agent at another site serves
                         remote operators only, with no clock, no backends and no extension domains
  --rank <n>            this agent's place in the show's elections (default 100, env STUDIO_RANK): the lowest
                         rank serves clock/time and runs the leader of each controller; the others stand by
  --no-replicate        do not align the KV with other hubs' storages (env STUDIO_KV_REPLICATE=0); on by default
  --retention <days>    how long deletions are remembered (default 7, env STUDIO_RETENTION_DAYS); with
                         replication, saved state older than this is set aside at start when another hub is up
  --domain <id>          also store <id>/** (repeatable, env STUDIO_DOMAINS=a,b): state of a client that is no
                         extension, such as an external controller; each extension's domain is stored anyway
  --no-scouting          no Zenoh multicast scouting (env ZENOH_SCOUTING=0)
  --no-mdns              do not advertise <name>.local (env STUDIO_MDNS=0)
  --dev                  dev mode on at start: saving an extension's files hot-reloads it (env STUDIO_DEV=1;
                         otherwise the Extensions panel's toggle decides, and a show runs with it off)
  --version, --help
Relative paths in extension configs resolve against the working folder (env STUDIO_HOME).
JavaScript extensions run on the Node.js beside this program, else the one on PATH (22 or newer), or STUDIO_NODE.
";

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn env_num<T: std::str::FromStr>(name: &str, def: T) -> T {
    env(name).and_then(|v| v.parse().ok()).unwrap_or(def)
}

/// The machine's host name as one key chunk (lower case; anything else becomes `-`), "studio" when there is none.
fn host_name() -> String {
    #[cfg(unix)]
    let raw = {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is valid for its length; gethostname NUL-terminates within it or truncates.
        let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
        if ok { String::from_utf8_lossy(&buf[..buf.iter().position(|&b| b == 0).unwrap_or(buf.len())]).into_owned() } else { String::new() }
    };
    #[cfg(not(unix))]
    let raw = std::env::var("COMPUTERNAME").unwrap_or_default();
    let name: String = raw.split('.').next().unwrap_or("").to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    let name = name.trim_matches('-').to_string();
    if name.is_empty() { "studio".into() } else { name }
}

fn split_list(v: &str) -> Vec<String> {
    v.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// --name value / --name=value / -name value, like Go's flag package.
struct Args {
    items: Vec<(String, Option<String>)>,
}

impl Args {
    fn parse(bools: &[&str]) -> Result<Self, String> {
        let raw: Vec<String> = std::env::args().skip(1).collect();
        let mut items = Vec::new();
        let mut i = 0;
        while i < raw.len() {
            let a = &raw[i];
            let Some(name) = a.strip_prefix("--").or_else(|| a.strip_prefix('-')) else { return Err(format!("unexpected argument {a:?}")) };
            if let Some((n, v)) = name.split_once('=') {
                items.push((n.to_string(), Some(v.to_string())));
            } else if bools.contains(&name) {
                items.push((name.to_string(), None));
            } else {
                i += 1;
                let v = raw.get(i).ok_or_else(|| format!("flag needs an argument: --{name}"))?;
                items.push((name.to_string(), Some(v.clone())));
            }
            i += 1;
        }
        Ok(Args { items })
    }
    fn get(&self, name: &str) -> Option<String> {
        self.items.iter().rev().find(|(n, _)| n == name).and_then(|(_, v)| v.clone())
    }
    fn all(&self, name: &str) -> Vec<String> {
        self.items.iter().filter(|(n, _)| n == name).filter_map(|(_, v)| v.as_deref().map(split_list)).flatten().collect()
    }
    fn has(&self, name: &str) -> bool {
        self.items.iter().any(|(n, v)| n == name && v.as_deref().is_none_or(|v| v == "true" || v == "1"))
    }
}

fn resolve_version() -> String {
    VERSION.filter(|v| !v.is_empty()).unwrap_or(env!("CARGO_PKG_VERSION")).to_string()
}

/// The app files: STUDIO_ROOT, the embedded payload, or a checkout around the working folder or the executable.
fn find_root() -> anyhow::Result<(PathBuf, bool)> {
    if let Some(r) = env("STUDIO_ROOT") {
        return Ok((std::path::absolute(r)?, false));
    }
    if home::ARCHIVE.is_some() {
        let base = env("STUDIO_CACHE").map(PathBuf::from).unwrap_or_else(|| cache_dir().join("studio-agent"));
        return Ok((home::unpack(&base, &resolve_version())?, true));
    }
    let mut starts = Vec::new();
    if let Ok(wd) = std::env::current_dir() {
        starts.push(wd);
    }
    if let Some(d) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        starts.push(d);
    }
    for s in starts {
        let mut d = Some(s.as_path());
        while let Some(dir) = d {
            if dir.join("public").join("index.html").exists() && dir.join("sdk").join("node").join("host.js").exists() {
                return Ok((dir.to_path_buf(), false));
            }
            d = dir.parent();
        }
    }
    anyhow::bail!("cannot find the app folder (public/ and sdk/): run from the project folder or set STUDIO_ROOT")
}

fn cache_dir() -> PathBuf {
    if cfg!(target_os = "macos") {
        if let Some(h) = env("HOME") {
            return PathBuf::from(h).join("Library").join("Caches");
        }
    } else if cfg!(windows) {
        if let Some(l) = env("LOCALAPPDATA") {
            return PathBuf::from(l);
        }
    } else if let Some(x) = env("XDG_CACHE_HOME") {
        return PathBuf::from(x);
    } else if let Some(h) = env("HOME") {
        return PathBuf::from(h).join(".cache");
    }
    std::env::temp_dir()
}

fn main() {
    log::init_tracing();
    let args = match Args::parse(&["version", "v", "help", "h", "no-mdns", "no-scouting", "no-replicate", "dev"]) {
        Ok(a) => a,
        Err(e) => {
            error!("{e}");
            std::process::exit(2);
        }
    };
    if args.has("help") || args.has("h") {
        print!("{}", USAGE.replace("{v}", &resolve_version()));
        return;
    }
    let (root, packaged) = match find_root() {
        Ok(r) => r,
        Err(e) => {
            error!("{e}");
            std::process::exit(1);
        }
    };
    let version = resolve_version();
    if args.has("version") || args.has("v") {
        println!("studio-agent {version}");
        return;
    }
    if let Some(export) = args.get("export-ext") {
        let dst = std::path::absolute(export).unwrap_or_default();
        if let Err(e) = home::copy_tree(&root.join("ext"), &dst) {
            error!("{e}");
            std::process::exit(1);
        }
        println!("Bundled extensions copied to {}. Run with --ext {} to use them instead of the bundled ones.", dst.display(), dst.display());
        return;
    }
    let home = env("STUDIO_HOME").map(PathBuf::from).unwrap_or_else(|| if packaged { std::env::current_dir().unwrap_or_default() } else { root.clone() });
    let home = std::path::absolute(home).unwrap_or_default();
    let abs = |p: Option<String>, def: &str| -> PathBuf {
        let p = PathBuf::from(p.unwrap_or_else(|| def.to_string()));
        if p.is_absolute() { p } else { home.join(p) }
    };
    let mut connect = args.all("connect");
    if connect.is_empty() {
        connect = env("ZENOH_CONNECT").map(|v| split_list(&v)).unwrap_or_default();
    }
    let mut domains = args.all("domain");
    if domains.is_empty() {
        domains = env("STUDIO_DOMAINS").map(|v| split_list(&v)).unwrap_or_default();
    }
    let retention_days: f64 = args.get("retention").or_else(|| env("STUDIO_RETENTION_DAYS")).map_or(Some(7.0), |v| v.parse().ok().filter(|d: &f64| d.is_finite() && *d > 0.0)).unwrap_or_else(|| {
        error!("invalid --retention: a number of days above 0");
        std::process::exit(2);
    });
    let zenoh_config = args.get("zenoh-config").or_else(|| env("ZENOH_CONFIG")).map(|p| {
        let p = PathBuf::from(p);
        if p.is_absolute() { p } else { home.join(p) }
    });
    let port_flag = |flag: &str, var: &str, def: u16| -> u16 { args.get(flag).and_then(|v| v.parse().ok()).unwrap_or_else(|| env_num(var, def)) };
    let ext_dir = abs(args.get("ext").or_else(|| env("STUDIO_EXT_DIR")), &root.join("ext").to_string_lossy());
    let own_ext_dir = Some(home.join("ext")).filter(|own| *own != ext_dir && !std::fs::canonicalize(own).is_ok_and(|a| std::fs::canonicalize(&ext_dir).is_ok_and(|b| a == b)));
    let cfg = Config {
        version,
        root: root.clone(),
        home: home.clone(),
        packaged,
        data_dir: abs(args.get("data").or_else(|| env("STUDIO_DATA_DIR")), "data"),
        files_dir: abs(args.get("files").or_else(|| env("STUDIO_FILES_DIR")), "files"),
        ext_dir,
        own_ext_dir,
        port: port_flag("port", "PORT", 8080),
        bind: env("HOST").unwrap_or_else(|| "0.0.0.0".into()),
        mdns: !(args.has("no-mdns") || env("STUDIO_MDNS").as_deref() == Some("0")),
        mdns_name: env("STUDIO_MDNS_NAME").unwrap_or_else(|| "studio".into()).to_lowercase(),
        zenoh_host: args.get("zenoh-host").or_else(|| env("ZENOH_HOST")).unwrap_or_else(|| "0.0.0.0".into()),
        zenoh_port: port_flag("zenoh-port", "ZENOH_PORT", 7447),
        ws_port: port_flag("ws-port", "ZENOH_WS_PORT", 10000),
        rest_port: port_flag("rest-port", "ZENOH_REST_PORT", 8000),
        connect,
        zenoh_config,
        scouting: !(args.has("no-scouting") || env("ZENOH_SCOUTING").as_deref() == Some("0")),
        namespace: args.get("namespace").or_else(|| env("STUDIO_NAMESPACE")).map(|v| v.trim_matches('/').to_string()).filter(|v| !v.is_empty()),
        rank: args.get("rank").or_else(|| env("STUDIO_RANK")).map_or(Some(crate::clock::DEFAULT_RANK), |v| v.parse().ok()).unwrap_or_else(|| {
            error!("invalid --rank: a whole number");
            std::process::exit(2);
        }),
        name: args.get("name").or_else(|| env("STUDIO_NAME")).unwrap_or_else(host_name),
        site: args.get("site").or_else(|| env("STUDIO_SITE")).unwrap_or_else(|| crate::config::VENUE.to_string()),
        kv_replicate: !(args.has("no-replicate") || env("STUDIO_KV_REPLICATE").as_deref() == Some("0")),
        domains,
        retention: Duration::from_secs_f64(retention_days * 86_400.0),
        files_max_bytes: env_num::<u64>("STUDIO_FILES_MAX_MB", 2048) * 1024 * 1024,
        save_every: Duration::from_millis(env_num("STUDIO_SAVE_MS", 20)),
        watch_every: Duration::from_millis(env_num("STUDIO_WATCH_MS", 2000)),
        departed_after: Duration::from_millis(env_num("STUDIO_DEPARTED_MS", 60_000)),
        dev: args.has("dev") || env("STUDIO_DEV").as_deref() == Some("1"),
        node_bin: env("STUDIO_NODE"),
    };
    if let Some(ns) = &cfg.namespace {
        if !keyexpr::is_valid_key(ns, false) {
            error!("invalid --namespace {ns:?}: a key expression without wildcards");
            std::process::exit(2);
        }
    }
    if !keyexpr::is_key_chunk(&cfg.name) || cfg.name.contains('.') {
        error!("invalid --name {:?}: one key chunk", cfg.name);
        std::process::exit(2);
    }
    if !keyexpr::is_key_chunk(&cfg.site) {
        error!("invalid --site {:?}: one key chunk", cfg.site);
        std::process::exit(2);
    }
    for d in &cfg.domains {
        if d.contains('/') || d.starts_with('@') || !keyexpr::is_valid_key(d, false) || crate::router::CORE_DOMAINS.contains(&d.as_str()) {
            error!("invalid --domain {d:?}: one key chunk, not a core domain");
            std::process::exit(2);
        }
    }
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    let result = rt.block_on(async move {
        // The handlers are installed now, not when `stop` is first polled after startup: a signal during startup
        // would otherwise end the process at once and leave its backends running unseen (they outlive it). One that
        // comes early shuts down cleanly as soon as startup is over.
        let (signalled, signal) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            shutdown_signal().await;
            let _ = signalled.send(());
        });
        let stop = async {
            let _ = signal.await;
            // A second signal exits at once; a stuck shutdown exits after 8 s.
            tokio::spawn(async {
                tokio::select! {
                    _ = shutdown_signal() => {}
                    _ = tokio::time::sleep(Duration::from_secs(8)) => error!("shutdown took too long, exiting"),
                }
                std::process::exit(1);
            });
        };
        hub::run(cfg, stop).await
    });
    if let Err(e) = result {
        error!("{e:#}");
        std::process::exit(1);
    }
    // Zenoh's background tasks keep the runtime busy: leave without waiting for them.
    std::process::exit(0);
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
