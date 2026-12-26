//! Wiring and lifecycle: the Zenoh router (bus, storage, queryables), HTTP (UI delivery, files, extension mounts,
//! /api/info), persistence and the extension process manager. Each part lives in its own file.
use crate::config::Config;
use crate::ext::Manager;
use crate::files::FileStore;
use crate::kv::Kv;
use crate::persist::Persist;
use crate::{error, info, warn};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::sync::Arc;

pub struct Hub {
    pub cfg: Arc<Config>,
    pub session: zenoh::Session,
    pub ext: Arc<Manager>,
    pub catalog: Arc<crate::catalog::Catalog>,
    pub files: FileStore,
    mdns: bool,
}

impl Hub {
    /// GET /api/info: how to reach the bus (the WebSocket port, the session namespace), the hub's clock and address.
    pub fn info(&self) -> Value {
        json!({
            "version": self.cfg.version, "runtime": "rust", "packaged": self.cfg.packaged,
            "host": format!("{}.local", self.cfg.mdns_name), "port": self.cfg.port, "mdns": self.mdns,
            "addresses": crate::mdns::lan_addresses(), "time": crate::events::now_ms() as u64,
            "name": self.cfg.name, "site": self.cfg.site, "rank": self.cfg.rank,
            "zenoh": {
                "version": "1.10.2",
                "zid": self.session.zid().to_string(),
                "port": self.cfg.zenoh_port, "websocketPort": self.cfg.ws_port,
                "restPort": if self.cfg.rest_port != 0 { json!(self.cfg.rest_port) } else { Value::Null },
                "namespace": self.cfg.namespace,
            },
        })
    }
}

fn bind(host: &str, port: u16, what: &str, hint: &str) -> Result<std::net::TcpListener> {
    std::net::TcpListener::bind((host, port)).with_context(|| format!("{what} port {port} is not available (another hub running?). {hint}"))
}

/// Starts the hub and runs until `stop` resolves, then shuts down in order.
pub async fn run(mut cfg: Config, stop: impl std::future::Future<Output = ()> + Send + 'static) -> Result<()> {
    use futures::FutureExt;
    let stop = stop.boxed().shared();
    for d in [&cfg.data_dir, &cfg.files_dir] {
        std::fs::create_dir_all(d)?;
    }

    // Bind the HTTP port first, so a port conflict never leaves processes behind. Zenoh's ports are checked here
    // too (0 picks a free one): the router binds them itself, and a clear message beats a plugin panic.
    let http = bind(&cfg.bind, cfg.port, "HTTP", "Set PORT or --port to choose another")?;
    cfg.port = http.local_addr()?.port();
    for (port, what, hint) in [(&mut cfg.zenoh_port, "Zenoh", "Set ZENOH_PORT or --zenoh-port"), (&mut cfg.ws_port, "Zenoh WebSocket", "Set ZENOH_WS_PORT or --ws-port")] {
        let l = bind(&cfg.zenoh_host, *port, what, hint)?;
        *port = l.local_addr()?.port();
    }
    if cfg.rest_port != 0 {
        let l = bind(&cfg.zenoh_host, cfg.rest_port, "Zenoh REST", "Set ZENOH_REST_PORT or --rest-port (0 turns it off)")?;
        cfg.rest_port = l.local_addr()?.port();
    }
    let cfg = Arc::new(cfg);
    // Extensions start one after another, so what the first one waits for, all of them do: the node is looked up
    // while the router and the saved state come up.
    if !cfg.remote() {
        let node = cfg.node_bin.clone();
        std::thread::spawn(move || crate::runtime::find_node(node.as_deref()));
    }

    let router = crate::router::start(&cfg).await?;
    let session = router.session.clone();
    crate::router::wait_for_storage(&session, &cfg).await?;
    let kv = Kv::new(session.clone());
    let domains = crate::router::Domains::new(&router, &cfg);

    let pers = Persist::new(cfg.data_dir.join("state"), cfg.save_every, crate::persist::Replicas { on: cfg.kv_replicate, retention: cfg.retention }, kv.clone());
    let catalog = crate::catalog::Catalog::new(cfg.clone(), kv.clone(), domains.clone(), pers.clone());
    let ext = Manager::new(cfg.clone(), kv.clone(), pers.clone(), domains.clone(), catalog.clone());
    // A signal during startup (the reconnect wait after a crash can take seconds) cuts it short at once; the stop
    // itself runs when startup is over.
    tokio::spawn({
        let (stop, ext) = (stop.clone(), ext.clone());
        async move {
            stop.await;
            ext.stopping();
        }
    });
    pers.load().await;
    // The extra domains (--domain): stored, saved and restored like an extension's, with no extension.
    domains.ensure_all(cfg.domains.iter().cloned()).await;
    for d in &cfg.domains {
        if let Err(e) = domains.ensure(d).await {
            error!("domain {d}: {e}");
        }
        pers.register(d, crate::manifest::Ephemeral::default());
        pers.restore(d).await;
    }
    // The show clock first: backends and stations sample it as soon as they connect.
    // An agent at a remote site takes no part in the clock election (docs/MESH.md "Sites").
    let clock = if cfg.remote() { None } else { Some(crate::clock::start(session.clone(), cfg.rank).await?) };
    let _follow = crate::clock::follow(session.clone());
    let control = crate::control::add_control_service(ext.clone(), catalog.clone()).await?;
    crate::show::add(&control, kv.clone(), pers.clone(), cfg.clone()).await?;
    let files = FileStore { root: cfg.files_dir.clone(), max_bytes: cfg.files_max_bytes, session: session.clone(), ext: ext.clone(), bus: Default::default(), hashes: Default::default(), agent: Default::default(), gone: Arc::new(crate::gone::Gone::open(cfg.data_dir.join("files-deleted.json"), cfg.namespace.clone())) };
    let name = crate::mdns::start(cfg.clone(), clock.as_ref().map(|c| c.leads.clone()));
    let hub = Arc::new(Hub { cfg: cfg.clone(), session: session.clone(), ext: ext.clone(), catalog: catalog.clone(), files, mdns: name.is_some() });
    // How a page that loses its hub finds the others (public/other-hubs.js).
    control
        .serve_read(&format!("hub/agent/{}", session.zid()), {
            let hub = hub.clone();
            move |_| std::future::ready(Ok(hub.info()))
        })
        .await?;

    http.set_nonblocking(true)?;
    let listener = tokio::net::TcpListener::from_std(http)?;
    let app = axum::Router::new().fallback({
        let hub = hub.clone();
        move |req: axum::extract::Request| {
            let hub = hub.clone();
            async move { crate::http::handle(hub, req).await }
        }
    });
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        let r = axum::serve(listener, app).with_graceful_shutdown(async {
            let _ = stop_rx.await;
        });
        if let Err(e) = r.await {
            error!("HTTP server: {e}");
        }
    });

    // Persistence follows the KV from before the extensions start, so a write made while they start (an operator
    // enabling one) is saved. Its first deliveries are the values load() and each extension's restore put back,
    // which it already holds, so restoring arms no save.
    pers.start().await?;
    let found = ext.prepare().await?;
    // Nodes on the mesh, and the admitted ones' storages: after the scan, which tells installed extensions apart.
    catalog.start().await?;
    // The hub's name says its state is back: every domain has its storage and its saved keys. A client takes this
    // storage's word for a missing key only from here on (public/bus-client.js), so nothing on air vanishes while a
    // crashed hub comes back, and a backend that outlived the last run writes its keys again.
    control.name("studio-agent").await?;
    // The files folder on the bus, for the output nodes that mirror media from it.
    hub.files.serve_bus(&cfg.name).await?;
    // What was deleted is kept for a day, or until its space is needed.
    tokio::spawn({
        let hub = hub.clone();
        async move { hub.files.follow_trash().await }
    });
    // Last, since it may wait for the backends of a run that crashed.
    ext.start(found).await?;
    // The library, and the folders `config/files` names, copied from the other agents (docs/MESH.md "Files"): after the
    // extensions, which say what the library is.
    tokio::spawn({
        let (hub, kv, cfg) = (hub.clone(), kv.clone(), cfg.clone());
        async move { hub.files.follow_pulls(kv, cfg).await }
    });

    let mut urls = vec![format!("http://localhost:{}", cfg.port)];
    for a in crate::mdns::lan_addresses() {
        urls.push(format!("http://{a}:{}", cfg.port));
    }
    if hub.mdns {
        urls.push(format!("http://{}.local:{}", cfg.mdns_name, cfg.port));
    }
    info!(
        "\x1b[1mStudio Hub v{}\x1b[0m ready (Zenoh 1.10.2 router {} on tcp/{}, ws {}, rest {}, KV by domain, namespace {}, mDNS: {})",
        cfg.version,
        session.zid(),
        cfg.zenoh_port,
        cfg.ws_port,
        if cfg.rest_port != 0 { cfg.rest_port.to_string() } else { "off".into() },
        cfg.namespace.as_deref().unwrap_or("none"),
        if hub.mdns { "on" } else { "off" }
    );
    if cfg.remote() {
        info!("site {}: remote operators only (no clock, no backends, no extension domains: the venue's are read)", cfg.site);
    }
    if cfg.packaged {
        let own = cfg.own_ext_dir.as_ref().unwrap_or(&cfg.ext_dir);
        info!("  data: {} · files: {} · ext: {}", cfg.data_dir.display(), cfg.files_dir.display(), own.display());
    }
    for u in urls {
        info!("  → {u}");
    }

    stop.await;
    info!("shutting down…");
    if tokio::time::timeout(std::time::Duration::from_secs(5), ext.shutdown()).await.is_err() {
        warn!("extensions did not stop within 5 s (the next start waits for those still running)");
    } else {
        ext.clean_exit();
    }
    pers.flush().await;
    if let Some(name) = name {
        name.stop();
    }
    let _ = stop_tx.send(());
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), server).await;
    let _ = session.close().await;
    drop(router);
    Ok(())
}
