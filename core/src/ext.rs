//! The extension manager: it discovers ext/<id>/manifest.json and, for each known one, restores its persisted KV
//! keys and runs its backend when enabled. The parts live elsewhere:
//!
//!   manifest.rs  reading and checking manifests (pure)   supervisor.rs  a child process with restarts
//!   runtime.rs   how a backend is started (Node/exec)    control.rs     the hub/* queryables
//!   watch.rs     polling the folder for hot reload
//!
//! What an extension declares reaches stations through the catalog (catalog.rs): this manager writes each installed
//! extension's record (`catalog/<id>`: the resolved manifest and the folder's fingerprint) whenever its folder
//! changes, and stations derive panels, outputs and commands from it plus the status record and the ready tokens.
//!
//! Backends are plain Zenoh clients of the hub router, in any language. Their contract: environment variables
//! (child_env), the liveliness tokens run/<agent>/<id>/<pid> (from the start) and svc/<id>/<zid> (its service name,
//! once up), ext/<id>/@shutdown (a put naming its pid and agent) to stop, the queryable ext/<id>/@http for HTTP mounts. KV written here: ext/<id>/<agent> (this agent's status record, merged by readers) and
//! config/ext/<id> ({ enabled }); read here: config/hub/dev ({ enabled }: dev mode, the hot reload).
//!
//! Local launch (docs/MESH.md "Local launch"): every backend is started detached and outlives its agent. Only a stop
//! the agent asks for (shutdown, disable, restart, reload) ends it. Its output goes to log files the agent tails
//! (data/run/<id>.out.log, .err.log), not to pipes that would die with the agent. A backend holds the token
//! run/<agent>/<id>/<pid> while it runs, and that token is the only "already running" signal: an agent starts a
//! backend only when no token of its own for it appears (`adopt`). After an agent that did not stop cleanly (data/run/
//! running is still there), it first gives its backends RECONNECT_WAIT to reconnect, unless the machine has restarted
//! since: then none is left.
//!
//! The start has two halves: `prepare` puts every extension's saved state back, then `start` launches or adopts the
//! backends. In between the hub announces its state (hub.rs), so no client waits for a slow or dead backend to see it.
use crate::config::Config;
use crate::events::{self, Event};
use crate::kv::Kv;
use crate::manifest::{self, Manifest};
use crate::persist::Persist;
use crate::runtime;
use crate::supervisor::{ExitInfo, Hooks, Reason, Supervisor};
use crate::{error, info, warn};
use hmac::{Hmac, Mac};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock, Weak};
use std::time::Duration;
use zenoh::sample::SampleKind;

/// The shell's own panels, the Extensions panel among them: always enabled, or nothing could enable it again.
pub const SHELL: &str = "shell";

static UI_EXT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(css|html|svg|png|jpe?g|webp|woff2?)$").unwrap());

/// The KV key of dev mode: { "enabled": true } turns hot reload on (the Extensions panel's toggle). Absent: off.
pub const DEV_KEY: &str = "config/hub/dev";
/// How long an adopted backend has to come up (its service token) before it is replaced by a fresh one.
const ADOPT_GRACE: Duration = Duration::from_secs(20);
/// After an agent that did not stop cleanly, how long its backends have to reconnect (their run tokens) before it
/// starts fresh ones: a client's reconnect backoff tops out at about 10 s.
const RECONNECT_WAIT: Duration = Duration::from_secs(12);

/// data/run/<this file> exists while the agent runs, and names the boot of the machine it runs in (empty where that is
/// unknown): found at start, the last run ended without stopping its backends.
const RUNNING_FILE: &str = "running";
/// A backend's log file is emptied once the agent has read this much of it.
const LOG_LIMIT: u64 = 16 * 1024 * 1024;

pub struct ExtState {
    pub dir_name: String,
    pub dir_path: PathBuf,
    pub manifest: Manifest,
    /// Bumped by every rescan and hot reload of the folder; `catalog_rev` is the rev the catalog record was
    /// last written for.
    pub rev: u64,
    catalog_rev: u64,
    sup: Option<Arc<Supervisor>>,
    /// The running backend was started by this agent run (false: adopted from its run token).
    launched_here: bool,
    /// `apply` has run once: `enabled` is the configured state, not the manifest default.
    applied: bool,
    pub status: String,
    pid: u32,
    started_at: u64,
    last_error: Option<String>,
    stderr_tail: VecDeque<String>,
    /// The backend's log tailers (stdout, stderr), stopped and drained when it exits.
    tails: Vec<Tail>,
    /// The effective enable state: config/ext/<id>.enabled when the key exists, the manifest default otherwise.
    pub enabled: bool,
    /// config/ext/<id>.enabled as the watch last delivered it (Some(None): the key is gone or has no flag), or None
    /// before the watch reported this extension. Newer than a storage read: a put is on its way to the storage when
    /// the watch already has it, so reading the storage again could undo an enable or disable just made.
    config_seen: Option<Option<bool>>,
    pub_seq: u64,
}

impl ExtState {
    /// Its status while it is off.
    fn off(&self) -> &'static str {
        if self.manifest.unfit.is_some() { "incompatible" } else { "disabled" }
    }
}

pub struct Ext {
    pub id: String,
    pub st: Mutex<ExtState>,
    /// Orders the enable/start/stop steps of one extension.
    op: tokio::sync::Mutex<()>,
    /// Serializes writes of ext/<id>/<agent>; holds the last snapshot number written.
    pub_done: tokio::sync::Mutex<u64>,
}

#[derive(Clone)]
pub struct Route {
    pub prefix: String,
    pub id: String,
    pub status: String,
}

pub struct Manager {
    pub cfg: Arc<Config>,
    pub kv: Kv,
    pub session: zenoh::Session,
    pers: Persist,
    /// The extension domains: each extension's storage on `<id>/**`.
    domains: crate::router::Domains,
    catalog: Arc<crate::catalog::Catalog>,
    files_secret: [u8; 32],
    exts: Mutex<HashMap<String, Arc<Ext>>>,
    shutting_down: Mutex<bool>,
    scan_lock: tokio::sync::Mutex<()>,
    routes: RwLock<Arc<Vec<Route>>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    subs: Mutex<Vec<Box<dyn std::any::Any + Send>>>,
    /// Dev mode (config/hub/dev): the extensions folder is watched and saved files hot-reload. Off for a show.
    dev: Arc<AtomicBool>,
    /// This agent's backends by their run tokens (run/<agent>/<id>/<pid>): extension id → pids.
    running: Mutex<HashMap<String, Vec<u32>>>,
    run_changed: tokio::sync::Notify,
    /// Until when a start waits for a backend that outlived the last run to reconnect (None: the last run stopped
    /// cleanly, nothing can be left).
    recover_until: Mutex<Option<tokio::time::Instant>>,
    /// A shutdown came while that wait was on: backends of the last run may still be out there, unknown to this one.
    recovery_cut: AtomicBool,
    /// Which backends this machine runs: config/agent/<name> (launch.rs), followed by `watch_config`.
    launch: RwLock<crate::launch::Launch>,
    me: Weak<Manager>,
}

/// Whether a backend of the run that left `marker` (RUNNING_FILE) behind can still be up: not when the machine has
/// booted since. Where the boot is unknown, it can.
fn may_have_survived(marker: &str, boot: Option<&str>) -> bool {
    boot.is_none_or(|boot| marker.trim() == boot)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

impl Manager {
    pub fn new(cfg: Arc<Config>, kv: Kv, pers: Persist, domains: crate::router::Domains, catalog: Arc<crate::catalog::Catalog>) -> Arc<Self> {
        let mut secret = [0u8; 32];
        rand::fill(&mut secret);
        let session = kv.session.clone();
        Arc::new_cyclic(|me| Manager {
            cfg,
            kv,
            session,
            pers,
            domains,
            catalog,
            files_secret: secret,
            exts: Mutex::new(HashMap::new()),
            shutting_down: Mutex::new(false),
            scan_lock: tokio::sync::Mutex::new(()),
            routes: RwLock::new(Arc::new(Vec::new())),
            tasks: Mutex::new(Vec::new()),
            subs: Mutex::new(Vec::new()),
            dev: Arc::new(AtomicBool::new(false)),
            running: Mutex::new(HashMap::new()),
            run_changed: tokio::sync::Notify::new(),
            recover_until: Mutex::new(None),
            recovery_cut: AtomicBool::new(false),
            launch: RwLock::new(crate::launch::Launch::default()),
            me: me.clone(),
        })
    }

    fn arc(&self) -> Arc<Manager> {
        self.me.upgrade().expect("manager alive")
    }

    /// The token that lets namespace ns's own backend change any of its files (STUDIO_FILES_TOKEN).
    pub fn files_token(&self, ns: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.files_secret).expect("hmac key");
        mac.update(format!("files:{ns}").as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// The manifest's `files.managed` for namespace ns (None: no rule, or not an extension).
    pub fn managed_folders(&self, ns: &str) -> Option<Vec<String>> {
        let ext = self.exts.lock().unwrap().get(ns).cloned()?;
        let st = ext.st.lock().unwrap();
        st.manifest.managed.clone()
    }

    /// The `files.library` of each extension whose backend this agent runs, or stands by for: `(id, folders)`.
    pub fn libraries(&self) -> Vec<(String, Vec<String>)> {
        let exts: Vec<Arc<Ext>> = self.exts.lock().unwrap().values().cloned().collect();
        let mut out: Vec<(String, Vec<String>)> = exts
            .iter()
            .filter(|ext| self.runs_here(&ext.id))
            .filter_map(|ext| {
                let st = ext.st.lock().unwrap();
                (st.applied && st.enabled && !st.manifest.library.is_empty()).then(|| (ext.id.clone(), st.manifest.library.clone()))
            })
            .collect();
        out.sort();
        out
    }

    pub fn has_extension(&self, id: &str) -> bool {
        self.exts.lock().unwrap().contains_key(id)
    }

    /// Whether `id` has a file namespace here: an extension installed here, or a node admitted to the show (an
    /// engine on another machine keeps its files on the agents).
    pub fn has_files(&self, id: &str) -> bool {
        self.has_extension(id) || self.catalog.is_admitted(id)
    }

    /// The first half of the start: follows what the manager reacts to, reads the extensions folder and puts every
    /// extension's saved state back, starting nothing. The hub announces its state only then (hub.rs).
    pub async fn prepare(&self) -> anyhow::Result<Vec<Arc<Ext>>> {
        std::fs::create_dir_all(&self.cfg.ext_dir)?;
        // In a release it is there from the start, beside data/ and files/, for who wants to add one.
        if let Some(own) = self.cfg.own_ext_dir.as_ref().filter(|_| self.cfg.packaged)
            && let Err(e) = std::fs::create_dir_all(own)
        {
            warn!("cannot create {}: {e}", own.display());
        }
        // Readiness: a backend declares its service token svc/<id>/<zid> once activated; it goes with its session.
        // Other services (the hub's own, browser pages) name no extension and are ignored.
        let me = self.me.clone();
        let ready = self
            .session
            .liveliness()
            .declare_subscriber("svc/*/*")
            .history(true)
            .callback(move |s| {
                if s.kind() != SampleKind::Put {
                    return;
                }
                let parts: Vec<&str> = s.key_expr().as_str().split('/').collect();
                if let (Some(m), [_, id, _]) = (me.upgrade(), parts.as_slice()) {
                    m.on_ready(id);
                }
            })
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        self.subs.lock().unwrap().push(Box::new(ready));
        self.follow_run_tokens().await?;
        if let Some(rec) = self.kv.get(&self.launch_key()).await {
            self.set_launch(&rec);
        }
        // The enable switches are followed before the scan reads them: a write during the scan is either read by
        // the extension's apply or delivered here, never lost between the two (the watch has no initial values).
        self.watch_config().await;
        Ok(self.discover().await)
    }

    /// The second half of the start, once the hub has said that its state is back (hub.rs): what `prepare` found
    /// starts, or is adopted, which can wait RECONNECT_WAIT for a backend of the last run.
    pub async fn start(&self, found: Vec<Arc<Ext>>) -> anyhow::Result<()> {
        for ext in found {
            self.apply(&ext, false).await;
        }
        self.watch_dev().await;
        for dir in self.ext_dirs() {
            let me = self.me.clone();
            if let Some(t) = crate::watch::spawn(dir.clone(), self.cfg.watch_every, self.dev.clone(), move |changes| {
                if let Some(m) = me.upgrade() {
                    tokio::spawn(async move { m.on_fs_changes(changes).await });
                }
            }) {
                self.tasks.lock().unwrap().push(t);
            }
        }
        let me = self.me.clone();
        let sweeper = tokio::spawn(async move {
            let mut gone: HashMap<String, tokio::time::Instant> = HashMap::new();
            let Some(every) = me.upgrade().map(|m| m.cfg.departed_after / 3) else { return };
            let mut tick = tokio::time::interval(every.max(Duration::from_millis(100)));
            loop {
                tick.tick().await;
                let Some(m) = me.upgrade() else { return };
                m.sweep_departed(&mut gone).await;
            }
        });
        self.tasks.lock().unwrap().push(sweeper);
        Ok(())
    }

    /// Deletes the status records of agents that left the show: an `ext/<id>/<agent>` record whose `zid` has had no
    /// live token `svc/studio-agent/<zid>` for `departed_after` (STUDIO_DEPARTED_MS; readers skip it from the start: public/agent-records.js,
    /// gst's owner.rs). Every agent sweeps; a delete is idempotent. The delete is stamped one tick after the record it
    /// removes, so a record the agent wrote again meanwhile (it came back) is newer and stays. `gone`: when each
    /// departed record (key and revision) was first seen, kept between sweeps.
    async fn sweep_departed(&self, gone: &mut HashMap<String, tokio::time::Instant>) {
        let own = self.session.zid().to_string();
        let Ok(replies) = self.session.liveliness().get("svc/studio-agent/*").timeout(Duration::from_secs(2)).await else { return };
        let mut live = HashSet::new();
        while let Ok(reply) = replies.recv_async().await {
            if let Ok(token) = reply.result()
                && let Some(zid) = token.key_expr().as_str().strip_prefix("svc/studio-agent/")
            {
                live.insert(zid.to_owned());
            }
        }
        if !live.contains(&own) {
            return; // not declared yet (startup), or the view of the mesh is incomplete: judge nobody
        }
        let now = tokio::time::Instant::now();
        let mut seen = HashSet::new();
        for e in self.kv.entries("ext/*/*").await {
            let Some(agent) = e.key.strip_prefix("ext/").and_then(|rest| rest.split_once('/')).map(|(_, agent)| agent.to_owned()) else { continue };
            let Some(ts) = e.timestamp else { continue };
            let rec = crate::payload::json(&e.value, &e.encoding);
            if agent == self.cfg.name || rec.get("zid").and_then(Value::as_str).is_some_and(|zid| live.contains(zid)) {
                continue;
            }
            let id = format!("{}@{}", e.key, crate::kv::revision_of(Some(&ts)));
            let since = *gone.entry(id.clone()).or_insert(now);
            seen.insert(id);
            if now.duration_since(since) < self.cfg.departed_after {
                continue;
            }
            let after = zenoh::time::Timestamp::new(zenoh::time::NTP64(ts.get_time().as_u64() + 1), *self.session.new_timestamp().get_id());
            match self.kv.delete_at(&e.key, after).await {
                Ok(()) => info!("removed {} (agent {agent} has left the show)", e.key),
                Err(err) => warn!("could not remove {}: {err}", e.key),
            }
        }
        gone.retain(|id, _| seen.contains(id));
    }

    /// Follows config/hub/dev, the dev-mode switch: on, saved extension files hot-reload; off (the default, and what
    /// a show runs with), nothing restarts because a file changed. --dev turns it on at start.
    async fn watch_dev(&self) {
        let dev = self.dev.clone();
        let set = move |on: bool| {
            if dev.swap(on, Ordering::Relaxed) != on {
                info!("dev mode {}", if on { "on: saved extension files hot-reload" } else { "off: no hot reload" });
            }
        };
        let watched = set.clone();
        match self
            .kv
            .watch(DEV_KEY, move |c| {
                watched(!c.deleted && serde_json::from_slice::<Value>(&c.value).ok().and_then(|v| v.get("enabled").and_then(Value::as_bool)).unwrap_or(false))
            })
            .await
        {
            Ok(sub) => self.subs.lock().unwrap().push(Box::new(sub)),
            Err(e) => warn!("cannot watch {DEV_KEY}: {e} (dev mode stays as read at startup)"),
        }
        if self.cfg.dev {
            if let Err(e) = self.kv.put(DEV_KEY, &json!({ "enabled": true })).await {
                warn!("could not write {DEV_KEY}: {e}");
            }
            set(true);
        } else {
            let on = self.kv.get(DEV_KEY).await.and_then(|v| v.get("enabled").and_then(Value::as_bool)).unwrap_or(false);
            if on {
                set(true);
            } else if self.cfg.watch_every.is_zero() {
                info!("hot reload off (STUDIO_WATCH_MS=0)");
            } else {
                info!("show mode: hot reload is off (turn dev mode on in the Extensions panel, or start with --dev)");
            }
        }
        if self.cfg.watch_every.is_zero() && self.dev.load(Ordering::Relaxed) {
            warn!("dev mode is on, but STUDIO_WATCH_MS=0 turns the extensions folder watch off");
        }
    }

    /// Follows config/ext/* so a write takes effect at once: a client writing the key directly starts or stops
    /// the extension (enabling is this write, from the Extensions panel or any client). Changes go to one worker, applied in arrival order.
    async fn watch_config(&self) {
        // (extension id, restart): a changed launch configuration restarts the backend, which reads it at launch.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, bool)>();
        let me = self.me.clone();
        let worker = tokio::spawn(async move {
            while let Some((id, restart)) = rx.recv().await {
                let Some(m) = me.upgrade() else { return };
                let ext = m.exts.lock().unwrap().get(&id).cloned();
                if let Some(ext) = ext {
                    m.apply(&ext, restart).await;
                }
            }
        });
        self.tasks.lock().unwrap().push(worker);
        let me = self.me.clone();
        let all = tx.clone();
        match self
            .kv
            .watch("config/ext/*", move |c| {
                let Some(m) = me.upgrade() else { return };
                if let Some(id) = m.on_config_change(&c.key, &c.value, c.deleted) {
                    let _ = tx.send((id, false));
                }
            })
            .await
        {
            Ok(sub) => self.subs.lock().unwrap().push(Box::new(sub)),
            Err(e) => warn!("cannot watch config/ext/*: {e} (enable state stays as read at startup)"),
        }
        // This machine's launch list: a change applies every extension again (starting or stopping what it names).
        let me = self.me.clone();
        let key = self.launch_key();
        match self
            .kv
            .watch(&key, move |c| {
                let Some(m) = me.upgrade() else { return };
                let rec = if c.deleted { json!({}) } else { serde_json::from_slice(&c.value).unwrap_or(Value::Null) };
                for change in m.set_launch(&rec) {
                    let _ = all.send(change);
                }
            })
            .await
        {
            Ok(sub) => self.subs.lock().unwrap().push(Box::new(sub)),
            Err(e) => warn!("cannot watch {key}: {e} (the launch list stays as read at startup)"),
        }
    }

    /// `config/agent/<name>`: this machine's launch list (launch.rs).
    fn launch_key(&self) -> String {
        format!("config/agent/{}", self.cfg.name)
    }

    /// Takes a launch list record; returns the extensions to apply again, with whether to restart them (their
    /// configuration here changed). An invalid record is reported and the last good list stays.
    fn set_launch(&self, rec: &Value) -> Vec<(String, bool)> {
        match crate::launch::Launch::parse(rec) {
            Ok(launch) => {
                let ids: Vec<String> = self.exts.lock().unwrap().keys().cloned().collect();
                let mut current = self.launch.write().unwrap();
                if *current == launch {
                    return Vec::new();
                }
                info!("launch list ({}): {rec}", self.launch_key());
                let changes = current.changes(&launch, ids);
                *current = launch;
                changes
            }
            Err(e) => {
                warn!("{}: {e} (the last good launch list stays)", self.launch_key());
                Vec::new()
            }
        }
    }

    /// Whether extension `id`'s backend runs on this machine: not at a remote site, and in its launch list.
    fn runs_here(&self, id: &str) -> bool {
        !self.cfg.remote() && self.launch.read().unwrap().allows(id)
    }

    fn on_config_change(&self, key: &str, value: &[u8], deleted: bool) -> Option<String> {
        let id = key.strip_prefix("config/ext/")?; // the watch is on config/ext/*: one non-empty chunk
        let enabled = if deleted { None } else { serde_json::from_slice::<Value>(value).ok().and_then(|v| v.get("enabled").and_then(Value::as_bool)) };
        let ext = self.exts.lock().unwrap().get(id).cloned()?;
        let mut st = ext.st.lock().unwrap();
        st.config_seen = Some(enabled);
        let next = enabled_value(&ext.id, &st.manifest, enabled);
        let changed = next != st.enabled;
        st.enabled = next;
        if changed {
            // An operator's enable starts afresh, not after the backoff a crash loop built up.
            if let Some(s) = &st.sup {
                s.reset_backoff();
            }
            info!("extension {id} {}", if next { "enabled" } else { "disabled" });
        }
        changed.then(|| id.to_string())
    }

    // ───────────────────────── discovery and the enable/disable steps ─────────────────────────

    /// Reads the extensions folder again and brings every extension to its wanted state.
    pub async fn scan(&self, restart: bool) {
        for ext in self.discover().await {
            self.apply(&ext, restart).await;
        }
    }

    /// The folders that extensions are read from, the user's own first: of two with one id, the first counts.
    fn ext_dirs(&self) -> impl Iterator<Item = &PathBuf> {
        self.cfg.own_ext_dir.iter().chain([&self.cfg.ext_dir])
    }

    /// Whether a folder is one of the user's own extensions.
    fn is_own(&self, dir_path: &Path) -> bool {
        self.cfg.own_ext_dir.as_ref().is_some_and(|own| dir_path.starts_with(own))
    }

    /// Reads the extensions folders: stops and removes what is gone, and puts the saved state of every extension back
    /// (`bring_back`) before any of them is applied. Returns them in id order.
    async fn discover(&self) -> Vec<Arc<Ext>> {
        let _g = self.scan_lock.lock().await;
        let mut found: HashMap<String, PathBuf> = HashMap::new();
        let mut entries = Vec::new();
        for dir in self.ext_dirs() {
            let mut in_dir: Vec<_> = match std::fs::read_dir(dir) {
                Ok(r) => r.flatten().collect(),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue, // nobody added one
                Err(e) => {
                    warn!("cannot read {}: {e}", dir.display());
                    continue;
                }
            };
            in_dir.sort_by_key(|e| e.file_name());
            entries.extend(in_dir);
        }
        let mut read = Vec::new();
        for d in entries {
            let name = d.file_name().to_string_lossy().into_owned();
            if !d.file_type().map(|t| t.is_dir()).unwrap_or(false) || name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let dir_path = d.path();
            if !dir_path.join("manifest.json").exists() {
                continue;
            }
            match manifest::read_manifest(&dir_path, &name, &self.cfg.version) {
                Ok(r) => read.push(r),
                Err(e) => error!("extension {name:?} failed to load: {e}"),
            }
        }
        // One of the user's that does not fit this hub leaves the place to the bundled one, after an update for example.
        read.sort_by_key(|r| r.manifest.unfit.is_some());
        for rec in read {
            if let Some(first) = found.get(&rec.id) {
                match &rec.manifest.unfit {
                    _ if self.is_own(first) && !self.is_own(&rec.dir_path) => info!("extension {}: yours, in {}, takes the place of the bundled one", rec.id, first.display()),
                    Some(why) => warn!("extension {}: yours, in {}, {why}: the one in {} takes its place", rec.id, rec.dir_path.display(), first.display()),
                    None => warn!("duplicate extension id {:?} in {}, skipped", rec.id, rec.dir_name),
                }
                continue;
            }
            found.insert(rec.id.clone(), rec.dir_path.clone());
            let mut exts = self.exts.lock().unwrap();
            if let Some(ext) = exts.get(&rec.id) {
                let mut st = ext.st.lock().unwrap();
                st.manifest = rec.manifest;
                st.dir_path = rec.dir_path;
                st.dir_name = rec.dir_name;
                st.rev += 1;
            } else {
                let enabled = enabled_value(&rec.id, &rec.manifest, None);
                info!("extension discovered: {} ({} v{})", rec.id, rec.manifest.name(&rec.id), rec.manifest.version());
                exts.insert(
                    rec.id.clone(),
                    Arc::new(Ext {
                        id: rec.id.clone(),
                        st: Mutex::new(ExtState {
                            dir_name: rec.dir_name,
                            dir_path: rec.dir_path,
                            manifest: rec.manifest,
                            rev: 1,
                            catalog_rev: 0,
                            sup: None,
                            launched_here: false,
                            applied: false,
                            status: "stopped".into(),
                            pid: 0,
                            started_at: 0,
                            last_error: None,
                            stderr_tail: VecDeque::new(),
                            tails: Vec::new(),
                            enabled,
                            config_seen: None,
                            pub_seq: 0,
                        }),
                        op: tokio::sync::Mutex::new(()),
                        pub_done: tokio::sync::Mutex::new(0),
                    }),
                );
            }
        }
        let (removed, mut all): (Vec<Arc<Ext>>, Vec<Arc<Ext>>) = {
            let exts = self.exts.lock().unwrap();
            exts.values().cloned().partition(|e| !found.contains_key(&e.id))
        };
        for ext in removed {
            self.stop(&ext).await;
            self.exts.lock().unwrap().remove(&ext.id);
            self.rebuild_routes();
            // Under pub_done, so a status write already in flight lands before the deletion, never after it.
            let _g = ext.pub_done.lock().await;
            let _ = self.kv.delete(&self.status_key(&ext.id)).await;
            self.catalog.remove_local(&ext.id).await;
            info!("extension removed: {}", ext.id);
        }
        all.sort_by(|a, b| a.id.cmp(&b.id));
        // Every domain's storage at once, before the extensions start one after the other (Domains::ensure). An
        // agent at a remote site stores none: it reads the venue's.
        if !self.cfg.remote() {
            self.domains.ensure_all(all.iter().map(|e| e.id.clone())).await;
        }
        futures::future::join_all(all.iter().map(|ext| async move {
            self.bring_back(ext).await;
            self.write_catalog(ext).await; // what is installed here, before the catalog sorts its records (catalog.rs start)
            self.refresh_enabled(ext).await; // of all of them before the first one starts (`child_env`)
        }))
        .await;
        all
    }

    /// An extension's storage, then its saved keys back into it: before its backend starts, and also for a disabled
    /// one, whose state stays visible in KV, cues and links. An agent at a remote site (docs/MESH.md "Sites") holds
    /// operators only: no storage and no saved state here.
    async fn bring_back(&self, ext: &Ext) {
        if self.cfg.remote() {
            return;
        }
        let ephemeral = ext.st.lock().unwrap().manifest.ephemeral(&ext.id);
        if let Err(e) = self.domains.ensure(&ext.id).await {
            error!("extension {}: {e}", ext.id);
        }
        self.pers.register(&ext.id, ephemeral);
        self.pers.restore(&ext.id).await;
    }

    async fn config_enabled(&self, id: &str) -> Option<bool> {
        self.kv.get(&format!("config/ext/{id}")).await.and_then(|v| v.get("enabled").and_then(Value::as_bool))
    }

    async fn refresh_enabled(&self, ext: &Ext) -> bool {
        let seen = ext.st.lock().unwrap().config_seen;
        let cfg = match seen {
            _ if ext.id == SHELL => None,
            Some(cfg) => cfg,
            None => self.config_enabled(&ext.id).await,
        };
        let mut st = ext.st.lock().unwrap();
        st.enabled = enabled_value(&ext.id, &st.manifest, cfg);
        st.enabled
    }

    /// Brings an extension to its wanted state: an enabled one gets its backend started. Its saved keys are back
    /// already (`bring_back`).
    pub async fn apply(&self, ext: &Arc<Ext>, restart: bool) {
        let _op = ext.op.lock().await;
        if *self.shutting_down.lock().unwrap() {
            return;
        }
        let man = ext.st.lock().unwrap().manifest.clone();
        let remote = self.cfg.remote(); // an agent at a remote site launches nothing (docs/MESH.md "Sites")
        for issue in man.declaration_issues(&ext.id) {
            warn!("extension {}: {issue}", ext.id);
        }
        if self.refresh_enabled(ext).await {
            {
                let mut st = ext.st.lock().unwrap();
                if st.status == "incompatible" {
                    st.last_error = None; // another version of it is here now
                }
            }
            if man.has_backend() && remote {
                ext.st.lock().unwrap().status = "remote".into();
            } else if man.has_backend() && !self.runs_here(&ext.id) {
                // Not on this machine's launch list: another agent runs it, or none does.
                let was = ext.st.lock().unwrap().status.clone();
                self.stand_down(ext, "not on this machine's launch list").await;
                ext.st.lock().unwrap().status = "elsewhere".into();
                if was != "elsewhere" {
                    info!("[{}] not launched here ({} leaves it out)", ext.id, self.launch_key());
                }
            } else if man.has_backend() {
                let sup = ext.st.lock().unwrap().sup.clone();
                if restart && sup.as_ref().is_some_and(|s| s.running()) {
                    self.stop(ext).await;
                }
                let sup = ext.st.lock().unwrap().sup.clone();
                if sup.as_ref().is_none_or(|s| !s.running() && !s.pending())
                    && !self.adopt(ext, true).await
                    && !*self.shutting_down.lock().unwrap()
                {
                    self.supervisor(ext).start();
                }
            } else {
                ext.st.lock().unwrap().status = "ui-only".into();
            }
        } else {
            let was = ext.st.lock().unwrap().status.clone();
            self.stand_down(ext, "disabled").await;
            let mut st = ext.st.lock().unwrap();
            st.status = st.off().into();
            if let Some(why) = st.manifest.unfit.clone() {
                if was != "incompatible" {
                    warn!("extension {}: {why}. It stays off", ext.id);
                }
                st.last_error = Some(why);
            }
        }
        ext.st.lock().unwrap().applied = true;
        self.publish(ext).await;
    }

    /// Ends this agent's backend of `ext`, if it runs one. A backend the last run left running is adopted only to be
    /// stopped. Nothing waits for one to reconnect: one that does later is stopped then (`on_run_token`), and the
    /// start of this agent is not held back.
    async fn stand_down(&self, ext: &Arc<Ext>, why: &str) {
        let (idle, backend) = {
            let st = ext.st.lock().unwrap();
            (st.pid == 0, st.manifest.has_backend())
        };
        if !self.cfg.remote() && backend && idle && self.adopt(ext, false).await {
            info!("[{}] {why}: stopping the backend the last run left running", ext.id);
        }
        self.stop(ext).await;
    }

    // ───────────────────────── the status record ext/<id>/<agent> ─────────────────────────

    /// The ext/<id>/<agent> record: the backend's dynamic state (the static manifest is served over HTTP).
    fn info_locked(st: &ExtState) -> Value {
        let mut rec = Map::new();
        rec.insert("enabled".into(), json!(st.enabled));
        rec.insert("status".into(), json!(st.status));
        rec.insert("restarts".into(), json!(st.sup.as_ref().map(|s| s.restarts()).unwrap_or(0)));
        if st.pid != 0 {
            rec.insert("pid".into(), json!(st.pid));
        }
        if st.started_at != 0 {
            rec.insert("startedAt".into(), json!(st.started_at));
        }
        if let Some(e) = &st.last_error {
            rec.insert("lastError".into(), json!(e));
        }
        Value::Object(rec)
    }

    /// Snapshots the record (numbered) and refreshes the route table, which depends on the status.
    fn snapshot(&self, ext: &Ext) -> (u64, Value) {
        let snap = {
            let mut st = ext.st.lock().unwrap();
            st.pub_seq += 1;
            let mut rec = Self::info_locked(&st);
            // The session that wrote it: the record counts while this agent's svc/studio-agent/<zid> is up.
            rec["zid"] = json!(self.session.zid().to_string());
            if self.is_own(&st.dir_path) {
                rec["own"] = json!(true); // from the user's extensions folder
            }
            (st.pub_seq, rec)
        };
        self.rebuild_routes();
        snap
    }

    /// `ext/<id>/<agent>`: this agent's status of an extension. Every agent of a show runs its own instance (or
    /// none, at a remote site), so each writes a record of its own; readers merge them (public/extensions.js).
    fn status_key(&self, id: &str) -> String {
        format!("ext/{id}/{}", self.cfg.name)
    }

    pub async fn publish(&self, ext: &Arc<Ext>) {
        let (seq, rec) = self.snapshot(ext);
        self.write_catalog(ext).await;
        self.write_status(ext, seq, rec).await;
    }

    /// The catalog record, when the folder changed since it was last written (a rescan or a hot reload bumps rev).
    async fn write_catalog(&self, ext: &Arc<Ext>) {
        let (rev, dir, man) = {
            let st = ext.st.lock().unwrap();
            if st.catalog_rev == st.rev {
                return;
            }
            (st.rev, st.dir_path.clone(), st.manifest.clone())
        };
        self.catalog.publish_local(&ext.id, &dir, &man).await;
        ext.st.lock().unwrap().catalog_rev = rev;
    }

    /// Writes one snapshot. Writes of the same extension are serialized and an older record is dropped; a removed
    /// extension's record is not written at all.
    async fn write_status(&self, ext: &Arc<Ext>, seq: u64, rec: Value) {
        let mut done = ext.pub_done.lock().await;
        if seq <= *done {
            return;
        }
        let current = self.exts.lock().unwrap().get(&ext.id).is_some_and(|e| Arc::ptr_eq(e, ext));
        if !current {
            return;
        }
        let key = self.status_key(&ext.id);
        if let Err(e) = self.kv.put(&key, &rec).await {
            warn!("could not write {key}: {e}");
            return;
        }
        *done = seq;
    }

    fn publish_spawn(&self, ext: &Arc<Ext>) {
        let (seq, rec) = self.snapshot(ext);
        let m = self.arc();
        let ext = ext.clone();
        tokio::spawn(async move { m.write_status(&ext, seq, rec).await });
    }

    // ───────────────────────── lookups for the HTTP side ─────────────────────────

    fn rebuild_routes(&self) {
        let mut routes = Vec::new();
        for ext in self.exts.lock().unwrap().values() {
            let st = ext.st.lock().unwrap();
            if !st.manifest.has_backend() || st.status == st.off() {
                continue;
            }
            for p in &st.manifest.http_paths {
                routes.push(Route { prefix: p.clone(), id: ext.id.clone(), status: st.status.clone() });
            }
        }
        routes.sort_by(|a, b| b.prefix.len().cmp(&a.prefix.len()).then_with(|| a.prefix.cmp(&b.prefix)));
        *self.routes.write().unwrap() = Arc::new(routes);
    }

    /// The extension that declared the longest prefix of `path` ("http": ["/ograf/v1"]).
    pub fn http_route(&self, path: &str) -> Option<Route> {
        let routes = self.routes.read().unwrap().clone();
        routes.iter().find(|r| path == r.prefix || path.starts_with(&format!("{}/", r.prefix))).cloned()
    }

    /// An extension's folder and the backend file that must not be served.
    pub fn static_dir(&self, id: &str) -> Option<(PathBuf, String)> {
        let ext = self.exts.lock().unwrap().get(id).cloned()?;
        let st = ext.st.lock().unwrap();
        Some((st.dir_path.clone(), st.manifest.backend_entry.clone()))
    }

    // ───────────────────────── operations (control.rs and hot reload) ─────────────────────────

    fn get(&self, id: &str) -> anyhow::Result<Arc<Ext>> {
        self.exts.lock().unwrap().get(id).cloned().ok_or_else(|| crate::services::NotFound(format!("unknown extension {id:?}")).into())
    }

    pub async fn restart(&self, id: &str) -> anyhow::Result<()> {
        let ext = self.get(id)?;
        let (has_backend, enabled) = {
            let st = ext.st.lock().unwrap();
            (st.manifest.has_backend(), st.enabled)
        };
        if !has_backend {
            anyhow::bail!("{id:?} has no backend");
        }
        if !enabled {
            anyhow::bail!("{id:?} is disabled");
        }
        // Another agent runs it, or none does here (a remote site, the launch list): that agent answers.
        if !self.runs_here(id) {
            return Err(crate::services::NotHere(format!("{id:?} does not run on this machine")).into());
        }
        let _op = ext.op.lock().await;
        if let Some(s) = ext.st.lock().unwrap().sup.clone() {
            s.reset_backoff();
        }
        self.stop(&ext).await;
        self.supervisor(&ext).start();
        Ok(())
    }

    /// SIGKILLs the backend to simulate a hard driver crash.
    pub fn kill(&self, id: &str) -> anyhow::Result<()> {
        let ext = self.get(id)?;
        if !self.runs_here(id) {
            return Err(crate::services::NotHere(format!("{id:?} does not run on this machine")).into());
        }
        let sup = ext.st.lock().unwrap().sup.clone();
        match sup {
            Some(s) if s.running() => {
                warn!("[{id}] killing backend (simulated crash)");
                s.kill();
                Ok(())
            }
            _ => anyhow::bail!("{id:?} has no running backend"),
        }
    }

    /// Re-reads one extension's manifest and restarts it; with no id it rescans the extensions folder.
    pub async fn reload(&self, id: &str) -> anyhow::Result<()> {
        if id.is_empty() {
            self.scan(true).await;
            return Ok(());
        }
        let ext = self.get(id)?;
        let (dir_path, dir_name) = {
            let st = ext.st.lock().unwrap();
            (st.dir_path.clone(), st.dir_name.clone())
        };
        let rec = manifest::read_manifest(&dir_path, &dir_name, &self.cfg.version).map_err(|e| anyhow::anyhow!("manifest error: {e}"))?;
        let (rev, sup) = {
            let mut st = ext.st.lock().unwrap();
            st.manifest = rec.manifest;
            st.rev += 1;
            (st.rev, st.sup.clone())
        };
        self.rebuild_routes();
        if let Some(s) = sup {
            s.reset_backoff();
        }
        info!("extension {id} reloaded (rev {rev})");
        self.bring_back(&ext).await; // the new manifest may persist other keys
        self.apply(&ext, true).await;
        Ok(())
    }

    /// The agent is stopping (a signal, possibly during startup): nothing starts or restarts any more, and a start
    /// still waiting for the last run's backends (`adopt`) gives up, so it holds neither the startup nor the stop
    /// back. A backend that reconnects later stays unknown to this run: the marker stays and the next start waits.
    pub fn stopping(&self) {
        *self.shutting_down.lock().unwrap() = true;
        let pending = self.recover_until.lock().unwrap().take();
        if pending.is_some_and(|t| tokio::time::Instant::now() < t) {
            self.recovery_cut.store(true, Ordering::SeqCst);
        }
        self.run_changed.notify_waiters();
    }

    pub async fn shutdown(&self) {
        self.stopping();
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
        self.subs.lock().unwrap().clear();
        let all: Vec<Arc<Ext>> = self.exts.lock().unwrap().values().cloned().collect();
        let stops = all.into_iter().map(|e| {
            let m = self.arc();
            async move {
                let _op = e.op.lock().await;
                m.stop(&e).await;
            }
        });
        futures::future::join_all(stops).await;
    }

    // ───────────────────────── hot reload ─────────────────────────

    async fn on_fs_changes(&self, changes: BTreeMap<String, Vec<String>>) {
        if *self.shutting_down.lock().unwrap() {
            return;
        }
        let mut known: HashMap<String, Arc<Ext>> = HashMap::new();
        let mut folders = Vec::new();
        for e in self.exts.lock().unwrap().values() {
            let st = e.st.lock().unwrap();
            known.insert(st.dir_name.clone(), e.clone());
            folders.push((e.clone(), st.dir_path.clone()));
        }
        let mut rescan = false;
        for dir_name in changes.keys() {
            let gone = match known.get(dir_name) {
                None => true,
                Some(e) => {
                    let dir_path = e.st.lock().unwrap().dir_path.clone();
                    // Its folder went, or the user added one that takes its place.
                    let added = self.cfg.own_ext_dir.as_ref().is_some_and(|own| !self.is_own(&dir_path) && own.join(dir_name).join("manifest.json").exists());
                    added || !dir_path.join("manifest.json").exists()
                }
            };
            if gone {
                rescan = true;
                known.remove(dir_name);
            }
        }
        if rescan {
            self.scan(false).await;
            // One that comes from the other folder now: its backend still runs the files it was started with.
            for (ext, was) in folders {
                let now = ext.st.lock().unwrap().dir_path.clone();
                if now != was
                    && let Err(e) = self.reload(&ext.id).await
                {
                    error!("hot reload failed: {e}");
                }
            }
        }
        for (dir_name, files) in changes {
            if let Some(ext) = known.get(&dir_name) {
                self.on_fs_change(ext, &files).await;
            }
        }
    }

    /// UI files bump `rev` so open panels remount; anything else (the manifest, backend code) reloads the
    /// extension and restarts its backend.
    async fn on_fs_change(&self, ext: &Arc<Ext>, files: &[String]) {
        let ui = ext.st.lock().unwrap().manifest.ui_set.clone();
        for f in files {
            let is_ui = !f.is_empty() && f != "manifest.json" && (ui.contains(f) || f.starts_with("panels/") || f.starts_with("locales/") || UI_EXT_RE.is_match(f));
            if !is_ui {
                info!("[{}] files changed ({}); reloading backend + UI", ext.id, files.join(", "));
                if let Err(e) = self.reload(&ext.id).await {
                    error!("hot reload failed: {e}");
                }
                return;
            }
        }
        let rev = {
            let mut st = ext.st.lock().unwrap();
            st.rev += 1;
            st.rev
        };
        info!("[{}] UI changed ({}); hot-reloading panels (rev {rev})", ext.id, files.join(", "));
        self.publish(ext).await;
    }

    // ───────────────────────── the backend process ─────────────────────────

    async fn stop(&self, ext: &Arc<Ext>) {
        let sup = ext.st.lock().unwrap().sup.clone();
        if let Some(s) = sup {
            s.stop().await;
        }
    }

    fn supervisor(&self, ext: &Arc<Ext>) -> Arc<Supervisor> {
        if let Some(s) = ext.st.lock().unwrap().sup.clone() {
            return s;
        }
        let me = self.me.clone();
        let (e1, e2, e3, e4, e5) = (ext.clone(), ext.clone(), ext.clone(), ext.clone(), ext.clone());
        let (m1, m2, m3, m4, m5) = (me.clone(), me.clone(), me.clone(), me.clone(), me);
        let sup = Supervisor::new(Hooks {
            launch: Box::new(move || {
                let m = m1.upgrade().ok_or_else(|| anyhow::anyhow!("hub stopping"))?;
                let (dir, backend) = {
                    let st = e1.st.lock().unwrap();
                    (st.dir_path.clone(), st.manifest.field("backend").clone())
                };
                let spec = runtime::resolve_backend(&m.cfg, &dir, &backend)?;
                let mut cmd = tokio::process::Command::new(&spec.path);
                // Detached: no stdin, and files rather than pipes for its output, since a pipe dies with the agent
                // and the next agent run tails the same files.
                let (out, err) = m.open_logs(&e1.id)?;
                cmd.args(&spec.args).current_dir(&m.cfg.home).env_clear().envs(m.child_env(&e1, &spec));
                cmd.stdin(std::process::Stdio::null()).stdout(out).stderr(err).kill_on_drop(false);
                crate::supervisor::detach(&mut cmd);
                Ok(cmd)
            }),
            on_spawn: Box::new(move |child, restart| {
                let Some(m) = m2.upgrade() else { return };
                {
                    let mut st = e2.st.lock().unwrap();
                    st.status = if restart { "restarting" } else { "starting" }.into();
                    st.stderr_tail.clear();
                    st.started_at = now_ms();
                    st.pid = child.id().unwrap_or(0);
                    st.launched_here = true;
                }
                m.tail_logs(&e2, false);
                m.publish_spawn(&e2);
            }),
            on_exit: Box::new(move |e| {
                if let Some(m) = m3.upgrade() {
                    m.on_exit(&e3, e);
                }
            }),
            should_restart: Box::new(move || {
                let Some(m) = m4.upgrade() else { return false };
                let current = m.exts.lock().unwrap().get(&e4.id).is_some_and(|x| Arc::ptr_eq(x, &e4));
                let enabled = e4.st.lock().unwrap().enabled;
                !*m.shutting_down.lock().unwrap() && current && enabled && m.runs_here(&e4.id)
            }),
            graceful: Box::new(move || {
                if let Some(m) = m5.upgrade() {
                    let s = m.session.clone();
                    let key = format!("ext/{}/@shutdown", e5.id);
                    // Every instance of the extension in the show hears the put: it names this one (its pid and this
                    // agent's name, which it got as STUDIO_NAME).
                    let target = json!({ "pid": e5.st.lock().unwrap().pid, "agent": m.cfg.name }).to_string();
                    tokio::spawn(async move {
                        let _ = s.put(key, target).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await;
                    });
                }
            }),
        });
        ext.st.lock().unwrap().sup = Some(sup.clone());
        sup
    }

    fn child_env(&self, ext: &Ext, spec: &runtime::LaunchSpec) -> Vec<(String, String)> {
        let (man, dir) = {
            let st = ext.st.lock().unwrap();
            (st.manifest.clone(), st.dir_path.clone())
        };
        // The manifest's configuration, with this machine's over it (config/agent/<name>, launch.rs).
        let config = self.launch.read().unwrap().config(&ext.id, man.field("config"));
        let info = json!({
            "id": ext.id, "name": man.name(&ext.id), "version": man.version(),
            "dir": dir, "backendPath": spec.entry, "config": config,
        });
        // Where the extensions that are on have their files: one may carry a program for another (gst-page for gst).
        let dirs: Map<String, Value> = {
            let exts = self.exts.lock().unwrap();
            let on = exts.values().filter_map(|e| {
                let st = e.st.lock().unwrap();
                st.enabled.then(|| (e.id.clone(), json!(st.dir_path)))
            });
            on.collect()
        };
        // The hub's own environment, with these over it (a later pair wins in Command::envs).
        let mut env: Vec<(String, String)> = std::env::vars().collect();
        let c = &self.cfg;
        env.extend([
            ("STUDIO_EXTENSION".into(), info.to_string()),
            ("STUDIO_EXTENSION_DIRS".into(), Value::Object(dirs).to_string()),
            ("STUDIO_ZENOH_URL".into(), format!("tcp/127.0.0.1:{}", c.zenoh_port)),
            ("STUDIO_ZENOH_WS_URL".into(), format!("ws/127.0.0.1:{}", c.ws_port)),
            ("STUDIO_NAMESPACE".into(), c.namespace.clone().unwrap_or_default()),
            ("STUDIO_FILES_DIR".into(), c.files_dir.to_string_lossy().into_owned()),
            ("STUDIO_FILES_TOKEN".into(), self.files_token(&ext.id)),
            ("STUDIO_HTTP_URL".into(), format!("http://127.0.0.1:{}", c.port)),
            ("STUDIO_HOME".into(), c.home.to_string_lossy().into_owned()),
            // The agent's name (a shutdown put names it) and rank (the backend's place in its leader election).
            ("STUDIO_NAME".into(), c.name.clone()),
            ("STUDIO_RANK".into(), c.rank.to_string()),
        ]);
        env
    }

    // ───────────────────────── local launch: detached backends and their run tokens ─────────────────────────

    fn run_dir(&self) -> PathBuf {
        self.cfg.data_dir.join("run")
    }

    fn log_files(&self, id: &str) -> [PathBuf; 2] {
        [self.run_dir().join(format!("{id}.out.log")), self.run_dir().join(format!("{id}.err.log"))]
    }

    /// Fresh stdout/stderr files for a backend, opened for appending (so the agent can empty them while the backend
    /// writes).
    fn open_logs(&self, id: &str) -> anyhow::Result<(std::fs::File, std::fs::File)> {
        std::fs::create_dir_all(self.run_dir())?;
        let open = |p: &Path| -> anyhow::Result<std::fs::File> {
            std::fs::write(p, b"")?;
            Ok(std::fs::OpenOptions::new().append(true).open(p)?)
        };
        let [out, err] = self.log_files(id);
        Ok((open(&out)?, open(&err)?))
    }

    /// Follows a backend's log files into the agent log: from the start for a backend just started, from the end for
    /// an adopted one (what it wrote before belongs to the previous run's log).
    fn tail_logs(&self, ext: &Arc<Ext>, from_end: bool) {
        let [out, err] = self.log_files(&ext.id);
        let tails = vec![Tail::start(ext.clone(), out, false, from_end), Tail::start(ext.clone(), err, true, from_end)];
        let old = std::mem::replace(&mut ext.st.lock().unwrap().tails, tails);
        for t in old {
            t.handle.abort();
        }
    }

    /// Follows this agent's run tokens, run/<agent>/<id>/<pid>, from before the first start: a backend that outlived
    /// the last run reconnects and declares its token again. The running file says whether the last run stopped
    /// cleanly, and in which boot of the machine it ran; if it did not, a start first waits up to RECONNECT_WAIT for such
    /// a backend (`adopt`), unless the machine has restarted since.
    async fn follow_run_tokens(&self) -> anyhow::Result<()> {
        if self.cfg.remote() {
            return Ok(());
        }
        let _ = std::fs::create_dir_all(self.run_dir());
        let marker = self.run_dir().join(RUNNING_FILE);
        let boot = crate::supervisor::boot_id();
        if let Ok(last) = std::fs::read_to_string(&marker) {
            if may_have_survived(&last, boot.as_deref()) {
                info!("the last run did not stop cleanly: waiting up to {}s for its backends to reconnect", RECONNECT_WAIT.as_secs());
                *self.recover_until.lock().unwrap() = Some(tokio::time::Instant::now() + RECONNECT_WAIT);
            } else {
                info!("the last run did not stop cleanly, but the machine restarted since the last run: none of its backends is left to wait for");
            }
        }
        if let Err(e) = std::fs::write(&marker, boot.unwrap_or_default()) {
            warn!("could not write {}: {e} (a crash will not wait for the backends it leaves running)", marker.display());
        }
        let me = self.me.clone();
        let sub = self
            .session
            .liveliness()
            .declare_subscriber(format!("run/{}/*/*", self.cfg.name))
            .history(true)
            .callback(move |s| {
                let Some(m) = me.upgrade() else { return };
                let key = s.key_expr().as_str().to_string();
                let [_, _, id, pid] = key.split('/').collect::<Vec<_>>()[..] else { return };
                let Ok(pid) = pid.parse::<u32>() else { return };
                let id = id.to_string();
                {
                    let mut running = m.running.lock().unwrap();
                    let pids = running.entry(id.clone()).or_default();
                    if s.kind() == SampleKind::Put {
                        if !pids.contains(&pid) {
                            pids.push(pid);
                        }
                    } else {
                        pids.retain(|p| *p != pid);
                    }
                }
                m.run_changed.notify_waiters();
                if s.kind() == SampleKind::Put {
                    tokio::spawn(async move { m.on_run_token(&id, pid).await });
                }
            })
            .await
            .map_err(|e| anyhow::anyhow!("cannot follow run tokens: {e}"))?;
        self.subs.lock().unwrap().push(Box::new(sub));
        Ok(())
    }

    /// The last run stopped every backend: the next one starts without waiting.
    pub fn clean_exit(&self) {
        if self.recovery_cut.load(Ordering::SeqCst) {
            return; // the next start waits for what this one never saw reconnect
        }
        let _ = std::fs::remove_file(self.run_dir().join(RUNNING_FILE));
    }

    /// A pid of this agent's that runs extension `id`, from its run token.
    fn run_token(&self, id: &str) -> Option<u32> {
        self.running.lock().unwrap().get(id).and_then(|pids| pids.first().copied())
    }

    /// A run token of this agent appeared for a process it does not track (a start waiting for one in `adopt` holds the
    /// extension's op lock, so it has taken it over by the time this runs):
    /// - nothing runs: a backend of the last run reconnected after the wait; it is adopted (and stopped when the
    ///   extension is disabled), in place of a restart that may be scheduled;
    /// - one this run started runs: the late one has been on air, so the agent stops its own (a standby or an inert
    ///   twin) and adopts it;
    /// - an adopted one runs: the newcomer is a duplicate and is asked to stop.
    async fn on_run_token(&self, id: &str, pid: u32) {
        let Some(ext) = self.exts.lock().unwrap().get(id).cloned() else { return };
        let _op = ext.op.lock().await;
        let live = self.running.lock().unwrap().get(id).is_some_and(|pids| pids.contains(&pid));
        if *self.shutting_down.lock().unwrap() || !live {
            return; // gone again
        }
        let (tracked, launched_here, pending, applied, enabled) = {
            let st = ext.st.lock().unwrap();
            (st.pid, st.launched_here, st.sup.as_ref().is_some_and(|s| s.pending()), st.applied, st.enabled)
        };
        if tracked == pid {
            return;
        }
        if tracked == 0 {
            if pending {
                self.stop(&ext).await; // cancels the restart scheduled after a crash: this one takes its place
            }
            self.take_over(&ext, pid).await;
            if applied && !(enabled && self.runs_here(id)) {
                self.stop(&ext).await;
                {
                    let mut st = ext.st.lock().unwrap();
                    st.status = if enabled { "elsewhere" } else { st.off() }.into();
                }
                self.publish(&ext).await;
            }
        } else if launched_here {
            warn!("[{id}] a backend of the last run (pid {pid}) reconnected late: stopping pid {tracked}, started meanwhile, and adopting it");
            self.stop(&ext).await;
            self.take_over(&ext, pid).await;
        } else {
            warn!("[{id}] a second backend of this agent (pid {pid}) runs next to pid {tracked}: asking it to stop");
            let target = json!({ "pid": pid, "agent": self.cfg.name }).to_string();
            let _ = self.session.put(format!("ext/{id}/@shutdown"), target).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await;
        }
    }

    /// Adopts the backend this agent already runs for `ext`, instead of starting a second one: its run token
    /// run/<agent>/<id>/<pid> is up. After a run that did not stop cleanly it waits for one until RECONNECT_WAIT is
    /// over, if `wait`. Returns false when there is none.
    async fn adopt(&self, ext: &Arc<Ext>, wait: bool) -> bool {
        loop {
            let notified = self.run_changed.notified();
            // A token outlives its process by a moment (a backend just stopped for a restart): only a live pid counts.
            while let Some(pid) = self.run_token(&ext.id) {
                if crate::supervisor::pid_alive(pid).await {
                    self.take_over(ext, pid).await;
                    return true;
                }
                if let Some(pids) = self.running.lock().unwrap().get_mut(&ext.id) {
                    pids.retain(|p| *p != pid);
                }
            }
            let until = *self.recover_until.lock().unwrap();
            match until {
                Some(t) if wait && tokio::time::Instant::now() < t => {
                    let _ = tokio::time::timeout_at(t, notified).await;
                }
                _ => return false,
            }
        }
    }

    /// Watches, signals and stops `pid` as this extension's backend. It counts as starting until its service token is
    /// up; one that does not come up within ADOPT_GRACE is replaced.
    async fn take_over(&self, ext: &Arc<Ext>, pid: u32) {
        let id = ext.id.clone();
        self.supervisor(ext).adopt(pid);
        {
            let mut st = ext.st.lock().unwrap();
            st.status = "starting".into();
            st.pid = pid;
            st.launched_here = false;
            st.started_at = now_ms();
            st.stderr_tail.clear();
        }
        self.tail_logs(ext, true);
        info!("[{id}] adopted the backend already running (pid {pid})");
        self.publish(ext).await;
        // Already up before this agent watched for it?
        if let Ok(replies) = self.session.liveliness().get(format!("svc/{id}/*")).timeout(Duration::from_secs(2)).await {
            if replies.recv_async().await.is_ok_and(|r| r.result().is_ok()) {
                self.on_ready(&id);
            }
        }
        let me = self.me.clone();
        let e = ext.clone();
        tokio::spawn(async move {
            tokio::time::sleep(ADOPT_GRACE).await;
            let Some(m) = me.upgrade() else { return };
            let stuck = {
                let st = e.st.lock().unwrap();
                st.status == "starting" && st.pid == pid
            };
            if stuck {
                warn!("[{}] the adopted backend (pid {pid}) did not come up within {}s; starting a fresh one", e.id, ADOPT_GRACE.as_secs());
                if let Err(err) = m.restart(&e.id).await {
                    error!("[{}] {err}", e.id);
                }
            }
        });
    }

    fn on_ready(&self, id: &str) {
        let Some(ext) = self.exts.lock().unwrap().get(id).cloned() else { return };
        let recovered = {
            let mut st = ext.st.lock().unwrap();
            if st.status != "starting" && st.status != "restarting" {
                return;
            }
            let recovered = st.status == "restarting";
            st.status = "running".into();
            info!("[{id}] backend running (pid {})", st.pid);
            recovered
        };
        self.publish_spawn(&ext);
        if recovered {
            events::publish(&self.session, id, "recovered", Event { level: "info", code: "recovered".into(), message: "backend running again".into(), address: format!("ext/{id}"), data: None });
        }
    }

    fn on_exit(&self, ext: &Arc<Ext>, e: ExitInfo) {
        let id = ext.id.clone();
        // Read the rest of its output: the crash reason is in it.
        let tails = std::mem::take(&mut ext.st.lock().unwrap().tails);
        for t in tails {
            t.stop(ext);
        }
        if e.reason == Reason::Failed {
            {
                let mut st = ext.st.lock().unwrap();
                st.status = "crashed".into();
                st.last_error = Some(e.error.clone());
                st.pid = 0;
            }
            error!("[{id}] {}", e.error);
            self.publish_spawn(ext);
            events::publish(&self.session, &id, "crashed", Event { level: "error", code: "start-failed".into(), message: e.error, address: format!("ext/{id}"), data: None });
            return;
        }
        let shutting = *self.shutting_down.lock().unwrap();
        let (write, why, how) = {
            let mut st = ext.st.lock().unwrap();
            st.pid = 0;
            let mut why = String::new();
            let mut how = String::new();
            let mut write = true;
            if e.reason == Reason::Stopped || shutting {
                st.status = if st.enabled { "stopped" } else { st.off() }.into();
                write = !shutting;
            } else if e.reason == Reason::Clean {
                st.status = "stopped".into();
            } else {
                st.status = "crashed".into();
                let n = st.stderr_tail.len();
                why = st.stderr_tail.iter().skip(n.saturating_sub(12)).cloned().collect::<Vec<_>>().join("\n");
                how = if e.signal.is_empty() { format!("exit code {}", e.code) } else { e.signal.clone() };
                if why.is_empty() {
                    why = format!("terminated by {how}");
                }
                st.last_error = Some(why.clone());
            }
            (write, why, how)
        };
        if write {
            self.publish_spawn(ext);
        }
        if e.reason == Reason::Stopped || shutting {
        } else if e.reason == Reason::Clean {
            info!("[{id}] backend exited cleanly");
        } else {
            warn!("[{id}] backend crashed ({how}); restarting in {:?}", e.delay);
            events::publish(
                &self.session,
                &id,
                "crashed",
                Event {
                    level: "error",
                    code: "crashed".into(),
                    address: format!("ext/{id}"),
                    message: format!("backend crashed ({how}); restarting in {}ms", e.delay.as_millis()),
                    data: Some(json!({ "stderr": why, "restartIn": e.delay.as_millis() as u64 })),
                },
            );
        }
    }
}

/// The effective enable state for one config value: one that does not fit this hub is off, the shell is always enabled;
/// otherwise the config decides, and an unset value falls back to the manifest's "enabled" default.
fn enabled_value(id: &str, man: &Manifest, cfg: Option<bool>) -> bool {
    if man.unfit.is_some() {
        return false;
    }
    if id == SHELL {
        return true;
    }
    cfg.unwrap_or_else(|| man.enabled_default())
}

/// One line of a backend's output into the hub log. stderr lines are errors, except those marked "⚠ " (the Node
/// host's console.warn), and the last ones are kept as the crash reason.
fn log_line(ext: &Ext, line: &str, stderr: bool) {
    if !stderr {
        return info!("[{}] {line}", ext.id);
    }
    match line.strip_prefix("⚠ ") {
        Some(w) => warn!("[{}] {w}", ext.id),
        None => error!("[{}] {line}", ext.id),
    }
    let mut st = ext.st.lock().unwrap();
    st.stderr_tail.push_back(line.to_string());
    if st.stderr_tail.len() > 30 {
        st.stderr_tail.pop_front();
    }
}

/// Follows one log file of a backend: complete lines go to `log_line`, the file is emptied past
/// LOG_LIMIT, and `stop` reads what is left (a crash's last words) before the backend's exit is reported.
struct Tail {
    path: PathBuf,
    stderr: bool,
    /// The byte offset after the last complete line read.
    offset: Arc<AtomicU64>,
    handle: tokio::task::JoinHandle<()>,
}

impl Tail {
    fn start(ext: Arc<Ext>, path: PathBuf, stderr: bool, from_end: bool) -> Tail {
        let start = if from_end { std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0) } else { 0 };
        let offset = Arc::new(AtomicU64::new(start));
        let (p, o) = (path.clone(), offset.clone());
        let handle = tokio::spawn(async move {
            loop {
                let read = Tail::read(&ext, &p, stderr, &o, false);
                if o.load(Ordering::Relaxed) > LOG_LIMIT {
                    // The backend appends, so its next line lands at the start of the emptied file.
                    if std::fs::OpenOptions::new().write(true).open(&p).and_then(|f| f.set_len(0)).is_ok() {
                        o.store(0, Ordering::Relaxed);
                    }
                }
                if !read {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        });
        Tail { path, stderr, offset, handle }
    }

    /// Logs the complete lines after `offset` (with `all`, a last unterminated one too); false when there was none.
    fn read(ext: &Ext, path: &Path, stderr: bool, offset: &AtomicU64, all: bool) -> bool {
        use std::io::{Read, Seek, SeekFrom};
        let at = offset.load(Ordering::Relaxed);
        let Ok(mut f) = std::fs::File::open(path) else { return false };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        if len < at {
            offset.store(0, Ordering::Relaxed); // emptied by someone else: start over
            return false;
        }
        let mut buf = Vec::new();
        if f.seek(SeekFrom::Start(at)).is_err() || f.take(1 << 20).read_to_end(&mut buf).is_err() || buf.is_empty() {
            return false;
        }
        let end = if all { buf.len() } else { buf.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1) };
        if end == 0 {
            return false;
        }
        for line in String::from_utf8_lossy(&buf[..end]).lines() {
            log_line(ext, line, stderr);
        }
        offset.store(at + end as u64, Ordering::Relaxed);
        true
    }

    fn stop(self, ext: &Ext) {
        self.handle.abort();
        while Tail::read(ext, &self.path, self.stderr, &self.offset, true) {}
    }
}

#[cfg(test)]
mod tests {
    use super::may_have_survived;

    #[test]
    fn a_backend_survives_a_crash_but_not_a_boot() {
        assert!(may_have_survived("boot-a\n", Some("boot-a")));
        assert!(!may_have_survived("boot-a", Some("boot-b")), "the machine restarted");
        assert!(!may_have_survived("", Some("boot-b")), "a marker that names no boot is not this one's");
        assert!(may_have_survived("", None), "an unknown boot: wait");
    }
}
