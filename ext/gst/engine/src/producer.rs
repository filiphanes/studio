//! Producers (GST.md §3): one media source per pipeline, own or shared, wrapped in a safe harness.
//!
//! A Producer is any UI-generated or user-written `gst-launch` string. The harness builds it as a bin,
//! finds the first unlinked video and audio source pad (static or dynamic, raw or RTP) and links each to a
//! normalized tail:
//!
//! ```text
//! queue ! videoconvert ! video/x-raw,format={RGBA,BGRA,NV12,I420},pixel-aspect-ratio=1/1 ! intersink prod=<id>=v
//! queue ! audioconvert ! audioresample ! audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=2
//!       ! volume name=fader ! intersink prod=<id>=a
//! ```
//!
//! A source that has no video (a still an encoder reports as video-only, an audio file) gets a live black
//! filler when the spec says `has_video: false`; one with no audio (a webcam, an HTML page, a colour) gets
//! 40 ms live silence when `has_audio: false`. Users and the JS templates say which streams a pipeline
//! carries, so the tails are always complete and a Channel's `intersrc` never waits for a producer that
//! will not publish that kind.
//!
//! Producers are never diffed. A changed spec stops the old pipeline, drops it and spawns a new Producer;
//! Channels read through `intersrc`, so replacing a Producer never stalls or crashes the mixer. Transport
//! (play, pause, seek, loop) and the fader keep working on the live pipeline.
//!
//! Dynamic pads are the classic leak: `uridecodebin3` announces pads before their caps, so a `notify::caps`
//! handler links them when they become known. The handler is disconnected the moment the pad is linked; it
//! must not stay on a streaming pad for the life of the stream.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use serde::Deserialize;

use crate::engine_context;

/// The video format list the tails accept: what the channel mixer's `sink_%u` pads take from system memory
/// (GSTREAMER.md A11), so a Channel can glupload any of them without a CPU `videoconvert` in front.
pub const VIDEO_CAPS: &str =
    "video/x-raw,format=(string){RGBA,BGRA,NV12,I420},pixel-aspect-ratio=1/1";

/// The audio format of every producer's `=a` output: the DSP boundary (STROM.md), consumed by Channels.
pub const AUDIO_CAPS: &str = "audio/x-raw,format=F32LE,layout=interleaved,rate=48000,channels=2";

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
}

impl ProducerSpec {
    /// The id must be one KV key token: it becomes `gst.producer.<id>` and `prod=<id>=v`.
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
        Ok(())
    }
}

/// A built Producer: its pipeline, the user bin, the fader element and the pads it linked.
pub struct Producer {
    spec: ProducerSpec,
    pipeline: gst::Pipeline,
    user: gst::Bin,
    fader: gst::Element,
    /// The live tail targets; `linked()` reads them when asked (a dynamic pad links after spawn).
    targets: Arc<Targets>,
    /// Every element of the producer by name: the user bin's elements and the tails, for prop groups.
    elements: BTreeMap<String, gst::Element>,
}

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
                parse_error(&err)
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
        let audio = tail(
            &pipeline,
            &format!(
                "queue name=aq max-size-buffers=4 max-size-bytes=0 max-size-time=0 \
                 ! audioconvert ! audioresample ! {AUDIO_CAPS} ! volume name=fader \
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
        if video_fallback {
            attach_black(&pipeline, &targets.video.sink)?;
        }
        if audio_fallback {
            attach_silence(&pipeline, &targets.audio.sink)?;
        }
        if !video_fallback || !audio_fallback {
            watch_sources(&user, &targets);
        }
        let mut elements = BTreeMap::new();
        collect_named(&user, &mut elements);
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
            fader,
            targets,
            elements,
        };
        Ok(producer)
    }

    pub fn spec(&self) -> &ProducerSpec {
        &self.spec
    }

    pub fn id(&self) -> &str {
        &self.spec.id
    }

    pub fn pipeline(&self) -> &gst::Pipeline {
        &self.pipeline
    }

    /// The user's bin (the pipeline string as built).
    pub fn user_bin(&self) -> &gst::Bin {
        &self.user
    }

    /// The producer's audio fader (linear, 0..=10): transport follows it, a hold group can drive it.
    pub fn fader(&self) -> &gst::Element {
        &self.fader
    }

    pub fn set_volume(&self, linear: f64) -> anyhow::Result<()> {
        ensure!(
            linear.is_finite() && (0.0..=10.0).contains(&linear),
            "volume {linear} is not 0..10"
        );
        self.fader.set_property("volume", linear);
        Ok(())
    }

    /// Starts the producer. It is live: the tails pace everything downstream.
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
        // The pipeline's position is the running one (a live filler does not give it a duration, but it does
        // not stop the clock). The user bin is the fallback for a source that only reports position locally.
        self.pipeline
            .query_position::<gst::ClockTime>()
            .or_else(|| self.user.query_position::<gst::ClockTime>())
            .map(|time| time.nseconds() as f64 / 1e9)
    }

    /// The pads the harness linked, by kind (`video`, `audio`). A dynamic pad appears here once it is known.
    pub fn linked(&self) -> BTreeMap<&'static str, gst::Pad> {
        self.targets.linked()
    }

    /// Every element of the producer by name (the user pipeline's and the tails').
    pub fn elements(&self) -> &BTreeMap<String, gst::Element> {
        &self.elements
    }

    /// Stops everything and lets go of the pipeline.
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
        .map_err(|err| anyhow!("the producer tail cannot be built: {}", parse_error(&err)))?;
    let entry = bin
        .static_pad("sink")
        .ok_or_else(|| anyhow!("the producer tail has no sink ghost pad"))?;
    let _ = queue;
    let sink = bin
        .by_name(intersink)
        .ok_or_else(|| anyhow!("the producer tail has no {intersink}"))?;
    sink.set_property("producer-name", producer_name);
    pipeline
        .add(&bin)
        .context("the producer tail cannot be added")?;
    Ok(Tail { bin, entry })
}

/// The GStreamer error as the text a user reads (the top-level message, then its cause).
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

/// The two tails and what each already linked.
struct Targets {
    video: Target,
    audio: Target,
}

impl Targets {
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
/// `rtspsrc`) whose `media` field names the kind (GSTREAMER.md A10). No allocation: the first structure of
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
fn attach_black(pipeline: &gst::Pipeline, sink: &gst::Pad) -> anyhow::Result<()> {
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
    Ok(())
}

/// 40 ms live silence (1920 samples at 48 kHz) for a producer that has no audio, linked to the audio tail.
fn attach_silence(pipeline: &gst::Pipeline, sink: &gst::Pad) -> anyhow::Result<()> {
    let src = gst::ElementFactory::make("audiotestsrc")
        .property("is-live", true)
        .property_from_str("wave", "silence")
        .property("samplesperbuffer", 1920i32)
        .build()
        .map_err(|_| anyhow!("the silence filler needs audiotestsrc"))?;
    pipeline.add(&src)?;
    src.static_pad("src")
        .expect("audiotestsrc src")
        .link(sink)
        .map_err(|err| anyhow!("the silence filler cannot link: {err:?}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {

    use super::*;
    use std::time::{Duration, Instant};

    fn spec(value: serde_json::Value) -> ProducerSpec {
        serde_json::from_value(value).unwrap()
    }

    fn start(producer: &Producer) {
        producer.start().unwrap();
    }

    fn wait_for(element: &gst::Element, state: gst::State) {
        let (result, current, _pending) = element.state(gst::ClockTime::from_seconds(5));
        assert!(
            result.is_ok() && current == state,
            "{current:?} after {result:?}, wanted {state:?}"
        );
    }

    fn has_factory(pipeline: &gst::Pipeline, factory: &str) -> bool {
        pipeline
            .iterate_recurse()
            .into_iter()
            .flatten()
            .any(|element| element.factory().is_some_and(|f| f.name() == factory))
    }

    #[test]
    fn a_video_only_custom_string_publishes_silence_on_its_audio_output() {
        gst::init().unwrap();
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "in=test-video",
            "pipeline": "videotestsrc is-live=true pattern=smpte",
            "has_video": true,
            "has_audio": false
        })))
        .unwrap();
        assert!(
            producer.linked().contains_key("video"),
            "the video pad linked"
        );
        assert!(has_factory(producer.pipeline(), "audiotestsrc"));
        let aout = producer
            .pipeline()
            .by_name("aout")
            .expect("the audio intersink");
        assert_eq!(
            aout.property::<String>("producer-name"),
            "prod=in=test-video=a"
        );
        start(&producer);
        wait_for(producer.pipeline().upcast_ref(), gst::State::Playing);
        std::thread::sleep(Duration::from_millis(100));
        producer.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn an_audio_only_custom_string_publishes_black_on_its_video_output() {
        gst::init().unwrap();
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "in=test-audio",
            "pipeline": "audiotestsrc is-live=true wave=sine",
            "has_video": false,
            "has_audio": true
        })))
        .unwrap();
        assert!(
            producer.linked().contains_key("audio"),
            "the audio pad linked"
        );
        assert!(has_factory(producer.pipeline(), "videotestsrc"));
        let vout = producer
            .pipeline()
            .by_name("vout")
            .expect("the video intersink");
        assert_eq!(
            vout.property::<String>("producer-name"),
            "prod=in=test-audio=v"
        );
        start(&producer);
        wait_for(producer.pipeline().upcast_ref(), gst::State::Playing);
        producer.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn an_invalid_pipeline_returns_gstreamers_message_and_leaks_nothing() {
        gst::init().unwrap();
        let err = Producer::spawn(&spec(serde_json::json!({
            "id": "in=broken",
            "pipeline": "this-factory-does-not-exist ! videoconvert"
        })))
        .err()
        .expect("an unknown factory fails");
        let text = format!("{err:#}");
        assert!(text.contains("this-factory-does-not-exist"), "{text}");
        assert!(text.contains("cannot parse"), "{text}");

        let err = Producer::spawn(&spec(serde_json::json!({
            "id": "in=broken",
            "pipeline": "videotestsrc ! ! videoconvert"
        })))
        .err()
        .expect("syntax errors fail");
        assert!(!format!("{err:#}").is_empty());
    }

    #[test]
    fn an_intersrc_reattaches_to_a_new_producer_with_the_same_name() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        gst::init().unwrap();
        let name = format!("producer-reconnect-{}", std::process::id());
        let make = |name: &str| {
            gst::parse::launch(&format!(
                "videotestsrc is-live=true ! video/x-raw,format=RGBA,width=64,height=64,framerate=25/1 ! intersink producer-name={name}"
            ))
            .unwrap()
        };
        let frames = Arc::new(AtomicUsize::new(0));
        let seen = frames.clone();
        use gstreamer_app as gst_app;
        let consumer = gst::parse::launch(&format!(
            "intersrc producer-name={name} ! appsink name=sink"
        ))
        .unwrap()
        .downcast::<gst::Pipeline>()
        .unwrap();
        let sink = consumer
            .by_name("sink")
            .unwrap()
            .downcast::<gst_app::AppSink>()
            .unwrap();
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
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline && frames.load(Ordering::SeqCst) < wanted {
                std::thread::sleep(Duration::from_millis(10));
            }
            frames.load(Ordering::SeqCst)
        };

        let first = make(&name);
        first.set_state(gst::State::Playing).unwrap();
        let before = wait_for(5);
        assert!(before > 0, "the first producer sends frames");
        first.set_state(gst::State::Null).unwrap();
        drop(first);

        let second = make(&name);
        second.set_state(gst::State::Playing).unwrap();
        let after = wait_for(before + 5);
        assert!(
            after >= before + 5,
            "a new producer with the same name reattaches the intersrc ({before} → {after})"
        );
        second.set_state(gst::State::Null).unwrap();
        consumer.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_media_producer_reports_its_duration() {
        gst::init().unwrap();
        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../files/ograf/media/color-waves.mp4"
        );
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "ly=dur=1=a",
            "pipeline": format!("uridecodebin3 uri=\"file://{file}\""),
            "has_video": true,
            "has_audio": false
        })))
        .unwrap();
        producer.start().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1200));
        eprintln!(
            "playing duration {:?} position {:?} state {:?}",
            producer.duration(),
            producer.position(),
            producer.pipeline().current_state()
        );
        producer.set_state(gst::State::Paused).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1200));
        eprintln!(
            "paused duration {:?} position {:?} state {:?}",
            producer.duration(),
            producer.position(),
            producer.pipeline().current_state()
        );
        assert!(
            producer.duration().is_some(),
            "a paused file reports its duration"
        );
        producer.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn an_rtsp_template_parses_two_decodebins() {
        gst::init().unwrap();
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "in=camrtsp",
            "pipeline": "rtspsrc location=\"rtsp://127.0.0.1:1/live\" latency=200 protocols=\"udp+tcp\" name=\"src\" src. ! decodebin name=dv src. ! decodebin name=da",
            "has_video": true,
            "has_audio": true
        })))
        .unwrap();
        producer.teardown();
    }

    #[test]
    fn a_colour_pipeline_parses() {
        gst::init().unwrap();
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "in=slate",
            "pipeline": "videotestsrc is-live=true pattern=\"solid-color\" foreground-color=4278255360 ! video/x-raw,format=RGBA,width=320,height=180,framerate=50/1 ! queue name=out",
            "has_video": true,
            "has_audio": false
        })));
        match producer {
            Ok(p) => {
                assert!(p.linked().contains_key("video"));
            }
            Err(err) => panic!("{err:#}"),
        }
    }

    #[test]
    fn a_bad_id_is_refused_before_a_pipeline_is_built() {
        gst::init().unwrap();
        let err = Producer::spawn(&spec(serde_json::json!({
            "id": "in.bad",
            "pipeline": "videotestsrc"
        })))
        .err()
        .expect("a dot is not a key token");
        assert!(format!("{err:#}").contains("key token"), "{err:#}");
    }

    fn tempdir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gst-host-producer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_to_eos(pipeline: &gst::Element, timeout: Duration) -> Result<(), String> {
        let bus = pipeline.bus().unwrap();
        let end = Instant::now() + timeout;
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("timed out".into());
            }
            let Some(msg) = bus.timed_pop_filtered(
                gst::ClockTime::from_mseconds(left.as_millis() as u64),
                &[gst::MessageType::Error, gst::MessageType::Eos],
            ) else {
                continue;
            };
            match msg.view() {
                gst::MessageView::Eos(_) => return Ok(()),
                gst::MessageView::Error(err) => return Err(err.error().message().to_string()),
                _ => {}
            }
        }
    }

    fn write_av_mp4(dir: &std::path::Path) -> Option<std::path::PathBuf> {
        gst::init().ok()?;
        for factory in [
            "videotestsrc",
            "x264enc",
            "h264parse",
            "mp4mux",
            "audiotestsrc",
            "avenc_aac",
        ] {
            if gst::ElementFactory::find(factory).is_none() {
                return None;
            }
        }
        let path = dir.join("av.mp4");
        let pipeline = gst::parse::launch(&format!(
            "videotestsrc num-buffers=10 ! video/x-raw,width=160,height=90,framerate=25/1 ! x264enc speed-preset=ultrafast ! h264parse ! mp4mux name=m ! filesink location={} audiotestsrc num-buffers=20 ! audio/x-raw,rate=48000,channels=2 ! avenc_aac ! m.",
            path.display()
        ))
        .ok()?;
        pipeline.set_state(gst::State::Playing).ok()?;
        let result = run_to_eos(&pipeline, Duration::from_secs(10));
        pipeline.set_state(gst::State::Null).ok()?;
        result.ok()?;
        Some(path)
    }

    #[test]
    fn an_av_file_links_both_pads_and_tears_down_without_a_thread_panic() {
        gst::init().unwrap();
        let dir = tempdir();
        let Some(file) = write_av_mp4(&dir) else {
            eprintln!("SKIPPED: no x264enc/avenc_aac/mp4mux for the A/V fixture");
            return;
        };
        let producer = Producer::spawn(&spec(serde_json::json!({
            "id": "ly=test=1=a",
            "pipeline": format!("uridecodebin3 uri=\"file://{}\"", file.display()),
            "has_video": true,
            "has_audio": true
        })))
        .unwrap();
        start(&producer);
        // The pads appear asynchronously; wait until both tails are linked (or the clip ends first).
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline
            && !(producer.linked().contains_key("video") && producer.linked().contains_key("audio"))
        {
            std::thread::sleep(Duration::from_millis(20));
            // Pump the bus so EOS does not leave the query stuck.
            let _ = producer
                .pipeline()
                .bus()
                .and_then(|bus| bus.timed_pop(gst::ClockTime::from_mseconds(1)));
        }
        assert!(
            producer.linked().contains_key("video"),
            "the file's video pad linked"
        );
        assert!(
            producer.linked().contains_key("audio"),
            "the file's audio pad linked"
        );
        producer.set_state(gst::State::Null).unwrap();
        producer.teardown();
    }
}
