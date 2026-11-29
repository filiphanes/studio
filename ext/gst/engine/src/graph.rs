//! Pipelines from a GraphSpec (PLAYOUT §2.3, T11): the elements with their props, the links between their
//! pads, the engine's shared base time and the requested state. Taps and meters (T15) are set up here too
//! (`streams.rs`); `populate` fills any bin, so an RTSP mount (T16, `rtsp.rs`) uses the same builder.
//!
//! A built graph is also recorded as a `Live` (its elements by spec name, the head of each tap chain, and
//! the pads of each link), which is what the element-level diff (T12, `diff.rs`) changes in place.

use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::sync::{Arc, Mutex};

use anyhow::{Context, anyhow, bail, ensure};
use gst::glib;
use gst::prelude::*;
use gstreamer as gst;
use serde::Deserialize;
use serde_json::Value as Json;

use crate::kv::Streams;
use crate::props;
use crate::streams::{self, MeterSpec, TapSpec};

/// The desired state of one graph. `state` is `playing`, `paused` or `null` (JSON null means the same as
/// the string); an absent state means playing. `owner` names the client that wrote it (telemetry carries it);
/// a graph with a `mount` is not run but served by the RTSP server at that path.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct GraphSpec {
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub mount: Option<String>,
    #[serde(default = "playing")]
    pub state: Option<String>,
    #[serde(default)]
    pub elements: BTreeMap<String, ElementSpec>,
    #[serde(default)]
    pub links: Vec<[String; 2]>,
}

fn playing() -> Option<String> {
    Some("playing".to_string())
}

/// One element: the factory it is made from, its props, and the stream it publishes (a `tap` on an
/// `appsink`, a `meter` over `level` elements).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ElementSpec {
    pub factory: String,
    #[serde(default)]
    pub props: BTreeMap<String, Json>,
    #[serde(default)]
    pub tap: Option<TapSpec>,
    #[serde(default)]
    pub meter: Option<MeterSpec>,
    /// ST03: a `stromdsp-meter` element that publishes its loudness message as JSON on `subject`.
    #[serde(default)]
    pub loudness: Option<crate::streams::LoudnessSpec>,
    /// ST06: a `glshader` whose `fragment` is the engine's wipe shader (the graph sets it, not playout:
    /// the GLSL lives in the engine and is one source of truth for every channel graph).
    #[serde(default)]
    pub wipe: bool,
    /// ST07: the post-mix `glshader` whose `fragment` is the engine's master FX shader. The graph marks
    /// the element; an `fx` prop group then selects the effect and its progress.
    #[serde(default, rename = "master-fx")]
    pub master_fx: bool,
    /// T53: an `appsink` whose frames are presented in a native window on one of the hub machine's
    /// monitors. The window (and its guard) belong to the engine, not to GStreamer; `display.rs` owns it.
    #[serde(default)]
    pub display: Option<crate::display::DisplaySpec>,
}

/// An element factory GStreamer does not have (a plugin is missing). It is an engine-level failure as
/// well as the graph's own error, so the reconciler tells it apart with `downcast_ref`.
#[derive(Debug, Clone, PartialEq)]
pub struct MissingFactory {
    pub element: String,
    pub factory: String,
}

impl std::fmt::Display for MissingFactory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}: no element factory \"{}\"",
            self.element, self.factory
        )
    }
}

impl std::error::Error for MissingFactory {}

/// The base time every pipeline of the engine shares: the system clock at first use. With the start time
/// unset (NONE) and this base time, the pipelines' running times are one timeline (PLAYOUT §2.3).
pub fn base_time() -> gst::ClockTime {
    static BASE: OnceLock<gst::ClockTime> = OnceLock::new();
    *BASE.get_or_init(|| gst::SystemClock::obtain().time())
}

/// The GStreamer state a spec asks for.
pub fn target_state(state: Option<&str>) -> anyhow::Result<gst::State> {
    match state {
        None | Some("null") => Ok(gst::State::Null),
        Some("paused") => Ok(gst::State::Paused),
        Some("playing") => Ok(gst::State::Playing),
        Some(other) => bail!("state \"{other}\" is not playing, paused or null"),
    }
}

/// Element names are `[a-z][a-z0-9_]*` (PLAYOUT §2.3).
pub fn valid_element_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some('a'..='z'))
        && chars.all(|c| matches!(c, 'a'..='z' | '0'..='9' | '_'))
}

/// Builds the pipeline of `spec`: its elements and links (`populate`), the engine's clock and base time, and
/// the requested state. An error returns nothing running: a pipeline that failed to start is set to NULL
/// before the error is returned. Taps publish into `streams`. (The reconciler assembles, applies the held prop
/// groups, then starts; this is the same without the groups.)
#[cfg(test)]
pub fn build(spec: &GraphSpec, streams: &Streams) -> anyhow::Result<gst::Pipeline> {
    let target = target_state(spec.state.as_deref())?;
    let (pipeline, _) = assemble(spec, streams)?;
    start(&pipeline, target)?;
    Ok(pipeline)
}

/// The pipeline of `spec` with its elements and links, on the engine's clock and base time, still at NULL.
/// The reconciler applies the held prop groups (`holds.rs`) before it starts it.
pub fn assemble(spec: &GraphSpec, streams: &Streams) -> anyhow::Result<(gst::Pipeline, Live)> {
    // A mounted graph is served by the RTSP server, not run here; a display would open a window with no frames.
    ensure!(
        spec.mount.is_none() || !spec.elements.values().any(|e| e.display.is_some()),
        "a mounted graph cannot have a display"
    );
    let pipeline = gst::Pipeline::new();
    let live = match populate_live(pipeline.upcast_ref(), spec, streams) {
        Ok(live) => live,
        Err(err) => {
            let _ = pipeline.set_state(gst::State::Null);
            return Err(err);
        }
    };
    pipeline.use_clock(Some(&gst::SystemClock::obtain()));
    pipeline.set_base_time(base_time());
    pipeline.set_start_time(gst::ClockTime::NONE);
    Ok((pipeline, live))
}

/// Sets `pipeline` to `target`. A pipeline that fails to get there is left at NULL.
pub fn start(pipeline: &gst::Pipeline, target: gst::State) -> anyhow::Result<()> {
    if let Err(err) = pipeline.set_state(target) {
        let _ = pipeline.set_state(gst::State::Null);
        bail!("cannot go to {target:?}: {err}");
    }
    Ok(())
}

/// Fills `bin` with the elements of `spec` (made, given their props, added), their taps and meters, and
/// the links between them. A missing factory is a `MissingFactory` error.
pub fn populate(bin: &gst::Bin, spec: &GraphSpec, streams: &Streams) -> anyhow::Result<()> {
    populate_live(bin, spec, streams).map(|_| ())
}

/// `populate`, keeping the record of what it built.
pub fn populate_live(bin: &gst::Bin, spec: &GraphSpec, streams: &Streams) -> anyhow::Result<Live> {
    let mut live = Live::default();
    for (name, element) in &spec.elements {
        let made = make_element(name, element)?;
        bin.add(&made)
            .with_context(|| format!("{name}: cannot add the element"))?;
        // The window exists before the pipeline starts, so the first sample has somewhere to go.
        if let Some(display) = &element.display {
            let guard = crate::display::attach(name, &made, display)?;
            live.displays.insert(name.clone(), guard);
        }
        live.elements.insert(name.clone(), made);
    }
    // The links that target a tapped appsink go to the head of its tap chain.
    for (name, element) in &spec.elements {
        if let Some(tap) = &element.tap {
            let head = streams::tap(bin, name, &live.elements[name], tap, streams)?;
            live.heads.insert(name.clone(), head);
        }
        if let Some(meter) = &element.meter {
            streams::configure_meter(bin, name, meter)?;
        }
        if let Some(loudness) = &element.loudness {
            streams::configure_loudness(bin, name, loudness)?;
        }
    }
    for key in link_keys(&spec.links) {
        let made = link(&live, &key.from, &key.to)?;
        live.links.insert(key, made);
    }
    Ok(live)
}

/// Makes the element `name` of a spec, with its props set as it is constructed (so construct-only props can
/// be set too). Each prop is converted through its GParamSpec (`props.rs`); a prop the element does not have
/// or cannot take is an error naming the element and the prop, and a factory GStreamer does not have is a
/// `MissingFactory`.
pub fn make_element(name: &str, element: &ElementSpec) -> anyhow::Result<gst::Element> {
    ensure!(
        valid_element_name(name),
        "element name \"{name}\" is not [a-z][a-z0-9_]*"
    );
    let missing = || MissingFactory {
        element: name.to_string(),
        factory: element.factory.clone(),
    };
    let factory = gst::ElementFactory::find(&element.factory)
        .and_then(|factory| factory.load().ok())
        .ok_or_else(missing)?;
    let class = glib::object::ObjectClass::from_type(factory.element_type())
        .ok_or_else(|| anyhow!("{name}: \"{}\" is not an object type", element.factory))?;
    let mut values = Vec::with_capacity(element.props.len());
    for (prop, json) in &element.props {
        let spec = class
            .find_property(prop)
            .ok_or_else(|| anyhow!("{name}: no property \"{prop}\""))?;
        ensure!(
            spec.flags().contains(glib::ParamFlags::WRITABLE),
            "{name}.{prop}: the property is not writable"
        );
        let value = props::to_value(&spec, json).map_err(|err| anyhow!("{name}.{prop}: {err}"))?;
        values.push((prop.as_str(), value));
    }
    ensure!(
        !(element.wipe && element.master_fx),
        "{name}: an element cannot be both the wipe pass and the master FX pass"
    );
    ensure!(
        element.tap.is_none() || element.display.is_none(),
        "{name}: an element is a tap or a display, not both"
    );
    // ST06: the wipe pass's GLSL is the engine's (`mixer::wipe`), not a string in every graph key. The
    // graph only marks the element; a `fragment` prop in the spec would win (there is none today). The
    // default uniforms are the identity (u_position 1, no run), so the first frames before playout writes a
    // `wipe` group are unchanged.
    if element.wipe && !element.props.contains_key("fragment") {
        values.push(("fragment", crate::mixer::wipe::FRAGMENT.to_value()));
        if !element.props.contains_key("uniforms") {
            let identity = crate::mixer::wipe::Settings::default().uniforms(0.0);
            values.push(("uniforms", identity.to_value()));
        }
    }
    // ST07: the same for the post-mix master FX pass; the identity uniforms are `u_fx = 0`, so the pass
    // is pixel-identical until an `fx` group selects an effect.
    if element.master_fx && !element.props.contains_key("fragment") {
        values.push(("fragment", crate::mixer::master_fx::FRAGMENT.to_value()));
        if !element.props.contains_key("uniforms") {
            let identity = crate::mixer::master_fx::Settings::default().uniforms(0.0);
            values.push(("uniforms", identity.to_value()));
        }
    }
    let mut builder = factory.create().name(name);
    for (prop, value) in values {
        builder = builder.property(prop, value);
    }
    builder.build().map_err(|_| missing().into())
}

/// One link of a spec as the diff tells links apart: its two endpoints as written, and which occurrence of
/// that same pair it is (a spec may repeat a pair, for example two request pads of one mixer from one tee).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct LinkKey {
    pub from: String,
    pub to: String,
    pub nth: usize,
}

impl LinkKey {
    /// The element name of the source endpoint.
    pub fn source_element(&self) -> &str {
        element_of(&self.from)
    }

    /// The element name of the sink endpoint.
    pub fn sink_element(&self) -> &str {
        element_of(&self.to)
    }
}

/// The element name of an endpoint (the part before the first dot).
pub fn element_of(endpoint: &str) -> &str {
    endpoint
        .split_once('.')
        .map_or(endpoint, |(element, _)| element)
}

/// The keys of a spec's links, in spec order.
pub fn link_keys(links: &[[String; 2]]) -> Vec<LinkKey> {
    let mut seen: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    links
        .iter()
        .map(|[from, to]| {
            let nth = seen.entry((from, to)).or_default();
            let key = LinkKey {
                from: from.clone(),
                to: to.clone(),
                nth: *nth,
            };
            *nth += 1;
            key
        })
        .collect()
}

/// A link as built: the pads it joined.
pub struct LiveLink {
    /// The source pad once linked (a media endpoint's pad is linked when it appears).
    pub src: Arc<Mutex<Option<gst::Pad>>>,
    pub sink: gst::Pad,
    /// The `pad-added` handler of a media endpoint, disconnected when the link goes.
    pub pad_added: Option<(gst::Element, glib::SignalHandlerId)>,
}

/// A graph as built in its bin: the elements by spec name, the head of each tap chain (by the tapped
/// appsink's name), and the pads of each link.
#[derive(Default)]
pub struct Live {
    pub elements: BTreeMap<String, gst::Element>,
    pub heads: BTreeMap<String, gst::Element>,
    pub links: BTreeMap<LinkKey, LiveLink>,
    /// T53: the native window of each display element, closed when the element goes.
    pub displays: BTreeMap<String, crate::display::Guard>,
}

/// Where the data of a link's source endpoint comes from: a pad now, or the first pad of a media type that
/// the element has or gets.
pub enum Source {
    Pad(gst::Pad),
    Media(gst::Element, &'static str),
}

/// The source pad of the endpoint `from` (a request endpoint requests a new pad).
pub fn source(live: &Live, from: &str) -> anyhow::Result<Source> {
    let source = Endpoint::parse(from)?;
    let element = element(&live.elements, &source.element)?;
    Ok(match source.pad {
        PadRef::Media(kind) => Source::Media(element.clone(), kind),
        ref pad => Source::Pad(src_pad(element, pad)?),
    })
}

/// The sink pad of the endpoint `to` (a request endpoint requests a new pad). A tapped appsink is reached
/// through the head of its tap chain.
pub fn sink(live: &Live, to: &str) -> anyhow::Result<gst::Pad> {
    let sink = Endpoint::parse(to)?;
    let element = match live.heads.get(&sink.element) {
        Some(head) => head,
        None => element(&live.elements, &sink.element)?,
    };
    sink_pad(element, &sink.pad)
}

/// Links a source pad to a sink pad and records it.
pub fn connect(src: &gst::Pad, sink: gst::Pad) -> anyhow::Result<LiveLink> {
    src.link(&sink).map_err(|err| {
        anyhow!(
            "{} and {} cannot be linked: {err:?}",
            src.name(),
            sink.name()
        )
    })?;
    Ok(LiveLink {
        src: Arc::new(Mutex::new(Some(src.clone()))),
        sink,
        pad_added: None,
    })
}

/// Links the first pad of media type `kind` that `element` has or gets to `sink`, and records it.
pub fn connect_media(element: &gst::Element, kind: &'static str, sink: gst::Pad) -> LiveLink {
    let (src, handler) = link_when_it_appears(element, kind, sink.clone());
    LiveLink {
        src,
        sink,
        pad_added: Some((element.clone(), handler)),
    }
}

/// One end of a link: an element and the pad on it, as written in the spec.
#[derive(Debug, Clone, PartialEq)]
pub struct Endpoint {
    pub element: String,
    pub pad: PadRef,
}

/// How the pad of an endpoint is found (PLAYOUT §2.3): `name` is an always pad (the first `src` or `sink`),
/// `name.pad` a named pad, `name.tmpl_%u` a request pad, and `name.video` / `name.audio` the first
/// sometimes pad of that media type, linked when it appears.
#[derive(Debug, Clone, PartialEq)]
pub enum PadRef {
    Always,
    Named(String),
    Request(String),
    Media(&'static str),
}

impl Endpoint {
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        let (element, pad) = match text.split_once('.') {
            Some((element, pad)) => (element, Some(pad)),
            None => (text, None),
        };
        ensure!(
            valid_element_name(element),
            "\"{text}\": \"{element}\" is not an element name"
        );
        let pad = match pad {
            None => PadRef::Always,
            Some("video") => PadRef::Media("video"),
            Some("audio") => PadRef::Media("audio"),
            Some(pad) if pad.contains('%') => PadRef::Request(pad.to_string()),
            Some(pad) => PadRef::Named(pad.to_string()),
        };
        Ok(Self {
            element: element.to_string(),
            pad,
        })
    }
}

fn element<'a>(
    elements: &'a BTreeMap<String, gst::Element>,
    name: &str,
) -> anyhow::Result<&'a gst::Element> {
    elements
        .get(name)
        .ok_or_else(|| anyhow!("no element named \"{name}\""))
}

/// Links `from` (its src pad) to `to` (its sink pad) and records the link. A media endpoint on the source
/// side waits for its pad; every other pad is found now. A tapped appsink is reached through the head of its
/// tap chain.
pub fn link(live: &Live, from: &str, to: &str) -> anyhow::Result<LiveLink> {
    let linked = (|| {
        let sink = sink(live, to)?;
        match source(live, from)? {
            Source::Media(element, kind) => Ok(connect_media(&element, kind, sink)),
            Source::Pad(src) => connect(&src, sink),
        }
    })();
    linked.map_err(|err: anyhow::Error| err.context(format!("link {from} → {to}")))
}

fn src_pad(element: &gst::Element, pad: &PadRef) -> anyhow::Result<gst::Pad> {
    let found = match pad {
        PadRef::Always => element
            .static_pad("src")
            .or_else(|| element.iterate_src_pads().into_iter().flatten().next()),
        PadRef::Named(name) => element
            .static_pad(name)
            .or_else(|| element.request_pad_simple(name)),
        PadRef::Request(template) => element.request_pad_simple(template),
        PadRef::Media(_) => None,
    };
    found.ok_or_else(|| anyhow!("{}: no src pad for {pad:?}", element.name()))
}

fn sink_pad(element: &gst::Element, pad: &PadRef) -> anyhow::Result<gst::Pad> {
    let found = match pad {
        PadRef::Always => element
            .static_pad("sink")
            .or_else(|| element.iterate_sink_pads().into_iter().flatten().next()),
        PadRef::Named(name) => element
            .static_pad(name)
            .or_else(|| element.request_pad_simple(name)),
        PadRef::Request(template) => element.request_pad_simple(template),
        // A muxer's request pads are named after their media (flvmux has `video` and `audio`), so they are
        // requested by that name.
        PadRef::Media(kind) => element
            .static_pad(kind)
            .or_else(|| element.request_pad_simple(kind)),
    };
    found.ok_or_else(|| anyhow!("{}: no sink pad for {pad:?}", element.name()))
}

/// Links the first unlinked pad of media type `kind` that `source` has or gets to `sink`. Only the first one
/// is linked: later pads of the same kind are left alone. Returns the slot that holds the linked pad and the
/// `pad-added` handler.
fn link_when_it_appears(
    source: &gst::Element,
    kind: &'static str,
    sink: gst::Pad,
) -> (Arc<Mutex<Option<gst::Pad>>>, glib::SignalHandlerId) {
    let linked: Arc<Mutex<Option<gst::Pad>>> = Arc::new(Mutex::new(None));
    let slot = linked.clone();
    let sink = sink;
    let attempt = {
        let slot = slot.clone();
        let sink = sink.clone();
        move |pad: &gst::Pad| {
            let mut linked = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if linked.is_some() || pad.is_linked() || !is_media(pad, kind) {
                return;
            }
            if pad.link(&sink).is_ok() {
                *linked = Some(pad.clone());
            } else {
                tracing::warn!(pad = %pad.name(), kind, "a {kind} pad appeared but cannot link");
            }
        }
    };
    for pad in source.iterate_src_pads().into_iter().flatten() {
        attempt(&pad);
    }
    let on_pad = attempt.clone();
    let handler = source.connect_pad_added(move |_, pad| {
        on_pad(pad);
        // `uridecodebin3` can announce an audio pad before its caps are known; without a retry the pad stays
        // unlinked and the demuxer errors with not-linked (a file with no audio has such a pad). Link it when
        // its caps name the media type; a pad already linked or of another kind is a no-op.
        if !pad.is_linked() {
            let retry = attempt.clone();
            // Not `connect_notify_local`: a caps change can arrive on a streaming thread during teardown, and
            // glib's local trampoline panics ("Value accessed from different thread") when that happens.
            pad.connect_notify(Some("caps"), move |pad, _| retry(pad));
        }
    });
    (linked, handler)
}

/// Whether `pad` carries media of `kind`: raw `kind/…` caps, or RTP (`application/x-rtp`, which rtspsrc's stream
/// pads carry) whose `media` field names the kind (GSTREAMER.md §2.1a A10).
fn is_media(pad: &gst::Pad, kind: &str) -> bool {
    let caps = pad.current_caps().unwrap_or_else(|| pad.query_caps(None));
    caps.structure(0).is_some_and(|structure| {
        structure.name().starts_with(&format!("{kind}/"))
            || (structure.name() == "application/x-rtp"
                && structure
                    .get::<&str>("media")
                    .is_ok_and(|media| media == kind))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{Duration, Instant};

    fn spec(value: Json) -> GraphSpec {
        gst::init().unwrap();
        serde_json::from_value(value).unwrap()
    }

    fn build(spec: &GraphSpec) -> anyhow::Result<gst::Pipeline> {
        let (streams, _) = tokio::sync::mpsc::channel(1);
        super::build(spec, &streams)
    }

    /// Waits (up to 5 s) for `element` to reach `state`, failing if it does not.
    fn wait_for(element: &gst::Element, state: gst::State) {
        let (result, current, _pending) = element.state(gst::ClockTime::from_seconds(5));
        assert!(
            result.is_ok() && current == state,
            "{current:?} after {result:?}, wanted {state:?}"
        );
    }

    /// Runs `pipeline` until it posts end of stream, failing on an error or after `timeout`.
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

    /// A short WAV file with 10 audio buffers, written by a throwaway pipeline.
    fn write_wav(dir: &std::path::Path) -> std::path::PathBuf {
        gst::init().unwrap();
        let path = dir.join("tone.wav");
        let pipeline = gst::parse::launch(&format!(
            "audiotestsrc num-buffers=10 ! audioconvert ! wavenc ! filesink location={}",
            path.display()
        ))
        .unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        run_to_eos(&pipeline, Duration::from_secs(10)).unwrap();
        pipeline.set_state(gst::State::Null).unwrap();
        path
    }

    #[test]
    fn a_source_reaches_playing_on_the_shared_clock() {
        let graph = spec(json!({
            "elements": {
                "src": { "factory": "videotestsrc", "props": { "is-live": true, "pattern": "smpte" } },
                "conv": { "factory": "videoconvert" },
                "out": { "factory": "fakesink", "props": { "sync": true } }
            },
            "links": [["src", "conv"], ["conv", "out"]]
        }));
        let pipeline = build(&graph).unwrap();
        wait_for(pipeline.upcast_ref(), gst::State::Playing);
        assert_eq!(
            pipeline.base_time(),
            Some(base_time()),
            "every pipeline shares the engine's base time"
        );
        assert!(pipeline.start_time().is_none(), "the start time is NONE");
        pipeline.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn the_requested_state_is_paused_or_null_when_asked() {
        let paused = build(&spec(json!({
            "state": "paused",
            "elements": { "src": { "factory": "audiotestsrc", "props": { "is-live": true } }, "out": { "factory": "fakesink" } },
            "links": [["src", "out"]]
        })))
        .unwrap();
        wait_for(paused.upcast_ref(), gst::State::Paused);
        paused.set_state(gst::State::Null).unwrap();

        let idle = build(&spec(json!({
            "state": null,
            "elements": { "src": { "factory": "audiotestsrc" }, "out": { "factory": "fakesink" } },
            "links": [["src", "out"]]
        })))
        .unwrap();
        assert_eq!(idle.current_state(), gst::State::Null);
    }

    #[test]
    fn a_request_pad_is_linked_by_its_template() {
        let graph = spec(json!({
            "elements": {
                "a": { "factory": "videotestsrc", "props": { "is-live": true } },
                "b": { "factory": "videotestsrc", "props": { "is-live": true, "pattern": "ball" } },
                "qa": { "factory": "queue" },
                "qb": { "factory": "queue" },
                "mix": { "factory": "compositor" },
                "out": { "factory": "fakesink" }
            },
            "links": [["a", "qa"], ["b", "qb"], ["qa", "mix.sink_%u"], ["qb", "mix.sink_%u"], ["mix", "out"]]
        }));
        let pipeline = build(&graph).unwrap();
        let mix = pipeline.by_name("mix").unwrap();
        let linked = mix.sink_pads().iter().filter(|pad| pad.is_linked()).count();
        assert_eq!(linked, 2, "two request pads of the compositor are linked");
        pipeline.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_sometimes_pad_is_linked_when_it_appears() {
        let dir = tempdir();
        let wav = write_wav(&dir);
        let graph = spec(json!({
            "state": "playing",
            "elements": {
                "src": { "factory": "filesrc", "props": { "location": wav.display().to_string() } },
                "dec": { "factory": "decodebin" },
                "conv": { "factory": "audioconvert" },
                "out": { "factory": "fakesink", "props": { "sync": false } }
            },
            "links": [["src", "dec"], ["dec.audio", "conv"], ["conv", "out"]]
        }));
        let pipeline = build(&graph).unwrap();
        run_to_eos(pipeline.upcast_ref(), Duration::from_secs(10))
            .expect("the decoded audio reaches the sink and ends");
        pipeline.set_state(gst::State::Null).unwrap();
    }

    /// A short MP4 with both a video and an audio track, written by a throwaway pipeline. None when an encoder
    /// this machine lacks is needed: the regression test then skips rather than fails.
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
    fn an_audio_video_uridecodebin3_graph_tears_down_without_a_thread_panic() {
        let dir = tempdir();
        let Some(file) = write_av_mp4(&dir) else {
            eprintln!("SKIPPED: no x264enc/avenc_aac/mp4mux for the A/V fixture");
            return;
        };
        let graph = spec(json!({
            "state": "playing",
            "elements": {
                "dec": { "factory": "uridecodebin3", "props": { "uri": format!("file://{}", file.display()) } },
                "vc": { "factory": "videoconvert" },
                "ac": { "factory": "audioconvert" },
                "vout": { "factory": "fakesink", "props": { "sync": false } },
                "aout": { "factory": "fakesink", "props": { "sync": false } }
            },
            "links": [["dec.video", "vc"], ["vc", "vout"], ["dec.audio", "ac"], ["ac", "aout"]]
        }));
        let pipeline = build(&graph).unwrap();
        wait_for(pipeline.upcast_ref(), gst::State::Playing);
        // The caps notify that used to panic fires on the streaming thread during teardown. Run to EOS first so
        // both branches have negotiated, then NULL: the old `connect_notify_local` aborted the process here.
        run_to_eos(pipeline.upcast_ref(), Duration::from_secs(10)).expect("the A/V clip ends");
        pipeline.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_bad_element_names_itself_and_nothing_is_left_running() {
        let err = build(&spec(json!({
            "elements": { "src": { "factory": "videotestsrc", "props": { "pattern": "no-such" } }, "out": { "factory": "fakesink" } },
            "links": [["src", "out"]]
        })))
        .unwrap_err();
        assert!(err.to_string().contains("src.pattern"), "{err:#}");

        let err = build(&spec(json!({
            "elements": { "src": { "factory": "no-such-factory-element" } }
        })))
        .unwrap_err();
        assert!(
            err.to_string()
                .contains("src: no element factory \"no-such-factory-element\""),
            "{err:#}"
        );
        assert_eq!(
            err.downcast_ref::<MissingFactory>()
                .map(|m| m.factory.as_str()),
            Some("no-such-factory-element"),
            "a missing factory is a typed error"
        );

        let err = build(&spec(json!({
            "elements": { "src": { "factory": "videotestsrc" }, "out": { "factory": "fakesink" } },
            "links": [["src", "out.video"]]
        })))
        .unwrap_err();
        assert!(format!("{err:#}").contains("no sink pad"), "{err:#}");
    }

    #[test]
    fn a_muxer_pad_named_after_its_media_is_requested_by_that_name() {
        // flvmux's request pads are called `video` and `audio`: `mux.video` is requested on the sink side.
        let graph = spec(json!({
            "elements": {
                "v": { "factory": "videotestsrc", "props": { "num-buffers": 10 } },
                "enc": { "factory": "x264enc" },
                "parse": { "factory": "h264parse" },
                "mux": { "factory": "flvmux", "props": { "streamable": true } },
                "out": { "factory": "fakesink" }
            },
            "links": [["v", "enc"], ["enc", "parse"], ["parse", "mux.video"], ["mux", "out"]]
        }));
        let pipeline = build(&graph).unwrap();
        let mux = pipeline.by_name("mux").unwrap();
        assert!(
            mux.sink_pads()
                .iter()
                .any(|pad| pad.name() == "video" && pad.is_linked()),
            "the video request pad of the muxer is requested and linked"
        );
        pipeline.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn an_rtp_pad_is_media_of_the_kind_in_its_media_field() {
        // rtspsrc's stream pads carry RTP caps: the kind is their `media` field (GSTREAMER.md §2.1a A10).
        gst::init().unwrap();
        let pad = |caps: gst::Caps| {
            let template = gst::PadTemplate::new(
                "src",
                gst::PadDirection::Src,
                gst::PadPresence::Always,
                &caps,
            )
            .unwrap();
            gst::Pad::from_template(&template)
        };
        let rtp_video = pad(gst::Caps::builder("application/x-rtp")
            .field("media", "video")
            .build());
        assert!(is_media(&rtp_video, "video"));
        assert!(!is_media(&rtp_video, "audio"));
        let rtp_audio = pad(gst::Caps::builder("application/x-rtp")
            .field("media", "audio")
            .build());
        assert!(is_media(&rtp_audio, "audio"));
        assert!(!is_media(&rtp_audio, "video"));
        assert!(is_media(
            &pad(gst::Caps::builder("video/x-raw").build()),
            "video"
        ));
    }

    #[test]
    fn endpoints_parse_into_their_pad_kinds() {
        assert_eq!(Endpoint::parse("src").unwrap().pad, PadRef::Always);
        assert_eq!(
            Endpoint::parse("dec.video").unwrap().pad,
            PadRef::Media("video")
        );
        assert_eq!(
            Endpoint::parse("dec.audio").unwrap().pad,
            PadRef::Media("audio")
        );
        assert_eq!(
            Endpoint::parse("mix.sink_%u").unwrap().pad,
            PadRef::Request("sink_%u".into())
        );
        assert_eq!(
            Endpoint::parse("tee.src_0").unwrap().pad,
            PadRef::Named("src_0".into())
        );
        assert!(Endpoint::parse("Bad.name").is_err());
        assert!(valid_element_name("a_1"));
        assert!(!valid_element_name("1a") && !valid_element_name("a-b") && !valid_element_name(""));
    }

    fn tempdir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gst-host-graph-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
