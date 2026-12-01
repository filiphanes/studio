//! Channels (GST.md §4): CasparCG's Stage and Mixer, one fixed pipeline per channel.
//!
//! A Channel owns one `glvideomixer` backbone with a permanent background pad and two permanent mixers (video
//! and audio). Layer sides are branches hot-plugged into it:
//!
//! ```text
//! bg (colour, pad sink_0) ─┐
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
//! Layer audio is a console strip per side (gate → compressor → EQ → fader) with a `level` on the layer bus,
//! and the master has its own fader, broadcast processor and loudness meter. The runtime values of every
//! element are prop groups (`.prop.<element>.<group>`), held by the engine, so the graph shape never changes
//! when an operator edits them.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use serde::Deserialize;

use crate::engine_context;
use crate::streams::{LoudnessSpec, METER_PERIOD, MeterSpec};

/// How long a detached branch may take to go idle before the channel gives up on blocking it.
const IDLE_TIMEOUT: Duration = Duration::from_secs(1);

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
    /// A producer (`prod=in=cam1`, `prod=ly=ch1=1=a`), a channel route (`ch=clean`) or an inline colour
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
    /// One KV key token: `gst.channel.<id>`, `ch=<id>=v`.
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
    /// A colour (`#RRGGBB`/`#RRGGBBAA`) or `none` for a transparent channel (a sub-mix above layer 0).
    #[serde(default = "default_black")]
    pub background: String,
    #[serde(default)]
    pub layers: Vec<LayerSpec>,
    /// The subject of the packed meter frame (layers in ascending order, then the master). The engine's
    /// extension to the sketch: playout names it `playout.<c>.meter`.
    #[serde(default)]
    pub meter: Option<String>,
    /// The subject of the `stromdsp-meter` loudness JSON (`playout.<c>.loudness`), when the element exists.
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
        "colour {:?} is not #RRGGBB or #RRGGBBAA",
        color
    );
    let rgb = u32::from_str_radix(&text[..6], 16).expect("checked hex");
    let alpha = if text.len() == 8 {
        u32::from_str_radix(&text[6..], 16).expect("checked hex")
    } else {
        0xff
    };
    Ok(((alpha << 24) | rgb) & 0xffff_ffff)
}

fn video_name(source: &str) -> &str {
    source.strip_suffix("=v").unwrap_or(source)
}

fn audio_name(source: &str) -> &str {
    source.strip_suffix("=a").unwrap_or(source)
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
    vfx: gst::Element,
    vout: gst::Element,
    amix: gst::Element,
    master: gst::Element,
    /// Every element the prop groups may target, by the name playout uses.
    elements: BTreeMap<String, gst::Element>,
    branches: HashMap<(u32, Side), Branch>,
    buses: HashMap<u32, LayerBus>,
    loudness: Option<LoudnessSpec>,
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
        // Keep the CPU boundary until every Consumer can take GLMemory (GST.md §4.2).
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
        pipeline.add_many([&vfx, &down, &vcaps, &qout, &vout])?;
        gst::Element::link_many([&mix, &vfx, &down, &vcaps, &qout, &vout])?;
        elements.insert("vfx".into(), vfx.clone());

        // The channel audio mixer and its master chain.
        let amix = gst::ElementFactory::make("audiomixer")
            .name("amix")
            .property("force-live", true)
            .build()
            .map_err(|_| anyhow!("the channel needs audiomixer"))?;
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
            vout,
            amix,
            master,
            elements,
            branches: HashMap::new(),
            buses: HashMap::new(),
            loudness,
        };
        channel.apply_layers(&spec.layers, true)?;
        Ok(channel)
    }

    pub fn spec(&self) -> &ChannelSpec {
        &self.spec
    }

    pub fn id(&self) -> &str {
        &self.spec.id
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    pub fn start(&self) -> anyhow::Result<()> {
        self.pipeline
            .set_state(gst::State::Playing)
            .with_context(|| format!("channel {:?} cannot play", self.spec.id))?;
        Ok(())
    }

    pub fn set_state(&self, state: gst::State) -> anyhow::Result<()> {
        self.pipeline
            .set_state(state)
            .with_context(|| format!("channel {:?} cannot go to {state:?}", self.spec.id))?;
        Ok(())
    }

    pub fn elements(&self) -> &BTreeMap<String, gst::Element> {
        &self.elements
    }

    pub fn vfx(&self) -> &gst::Element {
        &self.vfx
    }

    pub fn master(&self) -> &gst::Element {
        &self.master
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
    /// producer that was looping its hold tail or paused at EOS can leave the branch waiting and the mixer
    /// stalled; recreating the branches makes the new frames flow again.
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

        // The console strip exists only when the statically linked strom-dsp elements do (STROM.md ST01);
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
        let amix = gst::ElementFactory::make("audiomixer")
            .name(&format!("amix_{layer}"))
            .property("force-live", true)
            .build()
            .map_err(|_| anyhow!("the channel needs audiomixer"))?;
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
            (self.spec.sample_rate / 25).max(1) as i32,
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

    /// Detaches branches with one shared deadline: every pad is blocked first, then they are all waited for
    /// at once. Waiting for them one after another could take `count × 1 s` on a stalled stream.
    fn detach_branches(&mut self, keys: &[(u32, Side)]) -> anyhow::Result<()> {
        struct Blocked {
            key: (u32, Side),
            pad: gst::Pad,
            probe: gst::PadProbeId,
            idle: Receiver<()>,
        }
        let mut blocked = Vec::new();
        for &key in keys {
            let Some(branch) = self.branches.get(&key) else {
                continue;
            };
            let mut pads = Vec::new();
            if let Some(video) = &branch.video {
                pads.push(video.src.clone());
            }
            if let Some(audio) = &branch.audio {
                pads.push(audio.src.clone());
            }
            for pad in pads {
                let (tx, rx) = mpsc::sync_channel(1);
                let fired = Arc::new(AtomicBool::new(false));
                let probe = pad
                    .add_probe(
                        gst::PadProbeType::IDLE | gst::PadProbeType::BLOCK_DOWNSTREAM,
                        move |pad, _| {
                            if !fired.swap(true, Ordering::SeqCst) {
                                if let Some(peer) = pad.peer() {
                                    let _ = pad.unlink(&peer);
                                }
                                let _ = tx.try_send(());
                            }
                            gst::PadProbeReturn::Ok
                        },
                    )
                    .ok_or_else(|| anyhow!("{}: cannot block the branch", pad.name()))?;
                blocked.push(Blocked {
                    key,
                    pad,
                    probe,
                    idle: rx,
                });
            }
        }
        let deadline = Instant::now() + IDLE_TIMEOUT;
        let mut idle = 0usize;
        for wait in &blocked {
            let left = deadline.saturating_duration_since(Instant::now());
            if wait.idle.recv_timeout(left).is_ok() {
                idle += 1;
            }
        }
        if idle != blocked.len() {
            tracing::warn!(
                channel = %self.spec.id,
                idle,
                of = blocked.len(),
                "some layer branches did not go idle in time; releasing them anyway"
            );
        }
        for wait in blocked {
            let _ = wait.pad.remove_probe(wait.probe);
            let _ = wait.key;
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

fn live_queue(queue: &gst::Element) {
    let _ = queue.set_property("max-size-buffers", 2u32);
    let _ = queue.set_property("max-size-bytes", 0u32);
    let _ = queue.set_property("max-size-time", 0u64);
}

fn leaky_queue(queue: &gst::Element) {
    let _ = queue.set_property_from_str("leaky", "downstream");
    let _ = queue.set_property("max-size-buffers", 2u32);
    let _ = queue.set_property("max-size-bytes", 0u32);
    let _ = queue.set_property("max-size-time", 0u64);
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
        .build())
}

fn request_mixer_pad(mix: &gst::Element, layer: u32, side: Side) -> anyhow::Result<gst::Pad> {
    let name = format!("sink_{}", layer * 2 + side.bit());
    mix.request_pad_simple(&name)
        .ok_or_else(|| anyhow!("the mixer has no pad {name}"))
}

fn video_producer(source: &str) -> String {
    format!("{}=v", video_name(source))
}

/// The engine producer id a layer side reads (`prod=in=media`, `prod=in=media=v` → `in=media`).
fn source_producer(source: &str) -> Option<&str> {
    let rest = source.strip_prefix("prod=")?;
    Some(
        rest.strip_suffix("=v")
            .or_else(|| rest.strip_suffix("=a"))
            .unwrap_or(rest),
    )
}

fn audio_producer(source: &str) -> String {
    format!("{}=a", audio_name(source))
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
mod tests {
    use super::*;

    fn channel_spec(layers: serde_json::Value) -> ChannelSpec {
        serde_json::from_value(serde_json::json!({
            "id": "main",
            "width": 320,
            "height": 180,
            "fps": "25/1",
            "sample_rate": 48000,
            "audio_channels": 2,
            "background": "#000000",
            "layers": layers
        }))
        .unwrap()
    }

    fn color(layer: u32, side: &str, value: &str) -> serde_json::Value {
        let mut layer_obj = serde_json::json!({
            "layer": layer,
            "front": "a",
        });
        layer_obj[side] = serde_json::json!({ "source": format!("color={value}") });
        layer_obj
    }

    fn has(pipeline: &gst::Pipeline, factory: &str) -> bool {
        pipeline
            .iterate_recurse()
            .into_iter()
            .flatten()
            .any(|element| element.factory().is_some_and(|f| f.name() == factory))
    }

    fn passthrough(element: &gst::Element) -> bool {
        use gst_base::prelude::BaseTransformExt;
        use gstreamer_base as gst_base;
        element
            .downcast_ref::<gst_base::BaseTransform>()
            .expect("a glshader is a base transform")
            .is_passthrough()
    }

    #[test]
    fn a_channel_hot_plugs_and_releases_colour_branches() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([
            color(1, "a", "#ff0000"),
            color(2, "a", "#0000ff")
        ]));
        let mut channel = Channel::new(&spec).unwrap();
        assert!(has(channel.pipeline(), "glvideomixer"));
        assert!(has(channel.pipeline(), "glupload"));
        assert!(has(channel.pipeline(), "glcolorconvert"));
        assert!(
            passthrough(channel.vfx()),
            "the master FX pass bypasses itself with no effect"
        );
        assert!(
            passthrough(&channel.pipeline().by_name("wipe_1_a").unwrap()),
            "the resting wipe forwards the branch"
        );
        let mut fx = serde_json::json!({ "master-fx": "flash" })
            .as_object()
            .unwrap()
            .clone();
        crate::mixer::master_fx::apply(channel.vfx(), &fx, 0.0);
        assert!(!passthrough(channel.vfx()), "an effect renders");
        fx.insert("master-fx".into(), serde_json::json!("none"));
        crate::mixer::master_fx::apply(channel.vfx(), &fx, 0.0);
        assert!(passthrough(channel.vfx()), "none bypasses again");
        let wipe = channel.pipeline().by_name("wipe_1_a").unwrap();
        let mut mask = serde_json::json!({ "u_position": 0.5 })
            .as_object()
            .unwrap()
            .clone();
        crate::mixer::wipe::apply(&wipe, &mask, 0.0);
        assert!(!passthrough(&wipe), "a half reveal renders");
        mask.insert("u_position".into(), serde_json::json!(1.0));
        crate::mixer::wipe::apply(&wipe, &mask, 0.0);
        assert!(passthrough(&wipe), "the full reveal bypasses");
        assert_eq!(
            channel
                .pipeline()
                .by_name("mix")
                .unwrap()
                .sink_pads()
                .iter()
                .filter(|pad| pad.is_linked())
                .count(),
            3,
            "the background and two layers are mixed"
        );
        // A changed source replaces the branch (a new shader and a new pad), without touching the other.
        let next = channel_spec(serde_json::json!([
            color(1, "a", "#ff0000"),
            color(2, "a", "#00ff00"),
            color(3, "b", "#ffffff")
        ]));
        channel.reconcile(&next).unwrap();
        assert!(channel.branches.contains_key(&(2, Side::A)));
        assert!(channel.branches.contains_key(&(3, Side::B)));
        // Removing a layer releases its branch and layer bus.
        let fewer = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
        channel.reconcile(&fewer).unwrap();
        assert_eq!(channel.branches.len(), 1);
        assert_eq!(channel.buses.len(), 1);
        channel.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_front_swap_keeps_both_sides_attached() {
        gst::init().unwrap();
        let spec: ChannelSpec = serde_json::from_value(serde_json::json!({
            "id": "main",
            "width": 320,
            "height": 180,
            "fps": "25/1",
            "background": "#000000",
            "layers": [{
                "layer": 1,
                "front": "a",
                "a": { "source": "color=#ff0000" },
                "b": { "source": "color=#0000ff" }
            }]
        }))
        .unwrap();
        let mut channel = Channel::new(&spec).unwrap();
        let mix = channel.pipeline().by_name("mix").unwrap();
        assert!(mix.static_pad("sink_2").unwrap().is_linked());
        assert!(mix.static_pad("sink_3").unwrap().is_linked());
        let mut next = spec.clone();
        next.layers[0].front = Side::B;
        channel.reconcile(&next).unwrap();
        assert_eq!(channel.branches.len(), 2, "both sides stay hot-plugged");
        assert!(
            mix.static_pad("sink_2").unwrap().is_linked()
                && mix.static_pad("sink_3").unwrap().is_linked(),
            "a TAKE is a property update, not a relink"
        );
        channel.set_state(gst::State::Null).unwrap();
    }

    /// The branch is `glupload ! glcolorconvert ! glshader`: every format a producer tail may publish reaches
    /// the mixer as it is, and the channel contains no CPU `videoconvert` (GST.md §4.3, Phase 3). A real
    /// producer publishes each format; the probe on the branch's uploader reads the caps it negotiated.
    #[test]
    fn every_producer_pixel_format_reaches_the_mixer_without_a_cpu_convert() {
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicUsize, Ordering};

        gst::init().unwrap();
        for format in ["RGBA", "BGRA", "NV12", "I420"] {
            let id = format!("in=fmt-{}", format.to_ascii_lowercase());
            let producer = gst::parse::launch(&format!(
                "videotestsrc is-live=true ! video/x-raw,format={format},width=160,height=90,framerate=25/1 \
                 ! queue ! intersink producer-name=prod={id}=v"
            ))
            .unwrap()
            .downcast::<gst::Pipeline>()
            .unwrap();
            let spec = channel_spec(serde_json::json!([{
                "layer": 1,
                "front": "a",
                "a": { "source": format!("prod={id}"), "audio": false }
            }]));
            let channel = Channel::new(&spec).unwrap();
            assert!(
                !has(channel.pipeline(), "videoconvert"),
                "{format}: the channel must not convert a producer on the CPU"
            );
            let upload = channel
                .pipeline()
                .by_name("glup_1_a")
                .expect("the branch uploader");
            let sink = upload
                .static_pad("sink")
                .expect("the uploader's sink pad");
            let seen = Arc::new(Mutex::new(None::<String>));
            let frames = Arc::new(AtomicUsize::new(0));
            let (got, count) = (seen.clone(), frames.clone());
            let probe = sink
                .add_probe(gst::PadProbeType::BUFFER, move |pad, _| {
                    if let Some(caps) = pad.current_caps()
                        && let Some(structure) = caps.structure(0)
                        && let Ok(name) = structure.get::<&str>("format")
                    {
                        *got.lock().unwrap_or_else(|p| p.into_inner()) = Some(name.to_string());
                    }
                    count.fetch_add(1, Ordering::SeqCst);
                    gst::PadProbeReturn::Ok
                })
                .expect("the uploader can be probed");
            // A headless run may have no GL at all; the streaming test above skips for the same reason.
            if let Err(err) = channel.start() {
                eprintln!("SKIPPED {format}: the channel cannot start here: {err:#}");
                producer.set_state(gst::State::Null).unwrap();
                return;
            }
            producer.set_state(gst::State::Playing).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut observed = None;
            while Instant::now() < deadline {
                observed = seen.lock().unwrap_or_else(|p| p.into_inner()).clone();
                if observed.as_deref() == Some(format) && frames.load(Ordering::SeqCst) >= 2 {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let seen_frames = frames.load(Ordering::SeqCst);
            producer.set_state(gst::State::Null).unwrap();
            channel.set_state(gst::State::Null).unwrap();
            sink.remove_probe(probe);
            assert_eq!(
                observed.as_deref(),
                Some(format),
                "{format}: the branch negotiated a different format"
            );
            assert!(
                seen_frames >= 2,
                "{format}: {seen_frames} frames reached the uploader"
            );
        }
    }

    /// A TAKE is a front swap plus the look groups (GST.md §4.3): the same branch bins and mixer pads, the new
    /// alphas, and no relink — a detach/attach would wait for an idle probe instead.
    #[test]
    fn a_take_updates_the_same_branches_and_pads() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": "color=#ff0000", "audio": false },
            "b": { "source": "color=#0000ff", "audio": false }
        }]));
        let mut channel = Channel::new(&spec).unwrap();
        let mix = channel.pipeline().by_name("mix").unwrap();
        let branch = |channel: &Channel, side| {
            channel.branches[&(1, side)]
                .video
                .as_ref()
                .expect("a video branch")
                .bin
                .clone()
        };
        let (bin_a, bin_b) = (branch(&channel, Side::A), branch(&channel, Side::B));
        let (pad_a, pad_b) = (
            mix.static_pad("sink_2").unwrap(),
            mix.static_pad("sink_3").unwrap(),
        );
        let alpha = || {
            (
                pad_a.property::<f64>("alpha"),
                pad_b.property::<f64>("alpha"),
            )
        };
        assert_eq!(alpha(), (1.0, 1.0), "both sides start as attached branches");

        let graph = "gst.channel.main";
        let target = |pad: &str, group: &str| crate::holds::PropTarget {
            element: "mix".into(),
            pad: Some(pad.into()),
            group: group.into(),
        };
        let mut holds = crate::holds::Holds::default();
        // What derive writes before a take: an identity per pad, the front showing and the back hidden.
        holds.put(
            graph,
            target("sink_2", "identity"),
            1,
            serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
        );
        holds.put(
            graph,
            target("sink_3", "identity"),
            2,
            serde_json::json!({ "values": { "layer": 1, "side": "b" } }),
        );
        holds.put(
            graph,
            target("sink_2", "look"),
            3,
            serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
        );
        holds.put(
            graph,
            target("sink_3", "look"),
            4,
            serde_json::json!({ "values": { "opacity": 0.0, "blend": "normal" } }),
        );
        holds.apply(graph, "mix", &mix, None);
        assert_eq!(alpha(), (1.0, 0.0), "the front shows and the back hides");

        // The take: the front flips. Derive writes the identity sides and the look groups for the new front,
        // and the engine applies them to the pads that are already there — nothing may be detached or relinked.
        let started = Instant::now();
        holds.put(
            graph,
            target("sink_2", "identity"),
            5,
            serde_json::json!({ "values": { "layer": 1, "side": "b" } }),
        );
        holds.put(
            graph,
            target("sink_3", "identity"),
            6,
            serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
        );
        holds.put(
            graph,
            target("sink_2", "look"),
            7,
            serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
        );
        holds.put(
            graph,
            target("sink_3", "look"),
            8,
            serde_json::json!({ "values": { "opacity": 1.0, "blend": "normal" } }),
        );
        holds.apply(graph, "mix", &mix, None);
        let mut next = spec.clone();
        next.layers[0].front = Side::B;
        channel.reconcile(&next).unwrap();
        let elapsed = started.elapsed();

        assert_eq!(alpha(), (0.0, 1.0), "the take flips the picture");
        assert!(
            std::ptr::eq(bin_a.as_ptr(), branch(&channel, Side::A).as_ptr()),
            "the A branch is the same bin"
        );
        assert!(
            std::ptr::eq(bin_b.as_ptr(), branch(&channel, Side::B).as_ptr()),
            "the B branch is the same bin"
        );
        assert!(
            std::ptr::eq(
                mix.static_pad("sink_2").unwrap().as_ptr(),
                pad_a.as_ptr()
            ),
            "the A mixer pad is the same pad"
        );
        assert!(
            std::ptr::eq(
                mix.static_pad("sink_3").unwrap().as_ptr(),
                pad_b.as_ptr()
            ),
            "the B mixer pad is the same pad"
        );
        assert!(
            elapsed < Duration::from_millis(100),
            "a take took {elapsed:?}; it must not wait for an idle probe"
        );
        channel.set_state(gst::State::Null).unwrap();
    }

    /// A Channel keeps rendering when a Producer it reads is replaced under the same producer name (a media
    /// file change): the branch `intersrc` must attach to the new `intersink`, or the mixer stalls on the
    /// missing live pad (GST.md §3.3, the media-input flow).
    #[test]
    fn a_channel_keeps_rendering_when_a_producer_is_replaced() {
        use gstreamer_app as gst_app;
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicUsize, Ordering};

        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": "prod=in=swap", "audio": false }
        }]));
        let channel = Channel::new(&spec).unwrap();
        if let Err(err) = channel.start() {
            eprintln!("SKIPPED: the channel cannot start here: {err:#}");
            return;
        }
        let source = |pattern: &str| {
            gst::parse::launch(&format!(
                "videotestsrc is-live=true pattern={pattern} ! video/x-raw,format=RGBA,width=160,height=90,framerate=25/1 \
                 ! queue ! intersink producer-name=prod=in=swap=v"
            ))
            .unwrap()
            .downcast::<gst::Pipeline>()
            .unwrap()
        };
        let consumer = gst::parse::launch(
            "intersrc producer-name=ch=main=v ! queue ! appsink name=sink sync=false max-buffers=1 drop=true",
        )
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let frames = Arc::new(AtomicUsize::new(0));
        let sink = consumer
            .by_name("sink")
            .unwrap()
            .downcast::<gst_app::AppSink>()
            .unwrap();
        let seen = frames.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let _ = sink.pull_sample();
                    seen.fetch_add(1, Ordering::SeqCst);
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        consumer.set_state(gst::State::Playing).unwrap();
        let wait_for = |wanted: usize| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline && frames.load(Ordering::SeqCst) < wanted {
                std::thread::sleep(Duration::from_millis(10));
            }
            frames.load(Ordering::SeqCst)
        };

        let first = source("smpte");
        first.set_state(gst::State::Playing).unwrap();
        let before = wait_for(5);
        assert!(before > 0, "the first producer renders");
        first.set_state(gst::State::Null).unwrap();
        drop(first);
        let second = source("ball");
        second.set_state(gst::State::Playing).unwrap();
        let after = wait_for(before + 5);
        second.set_state(gst::State::Null).unwrap();
        consumer.set_state(gst::State::Null).unwrap();
        channel.set_state(gst::State::Null).unwrap();
        assert!(
            after >= before + 5,
            "a replaced producer reattaches the channel branch ({before} → {after})"
        );
    }

    /// The same replacement after the old Producer reached its end: a media clip at EOS holds its last frame,
    /// and the new file must resume through the channel. This is the media-input case (playout holds a clip
    /// at its out point, then the operator takes another file).
    #[test]
    fn a_channel_resumes_when_the_replaced_producer_had_reached_eos() {
        use gstreamer_app as gst_app;
        use std::sync::atomic::{AtomicUsize, Ordering};

        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": "prod=in=swap", "audio": false }
        }]));
        let channel = Channel::new(&spec).unwrap();
        if let Err(err) = channel.start() {
            eprintln!("SKIPPED: the channel cannot start here: {err:#}");
            return;
        }
        let source = |pattern: &str, buffers: Option<i32>| {
            let count = buffers.map(|n| format!(" num-buffers={n}")).unwrap_or_default();
            gst::parse::launch(&format!(
                "videotestsrc is-live=true{count} pattern={pattern} ! video/x-raw,format=RGBA,width=160,height=90,framerate=25/1 \
                 ! queue ! intersink producer-name=prod=in=swap=v"
            ))
            .unwrap()
            .downcast::<gst::Pipeline>()
            .unwrap()
        };
        let consumer = gst::parse::launch(
            "intersrc producer-name=ch=main=v ! queue ! appsink name=sink sync=false max-buffers=1 drop=true",
        )
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let frames = Arc::new(AtomicUsize::new(0));
        let sink = consumer
            .by_name("sink")
            .unwrap()
            .downcast::<gst_app::AppSink>()
            .unwrap();
        let seen = frames.clone();
        sink.set_callbacks(
            gst_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let _ = sink.pull_sample();
                    seen.fetch_add(1, Ordering::SeqCst);
                    Ok(gst::FlowSuccess::Ok)
                })
                .build(),
        );
        consumer.set_state(gst::State::Playing).unwrap();
        let first = source("smpte", Some(10));
        first.set_state(gst::State::Playing).unwrap();
        // The source plays 10 frames and ends; give EOS time to reach the branch, then replace it.
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && frames.load(Ordering::SeqCst) < 5 {
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(1500));
        let before = frames.load(Ordering::SeqCst);
        first.set_state(gst::State::Null).unwrap();
        drop(first);
        let second = source("ball", None);
        second.set_state(gst::State::Playing).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && frames.load(Ordering::SeqCst) < before + 5 {
            std::thread::sleep(Duration::from_millis(10));
        }
        let after = frames.load(Ordering::SeqCst);
        second.set_state(gst::State::Null).unwrap();
        consumer.set_state(gst::State::Null).unwrap();
        channel.set_state(gst::State::Null).unwrap();
        assert!(
            after >= before + 5,
            "a live producer after an ended one resumes the channel ({before} → {after})"
        );
    }

    /// The channel branch of a replaced producer is recreated: a branch left waiting by the old producer's
    /// hold/EOS gets a fresh `intersrc`, so the new producer's frames reach the mixer (the media-input case).
    #[test]
    fn resetting_a_source_rebuilds_the_branches_that_read_it() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([{
            "layer": 1,
            "front": "a",
            "a": { "source": "prod=in=swap", "audio": false }
        }]));
        let mut channel = Channel::new(&spec).unwrap();
        let before = channel.branches[&(1, Side::A)]
            .video
            .as_ref()
            .expect("a video branch")
            .bin
            .clone();
        assert!(channel.reset_source("in=swap").unwrap(), "the matching branch is reset");
        let after = channel.branches[&(1, Side::A)]
            .video
            .as_ref()
            .expect("a video branch")
            .bin
            .clone();
        assert!(
            !std::ptr::eq(before.as_ptr(), after.as_ptr()),
            "the branch is a new bin"
        );
        assert!(!channel.reset_source("in=other").unwrap(), "no branch reads it");
        channel.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_look_group_sets_the_mixer_pads_alpha() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
        let channel = Channel::new(&spec).unwrap();
        let mix = channel.pipeline().by_name("mix").unwrap();
        let pad = mix.static_pad("sink_2").unwrap();
        assert_eq!(pad.property::<f64>("alpha"), 1.0);
        let mut holds = crate::holds::Holds::default();
        let target = crate::holds::PropTarget {
            element: "mix".into(),
            pad: Some("sink_2".into()),
            group: "look".into(),
        };
        let identity = crate::holds::PropTarget {
            element: "mix".into(),
            pad: Some("sink_2".into()),
            group: "identity".into(),
        };
        holds.put(
            "gst.channel.main",
            identity.clone(),
            1,
            serde_json::json!({ "values": { "layer": 1, "side": "a" } }),
        );
        holds.put(
            "gst.channel.main",
            target.clone(),
            2,
            serde_json::json!({ "values": { "opacity": 0.0, "blend": "normal" } }),
        );
        holds.apply_target("gst.channel.main", &identity, &mix, None);
        holds.apply_target("gst.channel.main", &target, &mix, None);
        assert_eq!(
            pad.property::<f64>("alpha"),
            0.0,
            "the look group hides the layer"
        );
    }

    #[test]
    fn a_streaming_branch_is_replaced_without_stalling_the_channel() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
        let mut channel = Channel::new(&spec).unwrap();
        // A headless test run may not be able to start a GL pipeline (no NSApplication); the branch
        // replacement is the same either way, and the streaming path is covered by the workflow tests.
        if channel.start().is_err() {
            eprintln!("SKIPPED the streaming part: the GL pipeline cannot start here");
        }
        let _ = channel.pipeline().state(gst::ClockTime::from_seconds(5));
        let next = channel_spec(serde_json::json!([color(1, "a", "#0000ff")]));
        channel.reconcile(&next).unwrap();
        assert_eq!(
            channel.branches[&(1, Side::A)].side.source,
            "color=#0000ff",
            "the branch was replaced"
        );
        channel.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_backbone_change_needs_a_new_pipeline() {
        gst::init().unwrap();
        let spec = channel_spec(serde_json::json!([]));
        let mut changed = spec.clone();
        changed.width = 1920;
        let pipeline = Channel::new(&spec).unwrap();
        assert!(pipeline.needs_rebuild(&changed));
        changed.width = 320;
        assert!(!pipeline.needs_rebuild(&changed));
    }

    #[test]
    fn every_layer_has_an_audio_bus_and_a_meter_even_without_sound() {
        gst::init().unwrap();
        let mut spec = channel_spec(serde_json::json!([color(1, "a", "#ff0000")]));
        spec.meter = Some("playout.main.meter".into());
        let channel = Channel::new(&spec).unwrap();
        assert!(has(channel.pipeline(), "audiomixer"));
        assert!(
            has(channel.pipeline(), "audiotestsrc"),
            "the silent fallback"
        );
        let meter = channel.meter_spec().expect("the meter");
        assert_eq!(meter.subject, "playout.main.meter");
        assert_eq!(meter.elements, vec!["lv_1", "master_level"]);
    }

    #[test]
    fn sources_are_validated_before_anything_is_built() {
        let mut spec = channel_spec(serde_json::json!([]));
        spec.layers = vec![LayerSpec {
            layer: 1,
            front: Side::A,
            a: Some(LayerSideSpec {
                source: "nonsense".into(),
                audio: true,
            }),
            b: None,
        }];
        assert!(spec.validate().is_err());
        spec.layers[0].a = Some(LayerSideSpec {
            source: "color=not-a-colour".into(),
            audio: true,
        });
        assert!(spec.validate().is_err());
    }
}
