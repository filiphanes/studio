//! Consumers (GST.md §5): every output is its own pipeline reading one Channel's mixed output.
//!
//! A Consumer is another process-isolated pipeline:
//!
//! ```text
//! intersrc ch=<c>=v ─ queue ─ in_v ! …user or template encode/sink chain…
//! intersrc ch=<c>=a ─ queue ─ in_a ! …
//! ```
//!
//! or a native `display.rs` window. Nothing else in the engine learns what SRT, RTMP, NDI, DeckLink, a file
//! or a custom pipeline looks like: the pipeline string is a template the UI fills, and this module only
//! links the channel's two normalized outputs to the chain's named `in_v`/`in_a` entry elements.
//!
//! A changed spec replaces the Consumer (NULL, drop, spawn); a consumer never holds a Channel back. A
//! `mount` hands the same pipeline to the engine's RTSP server instead of running it here, so `rtsp serve`
//! is the only output that waits for a client.

use std::collections::BTreeMap;

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use serde::Deserialize;

use crate::display::{self, DisplaySpec};
use crate::engine_context;

/// What a consumer carries.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ConsumerSpec {
    /// One KV key token: `gst.consumer.<id>`.
    pub id: String,
    /// The channel whose mix it reads; `gst.channel.<channel>` / `ch=<channel>=v`.
    pub channel: String,
    /// An explicit producer base name instead of the channel mix (`prod=in=cam1`, `prod=ly=ch=1=a`),
    /// used by WHEP viewers of a single input or layer. The engine appends `=v`/`=a`.
    #[serde(default)]
    pub source: Option<String>,
    /// An explicit producer base name for the audio when it differs (`ch=<main>` for a range's clean feed).
    #[serde(default)]
    pub audio_source: Option<String>,
    pub kind: ConsumerKind,
    #[serde(default = "default_stream")]
    pub stream: String,
}

fn default_stream() -> String {
    "audio_video".to_string()
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ConsumerKind {
    /// A `gst-launch` chain whose entry elements are named `in_v` and `in_a`.
    Pipeline {
        pipeline: String,
        /// When set, the chain is served on the engine's RTSP server at this path instead of run now.
        #[serde(default)]
        mount: Option<String>,
    },
    /// A native window on one of the hub machine's monitors (`display.rs`, T53).
    Screen {
        #[serde(flatten)]
        display: DisplaySpec,
    },
}

/// The accepted stream modes (NDI and DeckLink use them, and so does a screen output).
pub const STREAM_MODES: [&str; 3] = ["audio_video", "video", "audio"];

impl ConsumerSpec {
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(!self.id.is_empty(), "a consumer has no id");
        ensure!(
            !self.id.contains(['.', '>', '*', '/', ' ']),
            "consumer id {:?} is not one key token",
            self.id
        );
        ensure!(
            self.source.is_some()
                || (!self.channel.is_empty() && !self.channel.contains(['.', '>', '*', '/', ' '])),
            "consumer {:?}: channel {:?} is not one key token",
            self.id,
            self.channel
        );
        for (field, source) in [
            ("source", &self.source),
            ("audio_source", &self.audio_source),
        ] {
            if let Some(source) = source {
                ensure!(
                    source.starts_with("prod=") || source.starts_with("ch="),
                    "consumer {:?}: {field} {:?} is not prod=… or ch=…",
                    self.id,
                    source
                );
            }
        }
        ensure!(
            STREAM_MODES.contains(&self.stream.as_str()),
            "consumer {:?}: stream {:?} is not {}",
            self.id,
            self.stream,
            STREAM_MODES.join(", ")
        );
        if let ConsumerKind::Pipeline { pipeline, .. } = &self.kind {
            ensure!(
                !pipeline.trim().is_empty(),
                "consumer {:?} has an empty pipeline",
                self.id
            );
        }
        Ok(())
    }

    fn video(&self) -> bool {
        self.stream != "audio"
    }

    fn audio(&self) -> bool {
        self.stream != "video"
    }
}

/// A running Consumer. A mounted pipeline has no pipeline of its own (the RTSP server owns it).
pub struct Consumer {
    spec: ConsumerSpec,
    pipeline: Option<gst::Pipeline>,
    /// The window guard of a screen output; dropping it closes the window.
    window: Option<display::Guard>,
    /// Every element of the running pipeline by name (the WHEP registry attaches to its tees).
    elements: BTreeMap<String, gst::Element>,
}

impl Consumer {
    /// Builds `spec` at NULL. The caller attaches its bus watch and calls `start`; a mounted consumer builds
    /// nothing and is started by the RTSP server on demand.
    pub fn spawn(spec: &ConsumerSpec) -> anyhow::Result<Self> {
        spec.validate()?;
        match &spec.kind {
            ConsumerKind::Pipeline { pipeline, mount } => {
                if mount.is_some() {
                    // The RTSP server parses the string when a client connects (rtsp.rs).
                    return Ok(Self {
                        spec: spec.clone(),
                        pipeline: None,
                        window: None,
                        elements: BTreeMap::new(),
                    });
                }
                let (pipeline, elements) = build_pipeline(spec, pipeline)?;
                Ok(Self {
                    spec: spec.clone(),
                    pipeline: Some(pipeline),
                    window: None,
                    elements,
                })
            }
            ConsumerKind::Screen {
                display: window_spec,
            } => {
                let (pipeline, elements, guard) = build_screen(spec, window_spec)?;
                Ok(Self {
                    spec: spec.clone(),
                    pipeline: Some(pipeline),
                    window: Some(guard),
                    elements,
                })
            }
        }
    }

    pub fn id(&self) -> &str {
        &self.spec.id
    }

    pub fn spec(&self) -> &ConsumerSpec {
        &self.spec
    }

    pub fn pipeline(&self) -> Option<&gst::Pipeline> {
        self.pipeline.as_ref()
    }

    pub fn elements(&self) -> &BTreeMap<String, gst::Element> {
        &self.elements
    }

    /// The pipeline string a `mount` consumer serves (the RTSP server builds it).
    pub fn mount_pipeline(&self) -> Option<(&str, &str)> {
        match &self.spec.kind {
            ConsumerKind::Pipeline {
                pipeline,
                mount: Some(path),
            } => Some((path, pipeline)),
            _ => None,
        }
    }

    pub fn is_mounted(&self) -> bool {
        self.mount_pipeline().is_some()
    }

    pub fn start(&self) -> anyhow::Result<()> {
        if let Some(pipeline) = &self.pipeline {
            pipeline
                .set_state(gst::State::Playing)
                .with_context(|| format!("consumer {:?} cannot play", self.spec.id))?;
        }
        Ok(())
    }

    pub fn set_state(&self, state: gst::State) -> anyhow::Result<()> {
        if let Some(pipeline) = &self.pipeline {
            pipeline
                .set_state(state)
                .with_context(|| format!("consumer {:?} cannot go to {state:?}", self.spec.id))?;
        }
        Ok(())
    }
}

impl Drop for Consumer {
    fn drop(&mut self) {
        if let Some(pipeline) = &self.pipeline {
            let _ = pipeline.set_state(gst::State::Null);
        }
        // The window guard closes the window after the pipeline stopped feeding it.
        self.window.take();
    }
}

/// The intersrc producer names of a consumer: the overrides when given, else the channel mix.
fn sources(spec: &ConsumerSpec) -> (String, String) {
    let base = |source: Option<&str>| {
        let name = source
            .map(str::to_string)
            .unwrap_or_else(|| format!("ch={}", spec.channel));
        name.trim_end_matches("=v")
            .trim_end_matches("=a")
            .to_string()
    };
    let video = base(spec.source.as_deref());
    let audio = base(spec.audio_source.as_deref());
    (format!("{video}=v"), format!("{audio}=a"))
}

/// Builds a `Pipeline` consumer: the chain from `pipeline`, its `in_v`/`in_a` entry elements linked to the
/// channel's outputs through a queue each.
fn build_pipeline(
    spec: &ConsumerSpec,
    description: &str,
) -> anyhow::Result<(gst::Pipeline, BTreeMap<String, gst::Element>)> {
    // Parse the chain as the pipeline itself, not as a bin inside a new pipeline: the engine's WebRTC
    // registry adds a viewer's queue and webrtcbin to the pipeline and links them to the template's tees,
    // and pads of two nested bins cannot be linked.
    let parsed = gst::parse::launch(description).map_err(|err| {
        crate::spec_error::SpecError(format!(
            "consumer {:?}: cannot parse the pipeline: {}",
            spec.id,
            parse_error(&err)
        ))
    })?;
    // A one-element description parses as that element rather than a pipeline; wrap it so every consumer is
    // one pipeline, like the templates that end in a muxer and a sink.
    let pipeline = match parsed.clone().downcast::<gst::Pipeline>() {
        Ok(pipeline) => pipeline,
        Err(element) => {
            let pipeline = gst::Pipeline::new();
            pipeline
                .add(&element)
                .with_context(|| format!("consumer {:?}: cannot add its element", spec.id))?;
            pipeline
        }
    };
    engine_context::configure_pipeline(&pipeline);
    let (video, audio) = sources(spec);
    let mut elements = BTreeMap::new();
    collect(pipeline.upcast_ref(), &mut elements);
    if spec.video() && !elements.contains_key("in_v") {
        return Err(crate::spec_error::SpecError(format!(
            "consumer {:?}: the pipeline has no \"in_v\" entry element for the video",
            spec.id
        ))
        .into());
    }
    if spec.audio() && !elements.contains_key("in_a") {
        return Err(crate::spec_error::SpecError(format!(
            "consumer {:?}: the pipeline has no \"in_a\" entry element for the audio",
            spec.id
        ))
        .into());
    }
    if spec.video() {
        link_input(&pipeline, &spec.id, "v", &video, &elements["in_v"], "in_v")?;
    }
    if spec.audio() {
        link_input(&pipeline, &spec.id, "a", &audio, &elements["in_a"], "in_a")?;
    }
    Ok((pipeline, elements))
}

/// Adds one `intersrc ! queue ! <entry>` branch to `pipeline`.
fn link_input(
    pipeline: &gst::Pipeline,
    id: &str,
    kind: &str,
    producer: &str,
    entry: &gst::Element,
    entry_name: &str,
) -> anyhow::Result<()> {
    let src = gst::ElementFactory::make("intersrc")
        .name(format!("{kind}_src"))
        .property("producer-name", producer)
        .build()
        .map_err(|_| anyhow!("consumer {id:?}: the intersrc element is missing"))?;
    let queue = gst::ElementFactory::make("queue")
        .name(format!("{kind}_queue"))
        .build()
        .map_err(|_| anyhow!("consumer {id:?}: the queue element is missing"))?;
    if kind == "v" {
        let _ = queue.set_property("max-size-buffers", 2u32);
        let _ = queue.set_property("max-size-bytes", 0u32);
        let _ = queue.set_property("max-size-time", 0u64);
        let _ = queue.set_property_from_str("leaky", "downstream");
    } else {
        let _ = queue.set_property("max-size-buffers", 4u32);
        let _ = queue.set_property("max-size-bytes", 0u32);
        let _ = queue.set_property("max-size-time", 0u64);
    }
    pipeline.add_many([&src, &queue])?;
    gst::Element::link(&src, &queue)?;
    let sink = entry
        .static_pad("sink")
        .ok_or_else(|| anyhow!("consumer {id:?}: \"{entry_name}\" has no sink pad"))?;
    queue
        .static_pad("src")
        .expect("queue src")
        .link(&sink)
        .map_err(|err| {
            anyhow!("consumer {id:?}: cannot link the channel to \"{entry_name}\": {err:?}")
        })?;
    Ok(())
}

/// A screen consumer, built here rather than parsed: the appsink needs the engine's display annotation.
fn build_screen(
    spec: &ConsumerSpec,
    window_spec: &DisplaySpec,
) -> anyhow::Result<(
    gst::Pipeline,
    BTreeMap<String, gst::Element>,
    display::Guard,
)> {
    let pipeline = gst::Pipeline::new();
    engine_context::configure_pipeline(&pipeline);
    let (video, audio) = sources(spec);
    let mut elements = BTreeMap::new();
    let mut guard = None;
    if spec.video() {
        let src = gst::ElementFactory::make("intersrc")
            .name("v_src")
            .property("producer-name", &video)
            .build()?;
        let queue = gst::ElementFactory::make("queue")
            .name("v_queue")
            .property("max-size-buffers", 2u32)
            .property_from_str("leaky", "downstream")
            .build()?;
        let convert = gst::ElementFactory::make("videoconvert")
            .name("v_convert")
            .property("n-threads", 2u32)
            .build()?;
        let caps = gst::ElementFactory::make("capsfilter")
            .name("v_caps")
            .property(
                "caps",
                gst::Caps::builder("video/x-raw")
                    .field("format", "RGBA")
                    .build(),
            )
            .build()?;
        let sink = screen_appsink()?;
        pipeline.add_many([&src, &queue, &convert, &caps, &sink])?;
        gst::Element::link_many([&src, &queue, &convert, &caps, &sink])?;
        elements.insert("sink".into(), sink.clone());
        guard = Some(display::attach("sink", &sink, window_spec)?);
    }
    if spec.audio() {
        let src = gst::ElementFactory::make("intersrc")
            .name("a_src")
            .property("producer-name", &audio)
            .build()?;
        let queue = gst::ElementFactory::make("queue")
            .name("a_queue")
            .property("max-size-buffers", 4u32)
            .build()?;
        let convert = gst::ElementFactory::make("audioconvert")
            .name("a_convert")
            .build()?;
        let resample = gst::ElementFactory::make("audioresample")
            .name("a_resample")
            .build()?;
        let sink = gst::ElementFactory::make("autoaudiosink")
            .name("a_sink")
            .build()?;
        pipeline.add_many([&src, &queue, &convert, &resample, &sink])?;
        gst::Element::link_many([&src, &queue, &convert, &resample, &sink])?;
    }
    let guard = guard.ok_or_else(|| {
        crate::spec_error::SpecError(format!(
            "consumer {:?}: a screen output has no video",
            spec.id
        ))
    })?;
    Ok((pipeline, elements, guard))
}

/// The appsink of a local display: RGBA frames, the newest one only, and **not clock-synced**.
///
/// A screen output is a live monitor, not a playback sink: the wgpu present (`PresentMode::Fifo`) paces the
/// window against its vsync and the one-slot [`display::FrameSlot`] drops a frame the window cannot show. With
/// `sync=true` the same pipeline as the output's audio (`autoaudiosink`, a live sink with ~200 ms latency)
/// delivered one frame in ten — 5 fps from a 50 fps channel — because the appsink waited on the pipeline clock
/// for every buffer while the audio branch's latency dominated it; the leaky queues dropped the rest.
fn screen_appsink() -> anyhow::Result<gst::Element> {
    Ok(gst::ElementFactory::make("appsink")
        .name("sink")
        .property("sync", false)
        .property("max-buffers", 1u32)
        .property("drop", true)
        .property("enable-last-sample", false)
        .build()?)
}

/// Every element in `bin`, by name (the RTSP/WHEP handshakes address elements by their spec names).
fn collect(bin: &gst::Bin, out: &mut BTreeMap<String, gst::Element>) {
    for element in bin.iterate_elements().into_iter().flatten() {
        out.insert(element.name().to_string(), element.clone());
        if let Some(nested) = element.downcast_ref::<gst::Bin>() {
            collect(nested, out);
        }
    }
}

fn parse_error(err: &gst::glib::Error) -> String {
    let mut text = err.message().to_string();
    let mut source = std::error::Error::source(err);
    while let Some(err) = source {
        text.push_str(": ");
        text.push_str(&err.to_string());
        source = err.source();
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channel::{Channel, ChannelSpec};

    fn channel() -> Channel {
        let spec: ChannelSpec = serde_json::from_value(serde_json::json!({
            "id": "main",
            "width": 320,
            "height": 180,
            "fps": "25/1",
            "background": "#000000",
            "layers": [{ "layer": 1, "a": { "source": "color=#ff0000" } }]
        }))
        .unwrap();
        Channel::new(&spec).unwrap()
    }

    fn spec(value: serde_json::Value) -> ConsumerSpec {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_pipeline_consumer_links_the_channels_entry_elements() {
        gst::init().unwrap();
        let channel = channel();
        // The link is what this test checks; starting the GL channel is best-effort on a headless test run.
        let _ = channel.start();
        let consumer = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=test",
            "channel": "main",
            "kind": {
                "type": "pipeline",
                "pipeline": "videoconvert name=in_v ! fakesink sync=false videoconvert name=in_a ! fakesink sync=false"
            }
        })))
        .unwrap();
        consumer.start().unwrap();
        assert!(
            consumer.elements()["in_v"]
                .static_pad("sink")
                .unwrap()
                .is_linked(),
            "in_v receives the channel video"
        );
        consumer.set_state(gst::State::Null).unwrap();
        channel.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn the_stream_mode_selects_the_branches() {
        gst::init().unwrap();
        let channel = channel();
        let video = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=v",
            "channel": "main",
            "stream": "video",
            "kind": { "type": "pipeline", "pipeline": "videoconvert name=in_v ! fakesink" }
        })))
        .unwrap();
        assert!(video.pipeline().is_some());
        let err = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=bad",
            "channel": "main",
            "stream": "video",
            "kind": { "type": "pipeline", "pipeline": "fakesink" }
        })))
        .err()
        .expect("a video consumer needs in_v");
        assert!(format!("{err:#}").contains("in_v"), "{err:#}");
        video.set_state(gst::State::Null).unwrap();
        channel.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn an_invalid_pipeline_reports_gstreamers_error() {
        gst::init().unwrap();
        let err = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=bad",
            "channel": "main",
            "kind": { "type": "pipeline", "pipeline": "no-such-element ! fakesink" }
        })))
        .err()
        .expect("an unknown factory fails");
        assert!(format!("{err:#}").contains("cannot parse"), "{err:#}");
    }

    #[test]
    fn a_mount_consumer_builds_nothing_until_the_server_serves_it() {
        gst::init().unwrap();
        let consumer = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=mount",
            "channel": "main",
            "kind": {
                "type": "pipeline",
                "pipeline": "videoconvert name=in_v ! rtph264pay name=pay0",
                "mount": "/main/out"
            }
        })))
        .unwrap();
        assert!(consumer.is_mounted());
        assert_eq!(
            consumer.mount_pipeline(),
            Some(("/main/out", "videoconvert name=in_v ! rtph264pay name=pay0"))
        );
        assert!(consumer.pipeline().is_none());
    }

    #[test]
    fn a_screen_output_presents_the_newest_frame_without_waiting_for_the_clock() {
        // A synchronised appsink beside the audio sink showed one frame in ten (5 fps from a 50 fps
        // channel); a local display must follow the live picture, not the audio branch's clock.
        gst::init().unwrap();
        let sink = screen_appsink().unwrap();
        assert_eq!(sink.factory().unwrap().name(), "appsink");
        assert!(
            !sink.property::<bool>("sync"),
            "the display is not clock-synced"
        );
        assert_eq!(sink.property::<u32>("max-buffers"), 1);
        assert!(sink.property::<bool>("drop"), "a slow window drops frames");
    }

    #[test]
    fn a_screen_consumer_without_a_window_server_is_an_error() {
        gst::init().unwrap();
        let err = Consumer::spawn(&spec(serde_json::json!({
            "id": "out=main=screen",
            "channel": "main",
            "stream": "video",
            "kind": { "type": "screen", "mode": "fullscreen", "display": 0 }
        })))
        .err()
        .expect("the test has no window server");
        assert!(format!("{err:#}").contains("window server"), "{err:#}");
    }
}
