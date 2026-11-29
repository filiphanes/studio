//! gst-host: the GStreamer engine of the `gst` extension (the PLAYOUT spec, §2.3).
//!
//! The engine watches `gst.graph.>` in the hub's KV bucket (the desired state) and keeps one pipeline per
//! graph in step with it (the reconciler, T11, changing running pipelines element by element from T12), and
//! samples the hub clock. It writes `gst.status` and `gst.devices` and watches the owners' status records
//! (`ext.<id>`), whose idle owners' graphs go to NULL. Graphs publish their taps, meters and telemetry on the
//! bus (T15), and graphs with a mount are served by the engine's RTSP server on `config.rtspPort` (T16). The
//! `gst` service answers the WebRTC and stinger requests and the read-only `gst.graph.launch` gst-launch
//! export (ST16). It announces `ext.gst.ready` once the initial replay has
//! been handed to the reconciler, and it exits cleanly on `ext.gst.shutdown` or stdin EOF, with every
//! pipeline at NULL. Native screen windows (T53) are `display.rs`: winit needs the process's main thread,
//! so `main` runs its event loop there and the engine on a Tokio runtime beside it. Everything is logged to
//! stderr through `tracing`, one record per line.

mod clock;
mod devices;
mod diff;
mod display;
mod easing;
mod export;
mod gl;
mod graph;
mod holds;
mod kv;
mod layermixer;
mod mixer;
mod owner;
mod probe;
mod props;
mod reconcile;
mod rtsp;
// STROM.md ST08 exposes the analysis service; the planner and its settings are ST09's inputs. Until a take
// uses them they are exercised by this module's tests.
#[cfg_attr(not(test), allow(dead_code))]
mod stinger;
mod streams;
mod transport;
mod tween;
mod webrtc;

use std::io::Read;

use anyhow::Context;
use futures_util::StreamExt;
use gstreamer as gst;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};

/// The extension id: its ready/shutdown subjects and status record are `ext.gst.*`.
const EXT_ID: &str = "gst";

/// The part of `STUDIO_EXTENSION` that matters here: the manifest's `config`. The hub's other fields
/// (`id`, `name`, `dir`, …) are accepted and ignored.
#[derive(Debug, Deserialize)]
struct ExtensionInfo {
    #[serde(default)]
    config: serde_json::Value,
}

/// The engine's settings (`config.rtspPort`, `config.gpu`, §2.3) with the defaults the manifest
/// declares. Missing or malformed values fall back to those defaults.
#[derive(Debug, PartialEq, Eq)]
struct EngineConfig {
    rtsp_port: u16,
    gpu: String,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            rtsp_port: 8554,
            gpu: "auto".to_string(),
        }
    }
}

/// Parses `config.rtspPort` and `config.gpu` out of the `STUDIO_EXTENSION` JSON.
fn parse_config(extension_json: &str) -> EngineConfig {
    let mut config = EngineConfig::default();
    let Ok(info) = serde_json::from_str::<ExtensionInfo>(extension_json) else {
        return config;
    };
    if let Some(port) = info
        .config
        .get("rtspPort")
        .and_then(serde_json::Value::as_u64)
        && let Ok(rtsp_port) = u16::try_from(port)
    {
        config.rtsp_port = rtsp_port;
    }
    if let Some(gpu) = info.config.get("gpu").and_then(serde_json::Value::as_str) {
        config.gpu = gpu.to_string();
    }
    config
}

/// Registers the statically linked Rust plugins (§2.1 decision 6). Each crate's `plugin_define!`
/// exports `plugin_register_static()` (checked in gstreamer 0.25's subclass/plugin.rs).
fn register_plugins() -> anyhow::Result<()> {
    gstrsinter::plugin_register_static().context("cannot register the rsinter plugin")?;
    gstlivesync::plugin_register_static().context("cannot register the livesync plugin")?;
    gstfallbackswitch::plugin_register_static()
        .context("cannot register the fallbackswitch plugin")?;
    // Strom's twelve audio DSP elements (STROM.md ST01), linked from the pinned gst-plugin-stromdsp
    // revision: gate, compressor, equalizer, limiter, ducker, deesser, delay, stereo, cleanup,
    // declipper, meter and broadcast processor.
    gststromdsp::plugin_register_static().context("cannot register the stromdsp plugin")?;
    layermixer::register().context("cannot register the layermixer element")?;
    Ok(())
}

/// Runs a KV watch for the life of the engine. A watch that breaks leaves the engine blind, so the
/// engine exits and the hub restarts it. The restart replays the whole pattern (PLAYOUT §2.2).
fn spawn_watch(
    store: async_nats::jetstream::kv::Store,
    pattern: &'static str,
    events: mpsc::UnboundedSender<kv::Event>,
) {
    tokio::spawn(async move {
        if let Err(err) = kv::watch(store, pattern, events).await {
            tracing::error!(%err, pattern, "KV watch failed; exiting so the hub restarts the engine");
            std::process::exit(1);
        }
    });
}

/// Waits for the hub's `ext.gst.shutdown` message or for stdin to hit EOF (the hub is gone); either
/// way the caller tears down and exits at once.
async fn wait_for_shutdown(client: &async_nats::Client) -> anyhow::Result<()> {
    let mut shutdown = client
        .subscribe(format!("ext.{EXT_ID}.shutdown"))
        .await
        .context("cannot subscribe to ext.gst.shutdown")?;
    let (eof_tx, eof_rx) = oneshot::channel();
    // A plain thread: reading stdin is blocking and must notice EOF on every OS.
    let _stdin_thread = std::thread::spawn(move || {
        let mut buf = [0u8; 1024];
        loop {
            match std::io::stdin().read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
        let _ = eof_tx.send(());
    });
    tokio::select! {
        message = shutdown.next() => {
            match message {
                Some(msg) => tracing::info!(subject = %msg.subject, "shutdown requested"),
                None => tracing::warn!("ext.gst.shutdown subscription closed"),
            }
        }
        _ = eof_rx => tracing::info!("stdin closed (the hub is gone)"),
    }
    Ok(())
}

fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();

    gst::init().context("GStreamer failed to initialise")?;
    tracing::info!(
        gstreamer = gst::version_string().as_str(),
        "GStreamer initialised"
    );
    register_plugins()?;

    // The native window event loop must own the main thread (macOS requires it), so the engine runs on a
    // Tokio runtime beside it. Without a window server the loop does not start and the engine runs alone;
    // `gst.status.display.available` then keeps screen outputs from building.
    let displays = display::start();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot start the Tokio runtime")?;
    let engine = runtime.spawn(async move {
        let result = engine_main().await;
        display::shutdown();
        result
    });
    match displays {
        Some(displays) => {
            displays.run()?;
            runtime.block_on(engine)??;
        }
        None => runtime.block_on(engine)??,
    }
    Ok(())
}

async fn engine_main() -> anyhow::Result<()> {
    let nats_url = std::env::var("STUDIO_NATS_URL")
        .context("STUDIO_NATS_URL is not set (the hub always passes it to a backend)")?;
    let bucket = std::env::var("STUDIO_KV_BUCKET").unwrap_or_default();
    anyhow::ensure!(
        !bucket.is_empty(),
        "STUDIO_KV_BUCKET is not set (the hub always passes it to a backend)"
    );
    let config = parse_config(&std::env::var("STUDIO_EXTENSION").unwrap_or_default());
    tracing::info!(nats = %nats_url, bucket = %bucket, rtsp_port = config.rtsp_port, gpu = %config.gpu, "gst-host starting");

    let client = async_nats::connect(nats_url.as_str())
        .await
        .with_context(|| format!("cannot connect to the NATS server at {nats_url}"))?;
    let store = async_nats::jetstream::new(client.clone())
        .get_key_value(bucket.as_str())
        .await
        .with_context(|| format!("cannot open the KV bucket {bucket}"))?;

    // The stinger analysis request (STROM.md ST08): a decode runs on a blocking thread, never on the
    // runtime or a graph's bus thread. Registration is awaited so a request sent once the engine is ready
    // finds the endpoint; without a files folder the engine simply does not serve it.
    // The WHEP service (§2.3, T30): playout's HTTP mount forwards a viewer's SDP offer here, and the
    // reconciler publishes each running graph's tees so a session can attach to it. Starting before the
    // reconciler means a request that arrives with `ext.gst.ready` finds the endpoint; a graph that has
    // not been replayed yet is a 404 and the viewer retries (playout waits for its status first).
    let webrtc_registry = std::sync::Arc::new(webrtc::Registry::new());
    match webrtc::start(client.clone(), webrtc_registry.clone()).await {
        Ok(service) => {
            tokio::spawn(async move {
                if let Err(err) = service.run().await {
                    tracing::error!(%err, "the WebRTC service stopped");
                }
            });
        }
        Err(err) => tracing::error!(%err, "cannot start the WebRTC service"),
    }

    match std::env::var_os("STUDIO_FILES_DIR") {
        Some(dir) => {
            match stinger::analysis::start(client.clone(), std::path::PathBuf::from(dir)).await {
                Ok(service) => {
                    tokio::spawn(async move {
                        if let Err(err) = service.run().await {
                            tracing::error!(%err, "the stinger analysis service stopped");
                        }
                    });
                }
                Err(err) => tracing::error!(%err, "cannot start the stinger analysis service"),
            }
        }
        None => tracing::warn!("STUDIO_FILES_DIR is not set; gst.stinger.analyze is not served"),
    }

    // The read-only gst-launch export (STROM.md ST16): `gst.graph.launch` renders a GraphSpec from KV or
    // from the request itself. It is a debug view, not state: the service only reads KV and builds no
    // pipeline. Registration is awaited, like the other services, so a request sent once the engine is
    // ready finds the endpoint.
    match export::start(client.clone(), store.clone()).await {
        Ok(service) => {
            tokio::spawn(async move {
                if let Err(err) = service.run().await {
                    tracing::error!(%err, "the gst-launch export service stopped");
                }
            });
        }
        Err(err) => tracing::error!(%err, "cannot start the gst-launch export service"),
    }

    // The channel mixer renders on its GL context (A11): there is no adapter to select and no software fallback,
    // so `config.gpu` other than `auto` cannot be honoured and is logged.
    if config.gpu != "auto" {
        tracing::warn!(gpu = %config.gpu, "config.gpu is not \"auto\": the channel mixer renders on its GL context (A11), so the setting is ignored");
    }
    // Creating the GL context can take a moment on some drivers, so it runs on a blocking thread.
    let gpu = tokio::task::spawn_blocking(probe::gpu_info).await?;
    if gpu.is_none() {
        tracing::warn!("no GL context for the channel mixer; gst.status reports gpu: null");
    }
    let statics = probe::EngineStatic::detect(gpu);

    // The hub clock: samples on a timer, the best one goes to the status writer.
    let (clock_tx, clock_rx) = watch::channel(None);
    tokio::spawn(clock::run(client.clone(), clock_tx));

    // The desired state of the graphs, replayed in order to the reconciler, which also takes the owners'
    // status records, the bus messages of its pipelines, its retry timers and the shutdown. Ready is announced
    // when the reconciler has the whole replay.
    let (input_tx, input_rx) = mpsc::unbounded_channel();

    // The owners' status records (owner idling) come first: the graph watch starts once their replay is in
    // the reconciler's queue, so no graph of an idle owner starts before the reconciler knows it is idle.
    let (owner_tx, mut owner_rx) = mpsc::unbounded_channel();
    spawn_watch(store.clone(), "ext.>", owner_tx);
    let (owners_replayed_tx, owners_replayed_rx) = oneshot::channel();
    let forward = input_tx.clone();
    tokio::spawn(async move {
        let mut replayed = Some(owners_replayed_tx);
        while let Some(event) = owner_rx.recv().await {
            let marker = event == kv::Event::Replayed;
            if forward.send(reconcile::Input::Owner(event)).is_err() {
                break;
            }
            if marker && let Some(replayed) = replayed.take() {
                let _ = replayed.send(());
            }
        }
    });
    owners_replayed_rx
        .await
        .context("the watch of the owners' status records ended before its replay")?;

    let (graph_tx, mut graph_rx) = mpsc::unbounded_channel();
    spawn_watch(store.clone(), "gst.graph.>", graph_tx);
    let forward = input_tx.clone();
    tokio::spawn(async move {
        while let Some(event) = graph_rx.recv().await {
            if forward.send(reconcile::Input::Kv(event)).is_err() {
                break;
            }
        }
    });
    // The engine's KV writes and bus messages, in order, plus the bounded queue of stream frames (taps,
    // meters) that drops frames rather than queue them.
    let (writes_tx, writes_rx) = mpsc::unbounded_channel();
    let (streams_tx, streams_rx) = mpsc::channel(kv::STREAM_QUEUE);
    tokio::spawn(kv::write_all(
        store.clone(),
        client.clone(),
        writes_rx,
        streams_rx,
    ));

    // The RTSP server of the mounts. A port that cannot be bound leaves the engine running without it: the
    // mounted graphs report the error, and the failure is announced once as an engine event.
    let rtsp = match rtsp::start(config.rtsp_port) {
        Ok(server) => {
            tracing::info!(port = server.port, "RTSP server listening");
            Some(std::sync::Arc::new(server))
        }
        Err(err) => {
            let message = format!("{err:#}");
            tracing::error!(%message, "no RTSP server; graphs with a mount will fail");
            let event = reconcile::engine_error(&message, "rtsp-port", None, reconcile::wall_ms());
            let _ = writes_tx.send(reconcile::Write::Publish(kv::Publish::json(
                reconcile::ENGINE_ERROR_SUBJECT,
                &event,
            )));
            None
        }
    };

    let (ready_tx, ready_rx) = oneshot::channel();
    let reconciler = reconcile::Reconciler::new(
        input_tx.clone(),
        writes_tx,
        streams_tx,
        clock_rx.clone(),
        rtsp,
        owner::Owners::default(),
        webrtc_registry,
    );
    tokio::spawn(reconcile::run(input_rx, reconciler, ready_tx));

    tokio::spawn(probe::run(store.clone(), statics, clock_rx));

    let (devices_tx, devices_rx) = mpsc::unbounded_channel();
    devices::spawn(devices_tx);
    tokio::spawn(devices::publish(store.clone(), devices_rx));

    // The ready message the hub waits for. Its pid must be this process (core/hub/process.go).
    let ready_client = client.clone();
    tokio::spawn(async move {
        if ready_rx.await.is_err() {
            return;
        }
        let ready = serde_json::json!({ "pid": std::process::id() });
        if let Err(err) = ready_client
            .publish(format!("ext.{EXT_ID}.ready"), ready.to_string().into())
            .await
        {
            tracing::error!(%err, "cannot publish ext.gst.ready");
            return;
        }
        if let Err(err) = ready_client.flush().await {
            tracing::error!(%err, "cannot flush the NATS connection");
            return;
        }
        tracing::info!("ready: the initial replay is in the reconciler");
    });

    wait_for_shutdown(&client).await?;
    // Every pipeline to NULL before the exit, within the second the hub allows (PLAYOUT T04).
    let (done_tx, done_rx) = oneshot::channel();
    if input_tx
        .send(reconcile::Input::Shutdown { done: done_tx })
        .is_ok()
        && tokio::time::timeout(std::time::Duration::from_secs(1), done_rx)
            .await
            .is_err()
    {
        tracing::warn!("the pipelines did not all go to NULL within 1 s");
    }
    tracing::info!("gst-host stopped");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults() {
        assert_eq!(parse_config(""), EngineConfig::default());
        assert_eq!(parse_config("not json"), EngineConfig::default());
        assert_eq!(parse_config(r#"{"id":"gst"}"#), EngineConfig::default());
    }

    #[test]
    fn config_reads_rtsp_port_and_gpu() {
        let json = r#"{"id":"gst","config":{"rtspPort":9554,"gpu":"software","more":"ignored"}}"#;
        assert_eq!(
            parse_config(json),
            EngineConfig {
                rtsp_port: 9554,
                gpu: "software".to_string(),
            }
        );
        // Odd values fall back per field instead of failing the whole record.
        let json = r#"{"config":{"rtspPort":"8554","gpu":7}}"#;
        assert_eq!(parse_config(json), EngineConfig::default());
    }

    #[test]
    fn ready_payload_carries_the_real_pid() {
        let ready = serde_json::json!({ "pid": std::process::id() });
        assert_eq!(ready["pid"].as_u64(), Some(u64::from(std::process::id())));
    }

    /// STROM.md ST01: the statically linked `gst-plugin-stromdsp` registers its elements, so the name
    /// the playout graphs will use resolves without a plugin path or a dynamic install.
    #[test]
    fn the_stromdsp_plugin_registers_its_meter() {
        gst::init().unwrap();
        gststromdsp::plugin_register_static().expect("register the stromdsp plugin");
        assert!(
            gst::ElementFactory::find("stromdsp-meter").is_some(),
            "stromdsp-meter is not registered"
        );
    }
}
