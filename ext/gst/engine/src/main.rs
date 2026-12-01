//! gst-host: the GStreamer engine of the `gst` extension (GST.md).
//!
//! The engine watches three KV namespaces — `gst.producer.>`, `gst.channel.>` and `gst.consumer.>` — and keeps
//! one pipeline (or, for a mounted consumer, one RTSP media) per primitive in step with its spec, on one shared
//! `SystemClock`, base time and GL display/context (`engine_context.rs`). Producers (`producer.rs`) wrap a
//! `gst-launch` source and publish normalized `prod=<id>=v|a`; Channels (`channel.rs`) own a fixed
//! `glvideomixer`/`audiomixer` backbone and hot-plug layer branches; Consumers (`consumer.rs`) read a channel's
//! mix into an output chain or a native window. The manager is `domain.rs`; prop groups (`holds.rs`), transports
//! (`transport.rs`), meters/loudness (`streams.rs`), RTSP mounts (`rtsp.rs`), WebRTC (`webrtc.rs`), devices
//! (`devices.rs`) and `gst.status` (`probe.rs`) complete the engine.
//!
//! It writes `gst.status` and `gst.devices`, watches the owners' status records (`ext.<id>`, idling their units),
//! serves the `gst` service's WebRTC, stinger and RTSP work, announces `ext.gst.ready` once the initial replay
//! of the three namespaces is in its queue, and exits cleanly on `ext.gst.shutdown` or stdin EOF with every
//! pipeline at NULL. Native screen windows (`display.rs`) need winit on the process's main thread, so `main`
//! runs the window event loop there and the engine on a Tokio runtime beside it. Everything is logged to stderr
//! through `tracing`, one record per line.

mod channel;
mod clock;
mod consumer;
mod devices;
mod display;
mod domain;
mod easing;
mod engine_context;
mod gl;
mod holds;
mod kv;
mod layermixer;
mod mixer;
mod owner;
mod probe;
mod producer;
mod props;
mod rtsp;
mod spec_error;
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

/// The engine's settings (`config.rtspPort`, `config.gpu`, `config.transportDrift`, §2.3) with the defaults the
/// manifest declares. Missing or malformed values fall back to those defaults.
#[derive(Debug, PartialEq, Eq)]
struct EngineConfig {
    rtsp_port: u16,
    gpu: String,
    /// Re-seek a producer whose pipeline drifts from its transport record (off by default: a show does not want
    /// a playback jump from a late position query).
    transport_drift: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            rtsp_port: 8554,
            gpu: "auto".to_string(),
            transport_drift: false,
        }
    }
}

/// Parses `config.rtspPort`, `config.gpu` and `config.transportDrift` out of the `STUDIO_EXTENSION` JSON.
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
    if let Some(drift) = info
        .config
        .get("transportDrift")
        .and_then(serde_json::Value::as_bool)
    {
        config.transport_drift = drift;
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
    // The shared clock's base time and the one GL display/context are made before the first pipeline, after the
    // window system exists: macOS needs the NSApplication the event loop just made before a GL context is
    // created, or `gst_gl` builds per-pipeline contexts (the mixer still runs, but every GL hand-off copies).
    engine_context::init();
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

/// Starts one KV watch, forwards its events to the engine and resolves once its replay is complete. The
/// replay marker is forwarded first, so the engine knows the history of this pattern is in its queue.
fn spawn_domain_watch(
    store: async_nats::jetstream::kv::Store,
    pattern: &'static str,
    input: mpsc::UnboundedSender<domain::Input>,
    owner: bool,
) -> oneshot::Receiver<()> {
    let (events_tx, mut events_rx) = mpsc::unbounded_channel();
    spawn_watch(store, pattern, events_tx);
    let (replayed_tx, replayed_rx) = oneshot::channel();
    let forward = input;
    tokio::spawn(async move {
        let mut replayed = Some(replayed_tx);
        while let Some(event) = events_rx.recv().await {
            let marker = event == kv::Event::Replayed;
            let input = if owner {
                domain::Input::Owner(event)
            } else {
                domain::Input::Kv(event)
            };
            if forward.send(input).is_err() {
                break;
            }
            if marker && let Some(replayed) = replayed.take() {
                let _ = replayed.send(());
            }
        }
    });
    replayed_rx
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
    tracing::info!(nats = %nats_url, bucket = %bucket, rtsp_port = config.rtsp_port, gpu = %config.gpu, transport_drift = config.transport_drift, "gst-host starting");

    let client = async_nats::connect(nats_url.as_str())
        .await
        .with_context(|| format!("cannot connect to the NATS server at {nats_url}"))?;
    let store = async_nats::jetstream::new(client.clone())
        .get_key_value(bucket.as_str())
        .await
        .with_context(|| format!("cannot open the KV bucket {bucket}"))?;

    // The stinger analysis request (STROM.md ST08): a decode runs on a blocking thread, never on the
    // runtime or a channel's bus thread. Registration is awaited so a request sent once the engine is ready
    // finds the endpoint; without a files folder the engine simply does not serve it.
    // The WHEP service (§2.3, T30): playout's HTTP mount forwards a viewer's SDP offer here, and the
    // engine publishes each running Consumer's tees so a session can attach to it. Starting before the
    // domain engine means a request that arrives with `ext.gst.ready` finds the endpoint; a Consumer that has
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

    // The desired state of the three primitives, replayed in order to the engine, which also takes the
    // owners' status records, the bus messages of its pipelines, its retry timers, the transport ticks and the
    // shutdown. Owners come first: no unit of an idle owner starts before the engine knows it is idle.
    let (input_tx, input_rx) = mpsc::unbounded_channel();
    spawn_domain_watch(store.clone(), "ext.>", input_tx.clone(), true)
        .await
        .context("the watch of the owners' status records ended before its replay")?;
    let mut replays = Vec::new();
    for pattern in ["gst.producer.>", "gst.channel.>", "gst.consumer.>"] {
        replays.push(spawn_domain_watch(
            store.clone(),
            pattern,
            input_tx.clone(),
            false,
        ));
    }
    for replay in replays {
        replay
            .await
            .context("a spec watch ended before its replay")?;
    }

    // The engine's KV writes and bus messages, in order, plus the bounded queue of stream frames (meters,
    // loudness) that drops frames rather than queue them.
    let (writes_tx, writes_rx) = mpsc::unbounded_channel();
    let (streams_tx, streams_rx) = mpsc::channel(kv::STREAM_QUEUE);
    tokio::spawn(kv::write_all(
        store.clone(),
        client.clone(),
        writes_rx,
        streams_rx,
    ));

    // The RTSP server of the mounts. A port that cannot be bound leaves the engine running without it: the
    // mounted consumers report the error, and the failure is announced once as an engine event.
    let rtsp = match rtsp::start(config.rtsp_port) {
        Ok(server) => {
            tracing::info!(port = server.port, "RTSP server listening");
            Some(std::sync::Arc::new(server))
        }
        Err(err) => {
            let message = format!("{err:#}");
            tracing::error!(%message, "no RTSP server; mounted consumers will fail");
            let event = domain::engine_error(&message, "rtsp-port", None, domain::wall_ms());
            let _ = writes_tx.send(domain::Write::Publish(kv::Publish::json(
                domain::ENGINE_ERROR_SUBJECT,
                &event,
            )));
            None
        }
    };

    let (ready_tx, ready_rx) = oneshot::channel();
    let engine = domain::Engine::new(
        input_tx.clone(),
        writes_tx,
        streams_tx,
        clock_rx.clone(),
        rtsp,
        owner::Owners::default(),
        webrtc_registry,
        config.transport_drift,
    );
    tokio::spawn(domain::run(input_rx, engine, ready_tx));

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
        tracing::info!("ready: the initial replay is in the engine");
    });

    wait_for_shutdown(&client).await?;
    // Every pipeline to NULL before the exit, within the second the hub allows (PLAYOUT T04).
    let (done_tx, done_rx) = oneshot::channel();
    if input_tx
        .send(domain::Input::Shutdown { done: done_tx })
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
                transport_drift: false,
            }
        );
        // The drift check is opt-in.
        let json = r#"{"config":{"rtspPort":8554,"transportDrift":true}}"#;
        let config = parse_config(json);
        assert!(config.transport_drift);
        // Odd values fall back per field instead of failing the whole record.
        let json = r#"{"config":{"rtspPort":"8554","gpu":7,"transportDrift":"yes"}}"#;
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
