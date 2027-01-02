//! Producers: one media source per pipeline, own or shared, wrapped in a safe harness.
//!
//! A Producer is any UI-generated or user-written `gst-launch` string. The harness builds it as a bin,
//! finds the first unlinked video and audio source pad (static or dynamic, raw or RTP) and links each to a
//! normalized tail:
//!
//! ```text
//! queue ! videoconvert ! video/x-raw,format={RGBA,BGRA,NV12,I420},pixel-aspect-ratio=1/1 ! intersink prod=<id>=v
//! queue ! audioconvert ! audioresample ! audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=<audio_channels>
//!       ! volume name=fader ! intersink prod=<id>=a
//! ```
//! `audio_channels` is 2 unless the spec says otherwise (a multichannel input such as AES67).
//!
//! A source that has no video (a still an encoder reports as video-only, an audio file) gets a live black
//! filler when the spec says `has_video: false`; one with no audio (a webcam, an HTML page, a color) gets
//! live silence when `has_audio: false`. Users and the JS templates say which streams a pipeline
//! carries, so the tails are always complete and a Channel's `intersrc` never waits for a producer that
//! will not publish that kind.
//!
//! **Delay.** An `intersink` that syncs holds every frame until its time plus the pipeline's latency (the largest
//! of all its branches, the silence beside a camera too) and the sink's 20 ms processing deadline. A file needs that
//! wait: nothing else paces it. A live capture source paces itself, so its picture is passed on as it arrives
//! (`captures_live`), which is what a camera on a screen in the same room needs (ext/gst/test/gst-latency.test.mjs).
//! A network source keeps the wait: its latency is there to even out the network. Sound always keeps it.
//!
//! Producers are never diffed. A changed spec stops the old pipeline, drops it and spawns a new Producer;
//! Channels read through `intersrc`, so replacing a Producer never stalls or crashes the mixer. Transport
//! (play, pause, seek, loop) and the fader keep working on the live pipeline.
//!
//! **The end.** A clip that has ended may loop or be rewound, so its end of stream stays in its own pipeline: a reader
//! that got it would have ended for good, because the flush of a seek does not cross the link. Readers of the picture
//! get `CLIP_END` instead, behind the last frame, and more frames may follow it.
//!
//! **Shaders.** A `glshader` named `shader` in the pipeline takes its uniforms from `gst/producer/<id>/uniforms` while it runs,
//! and the time, counted from its first frame, from the harness ([`drive_shader`]).
//!
//! Dynamic pads are the classic leak: `uridecodebin3` announces pads before their caps, so a `notify::caps`
//! handler links them when they become known. The handler is disconnected the moment the pad is linked; it
//! must not stay on a streaming pad for the life of the stream.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gst_base::prelude::BaseSrcExt;
use gstreamer as gst;
use gstreamer_base as gst_base;
use serde::Deserialize;

use crate::{engine_context, transport};

/// The video format list the tails accept: what the channel mixer's `sink_%u` pads take from system memory
/// so a Channel can glupload any of them without a CPU `videoconvert` in front.
pub const VIDEO_CAPS: &str =
    "video/x-raw,format=(string){RGBA,BGRA,NV12,I420},pixel-aspect-ratio=1/1";

/// The audio format of a producer's `=a` output: the DSP boundary, consumed by Channels.
fn audio_caps(channels: u32) -> String {
    format!(
        "audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels={channels},channel-mask=(bitmask){:#x}",
        crate::audio::channel_mask(channels)
    )
}

fn default_audio_channels() -> u32 {
    2
}

/// The silence blocks per second. A live source is one block late by nature, and every branch of its pipeline waits
/// for the latest one, so a long block would hold back the picture beside it: 5 ms.
pub const SILENCE_RATE: u32 = 200;

/// The event that tells the readers of a picture that no frame follows for now.
pub const CLIP_END: &str = "studio-clip-end";

/// The application message a Producer posts once its source has delivered (`Producer::delivers`).
pub const DELIVERS: &str = "studio-delivers";

/// How long a stream that the spec names may stay away after the other one came: a file may lack it.
const STREAM_WAIT: Duration = Duration::from_millis(500);

/// One producer, as the JS templates or a user write it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ProducerSpec {
    /// `in=cam1` for a shared input, `ly=ch1=1=a` for a layer's clip/page producer; one KV key token.
    pub id: String,
    /// A `gst-launch` bin description without the `intersink` tails (e.g. `uridecodebin3 uri="file:///…"`).
    pub pipeline: String,
    /// Whether the source carries video. `false` attaches a live black filler; `null` waits for a real pad.
    #[serde(default)]
    pub has_video: Option<bool>,
    /// Whether the source carries audio. `false` attaches live silence; `null` waits for a real pad.
    #[serde(default)]
    pub has_audio: Option<bool>,
    /// How many channels the producer's `=a` output carries (1..=32; default 2). A multichannel input such as
    /// AES67 sets it to its stream's channel count, so a Channel of that width keeps the channels apart.
    #[serde(default = "default_audio_channels")]
    pub audio_channels: u32,
}

impl ProducerSpec {
    /// The id must be one KV key token: it becomes `gst/producer/<id>` and `prod=<id>=v`.
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(!self.id.is_empty(), "a producer has no id");
        ensure!(
            !self
                .id
                .contains(['.', '>', '*', '/', ' ', '\t', '\n', '\r']),
            "producer id {:?} is not one key token",
            self.id
        );
        ensure!(
            !self.pipeline.trim().is_empty(),
            "producer {:?} has an empty pipeline",
            self.id
        );
        ensure!(
            (1..=32).contains(&self.audio_channels),
            "producer {:?} audio_channels {} is not 1..32",
            self.id,
            self.audio_channels
        );
        Ok(())
    }
}

/// The demuxers whose segments end where the seek said, measured over several rounds. MPEG-TS and FLV are off by tenths of a
/// second, Ogg by some milliseconds a round. A file without one (MP3, FLAC) is exact.
const EXACT_DEMUXERS: [&str; 5] = ["qtdemux", "matroskademux", "avidemux", "wavparse", "aiffparse"];

/// A built Producer: its pipeline, the user bin and the pads it linked.
pub struct Producer {
    spec: ProducerSpec,
    pipeline: gst::Pipeline,
    user: gst::Bin,
    /// The live tail targets; `linked()` reads them when asked (a dynamic pad links after spawn).
    #[cfg_attr(not(test), allow(dead_code))]
    targets: Arc<Targets>,
    delivered: Arc<Mutex<Delivered>>,
    /// The sinks of the streams that come from the source.
    sinks: Vec<gst::Element>,
    /// Live black or silence for a stream the source does not have: its source, and its sink.
    fillers: Vec<(gst::Element, gst::Element)>,
    /// Every element of the producer by name: the user bin's elements and the tails, for prop groups.
    elements: BTreeMap<String, gst::Element>,
    uniforms: Arc<Mutex<Uniforms>>,
}

/// The uniforms of a Producer's shader by name.
pub type Uniforms = BTreeMap<String, f32>;

impl Producer {
    /// Parses and builds `spec` at NULL. The caller attaches its bus watch and then calls `start`; a parse
    /// error is returned with GStreamer's own message, before anything is added to a pipeline.
    pub fn spawn(spec: &ProducerSpec) -> anyhow::Result<Self> {
        spec.validate()?;
        let pipeline = gst::Pipeline::new();
        engine_context::configure_pipeline(&pipeline);

        let user = gst::parse::bin_from_description(&spec.pipeline, false).map_err(|err| {
            crate::spec_error::SpecError(format!(
                "producer {:?}: cannot parse the pipeline: {}",
                spec.id,
                crate::util::parse_error(&err)
            ))
        })?;
        if user.name().as_str().starts_with("pipeline") {
            // `parse::bin_from_description` names the bin "pipelineN"; give it the producer's id in logs.
            user.set_property("name", format!("producer={}", spec.id));
        }

        let video = tail(
            &pipeline,
            &format!(
                "queue name=vq max-size-buffers=2 max-size-bytes=0 max-size-time=0 \
                 ! videoconvert n-threads=2 ! {VIDEO_CAPS} ! intersink name=vout"
            ),
            "vq",
            "vout",
            &format!("prod={}=v", spec.id),
        )?;
        announce_the_end(&video.sink)?;
        if captures_live(&user) {
            // `sync` is read when the pipeline starts, so it is decided here and not when a pad links.
            video.sink.set_property("sync", false);
        }
        let audio_caps = audio_caps(spec.audio_channels);
        let audio = tail(
            &pipeline,
            &format!(
                "queue name=aq max-size-buffers=4 max-size-bytes=0 max-size-time=0 \
                 ! audioconvert ! audioresample ! {audio_caps} ! volume name=fader \
                 ! intersink name=aout"
            ),
            "aq",
            "aout",
            &format!("prod={}=a", spec.id),
        )?;
        let fader = audio
            .bin
            .by_name("fader")
            .ok_or_else(|| anyhow!("the audio tail has no fader"))?;

        pipeline
            .add(&user)
            .with_context(|| format!("producer {:?}: cannot add the pipeline", spec.id))?;

        let targets = Arc::new(Targets {
            video: Target::new(video.entry.clone(), "video", user.clone()),
            audio: Target::new(audio.entry.clone(), "audio", user.clone()),
        });
        let video_fallback = spec.has_video == Some(false);
        let audio_fallback = spec.has_audio == Some(false);
        // Fallbacks are attached first: a source with no such pad still leaves a complete producer.
        let (mut sinks, mut fillers) = (Vec::new(), Vec::new());
        if video_fallback {
            fillers.push((attach_black(&pipeline, &targets.video.sink)?, video.sink.clone()));
        } else {
            sinks.push(video.sink.clone());
        }
        if audio_fallback {
            fillers.push((attach_silence(&pipeline, &targets.audio.sink)?, audio.sink.clone()));
        } else {
            sinks.push(audio.sink.clone());
        }
        let awaited: Vec<&gst::Pad> = [(&video.entry, video_fallback), (&audio.entry, audio_fallback)]
            .into_iter()
            .filter_map(|(entry, fallback)| (!fallback).then_some(entry))
            .collect();
        let delivered = Arc::new(Mutex::new(Delivered { missing: awaited.len(), since: None }));
        for entry in awaited {
            watch_delivery(&pipeline, entry, &delivered);
        }
        if !video_fallback || !audio_fallback {
            watch_sources(&user, &targets);
        }
        let mut elements = BTreeMap::new();
        collect_named(&user, &mut elements);
        let uniforms = Arc::new(Mutex::new(Uniforms::new()));
        if let Some(shader) = elements.get("shader").filter(|shader| shader.factory().is_some_and(|factory| factory.name() == "glshader")) {
            drive_shader(shader, uniforms.clone())?;
        }
        for name in ["vout", "aout"] {
            if let Some(element) = pipeline.by_name(name) {
                elements.insert(name.to_string(), element);
            }
        }
        elements.insert("fader".into(), fader.clone());
        let producer = Self {
            spec: spec.clone(),
            pipeline,
            user,
            targets,
            delivered,
            sinks,
            fillers,
            elements,
            uniforms,
        };
        Ok(producer)
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    /// Starts the producer. It is live: the tails pace everything downstream.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn start(&self) -> anyhow::Result<()> {
        self.pipeline
            .set_state(gst::State::Playing)
            .with_context(|| format!("producer {:?} cannot play", self.spec.id))?;
        Ok(())
    }

    pub fn set_state(&self, state: gst::State) -> anyhow::Result<()> {
        self.pipeline
            .set_state(state)
            .with_context(|| format!("producer {:?} cannot go to {state:?}", self.spec.id))?;
        Ok(())
    }

    /// Whether the source has delivered, so that it can be sought. PAUSED does not say so: the filler of a clip without sound
    /// is live, and a live pipeline is PAUSED at once. `uridecodebin3` refuses a seek while it opens its file, and one that
    /// comes while it adds its decoders may leave it without a picture for good. A live source delivers only in PLAYING, so it
    /// is not waited for.
    pub fn delivers(&self) -> bool {
        let delivered = *self.delivered.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        delivered.missing == 0
            || delivered.since.is_some_and(|since| since.elapsed() >= STREAM_WAIT)
            || self.user.state(gst::ClockTime::ZERO).0 == Ok(gst::StateChangeSuccess::NoPreroll)
    }

    pub fn duration(&self) -> Option<f64> {
        // Query the user's bin, not the whole pipeline: the live black/silence fillers a source without a
        // stream needs have no duration, and a pipeline query would then answer "unknown" for a file that
        // knows its length.
        self.user
            .query_duration::<gst::ClockTime>()
            .or_else(|| self.pipeline.query_duration::<gst::ClockTime>())
            .map(|time| time.nseconds() as f64 / 1e9)
            .filter(|duration| *duration > 0.0)
    }

    pub fn position(&self) -> Option<f64> {
        // Of what plays, not of a filler, which goes on past the end of a loop. The user bin is the fallback for a source that
        // only reports position locally.
        self.sinks
            .iter()
            .filter_map(|sink| sink.query_position::<gst::ClockTime>())
            .max()
            .or_else(|| self.pipeline.query_position::<gst::ClockTime>())
            .or_else(|| self.user.query_position::<gst::ClockTime>())
            .map(|time| time.nseconds() as f64 / 1e9)
    }

    /// Whether the source can play a loop in rounds: its demuxer ends a segment exactly where it was told to, and the file is
    /// here (read over HTTP, a demuxer has no segments).
    pub fn plays_rounds(&self) -> bool {
        !self.sinks.is_empty()
            && self.user.iterate_recurse().into_iter().filter_map(Result::ok).filter_map(|element| element.factory()).all(|factory| {
                let class = factory.metadata("klass").unwrap_or_default();
                !class.contains("Network") && (!class.contains("Demuxer") || class.contains("Metadata") || EXACT_DEMUXERS.contains(&factory.name().as_str()))
            })
    }

    /// Starts a loop: a flush to `seek`, which plays to the end of its round and then has the next one follow
    /// ([`Self::play_round`]). Returns the number of the seek.
    pub fn start_rounds(&self, seek: &transport::Seek) -> anyhow::Result<gst::Seqnum> {
        transport::set_offset(&self.pipeline, seek.offset);
        let flags = gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE;
        // A filler is live and would say that it is done only when it has played: it runs on past the rounds.
        for (_, sink) in &self.fillers {
            sink.send_event(transport::seek_event(seek.rate, flags, seek.position, None));
        }
        self.seek_sinks(transport::seek_event(seek.rate, flags | gst::SeekFlags::SEGMENT, seek.position, seek.stop))
    }

    /// The next round of a loop, behind the one that has been read to its end.
    pub fn play_round(&self, round: &transport::Round) -> anyhow::Result<gst::Seqnum> {
        let flags = gst::SeekFlags::ACCURATE | gst::SeekFlags::SEGMENT;
        self.seek_sinks(transport::seek_event(round.rate, flags, round.start, Some(round.stop)))
    }

    /// The end of a loop, behind the round that has been read: its last frame once more, and then the end of stream.
    pub fn end_rounds(&self, round: &transport::Round) -> anyhow::Result<()> {
        for (source, _) in &self.fillers {
            source.send_event(gst::event::Eos::new());
        }
        let last = transport::last_frame(round.stop);
        self.seek_sinks(transport::seek_event(round.rate, gst::SeekFlags::ACCURATE, last, Some(round.stop))).map(|_| ())
    }

    /// One event to every stream of the source, which the demuxer knows by its number.
    fn seek_sinks(&self, event: gst::Event) -> anyhow::Result<gst::Seqnum> {
        for sink in &self.sinks {
            ensure!(sink.send_event(event.clone()), "producer {:?}: {} refused a seek", self.spec.id, sink.name());
        }
        Ok(event.seqnum())
    }

    /// The pads the harness linked, by kind (`video`, `audio`). A dynamic pad appears here once it is known.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn linked(&self) -> BTreeMap<&'static str, gst::Pad> {
        self.targets.linked()
    }

    /// The audio fader of the producer's `=a` tail, linear 0..=10 (a held input mutes it).
    pub fn set_volume(&self, linear: f64) -> anyhow::Result<()> {
        ensure!(
            linear.is_finite() && (0.0..=10.0).contains(&linear),
            "volume {linear} is not 0..10"
        );
        let fader = self
            .pipeline
            .by_name("fader")
            .ok_or_else(|| anyhow!("producer {:?}: no audio fader", self.spec.id))?;
        fader.set_property("volume", linear);
        Ok(())
    }

    /// The uniforms of its shader, from the next frame on.
    pub fn set_uniforms(&self, uniforms: Uniforms) {
        *self.uniforms.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = uniforms;
    }

    /// Every element of the producer by name (the user pipeline's and the tails').
    pub fn elements(&self) -> &BTreeMap<String, gst::Element> {
        &self.elements
    }

    /// Stops everything and lets go of the pipeline.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn teardown(self) {
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

impl Drop for Producer {
    fn drop(&mut self) {
        // A Producer that is replaced or fails goes to NULL before its refs go, so its file handles and
        // device handles are released now, not when the last bus message is collected.
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// A parsed tail bin and its sink ghost pad (where a source pad links).
struct Tail {
    #[allow(dead_code)]
    bin: gst::Bin,
    entry: gst::Pad,
    /// The tail's `intersink`.
    sink: gst::Element,
}

fn tail(
    pipeline: &gst::Pipeline,
    description: &str,
    queue: &str,
    intersink: &str,
    producer_name: &str,
) -> anyhow::Result<Tail> {
    // Ghost pads: a source outside the tail bin links to the bin's `sink` ghost pad, never directly to an
    // element inside another bin (GStreamer refuses a cross-bin link with WrongHierarchy).
    let bin = gst::parse::bin_from_description(description, true)
        .map_err(|err| anyhow!("the producer tail cannot be built: {}", crate::util::parse_error(&err)))?;
    let entry = bin
        .static_pad("sink")
        .ok_or_else(|| anyhow!("the producer tail has no sink ghost pad"))?;
    let _ = queue;
    let sink = bin
        .by_name(intersink)
        .ok_or_else(|| anyhow!("the producer tail has no {intersink}"))?;
    sink.set_property("producer-name", producer_name);
    sink.set_property("event-types", gst::Array::new([gst::EventType::CustomDownstream]));
    pipeline
        .add(&bin)
        .context("the producer tail cannot be added")?;
    Ok(Tail { bin, entry, sink })
}

/// Gives `shader`, a `glshader`, its uniforms ahead of every frame: `uniforms`, and the time. `isf_time` is the seconds since its
/// first frame: its own `time` is the running time of the engine, which a shader cannot resolve to a frame after some hours (a
/// 32-bit float). `isf_delta` is the time since the frame before, `isf_frame` counts them, and `isf_date_0…3` are the year, the
/// month, the day and the seconds of the day.
fn drive_shader(shader: &gst::Element, uniforms: Arc<Mutex<Uniforms>>) -> anyhow::Result<()> {
    let clock = Mutex::new((None::<(gst::ClockTime, gst::ClockTime)>, 0u32)); // the first frame and the last one; how many
    shader
        .static_pad("sink")
        .ok_or_else(|| anyhow!("the glshader has no sink pad"))?
        .add_probe(gst::PadProbeType::BUFFER, move |pad, info| {
            let (Some(shader), Some(pts)) = (pad.parent_element(), info.buffer().and_then(|buffer| buffer.pts())) else {
                return gst::PadProbeReturn::Ok;
            };
            let (time, delta, frame) = {
                let mut clock = clock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let (first, last) = clock.0.unwrap_or((pts, pts));
                let frame = clock.1;
                *clock = (Some((first, pts)), frame.wrapping_add(1));
                (pts.saturating_sub(first), pts.saturating_sub(last), frame)
            };
            let seconds = |time: gst::ClockTime| (time.nseconds() as f64 / 1e9) as f32;
            let mut all = gst::Structure::builder("uniforms")
                .field("isf_time", seconds(time))
                .field("isf_delta", seconds(delta))
                .field("isf_frame", frame as f32);
            if let Ok(now) = glib::DateTime::now_local() {
                let of_day = f64::from(now.hour() * 3600 + now.minute() * 60) + now.seconds();
                let date = [now.year() as f32, now.month() as f32, now.day_of_month() as f32, of_day as f32];
                for (i, value) in date.into_iter().enumerate() {
                    all = all.field(format!("isf_date_{i}"), value);
                }
            }
            for (name, value) in uniforms.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).iter() {
                all = all.field(name.as_str(), *value);
            }
            shader.set_property("uniforms", all.build());
            gst::PadProbeReturn::Ok
        });
    Ok(())
}

/// Sends `CLIP_END` to the readers of `sink`, an `intersink`, ahead of its own end of stream.
fn announce_the_end(sink: &gst::Element) -> anyhow::Result<()> {
    sink.static_pad("sink")
        .ok_or_else(|| anyhow!("the intersink has no sink pad"))?
        .add_probe(gst::PadProbeType::EVENT_DOWNSTREAM, |pad, info| {
            if info.event().is_some_and(|event| event.type_() == gst::EventType::Eos) {
                pad.send_event(gst::event::CustomDownstream::new(gst::Structure::new_empty(CLIP_END)));
            }
            gst::PadProbeReturn::Ok
        });
    Ok(())
}

/// What the source of a Producer has delivered: how many of its streams have not come yet, and when the first one came.
#[derive(Debug, Clone, Copy)]
struct Delivered {
    missing: usize,
    since: Option<Instant>,
}

/// Notes the first data at `entry`, a tail's sink pad, and posts `DELIVERS` when no stream is missing any more.
fn watch_delivery(pipeline: &gst::Pipeline, entry: &gst::Pad, delivered: &Arc<Mutex<Delivered>>) {
    let (pipeline, delivered) = (pipeline.downgrade(), delivered.clone());
    entry.add_probe(
        gst::PadProbeType::BUFFER | gst::PadProbeType::BUFFER_LIST | gst::PadProbeType::EVENT_DOWNSTREAM,
        move |_, info| {
            // A stream may begin with a gap, or be empty.
            if info.event().is_some_and(|event| !matches!(event.type_(), gst::EventType::Gap | gst::EventType::Eos)) {
                return gst::PadProbeReturn::Ok;
            }
            let mut delivered = delivered.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            delivered.since.get_or_insert_with(Instant::now);
            delivered.missing -= 1;
            if delivered.missing == 0
                && let Some(pipeline) = pipeline.upgrade()
            {
                let message = gst::message::Application::builder(gst::Structure::new_empty(DELIVERS)).src(&pipeline).build();
                let _ = pipeline.post_message(message);
            }
            gst::PadProbeReturn::Remove
        },
    );
}

/// The two tails and what each already linked.
struct Targets {
    video: Target,
    audio: Target,
}

impl Targets {
    #[cfg_attr(not(test), allow(dead_code))]
    fn linked(&self) -> BTreeMap<&'static str, gst::Pad> {
        let mut linked = BTreeMap::new();
        if let Some(pad) = self
            .video
            .linked
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            linked.insert("video", pad);
        }
        if let Some(pad) = self
            .audio
            .linked
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            linked.insert("audio", pad);
        }
        linked
    }

    /// Links `pad` to the first tail that takes its media type. Returns whether it linked.
    fn try_link(&self, pad: &gst::Pad) -> bool {
        if pad.is_linked() {
            return false;
        }
        for target in [&self.video, &self.audio] {
            if target.try_link(pad) {
                return true;
            }
        }
        false
    }
}

struct Target {
    /// The tail's sink ghost pad (a direct child of the pipeline).
    sink: gst::Pad,
    kind: &'static str,
    /// The user bin the source pad belongs to. A pad inside it is exposed with a ghost pad on the bin, so
    /// both ends of the link are pipeline-level pads (GStreamer refuses a link across two nested bins).
    owner: gst::Bin,
    /// The ghost pad this target exposed on the owner, with the nested pad it targets.
    ghost: Mutex<Option<(gst::Pad, gst::GhostPad)>>,
    linked: Arc<Mutex<Option<gst::Pad>>>,
}

impl Target {
    fn new(sink: gst::Pad, kind: &'static str, owner: gst::Bin) -> Self {
        Self {
            sink,
            kind,
            owner,
            ghost: Mutex::new(None),
            linked: Arc::new(Mutex::new(None)),
        }
    }

    fn try_link(&self, pad: &gst::Pad) -> bool {
        if pad.is_linked() || !is_media(pad, self.kind) {
            return false;
        }
        let mut linked = self
            .linked
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if linked.is_some() {
            return false;
        }
        let on_owner = pad
            .parent()
            .is_some_and(|parent| parent.as_ptr() as *const () == self.owner.as_ptr() as *const ());
        let source: gst::Pad = if on_owner {
            pad.clone()
        } else {
            // Expose the nested pad on the user bin itself: a ghost pad is parented to the bin, which is a
            // direct child of the pipeline like the tail bin, so the link is legal. Retries reuse it.
            let mut slot = self
                .ghost
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match slot.as_ref() {
                Some((target, ghost)) if target == pad => ghost.clone().upcast(),
                _ => {
                    if let Some((_, old)) = slot.take() {
                        let _ = self.owner.remove_pad(&old);
                    }
                    let ghost = match gst::GhostPad::builder_with_target(pad) {
                        Ok(builder) => builder.name(format!("{}-out", self.kind)).build(),
                        Err(err) => {
                            tracing::warn!(pad = %pad.name(), %err, "a producer pad has no ghost pad");
                            return false;
                        }
                    };
                    if let Err(err) = self.owner.add_pad(&ghost) {
                        tracing::warn!(pad = %pad.name(), %err, "a producer ghost pad cannot be added");
                        return false;
                    }
                    *slot = Some((pad.clone(), ghost.clone()));
                    ghost.upcast()
                }
            }
        };
        if let Err(err) = source.link(&self.sink) {
            tracing::warn!(
                pad = %pad.name(),
                kind = self.kind,
                %err,
                "a producer pad of this kind cannot link to its tail"
            );
            return false;
        }
        *linked = Some(pad.clone());
        true
    }
}

/// Whether `pad` carries media of `kind`: raw `kind/…` caps, or RTP (`application/x-rtp`, the pads of
/// `rtspsrc`) whose `media` field names the kind. No allocation: the first structure of
/// the current (or query) caps decides.
pub fn is_media(pad: &gst::Pad, kind: &'static str) -> bool {
    let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
    caps.structure(0).is_some_and(|structure| {
        let name = structure.name().as_str();
        name.strip_prefix(kind)
            .is_some_and(|rest| rest.starts_with('/'))
            || (name == "application/x-rtp"
                && structure
                    .get::<&str>("media")
                    .is_ok_and(|media| media == kind))
    })
}

/// Finds source pads of `root` (recursing into every bin) and links the first of each kind to its tail.
/// A static pad whose caps are known links now; a dynamic pad (or one whose caps are still ANY) is retried
/// on `pad-added` and on `notify::caps`, and its caps handler is disconnected once it is linked.
fn watch_sources(root: &gst::Bin, targets: &Arc<Targets>) {
    let mut elements = Vec::new();
    collect_elements(root.upcast_ref(), &mut elements);
    for element in elements {
        let added = targets.clone();
        let pads = targets.clone();
        element.connect_pad_added(move |_, pad| {
            if !added.try_link(pad) && !pad.is_linked() {
                watch_caps(pad, added.clone());
            }
        });
        for pad in element.iterate_src_pads().into_iter().flatten() {
            if pad.is_linked() {
                continue;
            }
            if !pads.try_link(&pad) {
                watch_caps(&pad, pads.clone());
            }
        }
    }
}

/// Retries a pad's link whenever its caps change, until it links; then disconnects this handler.
fn watch_caps(pad: &gst::Pad, targets: Arc<Targets>) {
    let handler: Arc<Mutex<Option<gst::glib::SignalHandlerId>>> = Arc::new(Mutex::new(None));
    let slot = handler.clone();
    let id = pad.connect_notify(Some("caps"), move |pad, _| {
        if targets.try_link(pad)
            && let Some(id) = slot.lock().unwrap_or_else(|p| p.into_inner()).take()
        {
            pad.disconnect(id);
        }
    });
    *handler.lock().unwrap_or_else(|p| p.into_inner()) = Some(id);
}

/// The direct children of `bin`. Their external pads are the pads a producer links; the elements inside a
/// child bin (a `uridecodebin3`'s internal decoder, a `fallbacksrc`'s fallback chain) have internal pads with
/// pre-decode caps and must not be mistaken for the bin's output.
fn collect_elements(bin: &gst::Bin, out: &mut Vec<gst::Element>) {
    out.extend(bin.iterate_elements().into_iter().flatten());
}

/// Whether every source of the user's pipeline is a live capture source (a camera, a DeckLink or NDI input, a page),
/// so the picture needs no clock to pace it. Asked before the pipeline starts: a bin that makes its sources later
/// (`uridecodebin3`, `rtspsrc`, `fallbacksrc`) is itself flagged as a source and is not a `BaseSrc`, which says no.
/// A `pagesrc` is a bin too, but its two live sources are in it from the start.
fn captures_live(user: &gst::Bin) -> bool {
    let mut sources = user
        .iterate_recurse()
        .into_iter()
        .flatten()
        .filter(|element| element.element_flags().contains(gst::ElementFlags::SOURCE) && !element.is::<crate::page::PageSrc>())
        .peekable();
    sources.peek().is_some()
        && sources.all(|source| {
            source
                .downcast_ref::<gst_base::BaseSrc>()
                .is_some_and(|source| source.is_live())
        })
}

/// Every element under `bin` for prop groups, by name (the user's own names are what a user writes).
fn collect_named(bin: &gst::Bin, out: &mut BTreeMap<String, gst::Element>) {
    for element in bin.iterate_elements().into_iter().flatten() {
        out.insert(element.name().to_string(), element.clone());
        if let Some(nested) = element.downcast_ref::<gst::Bin>() {
            collect_named(nested, out);
        }
    }
}

/// A live black filler for a producer that has no video, linked straight to the video tail's queue.
fn attach_black(pipeline: &gst::Pipeline, sink: &gst::Pad) -> anyhow::Result<gst::Element> {
    let src = gst::ElementFactory::make("videotestsrc")
        .property("is-live", true)
        .property_from_str("pattern", "black")
        .build()
        .map_err(|_| anyhow!("the black filler needs videotestsrc"))?;
    let caps = gst::ElementFactory::make("capsfilter")
        .property(
            "caps",
            gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .field("width", 320i32)
                .field("height", 180i32)
                .field("framerate", gst::Fraction::new(50, 1))
                .build(),
        )
        .build()
        .map_err(|_| anyhow!("the black filler needs capsfilter"))?;
    pipeline.add_many([&src, &caps])?;
    gst::Element::link(&src, &caps)?;
    caps.static_pad("src")
        .expect("capsfilter src")
        .link(sink)
        .map_err(|err| anyhow!("the black filler cannot link: {err:?}"))?;
    Ok(src)
}

/// Live silence for a producer that has no audio, linked to the audio tail.
fn attach_silence(pipeline: &gst::Pipeline, sink: &gst::Pad) -> anyhow::Result<gst::Element> {
    let src = gst::ElementFactory::make("audiotestsrc")
        .property("is-live", true)
        .property_from_str("wave", "silence")
        .property("samplesperbuffer", (48_000 / SILENCE_RATE) as i32)
        .build()
        .map_err(|_| anyhow!("the silence filler needs audiotestsrc"))?;
    pipeline.add(&src)?;
    src.static_pad("src")
        .expect("audiotestsrc src")
        .link(sink)
        .map_err(|err| anyhow!("the silence filler cannot link: {err:?}"))?;
    Ok(src)
}

#[cfg(test)]
#[path = "tests/producer.rs"]
mod tests;
