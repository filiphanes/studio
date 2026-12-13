//! The engine's status, `gst/status` (EngineStatus): the GStreamer and GPU versions,
//! the installed elements and encoders, the hub clock and the display (whether a screen output can open a
//! window, and the monitors). It is written at start, whenever the clock changes and when the monitors change
//! (read every few seconds).

use std::collections::BTreeMap;

use gstreamer as gst;
use gstreamer::prelude::*;
use serde_json::json;
use tokio::sync::watch;

use crate::clock::ClockSample;
use crate::kv;

pub const STATUS_KEY: &str = "gst/status";

/// The factories the playout graphs use, the browser sources, the WebRTC
/// and RTSP paths and the channel mixer (`glvideomixer`). Each is reported in `elements`.
const ELEMENTS: &[&str] = &[
    "videotestsrc",
    "audiotestsrc",
    "videoconvert",
    // A playout text input renders Pango markup with `textrender` (gst-plugins-base).
    "textrender",
    "audioconvert",
    "audioresample",
    "capsfilter",
    "queue",
    "tee",
    "uridecodebin3",
    "decodebin3",
    "appsrc",
    "intersink",
    "intersrc",
    "livesync",
    "fallbackswitch",
    "level",
    "glvideomixer",
    "glshader",
    "glupload",
    "wpesrc",
    "cefsrc",
    "cefdemux",
    "webrtcbin",
    "rtph264pay",
    "mp4mux",
    // Outputs and networked inputs: an operator sees whether a kind is available.
    "srtsink",
    "srtsrc",
    "rtmp2sink",
    "rtspclientsink",
    "rtspsrc",
    "mpegtsmux",
    "flvmux",
    "h264parse",
    "aacparse",
    "rtpmp4gpay",
    // A screen output (screen.rs): the picture through glimagesink, the sound to the default audio device.
    "glimagesink",
    "autoaudiosink",
    // Facility and LAN I/O: optional runtimes, never a hard dependency.
    "ndisrc",
    "ndisrcdemux",
    "ndisinkcombiner",
    "ndisink",
    "decklinkvideosrc",
    "decklinkvideosink",
    "decklinkaudiosrc",
    "decklinkaudiosink",
    // Strom's audio DSP elements, linked statically from gst-plugin-stromdsp (the
    // master chain and the layer strip use them).
    "stromdsp-gate",
    "stromdsp-compressor",
    "stromdsp-equalizer",
    "stromdsp-limiter",
    "stromdsp-ducker",
    "stromdsp-deesser",
    "stromdsp-delay",
    "stromdsp-stereo",
    "stromdsp-cleanup",
    "stromdsp-declipper",
    "stromdsp-meter",
    "stromdsp-broadcastprocessor",
];

/// Video encoders the outputs can use. The installed ones are reported in `encoders.video`.
const VIDEO_ENCODERS: &[&str] = &[
    "x264enc",
    "x265enc",
    "vtenc_h264",
    "vtenc_h264_hw",
    "vtenc_h265",
    "nvh264enc",
    "nvh265enc",
    "d3d11h264enc",
    "d3d12h264enc",
    "qsvh264enc",
    "mfh264enc",
    "vah264enc",
    "openh264enc",
    "vaapih264enc",
    "v4l2h264enc",
];

/// Audio encoders the outputs can use. The installed ones are reported in `encoders.audio`.
const AUDIO_ENCODERS: &[&str] = &[
    "avenc_aac",
    "fdkaacenc",
    "voaacenc",
    "opusenc",
    "lamemp3enc",
];

/// The GPU the channel mixer renders on, as `gst/status#gpu` reports it: the backend is `gl` (the
/// mixer's GL context on Apple's OpenGL, Mesa or a GPU driver), `adapter` is the GL renderer and `version` the GL
/// version of that context. `software` is always false: there is no software GL fallback.
#[derive(Debug, Clone, PartialEq)]
pub struct GpuInfo {
    pub backend: &'static str,
    pub adapter: String,
    pub version: String,
    pub software: bool,
}

/// The GPU of the channel mixer: a `glvideomixer` is made and taken to READY (which creates its GL display and
/// context), its renderer and version are read, and it goes back to NULL. None when no GL context can be made.
pub fn gpu_info() -> Option<GpuInfo> {
    let mixer = gst::ElementFactory::make("glvideomixer")
        .name("gpu-probe")
        .build()
        .ok()?;
    // The probe uses the engine's shared display/application context, like every channel; a bare element
    // would make a private context (and fail on a machine that cannot create one without a window server).
    let pipeline = gst::Pipeline::new();
    crate::engine_context::configure_pipeline(&pipeline);
    let caps = gst::ElementFactory::make("capsfilter")
        .property(
            "caps",
            gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .field("width", 64i32)
                .field("height", 64i32)
                .build(),
        )
        .build()
        .ok()?;
    let sink = gst::ElementFactory::make("fakesink")
        .property("sync", false)
        .build()
        .ok()?;
    pipeline.add_many([&mixer, &caps, &sink]).ok()?;
    gst::Element::link_many([&mixer, &caps, &sink]).ok()?;
    pipeline.set_state(gst::State::Paused).ok()?;
    // The context is created on the GL thread asynchronously: wait for the property rather than reading once.
    let mut ctx = None;
    for _ in 0..25 {
        ctx = crate::gl::context_of(&mixer);
        if ctx.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let info = ctx.and_then(|ctx| crate::gl::info(&ctx));
    let _ = pipeline.set_state(gst::State::Null);
    let info = info?;
    Some(GpuInfo {
        backend: "gl",
        adapter: info.renderer,
        version: info.version,
        software: false,
    })
}

/// What the engine learns once, at start: the parts of `gst/status` that do not change.
#[derive(Debug)]
pub struct EngineStatic {
    pub version: &'static str,
    pub gstreamer: String,
    pub gpu: Option<GpuInfo>,
    pub browser: Option<&'static str>,
    /// The HTTP URL of this engine's agent as reachable from this machine (`STUDIO_HTTP_URL`): what a relative page
    /// URL resolves against, so a page renders from the agent on the engine's machine wherever the controller runs.
    pub http_url: Option<String>,
    pub elements: BTreeMap<&'static str, bool>,
    pub encoders_video: Vec<&'static str>,
    pub encoders_audio: Vec<&'static str>,
}

impl EngineStatic {
    /// Reads the installed GStreamer (`gst::init` must have run) and takes the GPU as given.
    pub fn detect(gpu: Option<GpuInfo>) -> Self {
        let elements: BTreeMap<&'static str, bool> = ELEMENTS
            .iter()
            .chain(VIDEO_ENCODERS)
            .chain(AUDIO_ENCODERS)
            .map(|&name| (name, gst::ElementFactory::find(name).is_some()))
            .collect();
        let installed = |names: &[&'static str]| -> Vec<&'static str> {
            names
                .iter()
                .copied()
                .filter(|name| elements.get(name) == Some(&true))
                .collect()
        };
        let encoders_video = installed(VIDEO_ENCODERS);
        let encoders_audio = installed(AUDIO_ENCODERS);
        let has = |name: &str| elements.get(name) == Some(&true);
        let browser = if has("wpesrc") {
            Some("wpe")
        } else if has("cefsrc") {
            Some("cef")
        } else {
            None
        };
        Self {
            version: env!("CARGO_PKG_VERSION"),
            gstreamer: gst::version_string().to_string(),
            gpu,
            browser,
            http_url: std::env::var("STUDIO_HTTP_URL").ok().filter(|url| !url.is_empty()),
            elements,
            encoders_video,
            encoders_audio,
        }
    }
}

/// The EngineStatus record. `gpu` is null when no adapter matches, `clock` is null before the first
/// hub-clock sample.
pub fn engine_status(
    st: &EngineStatic,
    clock: Option<ClockSample>,
    display: &serde_json::Value,
) -> serde_json::Value {
    json!({
        "display": display,
        "version": st.version,
        "gstreamer": st.gstreamer,
        "gpu": st.gpu.as_ref().map(|gpu| json!({
            "backend": gpu.backend,
            "adapter": gpu.adapter,
            "version": gpu.version,
            "software": gpu.software,
        })),
        "browser": st.browser,
        "httpUrl": st.http_url,
        "elements": st.elements,
        "encoders": { "video": st.encoders_video, "audio": st.encoders_audio },
        "clock": clock.map(|c| json!({ "offset": c.offset_ms, "rtt": c.rtt_ms })),
    })
}

/// `gst/status#display`: whether a screen output can open a window (`available`), whether the engine places it
/// on the chosen monitor or the sink opens its own (`placement`: `native` or `sink`), and the monitors in the
/// order a screen output's `display` counts them.
pub fn display_status() -> serde_json::Value {
    json!({
        "available": crate::screen::available(),
        "placement": crate::screen::placement(),
        "screens": crate::screen::screens(),
    })
}

/// How often the monitors are read again (a monitor plugged in or out shows up within this).
const DISPLAY_POLL: std::time::Duration = std::time::Duration::from_secs(5);

/// Writes `gst/status` now, whenever the hub clock's best sample changes and whenever the display changes.
pub async fn run(
    bus: crate::kv::Bus,
    statics: EngineStatic,
    mut clock: watch::Receiver<Option<ClockSample>>,
) {
    let read_display = || async {
        tokio::task::spawn_blocking(display_status)
            .await
            .unwrap_or(serde_json::Value::Null)
    };
    let mut display = read_display().await;
    let mut written: Option<serde_json::Value> = None;
    let mut poll = tokio::time::interval(DISPLAY_POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let sample = *clock.borrow_and_update();
        let status = engine_status(&statics, sample, &display);
        if written.as_ref() != Some(&status) {
            match kv::put_json(&bus, STATUS_KEY, &status).await {
                Ok(_) => written = Some(status),
                Err(err) => tracing::warn!(%err, "cannot write gst/status"),
            }
        }
        tokio::select! {
            changed = clock.changed() => {
                if changed.is_err() {
                    return;
                }
            }
            _ = poll.tick() => display = read_display().await,
        }
    }
}

#[cfg(test)]
mod tests;
