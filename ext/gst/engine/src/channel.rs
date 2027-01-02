//! Channels: CasparCG's Stage and Mixer, one fixed pipeline per channel.
//!
//! A Channel owns one `glvideomixer` backbone with a permanent background pad and two permanent mixers (video
//! and audio). Layer sides are branches hot-plugged into it:
//!
//! ```text
//! bg (color, pad sink_0) ─┐
//! layer n/a: intersrc ─ queue ─ glupload ─ glcolorconvert ─ glshader(wipe) ─ mix.sink_2n
//! layer n/b: intersrc ─ queue ─ glupload ─ glcolorconvert ─ glshader(wipe) ─ mix.sink_2n+1
//! mix ─ glshader(master FX) ─ gldownload ─ caps ─ queue ─ intersink ch=<id>=v
//!
//! layer n/a: intersrc ─ queue ─ audioconvert ─ audioresample ─ caps ─ gate ─ comp ─ eq ─ volume ─ amix_n
//! amix_n ─ level(lv_n) ─ amix.sink_%u
//! amix ─ caps ─ volume(master) ─ broadcastprocessor ─ stromdsp-meter ─ level(master_level) ─ intersink ch=<id>=a
//! ```
//!
//! Both sides of a layer stay attached, so PLAY/TAKE is a prop-group change (front swap plus the alpha/wipe
//! tween), never a pipeline relink. Only a *changed source* hot-plugs a branch: the spec's domain reconciliation
//! replaces `diff.rs`, which diffed arbitrary element/link graphs.
//!
//! **No CPU conversion in the branch.** `intersrc` already carries one of RGBA/BGRA/NV12/I420 from a
//! Producer's tail; `glupload` + `glcolorconvert` convert it to the mixer's GLMemory on the GPU. A
//! `videoconvert` here would copy every frame through system memory for nothing.
//!
//! **The end of a clip.** A clip that ended keeps its last frame on its layer. The mixer waits for every input that may
//! still bring a frame, until the channel's latency has passed, so a layer that only went quiet would hold up the live
//! camera on the next one. The Producer sends `CLIP_END` behind its last frame, and the branch then queues that frame once
//! more at the mixer, dated `NEVER`: an input with a frame in its queue is not waited for, and one that is not due yet
//! leaves the picture alone. The next frame of the clip takes its place. The sound needs none of this: its output waits
//! for the clock.
//!
//! Layer audio is a console strip per side (gate → compressor → EQ → fader) with a `level` on the layer bus,
//! and the master has its own fader, broadcast processor and loudness meter. The runtime values of every
//! element are groups in the layer runtime record, held by the engine, so the graph shape never changes
//! when an operator edits them.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, Once};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_base as gst_base;
use gst_base::prelude::*;
use serde::Deserialize;

use crate::engine_context;
use crate::producer::CLIP_END;
use crate::streams::{FrameStats, LoudnessSpec, METER_PERIOD, MeterSpec};

/// How long a detached branch may take to go idle before the channel gives up on blocking it.
const IDLE_TIMEOUT: Duration = Duration::from_secs(1);

/// The running time of the frame that keeps an ended clip's mixer pad busy: a century, which no engine reaches.
const NEVER: gst::ClockTime = gst::ClockTime::from_seconds(100 * 365 * 24 * 3600);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    A,
    B,
}

impl Side {
    fn suffix(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }

    fn bit(self) -> u32 {
        match self {
            Self::A => 0,
            Self::B => 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct LayerSideSpec {
    /// A producer (`prod=in=cam1`, `prod=ly=ch1=1=a`), a channel route (`ch=clean`) or an inline color
    /// (`color=#ff0000ff`).
    pub source: String,
    #[serde(default = "default_true")]
    pub audio: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct LayerSpec {
    /// 1 or more; layer 0 is the background.
    pub layer: u32,
    /// The side that carries the picture; the other is the preloaded next side.
    #[serde(default = "default_side")]
    pub front: Side,
    #[serde(default)]
    pub a: Option<LayerSideSpec>,
    #[serde(default)]
    pub b: Option<LayerSideSpec>,
}

fn default_side() -> Side {
    Side::A
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ChannelSpec {
    /// One KV key token: `gst/channel/<id>`, `ch=<id>=v`.
    pub id: String,
    #[serde(default = "default_1920")]
    pub width: u32,
    #[serde(default = "default_1080")]
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: String,
    #[serde(default = "default_48000")]
    pub sample_rate: u32,
    #[serde(default = "default_2")]
    pub audio_channels: u32,
    /// A color (`#RRGGBB`/`#RRGGBBAA`) or `none` for a transparent channel (a sub-mix above layer 0).
    #[serde(default = "default_black")]
    pub background: String,
    #[serde(default)]
    pub layers: Vec<LayerSpec>,
    /// The bus key of the packed meter frame (layers in ascending order, then the master). The engine's
    /// extension to the sketch: playout names it `playout.<c>.meter`.
    #[serde(default)]
    pub meter: Option<String>,
    /// The bus key of the `stromdsp-meter` loudness JSON (`playout/<c>/@loudness`), when the element exists.
    #[serde(default)]
    pub loudness: Option<String>,
}

fn default_1920() -> u32 {
    1920
}
fn default_1080() -> u32 {
    1080
}
fn default_fps() -> String {
    "50/1".to_string()
}
fn default_48000() -> u32 {
    48000
}
fn default_2() -> u32 {
    2
}
fn default_black() -> String {
    "#000000".to_string()
}

impl ChannelSpec {
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(!self.id.is_empty(), "a channel has no id");
        ensure!(
            !self.id.contains(['.', '>', '*', '/', ' ']),
            "channel id {:?} is not one key token",
            self.id
        );
        ensure!(
            (16..=7680).contains(&self.width) && (16..=7680).contains(&self.height),
            "channel {:?} size {}×{} is not 16..7680",
            self.id,
            self.width,
            self.height
        );
        fps_fraction(&self.fps)?;
        ensure!(
            (8_000..=192_000).contains(&self.sample_rate),
            "sample rate {} is not 8000..192000",
            self.sample_rate
        );
        ensure!(
            (1..=32).contains(&self.audio_channels),
            "audio channels {} is not 1..32",
            self.audio_channels
        );
        if self.background != "none" && self.background != "transparent" {
            color_argb(&self.background)?;
        }
        let mut seen = HashSet::new();
        for layer in &self.layers {
            ensure!(layer.layer >= 1, "layer numbers start at 1");
            ensure!(
                seen.insert(layer.layer),
                "layer {} is listed twice",
                layer.layer
            );
            for side in [&layer.a, &layer.b].into_iter().flatten() {
                validate_source(&side.source)?;
            }
        }
        Ok(())
    }

    fn same_backbone(&self, other: &Self) -> bool {
        self.id == other.id
            && self.width == other.width
            && self.height == other.height
            && self.fps == other.fps
            && self.sample_rate == other.sample_rate
            && self.audio_channels == other.audio_channels
            && self.background == other.background
    }
}

fn validate_source(source: &str) -> anyhow::Result<()> {
    ensure!(!source.is_empty(), "a layer side has no source");
    if let Some(color) = source.strip_prefix("color=") {
        color_argb(color)?;
        return Ok(());
    }
    ensure!(
        source.starts_with("prod=") || source.starts_with("ch="),
        "source {:?} is not prod=…, ch=… or color=…",
        source
    );
    ensure!(
        !source.contains(' '),
        "source {:?} contains a space",
        source
    );
    Ok(())
}

fn fps_fraction(text: &str) -> anyhow::Result<gst::Fraction> {
    let (num, den) = text
        .split_once('/')
        .ok_or_else(|| anyhow!("frame rate {:?} is not N/D", text))?;
    let num: i32 = num.parse().context("frame rate numerator")?;
    let den: i32 = den.parse().context("frame rate denominator")?;
    ensure!(
        num > 0 && den > 0,
        "frame rate {:?} is not a positive fraction",
        text
    );
    Ok(gst::Fraction::new(num, den))
}

/// `#RRGGBB` or `#RRGGBBAA` → the big-endian ARGB `videotestsrc foreground-color` takes.
fn color_argb(color: &str) -> anyhow::Result<u32> {
    let text = color.strip_prefix('#').unwrap_or(color);
    ensure!(
        (text.len() == 6 || text.len() == 8) && text.chars().all(|c| c.is_ascii_hexdigit()),
        "color {:?} is not #RRGGBB or #RRGGBBAA",
        color
    );
    let rgb = u32::from_str_radix(&text[..6], 16).expect("checked hex");
    let alpha = if text.len() == 8 {
        u32::from_str_radix(&text[6..], 16).expect("checked hex")
    } else {
        0xff
    };
    Ok((alpha << 24) | rgb)
}

/// The media kind an engine output name carries (`ch=main=v`, `prod=in=cam1=a`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaKind {
    Video,
    Audio,
}

impl MediaKind {
    fn suffix(self) -> &'static str {
        match self {
            Self::Video => "=v",
            Self::Audio => "=a",
        }
    }
}

/// Whether `id` is a layer producer's id (`ly=<channel>=<layer>=<side>`), whose last segment is the side of
/// the layer, not a media kind.
fn is_layer_producer(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("ly=") else {
        return false;
    };
    let Some((before_side, side)) = rest.rsplit_once('=') else {
        return false;
    };
    matches!(side, "a" | "b")
        && before_side
            .rsplit('=')
            .next()
            .is_some_and(|layer| layer.parse::<u32>().is_ok())
}

/// A source name without the engine's media-kind suffix.
///
/// A layer producer's id ends in its side (`prod=ly=main=10=a`), so that `=a` is part of the id, never an
/// audio kind: it stays, and the kind is appended after it (`prod=ly=main=10=a=v`, `prod=ly=main=10=a=a`).
pub(crate) fn source_base(source: &str) -> &str {
    if source.strip_prefix("prod=").is_some_and(is_layer_producer) {
        return source;
    }
    source
        .strip_suffix(MediaKind::Video.suffix())
        .or_else(|| source.strip_suffix(MediaKind::Audio.suffix()))
        .unwrap_or(source)
}

/// The `intersrc` producer name one media kind of `source` reads (`ch=main` → `ch=main=v`).
pub(crate) fn source_output(source: &str, kind: MediaKind) -> String {
    format!("{}{}", source_base(source), kind.suffix())
}

/// A video branch: its bin, the ghost pad into the mixer, the mixer request pad it holds.
struct VideoBranch {
    bin: gst::Bin,
    src: gst::Pad,
    mixer_pad: gst::Pad,
}

/// An audio branch: its bin, the ghost pad into the layer bus, the layer audio mixer request pad.
struct AudioBranch {
    bin: gst::Bin,
    src: gst::Pad,
    layer_pad: gst::Pad,
}

struct Branch {
    video: Option<VideoBranch>,
    audio: Option<AudioBranch>,
    /// The source this branch was built for (to tell a prop change from a relink).
    side: LayerSideSpec,
}

/// How much sound an `audiomixer` mixes at a time, and how late a buffer may come.
///
/// A source's buffer is due here at its time plus the latency the source announced, but the thread that brings it wakes up a
/// little later. A mixer waits for a block until its last sample is due, and not longer: a buffer that begins just before the
/// end of the block then came too late, and the rest of the block was silent, a few milliseconds several times a second. So a
/// mixer waits `SOUND_MARGIN` longer, and its blocks are half of GStreamer's 10 ms, so that it delays the sound no more.
const SOUND_BLOCK: gst::ClockTime = gst::ClockTime::from_mseconds(5);
const SOUND_MARGIN: gst::ClockTime = gst::ClockTime::from_mseconds(5);

/// A live `audiomixer` for `pipeline` that starts at the present (`start_now`).
fn audio_mixer(name: &str, pipeline: &gst::Pipeline) -> anyhow::Result<gst::Element> {
    let mixer = gst::ElementFactory::make("audiomixer")
        .name(name)
        .property("force-live", true)
        .property("output-buffer-duration", SOUND_BLOCK)
        .property("latency", SOUND_MARGIN)
        .build()
        .map_err(|_| anyhow!("the channel needs audiomixer"))?;
    start_now(mixer.downcast_ref().ok_or_else(|| anyhow!("audiomixer is no aggregator"))?, pipeline);
    Ok(mixer)
}

/// One layer's audio sub-mix: its `audiomixer`, the post-fader `level`, and the channel mixer request pad.
struct LayerBus {
    amix: gst::Element,
    level: gst::Element,
    channel_pad: gst::Pad,
    /// A silence source into the layer bus while no side carries audio.
    silence: Option<Silence>,
}

struct Silence {
    src: gst::Element,
    caps: gst::Element,
    layer_pad: gst::Pad,
}

/// A running channel: the fixed backbone and the hot-plugged layer branches.
pub struct Channel {
    spec: ChannelSpec,
    pipeline: gst::Pipeline,
    mix: gst::Element,
    #[cfg_attr(not(test), allow(dead_code))]
    vfx: gst::Element,
    amix: gst::Element,
    /// Every element the prop groups may target, by the name playout uses.
    elements: BTreeMap<String, gst::Element>,
    branches: HashMap<(u32, Side), Branch>,
    buses: HashMap<u32, LayerBus>,
    loudness: Option<LoudnessSpec>,
    /// The programme frame gauge, fed by a pad probe on the picture that leaves the channel.
    stats: Arc<Mutex<FrameStats>>,
}

impl Channel {
    /// Builds the fixed backbone and attaches every layer of `spec`. At NULL; the caller attaches its bus
    /// watch and starts it.
    pub fn new(spec: &ChannelSpec) -> anyhow::Result<Self> {
        spec.validate()?;
        let pipeline = gst::Pipeline::new();
        engine_context::configure_pipeline(&pipeline);
        let fps = fps_fraction(&spec.fps)?;
        let mut elements = BTreeMap::new();

        // `force-live` and `background` are construct-only: set them on the builder, not after construction.
        let mix = gst::ElementFactory::make("glvideomixer")
            .name("mix")
            .property_from_str("background", "transparent")
            .property("force-live", true)
            .build()
            .map_err(|_| anyhow!("the channel needs glvideomixer"))?;
        start_now(&inner_mixer(&mix).ok_or_else(|| anyhow!("glvideomixer has no mixer in it"))?, &pipeline);
        pipeline.add(&mix)?;
        elements.insert("mix".into(), mix.clone());

        // The background: layer 0's pad, normalized to the whole output. A sub-mix above layer 0 has none
        // (`background: "none"`), so its picture stays transparent where no layer paints.
        if spec.background != "none" && spec.background != "transparent" {
            let src = element("videotestsrc", "bg_src")?;
            set(&src, "is-live", true)?;
            set_str(&src, "pattern", "solid-color")?;
            set(&src, "foreground-color", color_argb(&spec.background)?)?;
            let caps = element("capsfilter", "bg_caps")?;
            set(&caps, "caps", raw_video_caps("RGBA", 16, 16, fps)?)?;
            let queue = element("queue", "bg_queue")?;
            live_queue(&queue);
            pipeline.add_many([&src, &caps, &queue])?;
            gst::Element::link_many([&src, &caps, &queue])?;
            let pad = request_mixer_pad(&mix, 0, Side::A)?;
            set_pad(&pad, "zorder", 0u32)?;
            set_pad(&pad, "alpha", 1.0f64)?;
            set_pad(&pad, "xpos", 0i32)?;
            set_pad(&pad, "ypos", 0i32)?;
            set_pad(&pad, "width", spec.width as i32)?;
            set_pad(&pad, "height", spec.height as i32)?;
            queue
                .static_pad("src")
                .expect("queue src")
                .link(&pad)
                .map_err(|err| anyhow!("the background cannot link to the mixer: {err:?}"))?;
            elements.insert("bg_src".into(), src);
        }

        // The master FX pass: the engine's fragment, identity uniforms until an `fx` group selects one.
        let vfx = element("glshader", "vfx")?;
        set(&vfx, "fragment", crate::mixer::master_fx::FRAGMENT)?;
        set(
            &vfx,
            "uniforms",
            crate::mixer::master_fx::Settings::default().uniforms(0.0),
        )?;
        // No held `fx` group yet: the master pass is the identity, so bypass it until one selects an effect.
        crate::mixer::set_passthrough(&vfx, true);
        // Keep the CPU boundary until every Consumer can take GLMemory.
        let down = element("gldownload", "vfxdown")?;
        let vcaps = element("capsfilter", "vcaps")?;
        set(
            &vcaps,
            "caps",
            gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .field("width", spec.width as i32)
                .field("height", spec.height as i32)
                .field("framerate", fps)
                .field("pixel-aspect-ratio", gst::Fraction::new(1, 1))
                .build(),
        )?;
        let qout = element("queue", "q_vout")?;
        leaky_queue(&qout);
        let vout = element("intersink", "vout")?;
        set(&vout, "producer-name", format!("ch={}=v", spec.id))?;
        // The mixer already paces the pictures (its background is live and it runs `force-live`), so the output link
        // passes each one on at once. Waiting for the clock here would add the latency of the whole channel, its
        // sound included, and the sink's 20 ms deadline to every screen. The sound link keeps the wait.
        set(&vout, "sync", false)?;
        pipeline.add_many([&vfx, &down, &vcaps, &qout, &vout])?;
        gst::Element::link_many([&mix, &vfx, &down, &vcaps, &qout, &vout])?;
        elements.insert("vfx".into(), vfx.clone());

        // The programme frame gauge: every picture that leaves the channel (after the master FX pass, the
        // CPU boundary and the leaky queue) is one sample of the interval the bus watch publishes on
        // `gst/channel/<id>/@stats`. The probe only records an instant; the averaging is FrameStats'.
        let stats = Arc::new(Mutex::new(FrameStats::new(Instant::now())));
        if let Some(pad) = vout.static_pad("sink") {
            let recorded = stats.clone();
            pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                recorded
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .record(Instant::now());
                gst::PadProbeReturn::Ok
            });
        }

        // The channel audio mixer and its master chain.
        let amix = audio_mixer("amix", &pipeline)?;
        pipeline.add(&amix)?;
        elements.insert("amix".into(), amix.clone());
        let acaps = element("capsfilter", "acaps")?;
        set(&acaps, "caps", audio_caps(spec)?)?;
        let master = element("volume", "master")?;
        set(&master, "volume", 1.0f64)?;
        pipeline.add_many([&acaps, &master])?;
        gst::Element::link_many([&amix, &acaps, &master])?;
        elements.insert("master".into(), master.clone());

        let mut loudness = None;
        let mut current = master.clone();
        if gst::ElementFactory::find("stromdsp-broadcastprocessor").is_some() {
            let mfx = element("stromdsp-broadcastprocessor", "mfx")?;
            neutral_broadcast_processor(&mfx);
            pipeline.add(&mfx)?;
            elements.insert("mfx".into(), mfx.clone());
            gst::Element::link(&current, &mfx)?;
            current = mfx.clone();
            if let Some(subject) = &spec.loudness
                && gst::ElementFactory::find("stromdsp-meter").is_some()
            {
                let meter = element("stromdsp-meter", "mmeter")?;
                // The element's own types (guint, gboolean), through the GParamSpec so no type is guessed.
                crate::props::set_property(&meter, "interval", &serde_json::json!(500))?;
                crate::props::set_property(&meter, "true-peak", &serde_json::json!(true))?;
                pipeline.add(&meter)?;
                gst::Element::link(&current, &meter)?;
                current = meter;
                loudness = Some(LoudnessSpec {
                    subject: subject.clone(),
                    element: Some("mmeter".into()),
                    interval: 500,
                });
            }
        }
        let level = element("level", "master_level")?;
        set(&level, "post-messages", true)?;
        set(&level, "interval", METER_PERIOD.as_nanos() as u64)?;
        let aconv = element("audioconvert", "mconv")?;
        let aout = element("intersink", "aout")?;
        set(&aout, "producer-name", format!("ch={}=a", spec.id))?;
        pipeline.add_many([&level, &aconv, &aout])?;
        gst::Element::link(&current, &level)?;
        gst::Element::link(&level, &aconv)?;
        gst::Element::link(&aconv, &aout)?;
        elements.insert("master_level".into(), level.clone());

        let mut channel = Self {
            spec: spec.clone(),
            pipeline,
            mix,
            vfx,
            amix,
            elements,
            branches: HashMap::new(),
            buses: HashMap::new(),
            loudness,
            stats,
        };
        channel.apply_layers(&spec.layers, true)?;
        Ok(channel)
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn start(&self) -> anyhow::Result<()> {
        self.pipeline
            .set_state(gst::State::Playing)
            .with_context(|| format!("channel {:?} cannot play", self.spec.id))?;
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn set_state(&self, state: gst::State) -> anyhow::Result<()> {
        self.pipeline
            .set_state(state)
            .with_context(|| format!("channel {:?} cannot go to {state:?}", self.spec.id))?;
        Ok(())
    }

    pub fn elements(&self) -> &BTreeMap<String, gst::Element> {
        &self.elements
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn vfx(&self) -> &gst::Element {
        &self.vfx
    }

    /// Whether a changed spec needs a new pipeline rather than hot-plugged branches.
    pub fn needs_rebuild(&self, new: &ChannelSpec) -> bool {
        !self.spec.same_backbone(new)
    }

    /// Reconciles the layer branches with `new_spec`. The backbone never changes here (`needs_rebuild` told
    /// the caller to rebuild instead). Both sides of every layer stay attached; only a changed or removed
    /// source is detached and replaced.
    pub fn reconcile(&mut self, new_spec: &ChannelSpec) -> anyhow::Result<()> {
        ensure!(
            self.spec.same_backbone(new_spec),
            "channel {:?}: a backbone change needs a new pipeline",
            self.spec.id
        );
        new_spec.validate()?;
        self.apply_layers(&new_spec.layers, false)?;
        self.spec = new_spec.clone();
        Ok(())
    }

    /// Re-attaches the branches that read `producer` (its engine id: `in=media`, `ly=ch=1=a`). A replaced
    /// Producer usually lets the `inter` plugin re-attach the branch's `intersrc` to the new `intersink`, but a
    /// producer that was looping its hold tail can leave the branch waiting and the mixer stalled; recreating
    /// the branches makes the new frames flow again.
    pub fn reset_source(&mut self, producer: &str) -> anyhow::Result<bool> {
        let keys: Vec<(u32, Side)> = self
            .branches
            .iter()
            .filter(|(_, branch)| source_producer(&branch.side.source) == Some(producer))
            .map(|(key, _)| *key)
            .collect();
        if keys.is_empty() {
            return Ok(false);
        }
        self.detach_branches(&keys)?;
        for key in keys {
            let spec = self
                .spec
                .layers
                .iter()
                .find(|layer| layer.layer == key.0)
                .and_then(|layer| match key.1 {
                    Side::A => layer.a.clone(),
                    Side::B => layer.b.clone(),
                });
            if let Some(spec) = spec {
                let branch = self.attach_branch(key.0, key.1, spec)?;
                self.branches.insert(key, branch);
            }
        }
        Ok(true)
    }

    /// The packed meter: one `level` per layer in ascending order, then the master last.
    pub fn meter_spec(&self) -> Option<MeterSpec> {
        let subject = self.spec.meter.clone()?;
        let mut elements: Vec<String> = self
            .buses
            .keys()
            .copied()
            .collect::<Vec<_>>()
            .into_iter()
            .map(|layer| format!("lv_{layer}"))
            .collect();
        elements.sort_by_key(|name| {
            name.trim_start_matches("lv_")
                .parse::<u32>()
                .unwrap_or(u32::MAX)
        });
        elements.push("master_level".into());
        Some(MeterSpec { subject, elements })
    }

    pub fn loudness_spec(&self) -> Option<&LoudnessSpec> {
        self.loudness.as_ref()
    }

    /// The programme frame gauge, shared with the bus watch that publishes it.
    pub fn stats(&self) -> Arc<Mutex<FrameStats>> {
        self.stats.clone()
    }

    /// The level elements must post their levels (new layer buses included).
    pub fn configure_meters(&self) -> anyhow::Result<()> {
        for layer in self.buses.keys() {
            if let Some(level) = self.pipeline.by_name(&format!("lv_{layer}")) {
                set(&level, "post-messages", true)?;
                set(&level, "interval", METER_PERIOD.as_nanos() as u64)?;
            }
        }
        Ok(())
    }

    /// Attaches/detaches branches until the running layers match `layers`.
    fn apply_layers(&mut self, layers: &[LayerSpec], initial: bool) -> anyhow::Result<()> {
        let wanted: HashMap<(u32, Side), &LayerSideSpec> = layers
            .iter()
            .flat_map(|layer| {
                [(Side::A, &layer.a), (Side::B, &layer.b)]
                    .into_iter()
                    .filter_map(move |(side, spec)| {
                        spec.as_ref().map(|spec| ((layer.layer, side), spec))
                    })
            })
            .collect();
        let wanted_layers: HashSet<u32> = layers.iter().map(|layer| layer.layer).collect();

        // Branches that go: a removed layer, a removed side, or a changed source / audio flag.
        let mut detach = Vec::new();
        for (&(layer, side), branch) in self.branches.iter() {
            let keep = wanted_layers.contains(&layer)
                && wanted
                    .get(&(layer, side))
                    .is_some_and(|spec| **spec == branch.side);
            if !keep {
                detach.push((layer, side));
            }
        }
        if !detach.is_empty() {
            self.detach_branches(&detach)?;
        }

        // Layer buses for new layers (a video-only layer still gets one, so its meter slot is stable).
        for &layer in &wanted_layers {
            self.ensure_layer_bus(layer)?;
        }

        // Attach the new or changed sides, video then audio.
        let mut order: Vec<(u32, Side)> = wanted.keys().copied().collect();
        order.sort_by_key(|(layer, side)| (*layer, side.bit()));
        for (layer, side) in order {
            if self.branches.contains_key(&(layer, side)) {
                continue;
            }
            let spec = wanted[&(layer, side)].clone();
            let branch = self.attach_branch(layer, side, spec)?;
            self.branches.insert((layer, side), branch);
        }

        // Remove layer buses of layers that are gone (their branches were detached above).
        let gone: Vec<u32> = self
            .buses
            .keys()
            .copied()
            .filter(|layer| !wanted_layers.contains(layer))
            .collect();
        for layer in gone {
            self.remove_layer_bus(layer)?;
        }
        let _ = initial;
        Ok(())
    }

    /// Builds one layer side's video and audio branches and hot-plugs them.
    fn attach_branch(
        &mut self,
        layer: u32,
        side: Side,
        spec: LayerSideSpec,
    ) -> anyhow::Result<Branch> {
        let video = self.attach_video_branch(layer, side, &spec)?;
        let audio = if spec.audio
            && !spec.source.starts_with("color=")
            && !spec.source.starts_with("ch=")
        {
            Some(self.attach_audio_branch(layer, side, &spec.source)?)
        } else {
            None
        };
        Ok(Branch {
            video: Some(video),
            audio,
            side: spec,
        })
    }

    fn attach_video_branch(
        &mut self,
        layer: u32,
        side: Side,
        spec: &LayerSideSpec,
    ) -> anyhow::Result<VideoBranch> {
        let fps = fps_fraction(&self.spec.fps)?;
        let name = format!("vbranch_{layer}_{}", side.suffix());
        let bin = gst::Bin::builder().name(&name).build();
        let shader_name = format!("wipe_{layer}_{}", side.suffix());
        let mut chain: Vec<gst::Element> = Vec::new();
        if let Some(color) = spec.source.strip_prefix("color=") {
            let src = element("videotestsrc", &format!("src_{layer}_{}", side.suffix()))?;
            set(&src, "is-live", true)?;
            set_str(&src, "pattern", "solid-color")?;
            set(&src, "foreground-color", color_argb(color)?)?;
            let caps = element("capsfilter", &format!("caps_{layer}_{}", side.suffix()))?;
            set(&caps, "caps", raw_video_caps("RGBA", 16, 16, fps)?)?;
            bin.add_many([&src, &caps])?;
            gst::Element::link_many([&src, &caps])?;
            chain.push(caps);
        } else {
            let src = element("intersrc", &format!("src_{layer}_{}", side.suffix()))?;
            set(&src, "producer-name", video_producer(&spec.source))?;
            bin.add(&src)?;
            chain.push(src);
        }
        let queue = element("queue", &format!("q_{layer}_{}", side.suffix()))?;
        live_queue(&queue);
        let upload = element("glupload", &format!("glup_{layer}_{}", side.suffix()))?;
        let convert = element(
            "glcolorconvert",
            &format!("glconv_{layer}_{}", side.suffix()),
        )?;
        let shader = element("glshader", &shader_name)?;
        set(&shader, "fragment", crate::mixer::wipe::FRAGMENT)?;
        set(
            &shader,
            "uniforms",
            crate::mixer::wipe::Settings::default().uniforms(0.0),
        )?;
        // The resting wipe is the full reveal: the branch forwards its frame until a mask is written.
        crate::mixer::set_passthrough(&shader, true);
        bin.add_many([&queue, &upload, &convert, &shader])?;
        chain.extend([queue, upload, convert, shader.clone()]);
        gst::Element::link_many(&chain)?;

        // The ghost src pad is the branch's link point; hot-unplugging only touches it.
        let src = shader
            .static_pad("src")
            .ok_or_else(|| anyhow!("{name}: the wipe shader has no src pad"))?;
        let ghost = gst::GhostPad::with_target(&src)
            .with_context(|| format!("{name}: cannot ghost the wipe shader"))?;
        bin.add_pad(&ghost)?;
        self.pipeline.add(&bin)?;

        let mixer_pad = request_mixer_pad(&self.mix, layer, side)?;
        set_pad(&mixer_pad, "zorder", layer)?;
        set_pad(&mixer_pad, "alpha", 1.0f64)?;
        set_pad(&mixer_pad, "xpos", 0i32)?;
        set_pad(&mixer_pad, "ypos", 0i32)?;
        set_pad(&mixer_pad, "width", self.spec.width as i32)?;
        set_pad(&mixer_pad, "height", self.spec.height as i32)?;
        hold_the_last_frame(ghost.upcast_ref(), mixer_queue(&self.mix, &mixer_pad)?);
        ghost
            .link(&mixer_pad)
            .map_err(|err| anyhow!("{name}: cannot link to the mixer: {err:?}"))?;
        self.elements.insert(shader_name, shader);
        bin.sync_state_with_parent()
            .with_context(|| format!("{name}: cannot start the branch"))?;
        Ok(VideoBranch {
            bin,
            src: ghost.upcast(),
            mixer_pad,
        })
    }

    fn attach_audio_branch(
        &mut self,
        layer: u32,
        side: Side,
        source: &str,
    ) -> anyhow::Result<AudioBranch> {
        let name = format!("abranch_{layer}_{}", side.suffix());
        let bin = gst::Bin::builder().name(&name).build();
        let src = element("intersrc", &format!("asrc_{layer}_{}", side.suffix()))?;
        set(&src, "producer-name", audio_producer(source))?;
        let queue = element("queue", &format!("aq_{layer}_{}", side.suffix()))?;
        set(&queue, "max-size-buffers", 4u32)?;
        set(&queue, "max-size-bytes", 0u32)?;
        set(&queue, "max-size-time", 0u64)?;
        let convert = element("audioconvert", &format!("aconv_{layer}_{}", side.suffix()))?;
        let resample = element("audioresample", &format!("ares_{layer}_{}", side.suffix()))?;
        let caps = element("capsfilter", &format!("acaps_{layer}_{}", side.suffix()))?;
        set(&caps, "caps", audio_caps(&self.spec)?)?;
        bin.add_many([&src, &queue, &convert, &resample, &caps])?;
        let mut chain = vec![src, queue, convert, resample, caps];

        // The console strip exists only when the statically linked strom-dsp elements do;
        // their neutral records change no sound, so the branch is the same on a machine without them.
        let sfx = format!("{layer}_{}", side.suffix());
        if gst::ElementFactory::find("stromdsp-gate").is_some() {
            let gate = element("stromdsp-gate", &format!("gate_{sfx}"))?;
            neutral_gate(&gate);
            bin.add(&gate)?;
            chain.push(gate.clone());
            self.elements.insert(format!("gate_{sfx}"), gate);
        }
        if gst::ElementFactory::find("stromdsp-compressor").is_some() {
            let comp = element("stromdsp-compressor", &format!("comp_{sfx}"))?;
            neutral_compressor(&comp);
            bin.add(&comp)?;
            chain.push(comp.clone());
            self.elements.insert(format!("comp_{sfx}"), comp);
        }
        if gst::ElementFactory::find("stromdsp-equalizer").is_some() {
            let eq = element("stromdsp-equalizer", &format!("eq_{sfx}"))?;
            neutral_equalizer(&eq);
            bin.add(&eq)?;
            chain.push(eq.clone());
            self.elements.insert(format!("eq_{sfx}"), eq);
        }
        let volume = element("volume", &format!("vol_{sfx}"))?;
        set(&volume, "volume", 1.0f64)?;
        bin.add(&volume)?;
        chain.push(volume.clone());
        self.elements.insert(format!("vol_{sfx}"), volume);
        gst::Element::link_many(&chain)?;

        let shader_src = chain
            .last()
            .and_then(|element| element.static_pad("src"))
            .ok_or_else(|| anyhow!("{name}: the audio branch has no src pad"))?;
        let ghost = gst::GhostPad::with_target(&shader_src)
            .with_context(|| format!("{name}: cannot ghost the audio branch"))?;
        bin.add_pad(&ghost)?;
        self.pipeline.add(&bin)?;

        let bus = self
            .buses
            .get_mut(&layer)
            .ok_or_else(|| anyhow!("layer {layer} has no audio bus"))?;
        if let Some(silence) = bus.silence.take() {
            remove_silence(&silence);
        }
        let layer_pad = bus
            .amix
            .request_pad_simple("sink_%u")
            .ok_or_else(|| anyhow!("layer {layer}: no audio mixer input pad"))?;
        ghost
            .link(&layer_pad)
            .map_err(|err| anyhow!("{name}: cannot link to the layer mixer: {err:?}"))?;
        bin.sync_state_with_parent()
            .with_context(|| format!("{name}: cannot start the branch"))?;
        Ok(AudioBranch {
            bin,
            src: ghost.upcast(),
            layer_pad,
        })
    }

    fn ensure_layer_bus(&mut self, layer: u32) -> anyhow::Result<()> {
        if self.buses.contains_key(&layer) {
            return Ok(());
        }
        let amix = audio_mixer(&format!("amix_{layer}"), &self.pipeline)?;
        let level = element("level", &format!("lv_{layer}"))?;
        set(&level, "post-messages", true)?;
        set(&level, "interval", METER_PERIOD.as_nanos() as u64)?;
        self.pipeline.add_many([&amix, &level])?;
        gst::Element::link(&amix, &level)?;
        let channel_pad = self
            .amix
            .request_pad_simple("sink_%u")
            .ok_or_else(|| anyhow!("channel {:?}: no audio mixer input pad", self.spec.id))?;
        level
            .static_pad("src")
            .expect("level src")
            .link(&channel_pad)
            .map_err(|err| anyhow!("layer {layer}: cannot link to the channel mixer: {err:?}"))?;
        // A layer of a channel that plays already: what is added to a running pipeline stays off until it is started, and the
        // layer would show its picture without its sound.
        for element in [&level, &amix] {
            element
                .sync_state_with_parent()
                .with_context(|| format!("layer {layer}: cannot start its audio bus"))?;
        }
        self.buses.insert(
            layer,
            LayerBus {
                amix,
                level,
                channel_pad,
                silence: None,
            },
        );
        // A layer with no audio side keeps a silent source, so every layer has a meter and a level element.
        self.ensure_silence(layer)?;
        Ok(())
    }

    fn ensure_silence(&mut self, layer: u32) -> anyhow::Result<()> {
        let bus = self.buses.get_mut(&layer).expect("the bus exists");
        if bus.silence.is_some() {
            return Ok(());
        }
        let src = element("audiotestsrc", &format!("silence_{layer}"))?;
        set(&src, "is-live", true)?;
        set_str(&src, "wave", "silence")?;
        set(
            &src,
            "samplesperbuffer",
            (self.spec.sample_rate / crate::producer::SILENCE_RATE).max(1) as i32,
        )?;
        let caps = element("capsfilter", &format!("silcaps_{layer}"))?;
        set(&caps, "caps", audio_caps(&self.spec)?)?;
        self.pipeline.add_many([&src, &caps])?;
        gst::Element::link(&src, &caps)?;
        let layer_pad = bus
            .amix
            .request_pad_simple("sink_%u")
            .ok_or_else(|| anyhow!("layer {layer}: no audio mixer input pad"))?;
        caps.static_pad("src")
            .expect("capsfilter src")
            .link(&layer_pad)
            .map_err(|err| anyhow!("layer {layer}: the silence cannot link: {err:?}"))?;
        src.sync_state_with_parent()?;
        caps.sync_state_with_parent()?;
        bus.silence = Some(Silence {
            src,
            caps,
            layer_pad,
        });
        Ok(())
    }

    fn remove_layer_bus(&mut self, layer: u32) -> anyhow::Result<()> {
        let Some(mut bus) = self.buses.remove(&layer) else {
            return Ok(());
        };
        if let Some(silence) = bus.silence.take() {
            remove_silence(&silence);
        }
        if let Some(level) = bus.level.static_pad("src")
            && level.is_linked()
            && let Some(peer) = level.peer()
        {
            let _ = level.unlink(&peer);
        }
        self.amix.release_request_pad(&bus.channel_pad);
        let _ = bus.amix.set_state(gst::State::Null);
        let _ = bus.level.set_state(gst::State::Null);
        let _ = self.pipeline.remove(&bus.amix);
        let _ = self.pipeline.remove(&bus.level);
        self.elements.remove(&format!("lv_{layer}"));
        Ok(())
    }

    /// Detaches branches with one shared deadline: what every pad still sends is dropped first, then they are all waited for
    /// at once. Waiting for them one after another could take `count × 1 s` on a stalled stream. A pad that is not idle by
    /// then waits for room in the mixer: its input is flushed, or the release would wait as long as the mixer stands still.
    ///
    /// The branches play until `remove_branch` stops them, and what finds no peer meanwhile is an error of the Channel, while what
    /// a probe drops is none. Idle alone is not enough to unlink a pad: GStreamer means by it that nothing is inside the mixer. A
    /// picture may still be in another probe of the pad (`hold_the_last_frame`), past every block and just before the mixer. The
    /// probe that drops gets that one too, as GStreamer calls a probe added meanwhile before it goes on.
    fn detach_branches(&mut self, keys: &[(u32, Side)]) -> anyhow::Result<()> {
        struct Leaving {
            pad: gst::Pad,
            idle: Receiver<()>,
            mixer: gst::Pad,
        }
        let mut leaving = Vec::new();
        for &key in keys {
            let Some(branch) = self.branches.get(&key) else {
                continue;
            };
            let mut pads = Vec::new();
            if let Some(video) = &branch.video {
                pads.push((video.src.clone(), video.mixer_pad.clone()));
            }
            if let Some(audio) = &branch.audio {
                pads.push((audio.src.clone(), audio.layer_pad.clone()));
            }
            for (pad, mixer) in pads {
                pad.add_probe(gst::PadProbeType::DATA_DOWNSTREAM, |_, _| gst::PadProbeReturn::Drop)
                    .ok_or_else(|| anyhow!("{}: cannot stop the branch", pad.name()))?;
                let (tx, idle) = mpsc::sync_channel(1);
                // No id comes back when the pad is idle already: the probe has run and is gone.
                pad.add_probe(gst::PadProbeType::IDLE, move |_, _| {
                    let _ = tx.try_send(());
                    gst::PadProbeReturn::Remove
                });
                leaving.push(Leaving { pad, idle, mixer });
            }
        }
        let busy = |waits: Vec<&Leaving>| -> Vec<usize> {
            let deadline = Instant::now() + IDLE_TIMEOUT;
            let late = |wait: &&Leaving| wait.idle.recv_timeout(deadline.saturating_duration_since(Instant::now())).is_err();
            waits.iter().enumerate().filter(|(_, wait)| late(wait)).map(|(i, _)| i).collect()
        };
        let stuck: Vec<&Leaving> = busy(leaving.iter().collect()).into_iter().map(|i| &leaving[i]).collect();
        if !stuck.is_empty() {
            for wait in &stuck {
                wait.mixer.send_event(gst::event::FlushStart::new());
            }
            let of = stuck.len();
            let left = busy(stuck).len();
            tracing::warn!(channel = %self.spec.id, flushed = of, busy = left, "the mixer took no more of some layer branches; released them");
        }
        for wait in leaving {
            let _ = wait.pad.unlink(&wait.mixer);
        }
        for &key in keys {
            self.remove_branch(key);
        }
        Ok(())
    }

    fn remove_branch(&mut self, key: (u32, Side)) {
        let Some(branch) = self.branches.remove(&key) else {
            return;
        };
        if let Some(video) = branch.video {
            self.mix.release_request_pad(&video.mixer_pad);
            let _ = video.bin.set_state(gst::State::Null);
            let _ = self.pipeline.remove(&video.bin);
            self.elements
                .remove(&format!("wipe_{}_{}", key.0, key.1.suffix()));
        }
        if let Some(audio) = branch.audio {
            if let Some(bus) = self.buses.get_mut(&key.0) {
                bus.amix.release_request_pad(&audio.layer_pad);
            }
            let _ = audio.bin.set_state(gst::State::Null);
            let _ = self.pipeline.remove(&audio.bin);
            let sfx = format!("{}_{}", key.0, key.1.suffix());
            for name in [
                format!("gate_{sfx}"),
                format!("comp_{sfx}"),
                format!("eq_{sfx}"),
                format!("vol_{sfx}"),
            ] {
                self.elements.remove(&name);
            }
        }
        // The last side with sound went: keep the layer's meter alive with silence.
        let layer = key.0;
        let any_audio = self.branches.keys().any(|(n, _)| *n == layer)
            && self
                .branches
                .iter()
                .any(|((n, _), branch)| *n == layer && branch.audio.is_some());
        if !any_audio
            && self.buses.contains_key(&layer)
            && let Err(err) = self.ensure_silence(layer)
        {
            tracing::warn!(channel = %self.spec.id, layer, %err, "the layer's silence cannot be restored");
        }
    }
}

impl Drop for Channel {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

fn remove_silence(silence: &Silence) {
    // It plays until it is stopped below, and what it sends meanwhile would find no peer, which is an error of the Channel. So
    // first nothing is on its way, and nothing more comes: a buffer or, of a silence made just now, its first events.
    if let Some(src) = silence.src.static_pad("src") {
        let (tx, idle) = mpsc::sync_channel(1);
        src.add_probe(gst::PadProbeType::IDLE | gst::PadProbeType::BLOCK_DOWNSTREAM, move |_, _| {
            let _ = tx.try_send(());
            gst::PadProbeReturn::Ok
        });
        // A mixer that stands still keeps a buffer waiting, and lets go of it with the pad.
        let _ = idle.recv_timeout(IDLE_TIMEOUT);
    }
    if let Some(amix) = silence.layer_pad.parent_element() {
        amix.release_request_pad(&silence.layer_pad);
    }
    let _ = silence.src.set_state(gst::State::Null);
    let _ = silence.caps.set_state(gst::State::Null);
    if let Some(pipeline) = silence
        .src
        .parent()
        .and_then(|parent| parent.downcast::<gst::Pipeline>().ok())
    {
        let _ = pipeline.remove(&silence.src);
        let _ = pipeline.remove(&silence.caps);
    }
}

fn element(factory: &str, name: &str) -> anyhow::Result<gst::Element> {
    gst::ElementFactory::make(factory)
        .name(name)
        .build()
        .map_err(|_| {
            anyhow!(
                "the channel needs the element factory \"{factory}\" (is gstreamer-plugins-base/good installed?)"
            )
        })
}

fn set(
    element: &gst::Element,
    property: &str,
    value: impl Into<gst::glib::Value>,
) -> anyhow::Result<()> {
    element.set_property(property, value);
    Ok(())
}

fn set_str(element: &gst::Element, property: &str, value: &str) -> anyhow::Result<()> {
    element.set_property_from_str(property, value);
    Ok(())
}

fn set_pad(
    pad: &gst::Pad,
    property: &str,
    value: impl Into<gst::glib::Value>,
) -> anyhow::Result<()> {
    pad.set_property(property, value);
    Ok(())
}

/// The mixer inside the bin that `glvideomixer` is.
fn inner_mixer(mix: &gst::Element) -> Option<gst_base::Aggregator> {
    mix.downcast_ref::<gst::Bin>()
        .and_then(|bin| bin.children().into_iter().find_map(|child| child.downcast().ok()))
}

/// Makes `mixer` start at the present. The pipelines share the base time of the engine's start, and by default a mixer starts
/// at running time 0: one made hours later first mixes all those hours, on a whole core, with its inputs full.
///
/// `start-time-selection=now` does it while the mixer's own thread is the first to look. When the first buffer of an input
/// comes before that (a busy machine), GStreamer 1.28 asks for the time with the mixer's object lock held, which asking
/// takes again: that thread waits for itself, and soon all of the engine waits for the lock. So the first buffer sets the
/// start here, before the mixer has it, and the mixer has nothing left to choose. It cannot be set earlier: the mixer
/// forgets its position when it goes to PAUSED.
fn start_now(mixer: &gst_base::Aggregator, pipeline: &gst::Pipeline) {
    mixer.set_property_from_str("start-time-selection", "now");
    let (pipeline, once) = (pipeline.downgrade(), Arc::new(Once::new()));
    mixer.connect_pad_added(move |mixer, pad| {
        if pad.direction() != gst::PadDirection::Sink {
            return;
        }
        let (mixer, pipeline, once) = (mixer.downgrade(), pipeline.clone(), once.clone());
        // A gap is a buffer to the mixer too.
        pad.add_probe(
            gst::PadProbeType::BUFFER | gst::PadProbeType::BUFFER_LIST | gst::PadProbeType::EVENT_DOWNSTREAM,
            move |_, info| {
                if info.event().is_some_and(|event| event.type_() != gst::EventType::Gap) {
                    return gst::PadProbeReturn::Ok;
                }
                if let (Some(mixer), Some(pipeline)) = (mixer.upgrade(), pipeline.upgrade()) {
                    // The other inputs wait here for the one that sets it.
                    once.call_once(|| set_start(&mixer, &pipeline));
                }
                gst::PadProbeReturn::Remove
            },
        );
    });
}

/// Sets the start of `mixer` to the present, unless its own thread has chosen one. The time is of `pipeline`, not of the
/// mixer, which has no clock before it plays.
fn set_start(mixer: &gst_base::Aggregator, pipeline: &gst::Pipeline) {
    let now = engine_context::clock_and_base_time().0.time();
    let Some(start) = pipeline.base_time().and_then(|base| now.checked_sub(base)) else {
        return;
    };
    let segment = mixer.src_pad().segment();
    if segment.downcast_ref::<gst::ClockTime>().is_some_and(|segment| segment.position().is_none()) {
        let mut segment = gst::FormattedSegment::<gst::ClockTime>::new();
        segment.set_position(start);
        mixer.update_segment(&segment);
    }
}

/// The input queue behind `mixer_pad`: `glvideomixer` is a bin around the aggregator that has it.
fn mixer_queue(mix: &gst::Element, mixer_pad: &gst::Pad) -> anyhow::Result<gst_base::AggregatorPad> {
    inner_mixer(mix)
        .and_then(|mixer| mixer.static_pad(&mixer_pad.name()))
        .and_then(|pad| pad.downcast().ok())
        .ok_or_else(|| anyhow!("the mixer has no input queue for {}", mixer_pad.name()))
}

/// Keeps the mixer from waiting for `src` between `CLIP_END` and the next frame, with its last frame queued as `NEVER`.
fn hold_the_last_frame(src: &gst::Pad, queue: gst_base::AggregatorPad) {
    #[derive(Default)]
    struct Clip {
        last: Option<gst::Buffer>,
        held: bool,
    }
    let clip = Mutex::new(Clip::default());
    let queue = queue.downgrade();
    src.add_probe(
        gst::PadProbeType::BUFFER | gst::PadProbeType::EVENT_DOWNSTREAM,
        move |src, info| {
            let (Some(mixer_pad), Some(queue)) = (src.peer(), queue.upgrade()) else {
                return gst::PadProbeReturn::Ok;
            };
            let mut clip = clip.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if info.event().and_then(|event| event.structure()).is_some_and(|structure| structure.name() == CLIP_END) {
                if !clip.held
                    && let Some(mut frame) = clip.last.clone()
                {
                    let held = frame.make_mut();
                    held.set_pts(NEVER);
                    held.set_dts(gst::ClockTime::NONE);
                    held.set_duration(gst::ClockTime::NONE);
                    // Its own segment: the clip's has the media time, and a rewind changes that.
                    mixer_pad.send_event(gst::event::Segment::new(&gst::FormattedSegment::<gst::ClockTime>::new()));
                    clip.held = mixer_pad.chain(frame).is_ok();
                }
                return gst::PadProbeReturn::Drop;
            }
            if let Some(buffer) = info.buffer() {
                clip.last = Some(buffer.clone());
                if std::mem::take(&mut clip.held) {
                    release(&queue);
                    if let Some(segment) = src.sticky_event::<gst::event::Segment>(0) {
                        mixer_pad.send_event(segment);
                    }
                }
            }
            gst::PadProbeReturn::Ok
        },
    );
}

/// Takes the `NEVER` frame out of the mixer's queue, where the mixer itself leaves it. What came before it may still be ahead of
/// it on a busy machine: frames that were due, and its segment, for which `peek_buffer` gives nothing, as for an empty queue.
/// So this waits for the mixer to get there, as a push into a full queue does, and like that ends when the pad is flushed or
/// stopped. A `NEVER` frame left behind would keep every later frame of the clip waiting.
fn release(queue: &gst_base::AggregatorPad) {
    while !queue.pad_flags().contains(gst::PadFlags::FLUSHING) {
        if queue.peek_buffer().is_some_and(|head| head.pts() == Some(NEVER)) {
            queue.drop_buffer();
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn live_queue(queue: &gst::Element) {
    queue.set_property("max-size-buffers", 2u32);
    queue.set_property("max-size-bytes", 0u32);
    queue.set_property("max-size-time", 0u64);
}

fn leaky_queue(queue: &gst::Element) {
    queue.set_property_from_str("leaky", "downstream");
    queue.set_property("max-size-buffers", 2u32);
    queue.set_property("max-size-bytes", 0u32);
    queue.set_property("max-size-time", 0u64);
}

fn raw_video_caps(
    format: &str,
    width: i32,
    height: i32,
    fps: gst::Fraction,
) -> anyhow::Result<gst::Caps> {
    Ok(gst::Caps::builder("video/x-raw")
        .field("format", format)
        .field("width", width)
        .field("height", height)
        .field("framerate", fps)
        .build())
}

fn audio_caps(spec: &ChannelSpec) -> anyhow::Result<gst::Caps> {
    Ok(gst::Caps::builder("audio/x-raw")
        .field("format", "F32LE")
        .field("layout", "interleaved")
        .field("rate", spec.sample_rate as i32)
        .field("channels", spec.audio_channels as i32)
        .field("channel-mask", crate::audio::channel_mask_field(spec.audio_channels))
        .build())
}

fn request_mixer_pad(mix: &gst::Element, layer: u32, side: Side) -> anyhow::Result<gst::Pad> {
    let name = format!("sink_{}", layer * 2 + side.bit());
    mix.request_pad_simple(&name)
        .ok_or_else(|| anyhow!("the mixer has no pad {name}"))
}

fn video_producer(source: &str) -> String {
    source_output(source, MediaKind::Video)
}

/// The engine producer id a layer side reads (`prod=in=media`, `prod=ly=main=10=a` → `in=media`,
/// `ly=main=10=a`). An appended `=v`/`=a` kind is dropped; a layer's side is not.
fn source_producer(source: &str) -> Option<&str> {
    source_base(source).strip_prefix("prod=")
}

fn audio_producer(source: &str) -> String {
    source_output(source, MediaKind::Audio)
}

// The neutral console strip. These are the construct-time defaults of the schema records (the runtime values
// arrive as prop groups); the values go through the property's GParamSpec (`props::set_property`), so a float
// property is a float and an enum is its nick, whatever GStreamer version built the element.
fn neutral(element: &gst::Element, values: &[(&str, serde_json::Value)]) {
    for (name, value) in values {
        if let Err(err) = crate::props::set_property(element, name, value) {
            tracing::warn!(element = %element.name(), %err, "a neutral property is not available");
        }
    }
}

fn neutral_gate(gate: &gst::Element) {
    neutral(
        gate,
        &[
            ("enabled", serde_json::json!(false)),
            ("mode", serde_json::json!("gate")),
            ("open-threshold", serde_json::json!(-40.0)),
            ("close-threshold", serde_json::json!(-50.0)),
            ("attack", serde_json::json!(5.0)),
            ("hold", serde_json::json!(50.0)),
            ("release", serde_json::json!(150.0)),
            ("reduction", serde_json::json!(0.0)),
            ("ratio", serde_json::json!(1.0)),
        ],
    );
}

fn neutral_compressor(comp: &gst::Element) {
    neutral(
        comp,
        &[
            ("enabled", serde_json::json!(false)),
            ("threshold", serde_json::json!(1.0)),
            ("ratio", serde_json::json!(1.0)),
            ("attack", serde_json::json!(10.0)),
            ("release", serde_json::json!(100.0)),
            ("makeup-gain", serde_json::json!(1.0)),
            ("knee", serde_json::json!(1.0)),
        ],
    );
}

fn neutral_equalizer(eq: &gst::Element) {
    neutral(
        eq,
        &[
            ("enabled", serde_json::json!(false)),
            ("num-bands", serde_json::json!(4)),
            ("band0-type", serde_json::json!(0)),
            ("band0-frequency", serde_json::json!(100.0)),
            ("band0-gain", serde_json::json!(0.0)),
            ("band0-q", serde_json::json!(1.0)),
            ("band1-type", serde_json::json!(0)),
            ("band1-frequency", serde_json::json!(500.0)),
            ("band1-gain", serde_json::json!(0.0)),
            ("band1-q", serde_json::json!(1.0)),
            ("band2-type", serde_json::json!(0)),
            ("band2-frequency", serde_json::json!(2000.0)),
            ("band2-gain", serde_json::json!(0.0)),
            ("band2-q", serde_json::json!(1.0)),
            ("band3-type", serde_json::json!(0)),
            ("band3-frequency", serde_json::json!(8000.0)),
            ("band3-gain", serde_json::json!(0.0)),
            ("band3-q", serde_json::json!(1.0)),
        ],
    );
}

fn neutral_broadcast_processor(processor: &gst::Element) {
    neutral(
        processor,
        &[
            ("enabled", serde_json::json!(false)),
            ("preset", serde_json::json!("ebu-r128")),
            ("input-gain", serde_json::json!(0.0)),
            ("latency-mode", serde_json::json!("standard")),
            ("num-bands", serde_json::json!(4)),
        ],
    );
}

#[cfg(test)]
#[path = "tests/channel.rs"]
mod tests;
