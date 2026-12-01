//! The engine's status, `gst.status` (PLAYOUT §2.3, EngineStatus): the GStreamer and GPU versions,
//! the installed elements and encoders, and the hub clock. It is written at start and whenever the
//! clock changes.

use std::collections::BTreeMap;

use async_nats::jetstream::kv::Store;
use gstreamer as gst;
use gstreamer::prelude::*;
use serde_json::json;
use tokio::sync::watch;

use crate::clock::ClockSample;
use crate::kv;

pub const STATUS_KEY: &str = "gst.status";

/// The factories the playout graphs use (§2.5), the browser sources (§2.1, decision 8), the WebRTC
/// and RTSP paths (§2.2, §2.3) and the channel mixer (`glvideomixer`, A11). `layermixer` is the wgpu
/// comparison baseline (A11): it is reported too, but no graph uses it. Each is reported in `elements`.
const ELEMENTS: &[&str] = &[
    "videotestsrc",
    "audiotestsrc",
    "videoconvert",
    "audioconvert",
    "audioresample",
    "capsfilter",
    "queue",
    "tee",
    "uridecodebin3",
    "decodebin3",
    "appsrc",
    "appsink",
    "intersink",
    "intersrc",
    "livesync",
    "fallbackswitch",
    "level",
    "jpegenc",
    "glvideomixer",
    "glshader",
    "gltransformation",
    "glupload",
    "layermixer",
    "wpesrc",
    "cefsrc",
    "cefdemux",
    "webrtcbin",
    "rtph264pay",
    "mp4mux",
    // Outputs and networked inputs (§2.5, T26/ST12): an operator sees whether a kind is available.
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
    // T53: a screen output's local audio. The window itself is the engine's (`display`), not a factory.
    "autoaudiosink",
    // Facility and LAN I/O (STROM.md ST10/ST11): optional runtimes, never a hard dependency.
    "ndisrc",
    "ndisrcdemux",
    "ndisinkcombiner",
    "ndisink",
    "decklinkvideosrc",
    "decklinkvideosink",
    "decklinkaudiosrc",
    "decklinkaudiosink",
    // Strom's audio DSP elements, linked statically from gst-plugin-stromdsp (STROM.md ST01; the
    // master chain and the layer strip of PLAYOUT §2.5 use them from ST03/ST04 on).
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

/// Video encoders the outputs can use (§2.2). The installed ones are reported in `encoders.video`.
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

/// The GPU the channel mixer renders on, as `gst.status.gpu` reports it (§2.3, A6): the backend is `gl` (the
/// mixer's GL context on Apple's OpenGL, Mesa or a GPU driver), `adapter` is the GL renderer and `version` the GL
/// version of that context. `software` is always false: there is no software GL fallback (A11).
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

/// What the engine learns once, at start: the parts of `gst.status` that do not change.
#[derive(Debug)]
pub struct EngineStatic {
    pub version: &'static str,
    pub gstreamer: String,
    pub gpu: Option<GpuInfo>,
    pub browser: Option<&'static str>,
    /// T53: the window server accepted the event loop, so `screen` outputs can open a window.
    pub display: bool,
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
            display: crate::display::available(),
            elements,
            encoders_video,
            encoders_audio,
        }
    }
}

/// The EngineStatus record. `gpu` is null when no adapter matches, `clock` is null before the first
/// hub-clock sample.
pub fn engine_status(st: &EngineStatic, clock: Option<ClockSample>) -> serde_json::Value {
    json!({
        "version": st.version,
        "gstreamer": st.gstreamer,
        "gpu": st.gpu.as_ref().map(|gpu| json!({
            "backend": gpu.backend,
            "adapter": gpu.adapter,
            "version": gpu.version,
            "software": gpu.software,
        })),
        "browser": st.browser,
        "display": { "available": st.display },
        "elements": st.elements,
        "encoders": { "video": st.encoders_video, "audio": st.encoders_audio },
        "clock": clock.map(|c| json!({ "offset": c.offset_ms, "rtt": c.rtt_ms })),
    })
}

/// Writes `gst.status` now and again whenever the hub clock's best sample changes.
pub async fn run(
    store: Store,
    statics: EngineStatic,
    mut clock: watch::Receiver<Option<ClockSample>>,
) {
    loop {
        let sample = *clock.borrow_and_update();
        let status = engine_status(&statics, sample);
        if let Err(err) = kv::put_json(&store, STATUS_KEY, &status).await {
            tracing::warn!(%err, "cannot write gst.status");
        }
        if clock.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn statics(gpu: Option<GpuInfo>) -> EngineStatic {
        EngineStatic {
            version: "0.1.0",
            gstreamer: "1.28.9".into(),
            gpu,
            browser: None,
            display: false,
            elements: BTreeMap::from([
                ("videotestsrc", true),
                ("glvideomixer", true),
                ("layermixer", false),
            ]),
            encoders_video: vec!["x264enc"],
            encoders_audio: vec![],
        }
    }

    #[test]
    fn the_mixer_is_listed_and_the_comparison_baseline_is_reported_too() {
        assert!(ELEMENTS.contains(&"glvideomixer"));
        assert!(ELEMENTS.contains(&"layermixer"));
    }

    /// STROM.md ST01: the twelve `stromdsp-*` factories are in the probe list, so `gst.status.elements`
    /// reports them.
    #[test]
    fn the_stromdsp_elements_are_all_probed() {
        for name in [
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
        ] {
            assert!(ELEMENTS.contains(&name), "{name} is not probed");
        }
    }

    #[test]
    fn the_element_lists_name_each_factory_once() {
        let mut names: Vec<&str> = ELEMENTS
            .iter()
            .chain(VIDEO_ENCODERS)
            .chain(AUDIO_ENCODERS)
            .copied()
            .collect();
        let total = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), total);
    }

    #[test]
    fn status_has_the_spec_shape_before_and_after_the_first_clock_sample() {
        let gpu = Some(GpuInfo {
            backend: "gl",
            adapter: "Apple M5 Pro".into(),
            version: "4.1 Metal - 91.7".into(),
            software: false,
        });
        let st = statics(gpu);
        let before = engine_status(&st, None);
        assert!(before["clock"].is_null());
        assert_eq!(before["gpu"]["backend"], "gl");
        assert_eq!(before["gpu"]["adapter"], "Apple M5 Pro");
        assert_eq!(before["gpu"]["version"], "4.1 Metal - 91.7");
        assert_eq!(before["gpu"]["software"], false);
        assert_eq!(before["display"]["available"], false);
        assert_eq!(before["encoders"]["video"][0], "x264enc");
        assert!(
            ELEMENTS.contains(&"autoaudiosink"),
            "the screen output's local audio is probed"
        );
        assert_eq!(before["elements"]["videotestsrc"], true);
        assert_eq!(before["elements"]["glvideomixer"], true);
        assert_eq!(before["elements"]["layermixer"], false);

        let after = engine_status(
            &st,
            Some(ClockSample {
                offset_ms: 895.0,
                rtt_ms: 10.0,
            }),
        );
        assert_eq!(after["clock"]["offset"], 895.0);
        assert_eq!(after["clock"]["rtt"], 10.0);
    }

    #[test]
    fn no_adapter_reports_gpu_as_null() {
        let status = engine_status(&statics(None), None);
        assert!(status["gpu"].is_null());
    }
}
