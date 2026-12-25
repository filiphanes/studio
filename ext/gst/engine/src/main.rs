//! gst-host: the GStreamer engine of the `gst` extension.
//!
//! The engine watches five KV namespaces — `gst/producer/**`, `gst/channel/**`, `gst/consumer/**`, `gst/capture/**` and
//! `gst/sampler/**` — and keeps
//! one pipeline (or, for a mounted consumer, one RTSP media) per primitive in step with its spec, on one shared
//! `SystemClock`, base time and GL display/context (`engine_context.rs`). Producers (`producer.rs`) wrap a
//! `gst-launch` source and publish normalized `prod=<id>=v|a`; Channels (`channel.rs`) own a fixed
//! `glvideomixer`/`audiomixer` backbone and hot-plug layer branches; Consumers (`consumer.rs`) read a channel's
//! mix into an output chain; Captures (`capture.rs`) record an audio device by track, on its own clock; Samplers (`sampler.rs`) send the colors of a
//! picture's areas. The manager is `domain.rs`; runtime groups (`holds.rs`), transports
//! (`transport.rs`), meters/loudness (`streams.rs`), RTSP mounts (`rtsp.rs`), WebRTC (`webrtc.rs`), devices
//! (`devices.rs`) and `gst/status` (`probe.rs`) complete the engine.
//!
//! It is a Zenoh client of the hub's router (STUDIO_ZENOH_URL). It writes `gst/status` and `gst/devices`, watches
//! the owners' status records (`ext/<id>/<agent>`, idling their units), serves the `gst` service's WebRTC queryables and
//! RTSP work, declares its service token `svc/gst/<session zid>` (its ready signal) once every initial replay (the owners and the
//! five spec namespaces) is in its queue, and exits cleanly on a put to `ext/gst/@shutdown` naming it or SIGTERM with every pipeline at NULL. Everything is logged to stderr through `tracing`, one record per line.
//!
//! It outlives its agent (docs/MESH.md "Local launch"): started by one, it holds `run/<agent>/gst/<pid>` so the agent's
//! next run adopts it. The programme stays on air through an agent crash, the session reconnects, and the engine
//! writes its keys again into the new agent's storage (`kv::follow_hub`).
//!
//! The engine is one node of a show (docs/MESH.md "Several instances"): its keys are `gst/<node>/…` on the bus, with
//! the node from STUDIO_GST_NODE, else `config.node`, else `main`. Inside the engine every key is node-relative
//! (`gst/producer/<id>`); `kv::Bus` maps them at the edge. Run as an operating-system service, it is started with the
//! local agent's endpoint and its node name (`ext/gst/studio-gst.service`), and no agent adopts it.
//!
//! A screen output's window (`screen.rs`) is an AppKit window on macOS, and AppKit runs on the main thread, so
//! there `main` runs the NSApplication event loop and the engine runs on a thread of its own, which ends the
//! process when the engine is done. Elsewhere the engine runs on the main thread.

mod capture;
mod channel;
mod clock;
mod consumer;
mod describe;
mod devices;
mod domain;
mod easing;
mod fence;
mod engine_context;
mod gl;
mod holds;
mod kv;
mod mirror;
mod prefetch;
mod mixer;
mod owner;
mod page;
mod palette;
mod probe;
mod producer;
mod props;
mod rtsp;
mod sampler;
mod screen;
mod spec_error;
mod streams;
mod transport;
mod tween;
mod webrtc;


use anyhow::Context;
use gstreamer as gst;
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};

/// The extension id: its ready token, shutdown key and status record are under `ext/gst`.
const EXT_ID: &str = "gst";

/// The part of `STUDIO_EXTENSION` that matters here: the manifest's `config`. The hub's other fields
/// (`id`, `name`, `dir`, …) are accepted and ignored.
#[derive(Debug, Deserialize)]
struct ExtensionInfo {
    #[serde(default)]
    config: serde_json::Value,
}

/// The engine's settings (`config.rtspPort`, `config.gpu`, `config.transportDrift`) with the defaults the
/// manifest declares. Missing or malformed values fall back to those defaults.
#[derive(Debug, PartialEq, Eq)]
struct EngineConfig {
    rtsp_port: u16,
    /// Re-seek a producer whose pipeline drifts from its transport record (off by default: a show does not want
    /// a playback jump from a late position query).
    transport_drift: bool,
    /// This instance's node name: its keys are `gst/<node>/…` (docs/MESH.md "Several instances").
    node: String,
}

/// The node name when neither `STUDIO_GST_NODE` nor `config.node` names one.
const DEFAULT_NODE: &str = "main";

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            rtsp_port: 8554,
            transport_drift: false,
            node: DEFAULT_NODE.to_string(),
        }
    }
}

/// Whether `name` can be a node name: one key chunk, not a verbatim (`@`) or wildcard one.
fn valid_node(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('@') && !name.chars().any(|c| matches!(c, '/' | '*' | '$' | '?' | '#') || c.is_whitespace())
}

/// Parses `config.rtspPort`, `config.transportDrift` and `config.node` out of the `STUDIO_EXTENSION` JSON; the
/// environment's `STUDIO_GST_NODE` (`env_node`) names the node before `config.node` does. An invalid name is
/// ignored with a warning.
fn parse_config(extension_json: &str, env_node: Option<&str>) -> EngineConfig {
    let mut config = EngineConfig::default();
    let info = serde_json::from_str::<ExtensionInfo>(extension_json).ok();
    let named = env_node.filter(|n| !n.is_empty()).or_else(|| info.as_ref().and_then(|i| i.config.get("node")).and_then(serde_json::Value::as_str));
    if let Some(name) = named {
        if valid_node(name) {
            config.node = name.to_string();
        } else {
            tracing::warn!(node = name, "not a valid node name (one key chunk); using {DEFAULT_NODE}");
        }
    }
    let Some(info) = info else {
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
    if let Some(drift) = info
        .config
        .get("transportDrift")
        .and_then(serde_json::Value::as_bool)
    {
        config.transport_drift = drift;
    }
    config
}

/// Puts `jpegdec` ahead of VideoToolbox for JPEG. `vtdec_hw` ranks one above it and takes every JPEG, but decodes only
/// baseline ones: a progressive one, as most photos from the web are, ends in "No valid frames decoded".
fn prefer_software_jpeg() {
    use gst::prelude::PluginFeatureExtManual;
    if let (Some(software), Some(hardware)) = (gst::ElementFactory::find("jpegdec"), gst::ElementFactory::find("vtdec_hw"))
        && software.rank() <= hardware.rank()
    {
        software.set_rank(hardware.rank() + 1);
    }
}

/// Registers the statically linked Rust plugins. Each crate's `plugin_define!`
/// exports `plugin_register_static()` (checked in gstreamer 0.25's subclass/plugin.rs).
fn register_plugins() -> anyhow::Result<()> {
    gstrsinter::plugin_register_static().context("cannot register the rsinter plugin")?;
    gstlivesync::plugin_register_static().context("cannot register the livesync plugin")?;
    gstfallbackswitch::plugin_register_static()
        .context("cannot register the fallbackswitch plugin")?;
    // Strom's twelve audio DSP elements, linked from the pinned gst-plugin-stromdsp
    // revision: gate, compressor, equalizer, limiter, ducker, deesser, delay, stereo, cleanup,
    // declipper, meter and broadcast processor.
    gststromdsp::plugin_register_static().context("cannot register the stromdsp plugin")?;
    page::register().context("cannot register pagesrc")?;
    Ok(())
}

/// Runs a KV watch for the life of the engine. A watch that breaks leaves the engine blind, so the
/// engine exits and the hub restarts it. The restart replays the whole pattern.
fn spawn_watch(
    bus: kv::Bus,
    pattern: &'static str,
    events: mpsc::UnboundedSender<kv::Event>,
) {
    tokio::spawn(async move {
        if let Err(err) = kv::watch(bus, pattern, events).await {
            tracing::error!(%err, pattern, "KV watch failed; exiting so the hub restarts the engine");
            std::process::exit(1);
        }
    });
}

/// The engines holding this node's name, `(rank, zid)` from their tokens `lead/gst/<node>/<rank>/<zid>`, in
/// election order: the lowest rank, then the lowest zid.
async fn node_holders(bus: &kv::Bus) -> Vec<(u64, String)> {
    let mut holders = Vec::new();
    let Ok(replies) = bus.session.liveliness().get(format!("lead/{}/*/*", bus.wire("gst"))).timeout(std::time::Duration::from_secs(2)).await else {
        return holders;
    };
    while let Ok(reply) = replies.recv_async().await {
        let Ok(token) = reply.result() else { continue };
        let mut chunks = token.key_expr().as_str().rsplit('/');
        if let (Some(zid), Some(Ok(rank))) = (chunks.next(), chunks.next().map(str::parse::<u64>)) {
            holders.push((rank, zid.to_string()));
        }
    }
    holders.sort();
    holders
}

/// Whether a put on `ext/gst/@shutdown` is meant for this process: `{ pid, agent }` names it by its pid and its
/// agent's name (STUDIO_NAME). Every engine of the show hears the put; another machine's engine ignores it.
fn shutdown_is_mine(payload: &[u8], pid: u32, agent: Option<&str>) -> bool {
    let Ok(target) = serde_json::from_slice::<serde_json::Value>(payload) else { return false };
    target.get("pid").and_then(serde_json::Value::as_u64) == Some(u64::from(pid))
        && agent.is_some_and(|name| target.get("agent").and_then(serde_json::Value::as_str) == Some(name))
}

/// Waits for the agent's put on `ext/gst/@shutdown` naming this process, or SIGTERM (a service manager, or an agent
/// whose put went unanswered); either way the caller tears down and exits at once. An agent that dies stops nothing:
/// the engine stays on air for its next run.
async fn wait_for_shutdown(bus: &kv::Bus) -> anyhow::Result<()> {
    let agent = std::env::var("STUDIO_NAME").ok();
    let shutdown = bus
        .session
        .declare_subscriber(format!("ext/{EXT_ID}/@shutdown"))
        .await
        .map_err(|err| anyhow::anyhow!("cannot subscribe to ext/gst/@shutdown: {err}"))?;
    let terminated = async {
        #[cfg(unix)]
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut term) => {
                term.recv().await;
                tracing::info!("SIGTERM");
            }
            Err(_) => std::future::pending::<()>().await,
        }
        #[cfg(not(unix))]
        std::future::pending::<()>().await;
    };
    let asked = async {
        loop {
            match shutdown.recv_async().await {
                Ok(sample) if shutdown_is_mine(&sample.payload().to_bytes(), std::process::id(), agent.as_deref()) => {
                    tracing::info!(key = %sample.key_expr(), "shutdown requested");
                    return;
                }
                Ok(_) => {}
                Err(_) => {
                    tracing::warn!("ext/gst/@shutdown subscription closed");
                    return;
                }
            }
        }
    };
    tokio::select! {
        () = asked => {}
        () = terminated => {}
    }
    Ok(())
}

#[cfg(target_os = "macos")]
objc2::define_class!(
    /// The engine's NSApplication: an accessory app, and it stays one. GStreamer makes the process a regular app
    /// each time a GL context creates its window (`gst_gl_window_cocoa_create_window`), and macOS opens the
    /// windows of a regular app in the background on another Space while any app is full screen: a screen
    /// output would be playing where nobody sees it.
    // SAFETY: NSApplication is made to be subclassed, and this subclass has no ivars and no Drop.
    #[unsafe(super(objc2_app_kit::NSApplication))]
    #[thread_kind = objc2::MainThreadOnly]
    #[name = "GstHostApplication"]
    struct HostApplication;

    impl HostApplication {
        #[unsafe(method(setActivationPolicy:))]
        fn set_activation_policy(
            &self,
            policy: objc2_app_kit::NSApplicationActivationPolicy,
        ) -> bool {
            // SAFETY: NSApplication's own method, with its own signature.
            policy == objc2_app_kit::NSApplicationActivationPolicy::Accessory
                && unsafe { objc2::msg_send![super(self), setActivationPolicy: policy] }
        }
    }
);

/// macOS needs an NSApplication before GStreamer creates its GL context or a hardware encoder, and a screen
/// output's window needs its event loop (`run_macos`).
#[cfg(target_os = "macos")]
fn macos_application() -> objc2::rc::Retained<objc2_app_kit::NSApplication> {
    use objc2::{ClassType, MainThreadMarker};
    MainThreadMarker::new().expect("main runs on the main thread");
    // SAFETY: the first `sharedApplication` of the process, on the main thread: it creates the instance, of the
    // class it is sent to.
    unsafe { objc2::msg_send![HostApplication::class(), sharedApplication] }
}

fn main() -> anyhow::Result<()> {
    // The hub stamps every extension line it forwards, so the engine's own records carry no time.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .without_time()
        .init();

    #[cfg(target_os = "macos")]
    let _application = macos_application();
    gst::init().context("GStreamer failed to initialise")?;
    tracing::info!(
        gstreamer = gst::version_string().as_str(),
        "GStreamer initialised"
    );
    register_plugins()?;
    prefer_software_jpeg();

    // The shared clock's base time and the one GL display/context are made before the first pipeline.
    engine_context::init();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot start the Tokio runtime")?;
    #[cfg(target_os = "macos")]
    return run_macos(&_application, runtime);
    #[cfg(not(target_os = "macos"))]
    {
        runtime.block_on(engine_main())?;
        Ok(())
    }
}

/// Runs the engine on its own thread and the AppKit event loop on this, the main thread, so screen outputs can
/// open windows (`screen.rs`). `NSApplication::run` never returns: the engine thread ends the process when the
/// engine is done (every pipeline is at NULL by then), with the exit code `main` would have returned.
#[cfg(target_os = "macos")]
fn run_macos(
    application: &objc2_app_kit::NSApplication,
    runtime: tokio::runtime::Runtime,
) -> anyhow::Result<()> {
    // An accessory app: it can show windows, but has no Dock icon or menu bar of its own.
    application.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Accessory);
    std::thread::Builder::new()
        .name("engine".into())
        .spawn(move || {
            let code = match runtime.block_on(engine_main()) {
                Ok(()) => 0,
                Err(err) => {
                    eprintln!("Error: {err:?}");
                    1
                }
            };
            std::process::exit(code);
        })
        .context("cannot start the engine thread")?;
    screen::set_event_loop(true);
    application.run();
    Ok(())
}

/// Starts one KV watch, forwards its events to the engine and resolves once its replay is complete. The
/// replay marker is forwarded first, so the engine knows the history of this pattern is in its queue.
fn spawn_domain_watch(
    bus: kv::Bus,
    pattern: &'static str,
    input: mpsc::UnboundedSender<domain::Input>,
    owner: bool,
) -> oneshot::Receiver<()> {
    let (events_tx, mut events_rx) = mpsc::unbounded_channel();
    spawn_watch(bus, pattern, events_tx);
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
    let zenoh_url = std::env::var("STUDIO_ZENOH_URL")
        .context("STUDIO_ZENOH_URL is not set (the hub always passes it to a backend)")?;
    let config = parse_config(&std::env::var("STUDIO_EXTENSION").unwrap_or_default(), std::env::var("STUDIO_GST_NODE").ok().as_deref());
    tracing::info!(zenoh = %zenoh_url, node = %config.node, rtsp_port = config.rtsp_port, transport_drift = config.transport_drift, "gst-host starting");

    let bus = kv::Bus::open(&zenoh_url, &config.node)
        .await
        .with_context(|| format!("cannot connect to the hub's Zenoh router at {zenoh_url}"))?;

    // The agent that started this process finds it by run/<agent>/gst/<pid> (docs/MESH.md "Local launch") and adopts
    // it after a restart instead of starting another. A service-run engine (no STUDIO_NAME) belongs to no agent.
    let _run_token = match std::env::var("STUDIO_NAME") {
        Ok(agent) if !agent.is_empty() => {
            let key = format!("run/{agent}/{EXT_ID}/{}", std::process::id());
            Some(bus.session.liveliness().declare_token(key.clone()).await.map_err(|err| anyhow::anyhow!("cannot declare {key}: {err}"))?)
        }
        _ => None,
    };

    // One engine per node name (docs/MESH.md "Several instances"). Every agent of a show reads the same
    // config/ext/gst, so enabling gst starts an engine on each machine that has it. An engine holds the name with the
    // token `lead/gst/<node>/<rank>/<zid>` (STUDIO_RANK, its agent's rank): one that finds the name held stays inert
    // until it is stopped, instead of writing the same keys; of two that start together, the lowest rank, then the
    // lowest zid, runs.
    let inert = |other: &str| {
        tracing::error!(node = %config.node, %other, "node {} already runs on another engine; this one stays inert (give it another name: STUDIO_GST_NODE or config.node)", config.node);
    };
    if let Some((_, other)) = node_holders(&bus).await.first() {
        inert(other);
        return wait_for_shutdown(&bus).await;
    }
    let rank = std::env::var("STUDIO_RANK").ok().and_then(|r| r.parse::<u64>().ok()).unwrap_or(100);
    let me = (rank, bus.session.zid().to_string());
    let engine_token = format!("lead/{}/{}/{}", bus.wire("gst"), me.0, me.1);
    let engine_token = bus
        .session
        .liveliness()
        .declare_token(&engine_token)
        .await
        .map_err(|err| anyhow::anyhow!("cannot declare {engine_token}: {err}"))?;
    if let Some((_, other)) = node_holders(&bus).await.into_iter().find(|holder| *holder < me) {
        drop(engine_token);
        inert(&other);
        return wait_for_shutdown(&bus).await;
    }
    let _engine_token = engine_token;

    // The WHEP service: playout's HTTP mount forwards a viewer's SDP offer here, and the
    // engine publishes each running Consumer's tees so a session can attach to it. Starting before the
    // domain engine means a request that arrives once the engine is ready finds the endpoint; a Consumer that has
    // not been replayed yet is a 404 and the viewer retries (playout waits for its status first).
    let webrtc_registry = std::sync::Arc::new(webrtc::Registry::new());
    match webrtc::start(bus.clone(), webrtc_registry.clone()).await {
        Ok(service) => {
            tokio::spawn(async move {
                if let Err(err) = service.run().await {
                    tracing::error!(%err, "the WebRTC service stopped");
                }
            });
        }
        Err(err) => tracing::error!(%err, "cannot start the WebRTC service"),
    }

    // The shared GL context exists since `main` (`engine_context::init`), so this only reads its strings.
    let gpu = probe::gpu_info(engine_context::gl_context());
    match &gpu {
        Some(gpu) => tracing::info!(adapter = gpu.adapter, version = gpu.version, "the channel mixer's GPU"),
        None => tracing::warn!("no GPU known for the channel mixer; gst/status reports gpu: null"),
    }
    let statics = probe::EngineStatic::detect(gpu);

    // The hub clock: samples on a timer, the best one goes to the status writer.
    let (clock_tx, clock_rx) = watch::channel(None);
    tokio::spawn(clock::run(bus.clone(), clock_tx));

    // The desired state of the four primitives, replayed in order to the engine, which also takes the
    // owners' status records, the bus messages of its pipelines, its retry timers, the transport ticks and the
    // shutdown. Owners come first: no unit of an idle owner starts before the engine knows it is idle.
    let (input_tx, input_rx) = mpsc::unbounded_channel();
    // The leader tokens first: an owner that leads somewhere is never idle, whatever its `ext/<id>/<agent>` records say.
    let leaders = fence::Leaders::follow(&bus, input_tx.clone()).await?;
    // The live agents before their records: a record counts only while its agent is up.
    let _agents = owner::follow_agents(&bus, input_tx.clone()).await?;
    spawn_domain_watch(bus.clone(), "ext/*/*", input_tx.clone(), true)
        .await
        .context("the watch of the owners' status records ended before its replay")?;
    let mut replays = Vec::new();
    for pattern in ["gst/producer/**", "gst/channel/**", "gst/consumer/**", "gst/capture/**", "gst/sampler/**"] {
        replays.push(spawn_domain_watch(
            bus.clone(),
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
    // The desired state is the engine's to write: other clients ask on set/gst/** (kv::serve_set), and the
    // spec watches above apply what it writes. A controller's request counts only from its leader (fence.rs).
    tokio::spawn({
        let bus = bus.clone();
        let clock = clock_rx.clone();
        async move {
            if let Err(err) = kv::serve_set(bus, leaders, clock).await {
                tracing::error!(%err, "the set/gst/** queryable stopped; exiting so the hub restarts the engine");
                std::process::exit(1);
            }
        }
    });
    // The five spec replays and the owner replay are now queued. Announce the barrier after all of them so
    // the ready token never races a half-replayed namespace.
    if input_tx.send(domain::Input::InitialReplayComplete).is_err() {
        anyhow::bail!("the engine input queue closed before the initial replay completed");
    }

    // The engine's KV writes and bus messages, in order, plus the bounded queue of stream frames (meters,
    // loudness) that drops frames rather than queue them.
    let (writes_tx, writes_rx) = mpsc::unbounded_channel();
    let (streams_tx, streams_rx) = mpsc::channel(kv::STREAM_QUEUE);
    tokio::spawn(kv::write_all(
        bus.clone(),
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
    let mut engine = domain::Engine::new(
        input_tx.clone(),
        writes_tx,
        streams_tx,
        clock_rx.clone(),
        rtsp,
        owner::Owners::default(),
        webrtc_registry,
        config.transport_drift,
    );
    let files = mirror::Mirror::root_from_env();
    tracing::info!(files = %files.display(), "the files folder studio-file: references resolve to");
    let mirror = std::sync::Arc::new(mirror::Mirror::new(files, Some(bus.clone())));
    engine.set_mirror(mirror.clone());
    tokio::spawn(mirror::follow(bus.clone(), mirror.clone()));
    tokio::spawn(prefetch::run(bus.clone(), mirror, clock_rx.clone()));
    let _waveforms = capture::serve(&bus, engine.captures()).await?;
    tokio::spawn(domain::run(input_rx, engine, ready_tx));

    tokio::spawn(probe::run(bus.clone(), statics, clock_rx));
    tokio::spawn(kv::follow_hub(bus.clone()));

    let (devices_tx, devices_rx) = mpsc::unbounded_channel();
    devices::spawn(devices_tx);
    tokio::spawn(devices::publish(bus.clone(), devices_rx));

    // The extension's description, from the start (describe.rs): an agent without the folder can list this engine.
    let description = describe::Description::embedded().map(std::sync::Arc::new);
    if let Some(d) = &description {
        tokio::spawn(kv::follow_admission(bus.clone(), d.id.clone()));
    }
    let _described = match &description {
        Some(d) => {
            tracing::info!(id = %d.id, hash = %d.hash(), "describing the extension (its @info, @manifest and @ui)");
            Some(describe::serve(&bus.session, d.clone()).await?)
        }
        None => {
            tracing::warn!("built without a description: an agent without ext/gst installed cannot admit this engine");
            None
        }
    };

    // The readiness the hub waits for: the service token svc/gst/<session zid>, held until the engine exits
    // (core/src/ext.rs; the Extensions panel lists the keys its @endpoints names under it).
    let ready_bus = bus.clone();
    let ready_token = tokio::spawn(async move {
        if ready_rx.await.is_err() {
            return None;
        }
        let key = format!("svc/{EXT_ID}/{}", ready_bus.session.zid());
        // The keys this engine serves, at svc/gst/<zid>/@endpoints: a router lists no queryable on a verbatim
        // chunk (gst/@webrtc/offer), so the service names them itself.
        let list_key = format!("{key}/@endpoints");
        let list = serde_json::json!([ready_bus.wire(webrtc::OFFER_SUBJECT), ready_bus.wire(webrtc::CLOSE_SUBJECT), ready_bus.wire(capture::WAVEFORM_KEY), format!("set/{}", ready_bus.wire("gst/**"))]).to_string();
        let reply_key = list_key.clone();
        let endpoints = ready_bus
            .session
            .declare_queryable(&list_key)
            .callback(move |query| {
                use zenoh::Wait;
                let _ = query.reply(&reply_key, list.clone()).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).wait();
            })
            .await
            .map_err(|err| tracing::warn!(%err, "cannot declare {list_key}"))
            .ok();
        // node/gst/<zid>: the node is up (docs/MESH.md "Node contract"); agents then read its description.
        let node = match &description {
            Some(d) => ready_bus.session.liveliness().declare_token(format!("node/{}/{}", d.id, ready_bus.session.zid())).await.ok(),
            None => None,
        };
        match ready_bus.session.liveliness().declare_token(&key).await {
            Ok(token) => {
                tracing::info!("ready: the initial replay is in the engine");
                Some((token, endpoints, node))
            }
            Err(err) => {
                tracing::error!(%err, "cannot declare {key}");
                None
            }
        }
    });

    wait_for_shutdown(&bus).await?;
    ready_token.abort();
    // Every pipeline to NULL before the exit, within the second the hub allows.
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
#[path = "tests/main.rs"]
mod tests;
