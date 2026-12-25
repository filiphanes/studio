//! Consumers: every output is its own pipeline reading one Channel's mixed output.
//!
//! A Consumer is another process-isolated pipeline:
//!
//! ```text
//! intersrc ch=<c>=v ─ queue ─ in_v ! …user or template encode/sink chain…
//! intersrc ch=<c>=a ─ queue ─ in_a ! …
//! ```
//!
//! Nothing else in the engine learns what SRT, RTMP, NDI, DeckLink, a file or a custom pipeline looks like: the pipeline string is a template the UI fills, and this module only
//! links the channel's two normalized outputs to the chain's named `in_v`/`in_a` entry elements.
//!
//! A `screen` consumer is the one chain the engine writes itself: `glimagesink` (and, with audio, the machine's
//! default audio device), drawing into a window the engine places on a monitor (`screen.rs`).
//!
//! A changed spec replaces the Consumer (NULL, drop, spawn); a consumer never holds a Channel back. A
//! `mount` hands the same pipeline to the engine's RTSP server instead of running it here, so `rtsp serve`
//! is the only output that waits for a client.

use std::collections::BTreeMap;

use anyhow::{Context, anyhow, ensure};
use gstreamer as gst;
use gstreamer_gl as gst_gl;
use gstreamer_gl::prelude::*;
use serde::Deserialize;

use crate::channel::{MediaKind, source_output};
use crate::engine_context;
use crate::screen::{self, WindowSpec};

/// What a consumer carries.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ConsumerSpec {
    /// One KV key token: `gst/consumer/<id>`.
    pub id: String,
    /// The channel whose mix it reads; `gst/channel/<channel>` / `ch=<channel>=v`.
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
    /// The channel on one of the hub machine's monitors: `glimagesink` in an engine-placed window.
    Screen {
        #[serde(flatten)]
        window: WindowSpec,
    },
}

/// The accepted stream modes (NDI, DeckLink and screen outputs use them).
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
        match &self.kind {
            ConsumerKind::Pipeline { pipeline, .. } => ensure!(
                !pipeline.trim().is_empty(),
                "consumer {:?} has an empty pipeline",
                self.id
            ),
            ConsumerKind::Screen { window } => {
                window.validate(&self.id)?;
                ensure!(
                    self.video(),
                    "consumer {:?}: a screen output carries video (stream {:?})",
                    self.id,
                    self.stream
                );
            }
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
    /// A screen output's window; dropped after the pipeline, so the sink never draws into a closed window.
    window: Option<screen::Window>,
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
            ConsumerKind::Screen { window } => {
                let (pipeline, elements, window) = build_screen(spec, window)?;
                Ok(Self {
                    spec: spec.clone(),
                    pipeline: Some(pipeline),
                    window,
                    elements,
                })
            }
        }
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

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_mounted(&self) -> bool {
        self.mount_pipeline().is_some()
    }

    pub fn start(&self) -> anyhow::Result<()> {
        if let Some(pipeline) = &self.pipeline {
            if let Some(handle) = self.window.as_ref().and_then(screen::Window::handle) {
                pipeline
                    .set_state(gst::State::Ready)
                    .with_context(|| format!("consumer {:?} cannot open", self.spec.id))?;
                draw_into(&self.elements["in_v"], handle);
            }
            pipeline
                .set_state(gst::State::Playing)
                .with_context(|| format!("consumer {:?} cannot play", self.spec.id))?;
        }
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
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
        self.window.take();
    }
}

/// The intersrc producer names of a consumer: the overrides when given, else the channel mix. An explicit
/// video source feeds the audio too unless `audio_source` names a different one (a range's clean feed), so
/// a Consumer pointed at one producer reads that producer on both media, exactly like a mounted RTSP output.
fn sources(spec: &ConsumerSpec) -> (String, String) {
    let video = spec
        .source
        .clone()
        .unwrap_or_else(|| format!("ch={}", spec.channel));
    let audio = spec
        .audio_source
        .clone()
        .or_else(|| spec.source.clone())
        .unwrap_or_else(|| format!("ch={}", spec.channel));
    (
        source_output(&video, MediaKind::Video),
        source_output(&audio, MediaKind::Audio),
    )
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

/// The chain of a screen output: `glimagesink` for the picture and, with audio, the default audio device.
pub fn screen_chain(audio: bool) -> String {
    let video = "glimagesink name=in_v force-aspect-ratio=true";
    if audio {
        format!("{video}  audioconvert name=in_a ! audioresample ! autoaudiosink")
    } else {
        video.to_string()
    }
}

/// A screen consumer: the generated chain, its window, and the sink's clock mode.
///
/// Without audio the sink is **not clock-synced**: it shows each frame as the channel mixes it, the lowest
/// latency a local monitor can have, and its queue holds two frames, so a slow display drops pictures instead of
/// falling behind. With audio both sinks are synced for lip-sync.
fn build_screen(
    spec: &ConsumerSpec,
    window_spec: &WindowSpec,
) -> anyhow::Result<(
    gst::Pipeline,
    BTreeMap<String, gst::Element>,
    Option<screen::Window>,
)> {
    // The window first: without one (no window server) nothing is built.
    let window = screen::open(window_spec, &spec.id)?;
    let (pipeline, elements) = build_pipeline(spec, &screen_chain(spec.audio()))?;
    let sink = &elements["in_v"];
    sink.set_property("sync", spec.audio());
    if !spec.audio() {
        let queue = pipeline
            .by_name("v_queue")
            .ok_or_else(|| anyhow!("consumer {:?}: no video queue", spec.id))?;
        queue.set_property("max-size-buffers", 2u32);
    }
    if let Some(handle) = window.handle() {
        let overlay = sink
            .dynamic_cast_ref::<gstreamer_video::VideoOverlay>()
            .ok_or_else(|| anyhow!("consumer {:?}: glimagesink has no video overlay", spec.id))?;
        // SAFETY: the handle is the content view of the window this consumer owns; the window outlives the
        // pipeline (Drop stops the pipeline first).
        unsafe {
            gstreamer_video::prelude::VideoOverlayExtManual::set_window_handle(overlay, handle)
        };
    }
    Ok((pipeline, elements, Some(window)))
}

/// Gives the GL window of `sink` (at READY, where it has made its context) the view to draw into. The sink does
/// that itself for the first context it makes, but when the GL display refuses that one it makes another and
/// does not pass the view on (`_ensure_gl_setup`, GStreamer 1.28): the picture then plays in a window of
/// GStreamer's own, beside a black screen output.
fn draw_into(sink: &gst::Element, handle: usize) {
    let window = sink
        .property::<Option<gst_gl::GLContext>>("context")
        .and_then(|context| context.window());
    if let Some(window) = window {
        // SAFETY: `window` is a live GstGLWindow, and the handle is the content view of the window the consumer
        // owns, which outlives the pipeline.
        unsafe { gst_gl::ffi::gst_gl_window_set_window_handle(window.as_ptr(), handle) };
    }
}

/// Adds one `intersrc ! queue ! <entry>` branch to `pipeline`.
///
/// The video queue holds a second. Pictures come as soon as they are mixed, and a sink that follows the clock keeps
/// each one until the slowest branch is due: the sound's (an audio device adds up to 200 ms) or a card's own
/// buffer. A queue shorter than that wait drops most of them: with two frames, a 1080p60 output beside sound showed
/// 15 to 20 frames a second, and 5 with a 200 ms audio device. A sink that does not wait leaves the queue empty, so
/// the length costs no delay; an encoder that cannot keep up falls a second behind, then loses pictures.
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
        queue.set_property("max-size-buffers", 0u32);
        queue.set_property("max-size-bytes", 0u32);
        queue.set_property("max-size-time", gst::ClockTime::SECOND.nseconds());
        queue.set_property_from_str("leaky", "downstream");
    } else {
        queue.set_property("max-size-buffers", 4u32);
        queue.set_property("max-size-bytes", 0u32);
        queue.set_property("max-size-time", 0u64);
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
#[path = "tests/consumer.rs"]
mod tests;
