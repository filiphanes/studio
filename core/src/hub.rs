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
    pub files: FileStore,
    /// The WebTransport listener for browsers (None when --wt-port 0).
    pub wt: Option<crate::webtransport::WebTransport>,
    mdns: bool,
}

impl Hub {
    /// GET /api/info: how to reach the bus (the WebSocket port, the session namespace), the hub's clock and address.
    pub fn info(&self) -> Value {
        json!({
            "version": self.cfg.version, "runtime": "rust", "packaged": self.cfg.packaged,
            "host": format!("{}.local", self.cfg.mdns_name), "port": self.cfg.port, "mdns": self.mdns,
            "addresses": crate::mdns::lan_addresses(), "time": crate::events::now_ms() as u64,
            "zenoh": {
                "version": "1.10.2",
                "zid": self.session.zid().to_string(),
                "port": self.cfg.zenoh_port, "websocketPort": self.cfg.ws_port,
                // Native Zenoh for browsers over WebTransport: https://<host>:<port><path>, trusting the certificate
                // by its SHA-256 (serverCertificateHashes). Renewed every few days: read it before each connection.
                "webtransport": match &self.wt {
                    Some(wt) => json!({ "port": wt.port, "path": crate::webtransport::PATH, "certificateHash": wt.certificate_hash() }),
                    None => Value::Null,
                },
                "udpPort": if self.cfg.udp_port != 0 { json!(self.cfg.udp_port) } else { Value::Null },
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
pub async fn run(mut cfg: Config, stop: impl std::future::Future<Output = ()>) -> Result<()> {
    for d in [&cfg.data_dir, &cfg.files_dir] {
        std::fs::create_dir_all(d)?;
    }
    // Content shipped with a release executable (the OGraf graphics) is copied into files/ once per version.
    match crate::home::seed_files(&cfg.root.join("files"), &cfg.files_dir, &cfg.version) {
        Ok(n) if n > 0 => info!("seeded {n} bundled files into {}", cfg.files_dir.display()),
        Err(e) => warn!("could not seed bundled files: {e}"),
        _ => {}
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
    if cfg.udp_port != 0 {
        let l = std::net::UdpSocket::bind((cfg.zenoh_host.as_str(), cfg.udp_port))
            .with_context(|| format!("Zenoh UDP port {} is not available (another hub running?). Set ZENOH_UDP_PORT or --zenoh-udp-port (0 turns it off)", cfg.udp_port))?;
        cfg.udp_port = l.local_addr()?.port();
    }
    // WebTransport is optional (browsers fall back to the WebSocket): a busy port turns it off with a warning.
    let wt_socket = match cfg.wt_port {
        0 => None,
        port => match std::net::UdpSocket::bind((cfg.zenoh_host.as_str(), port)) {
            Ok(s) => {
                cfg.wt_port = s.local_addr()?.port();
                Some(s)
            }
            Err(e) => {
                warn!("WebTransport off: UDP port {port} is not available ({e}). Set ZENOH_WT_PORT or --wt-port (0 turns it off)");
                cfg.wt_port = 0;
                None
            }
        },
    };
    let cfg = Arc::new(cfg);

    let router = crate::router::start(&cfg).await?;
    let session = router.session.clone();
    crate::router::wait_for_storage(&session, &cfg).await?;
    let kv = Kv::new(session.clone());
    kv.track().await?;

    let pers = Persist::new(cfg.data_dir.join("state.json"), cfg.save_every, kv.clone());
    let ext = Manager::new(cfg.clone(), kv.clone(), pers.clone());
    pers.load().await;
    if let Ok(Value::Object(layouts)) = serde_json::from_str::<Value>(crate::control::DEFAULT_LAYOUTS) {
        for (id, layout) in layouts {
            let key = format!("layout/{id}");
            if kv.entry(&key).await.is_none() {
                let _ = kv.put(&key, &layout).await;
            }
        }
    }
    let _control = crate::control::add_control_service(ext.clone()).await?;
    let files = FileStore { root: cfg.files_dir.clone(), max_bytes: cfg.files_max_bytes, session: session.clone(), ext: ext.clone() };
    let wt = wt_socket.and_then(|s| match crate::webtransport::start(&cfg, s) {
        Ok(wt) => Some(wt),
        Err(e) => {
            warn!("WebTransport off: {e:#}");
            None
        }
    });
    let mdns_daemon = crate::mdns::start(&cfg);
    let hub = Arc::new(Hub { cfg: cfg.clone(), session: session.clone(), ext: ext.clone(), files, wt, mdns: mdns_daemon.is_some() });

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

    ext.init().await?;
    // Persistence follows the KV only after every extension's saved keys are back: its first deliveries are the
    // values load() already holds, so restoring at boot arms no save.
    pers.start().await?;

    let mut urls = vec![format!("http://localhost:{}", cfg.port)];
    for a in crate::mdns::lan_addresses() {
        urls.push(format!("http://{a}:{}", cfg.port));
    }
    if hub.mdns {
        urls.push(format!("http://{}.local:{}", cfg.mdns_name, cfg.port));
    }
    info!(
        "\x1b[1mStudio Hub v{}\x1b[0m ready (Zenoh 1.10.2 router {} on tcp/{}, ws {}, webtransport {}, rest {}, KV {}/**, namespace {}, mDNS: {})",
        cfg.version,
        session.zid(),
        cfg.zenoh_port,
        cfg.ws_port,
        hub.wt.as_ref().map_or("off".into(), |wt| wt.port.to_string()),
        if cfg.rest_port != 0 { cfg.rest_port.to_string() } else { "off".into() },
        crate::config::KV_PREFIX,
        cfg.namespace.as_deref().unwrap_or("none"),
        if hub.mdns { "on" } else { "off" }
    );
    if cfg.packaged {
        info!("  data: {} · files: {} · ext: {}", cfg.data_dir.display(), cfg.files_dir.display(), cfg.ext_dir.display());
    }
    for u in urls {
        info!("  → {u}");
    }

    stop.await;
    info!("shutting down…");
    if tokio::time::timeout(std::time::Duration::from_secs(5), ext.shutdown()).await.is_err() {
        warn!("extensions did not stop within 5 s");
    }
    pers.flush().await;
    if let Some(d) = mdns_daemon {
        let _ = d.shutdown();
    }
    let _ = stop_tx.send(());
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), server).await;
    let _ = session.close().await;
    drop(router);
    Ok(())
}
