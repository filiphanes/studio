//! The extension manager: it discovers ext/<id>/manifest.json and, for each known one, restores its persisted KV
//! keys and runs its backend when enabled. The parts live elsewhere:
//!
//!   manifest.rs  reading and checking manifests (pure)   supervisor.rs  a child process with restarts
//!   runtime.rs   how a backend is started (Node/exec)    control.rs     the hub/* queryables
//!   watch.rs     polling the folder for hot reload
//!
//! Nothing an extension declares is copied into KV: browsers read the resolved manifest (/ext/<id>/manifest.json)
//! once per rev and derive panels, outputs and commands from it plus the status record.
//!
//! Backends are plain Zenoh clients of the hub router, in any language. Their contract: environment variables
//! (child_env), a liveliness token ext/<id>/ready/<pid> once up, ext/<id>/shutdown (a put) or stdin EOF to stop,
//! the queryable ext/<id>/http for HTTP mounts. KV written here: ext/<id> (the status record everyone reads) and
//! config/ext/<id> ({ enabled }).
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
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, RwLock, Weak};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::ChildStdin;
use zenoh::sample::SampleKind;

/// The shell's own panels, the Extensions panel among them: always enabled, or nothing could enable it again.
pub const SHELL: &str = "shell";

static UI_EXT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(css|html|svg|png|jpe?g|webp|woff2?)$").unwrap());

pub struct ExtState {
    pub dir_name: String,
    pub dir_path: PathBuf,
    pub manifest: Manifest,
    pub rev: u64,
    manifest_json: Option<(u64, Arc<Vec<u8>>)>,
    sup: Option<Arc<Supervisor>>,
    stdin: Option<ChildStdin>,
    pub status: String,
    pid: u32,
    started_at: u64,
    last_error: Option<String>,
    stderr_tail: VecDeque<String>,
    /// The effective enable state: config/ext/<id>.enabled when the key exists, the manifest default otherwise.
    pub enabled: bool,
    pub_seq: u64,
}

pub struct Ext {
    pub id: String,
    pub st: Mutex<ExtState>,
    /// Orders the enable/start/stop steps of one extension.
    op: tokio::sync::Mutex<()>,
    /// Serializes writes of ext/<id>; holds the last snapshot number written.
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
    /// Every extension's rev at discovery: the hub's start time, so revs never repeat across hub runs.
    first_rev: u64,
    files_secret: [u8; 32],
    exts: Mutex<HashMap<String, Arc<Ext>>>,
    shutting_down: Mutex<bool>,
    scan_lock: tokio::sync::Mutex<()>,
    routes: RwLock<Arc<Vec<Route>>>,
    tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    subs: Mutex<Vec<Box<dyn std::any::Any + Send>>>,
    me: Weak<Manager>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

impl Manager {
    pub fn new(cfg: Arc<Config>, kv: Kv, pers: Persist) -> Arc<Self> {
        let mut secret = [0u8; 32];
        rand::fill(&mut secret);
        let session = kv.session.clone();
        Arc::new_cyclic(|me| Manager {
            cfg,
            kv,
            session,
            pers,
            first_rev: now_ms(),
            files_secret: secret,
            exts: Mutex::new(HashMap::new()),
            shutting_down: Mutex::new(false),
            scan_lock: tokio::sync::Mutex::new(()),
            routes: RwLock::new(Arc::new(Vec::new())),
            tasks: Mutex::new(Vec::new()),
            subs: Mutex::new(Vec::new()),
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

    pub fn has_extension(&self, id: &str) -> bool {
        self.exts.lock().unwrap().contains_key(id)
    }

    pub fn ext_names(&self) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(&self.cfg.ext_dir) else { return Vec::new() };
        entries.flatten().filter(|e| e.path().join("manifest.json").exists()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()
    }

    pub async fn init(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.cfg.ext_dir)?;
        // Readiness: a backend declares ext/<id>/ready/<pid> once activated; the token goes away with its session.
        let me = self.me.clone();
        let ready = self
            .session
            .liveliness()
            .declare_subscriber("ext/*/ready/*")
            .history(true)
            .callback(move |s| {
                if s.kind() != SampleKind::Put {
                    return;
                }
                let parts: Vec<&str> = s.key_expr().as_str().split('/').collect();
                if let (Some(m), [_, id, _, pid]) = (me.upgrade(), parts.as_slice()) {
                    m.on_ready(id, pid.parse().unwrap_or(0));
                }
            })
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        self.subs.lock().unwrap().push(Box::new(ready));
        self.scan(false).await;
        self.watch_config().await;
        let me = self.me.clone();
        if let Some(t) = crate::watch::spawn(self.cfg.ext_dir.clone(), self.cfg.watch_every, move |changes| {
            if let Some(m) = me.upgrade() {
                tokio::spawn(async move { m.on_fs_changes(changes).await });
            }
        }) {
            self.tasks.lock().unwrap().push(t);
        }
        Ok(())
    }

    /// Follows config/ext/* so a write takes effect at once: a client writing the key directly starts or stops
    /// the extension, as the toggle does. Changes go to one worker, applied in arrival order.
    async fn watch_config(&self) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let me = self.me.clone();
        let worker = tokio::spawn(async move {
            while let Some(id) = rx.recv().await {
                let Some(m) = me.upgrade() else { return };
                let ext = m.exts.lock().unwrap().get(&id).cloned();
                if let Some(ext) = ext {
                    m.apply(&ext, false).await;
                }
            }
        });
        self.tasks.lock().unwrap().push(worker);
        let me = self.me.clone();
        match self
            .kv
            .watch("config/ext/*", move |c| {
                let Some(m) = me.upgrade() else { return };
                if let Some(id) = m.on_config_change(&c.key, &c.value, c.deleted) {
                    let _ = tx.send(id);
                }
            })
            .await
        {
            Ok(sub) => self.subs.lock().unwrap().push(Box::new(sub)),
            Err(e) => warn!("cannot watch config/ext/*: {e} (enable state stays as read at startup)"),
        }
    }

    fn on_config_change(&self, key: &str, value: &[u8], deleted: bool) -> Option<String> {
        let id = key.strip_prefix("config/ext/")?;
        if id.is_empty() || id.contains('/') {
            return None;
        }
        let enabled = if deleted { None } else { serde_json::from_slice::<Value>(value).ok().and_then(|v| v.get("enabled").and_then(Value::as_bool)) };
        let ext = self.exts.lock().unwrap().get(id).cloned()?;
        let mut st = ext.st.lock().unwrap();
        let next = enabled_value(&ext.id, &st.manifest, enabled);
        let changed = next != st.enabled;
        st.enabled = next;
        changed.then(|| id.to_string())
    }

    // ───────────────────────── discovery and the enable/disable steps ─────────────────────────

    pub async fn scan(&self, restart: bool) {
        let _g = self.scan_lock.lock().await;
        let mut found: HashMap<String, bool> = HashMap::new();
        let mut entries: Vec<_> = std::fs::read_dir(&self.cfg.ext_dir).map(|r| r.flatten().collect()).unwrap_or_else(|e| {
            warn!("cannot read {}: {e}", self.cfg.ext_dir.display());
            Vec::new()
        });
        entries.sort_by_key(|e| e.file_name());
        for d in entries {
            let name = d.file_name().to_string_lossy().into_owned();
            if !d.file_type().map(|t| t.is_dir()).unwrap_or(false) || name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let dir_path = d.path();
            if !dir_path.join("manifest.json").exists() {
                continue;
            }
            let rec = match manifest::read_manifest(&dir_path, &name) {
                Ok(r) => r,
                Err(e) => {
                    error!("extension {name:?} failed to load: {e}");
                    continue;
                }
            };
            if found.contains_key(&rec.id) {
                warn!("duplicate extension id {:?} in {name}, skipped", rec.id);
                continue;
            }
            found.insert(rec.id.clone(), true);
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
                            rev: self.first_rev,
                            manifest_json: None,
                            sup: None,
                            stdin: None,
                            status: "stopped".into(),
                            pid: 0,
                            started_at: 0,
                            last_error: None,
                            stderr_tail: VecDeque::new(),
                            enabled,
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
            let _ = self.kv.delete(&format!("ext/{}", ext.id)).await;
            info!("extension removed: {}", ext.id);
        }
        all.sort_by(|a, b| a.id.cmp(&b.id));
        for ext in all {
            self.apply(&ext, restart).await;
        }
    }

    async fn config_enabled(&self, id: &str) -> Option<bool> {
        self.kv.get(&format!("config/ext/{id}")).await.and_then(|v| v.get("enabled").and_then(Value::as_bool))
    }

    async fn refresh_enabled(&self, ext: &Ext) -> bool {
        let cfg = if ext.id == SHELL { None } else { self.config_enabled(&ext.id).await };
        let mut st = ext.st.lock().unwrap();
        st.enabled = enabled_value(&ext.id, &st.manifest, cfg);
        st.enabled
    }

    /// Brings an extension to its wanted state. Every known extension's saved keys are restored first (a disabled
    /// one's state stays visible in KV, cues and links); an enabled one then gets its backend started.
    pub async fn apply(&self, ext: &Arc<Ext>, restart: bool) {
        let _op = ext.op.lock().await;
        if *self.shutting_down.lock().unwrap() {
            return;
        }
        let man = ext.st.lock().unwrap().manifest.clone();
        self.pers.register(&ext.id, man.ephemeral_patterns(&ext.id));
        self.pers.restore(&ext.id).await;
        for issue in man.declaration_issues(&ext.id) {
            warn!("extension {}: {issue}", ext.id);
        }
        if self.refresh_enabled(ext).await {
            if man.has_backend() {
                let sup = ext.st.lock().unwrap().sup.clone();
                if restart && sup.as_ref().is_some_and(|s| s.running()) {
                    self.stop(ext).await;
                }
                let sup = ext.st.lock().unwrap().sup.clone();
                if sup.as_ref().is_none_or(|s| !s.running() && !s.pending()) {
                    self.supervisor(ext).start();
                }
            } else {
                ext.st.lock().unwrap().status = "ui-only".into();
            }
        } else {
            self.stop(ext).await;
            ext.st.lock().unwrap().status = "disabled".into();
        }
        self.publish(ext).await;
    }

    // ───────────────────────── the status record ext/<id> ─────────────────────────

    /// The ext/<id> record: the backend's dynamic state (the static manifest is served over HTTP).
    fn info_locked(st: &ExtState) -> Value {
        let mut rec = Map::new();
        rec.insert("enabled".into(), json!(st.enabled));
        rec.insert("status".into(), json!(st.status));
        rec.insert("restarts".into(), json!(st.sup.as_ref().map(|s| s.restarts()).unwrap_or(0)));
        rec.insert("rev".into(), json!(st.rev));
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
            (st.pub_seq, Self::info_locked(&st))
        };
        self.rebuild_routes();
        snap
    }

    pub async fn publish(&self, ext: &Arc<Ext>) {
        let (seq, rec) = self.snapshot(ext);
        self.write_status(ext, seq, rec).await;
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
        if let Err(e) = self.kv.put(&format!("ext/{}", ext.id), &rec).await {
            warn!("could not write ext/{}: {e}", ext.id);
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
            if !st.manifest.has_backend() || st.status == "disabled" {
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

    /// /ext/<id>/manifest.json: the file as written, plus "panels" and "locales" resolved from the folder. Cached
    /// per rev.
    pub fn manifest_json(&self, id: &str) -> Option<Arc<Vec<u8>>> {
        let ext = self.exts.lock().unwrap().get(id).cloned()?;
        let (dir, rev, man) = {
            let st = ext.st.lock().unwrap();
            if let Some((r, body)) = &st.manifest_json {
                if *r == st.rev {
                    return Some(body.clone());
                }
            }
            (st.dir_path.clone(), st.rev, st.manifest.clone())
        };
        let raw = std::fs::read(dir.join("manifest.json")).ok()?;
        let mut doc: Map<String, Value> = serde_json::from_slice(&raw).ok()?;
        doc.insert("panels".into(), Value::Array(man.panels(&dir)));
        doc.insert("locales".into(), json!(manifest::locale_langs(&dir)));
        let body = Arc::new(serde_json::to_vec(&doc).ok()?);
        let mut st = ext.st.lock().unwrap();
        if st.rev == rev {
            st.manifest_json = Some((rev, body.clone()));
        }
        Some(body)
    }

    // ───────────────────────── operations (control.rs and hot reload) ─────────────────────────

    fn get(&self, id: &str) -> anyhow::Result<Arc<Ext>> {
        self.exts.lock().unwrap().get(id).cloned().ok_or_else(|| crate::services::NotFound(format!("unknown extension {id:?}")).into())
    }

    pub async fn toggle(&self, id: &str, enabled: bool) -> anyhow::Result<()> {
        let ext = self.get(id)?;
        if id == SHELL && !enabled {
            anyhow::bail!("the {id} extension holds the Extensions panel and cannot be disabled");
        }
        let key = format!("config/ext/{id}");
        let mut cfg = self.kv.get(&key).await.and_then(|v| v.as_object().cloned()).unwrap_or_default();
        cfg.insert("enabled".into(), json!(enabled));
        self.kv.put(&key, &Value::Object(cfg)).await?;
        let sup = {
            let mut st = ext.st.lock().unwrap();
            st.enabled = enabled_value(id, &st.manifest, Some(enabled));
            st.sup.clone()
        };
        if let Some(s) = sup {
            s.reset_backoff();
        }
        info!("extension {id} {}", if enabled { "enabled" } else { "disabled" });
        self.apply(&ext, false).await;
        Ok(())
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
        let rec = manifest::read_manifest(&dir_path, &dir_name).map_err(|e| anyhow::anyhow!("manifest error: {e}"))?;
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
        self.apply(&ext, true).await;
        Ok(())
    }

    pub async fn shutdown(&self) {
        *self.shutting_down.lock().unwrap() = true;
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
        for e in self.exts.lock().unwrap().values() {
            let st = e.st.lock().unwrap();
            known.insert(st.dir_name.clone(), e.clone());
        }
        let mut rescan = false;
        for dir_name in changes.keys() {
            let gone = match known.get(dir_name) {
                None => true,
                Some(e) => !e.st.lock().unwrap().dir_path.join("manifest.json").exists(),
            };
            if gone {
                rescan = true;
                known.remove(dir_name);
            }
        }
        if rescan {
            self.scan(false).await;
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
                cmd.args(&spec.args)
                    .current_dir(&m.cfg.home)
                    .env_clear()
                    .envs(m.child_env(&e1, &spec))
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .kill_on_drop(true);
                crate::supervisor::detach(&mut cmd);
                Ok(cmd)
            }),
            on_spawn: Box::new(move |child, restart| {
                let Some(m) = m2.upgrade() else { return };
                let id = e2.id.clone();
                if let Some(out) = child.stdout.take() {
                    let id = id.clone();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(out).lines();
                        while let Ok(Some(l)) = lines.next_line().await {
                            info!("[{id}] {l}");
                        }
                    });
                }
                if let Some(err) = child.stderr.take() {
                    let ext = e2.clone();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(err).lines();
                        while let Ok(Some(l)) = lines.next_line().await {
                            error!("[{}] {l}", ext.id);
                            let mut st = ext.st.lock().unwrap();
                            st.stderr_tail.push_back(l);
                            if st.stderr_tail.len() > 30 {
                                st.stderr_tail.pop_front();
                            }
                        }
                    });
                }
                {
                    let mut st = e2.st.lock().unwrap();
                    st.stdin = child.stdin.take();
                    st.status = if restart { "restarting" } else { "starting" }.into();
                    st.stderr_tail.clear();
                    st.started_at = now_ms();
                    st.pid = child.id().unwrap_or(0);
                }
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
                !*m.shutting_down.lock().unwrap() && current && enabled
            }),
            graceful: Box::new(move || {
                if let Some(m) = m5.upgrade() {
                    let s = m.session.clone();
                    let key = format!("ext/{}/shutdown", e5.id);
                    tokio::spawn(async move {
                        let _ = s.put(key, "null").encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await;
                    });
                }
                e5.st.lock().unwrap().stdin = None; // closing stdin: EOF tells the backend to stop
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
        let config = match man.field("config") {
            Value::Null => json!({}),
            v => v.clone(),
        };
        let info = json!({
            "id": ext.id, "name": man.name(&ext.id), "version": man.version(),
            "dir": dir, "backendPath": spec.entry, "runtime": spec.runtime, "config": config,
            "i18n": man.field("i18n"), "locales": manifest::locale_langs(&dir),
        });
        let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !k.starts_with("STUDIO_EXTENSION")).collect();
        let c = &self.cfg;
        env.extend([
            ("STUDIO_EXTENSION".into(), info.to_string()),
            ("STUDIO_ZENOH_URL".into(), format!("tcp/127.0.0.1:{}", c.zenoh_port)),
            ("STUDIO_ZENOH_WS_URL".into(), format!("ws/127.0.0.1:{}", c.ws_port)),
            ("STUDIO_KV_PREFIX".into(), c.kv_prefix.clone()),
            ("STUDIO_FILES_DIR".into(), c.files_dir.to_string_lossy().into_owned()),
            ("STUDIO_FILES_TOKEN".into(), self.files_token(&ext.id)),
            ("STUDIO_HTTP_URL".into(), format!("http://127.0.0.1:{}", c.port)),
            ("STUDIO_HOME".into(), c.home.to_string_lossy().into_owned()),
        ]);
        if c.udp_port != 0 {
            // A native backend may use the UDP link instead of TCP (the Node SDK cannot: zenoh-ts is WebSocket).
            env.push(("STUDIO_ZENOH_UDP_URL".into(), format!("udp/127.0.0.1:{}", c.udp_port)));
        }
        env
    }

    fn on_ready(&self, id: &str, pid: u32) {
        let Some(ext) = self.exts.lock().unwrap().get(id).cloned() else { return };
        let recovered = {
            let mut st = ext.st.lock().unwrap();
            if (st.status != "starting" && st.status != "restarting") || (pid != 0 && st.pid != 0 && pid != st.pid) {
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
            st.stdin = None;
            st.pid = 0;
            let mut why = String::new();
            let mut how = String::new();
            let mut write = true;
            if e.reason == Reason::Stopped || shutting {
                st.status = if st.enabled { "stopped" } else { "disabled" }.into();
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

/// The effective enable state for one config value: the shell is always enabled; otherwise the config decides,
/// and an unset value falls back to the manifest's "enabled" default.
fn enabled_value(id: &str, man: &Manifest, cfg: Option<bool>) -> bool {
    if id == SHELL {
        return true;
    }
    cfg.unwrap_or_else(|| man.enabled_default())
}
