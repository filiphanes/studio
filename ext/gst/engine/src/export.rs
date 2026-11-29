//! `gst-launch` export (STROM.md ST16): the read-only `gst.graph.launch` request renders a `GraphSpec`
//! as a `gst-launch-1.0` pipeline description.
//!
//! The export is a debug view, not a second state model: it writes nothing to KV, builds no pipeline,
//! imports nothing and executes nothing. `graph.rs` stays the only path from a spec to a running
//! pipeline; this module only turns the same spec into text for a developer to paste into a shell.
//!
//! Rendering rules:
//! - elements in name order (`GraphSpec.elements` is a `BTreeMap`, so its insertion order is not kept),
//!   links in spec order;
//! - every element becomes a `factory name=<name> prop=value …` chain, with only the props that differ
//!   from their `GParamSpec` default (construct-only props included);
//! - every link becomes a `from ! to` chain of pad references: `name.` (the default pad), `name.pad`
//!   or `name.tmpl_%u` (a request pad); a `.video` / `.audio` endpoint keeps `name.video` /
//!   `name.audio` when the factory declares a pad template of that name (`flvmux`) and becomes `name.`
//!   otherwise, because gst-launch has no media-kind reference for a sometimes pad and links the first
//!   pad that fits instead;
//! - strings are quoted and escaped, caps and structures use their GStreamer string form (quoted),
//!   enums their nick and flags `a+b`;
//! - `state`, `mount`, taps, meters, loudness, displays, prop groups and the transport are runtime layers of
//!   the engine, not elements, and are not rendered: gst-launch starts a pipeline in PLAYING, and a mounted
//!   graph is served by the engine's RTSP server, so its element chain is exported without the mount.

use anyhow::{Context, anyhow, bail, ensure};
use async_nats::service::ServiceExt;
use futures_util::StreamExt;
use gst::glib;
use gst::prelude::*;
use gstreamer as gst;
use serde::Deserialize;
use serde_json::Value as Json;

use crate::graph::{self, Endpoint, GraphSpec, PadRef};
use crate::props;

/// The read-only request: `{ graph }` names a `gst.graph.<graph>` key or is a GraphSpec itself.
pub const LAUNCH_SUBJECT: &str = "gst.graph.launch";

/// The engine's service name (the extension id, as in `webrtc.rs` and `stinger/analysis.rs`).
const SERVICE_NAME: &str = "gst";

/// Renders `spec` as one `gst-launch-1.0` pipeline description.
///
/// The string is deterministic for one spec: elements come in name order, links in spec order, and
/// properties in property-name order. Nothing is built or run; GStreamer is asked only for factories,
/// their `GParamSpec`s and the defaults. A spec the engine could not build (an unknown factory, a
/// missing or read-only property, an unknown element or a bad state) is an error here too.
pub fn render(spec: &GraphSpec) -> anyhow::Result<String> {
    // The engine rejects a state it does not know; the export of such a graph is not useful either.
    graph::target_state(spec.state.as_deref()).context("the graph's state")?;
    ensure!(!spec.elements.is_empty(), "the graph has no elements");

    let mut chains = Vec::with_capacity(spec.elements.len() + spec.links.len());
    for (name, element) in &spec.elements {
        chains.push(element_chain(name, element)?);
    }
    for [from, to] in &spec.links {
        let from = Endpoint::parse(from).with_context(|| format!("link endpoint \"{from}\""))?;
        let to = Endpoint::parse(to).with_context(|| format!("link endpoint \"{to}\""))?;
        ensure!(
            spec.elements.contains_key(&from.element),
            "link {} → {}: no element named \"{}\"",
            from.element,
            to.element,
            from.element
        );
        ensure!(
            spec.elements.contains_key(&to.element),
            "link {} → {}: no element named \"{}\"",
            from.element,
            to.element,
            to.element
        );
        chains.push(format!(
            "{} ! {}",
            reference(spec, &from)?,
            reference(spec, &to)?
        ));
    }
    Ok(chains.join(" "))
}

/// One element as a lone chain: `factory name=<name> prop=value …`.
fn element_chain(name: &str, element: &graph::ElementSpec) -> anyhow::Result<String> {
    ensure!(
        graph::valid_element_name(name),
        "element name \"{name}\" is not [a-z][a-z0-9_]*"
    );
    let factory = gst::ElementFactory::find(&element.factory)
        .and_then(|factory| factory.load().ok())
        .ok_or_else(|| anyhow!("{name}: no element factory \"{}\"", element.factory))?;
    let class = glib::object::ObjectClass::from_type(factory.element_type())
        .ok_or_else(|| anyhow!("{name}: \"{}\" is not an object type", element.factory))?;

    let mut chain = format!("{} name={name}", element.factory);
    for (prop, json) in &element.props {
        // The spec's key is the element's name; `name` and the read-only `parent` are not props here.
        if prop == "name" || prop == "parent" {
            continue;
        }
        let spec = class
            .find_property(prop)
            .ok_or_else(|| anyhow!("{name}: no property \"{prop}\""))?;
        let flags = spec.flags();
        ensure!(
            flags.contains(glib::ParamFlags::WRITABLE)
                || flags.contains(glib::ParamFlags::CONSTRUCT_ONLY),
            "{name}.{prop}: the property is read-only"
        );
        let value = props::to_value(&spec, json).map_err(|err| anyhow!("{name}.{prop}: {err}"))?;
        // Only what the factory would not already do. The GParamSpec default is the reference (the
        // engine's builder also starts from a factory-fresh element).
        if gst::prelude::GstValueExt::eq(&value, spec.default_value()) {
            continue;
        }
        let literal = literal(&spec, &value).with_context(|| format!("{name}.{prop}"))?;
        chain.push_str(&format!(" {prop}={literal}"));
    }
    Ok(chain)
}

/// A link endpoint as gst-launch writes it. The parser resolves references after the whole description
/// is read, so every element may be declared anywhere in the string.
fn reference(spec: &GraphSpec, endpoint: &Endpoint) -> anyhow::Result<String> {
    Ok(match &endpoint.pad {
        PadRef::Always => format!("{}.", endpoint.element),
        PadRef::Named(pad) | PadRef::Request(pad) => format!("{}.{pad}", endpoint.element),
        PadRef::Media(kind) => {
            // A media endpoint names the first sometimes pad of that kind. gst-launch has no media-kind
            // reference, but when the factory declares a pad template with that very name (flvmux's
            // `video` / `audio` request pads) the ordinary `name.pad` reference is exact; otherwise
            // (`decodebin`'s `src_%u` sometimes pads) `name.` links the first pad that fits.
            let element = spec
                .elements
                .get(&endpoint.element)
                .ok_or_else(|| anyhow!("no element named \"{}\"", endpoint.element))?;
            let factory = gst::ElementFactory::find(&element.factory)
                .and_then(|factory| factory.load().ok())
                .ok_or_else(|| {
                    anyhow!(
                        "{}: no element factory \"{}\"",
                        endpoint.element,
                        element.factory
                    )
                })?;
            let named = factory
                .static_pad_templates()
                .iter()
                .any(|template| template.name_template() == *kind);
            if named {
                format!("{}.{kind}", endpoint.element)
            } else {
                format!("{}.", endpoint.element)
            }
        }
    })
}

/// A property value as gst-launch's property parser reads it.
fn literal(spec: &glib::ParamSpec, value: &glib::Value) -> anyhow::Result<String> {
    let ty = spec.value_type();
    Ok(match ty {
        glib::Type::BOOL => bool_literal(value.get::<bool>()?),
        glib::Type::I8 => value.get::<i8>()?.to_string(),
        glib::Type::U8 => value.get::<u8>()?.to_string(),
        glib::Type::I32 => value.get::<i32>()?.to_string(),
        glib::Type::U32 => value.get::<u32>()?.to_string(),
        glib::Type::I64 => value.get::<i64>()?.to_string(),
        glib::Type::U64 => value.get::<u64>()?.to_string(),
        glib::Type::F32 => value.get::<f32>()?.to_string(),
        glib::Type::F64 => value.get::<f64>()?.to_string(),
        glib::Type::STRING => quote(value.get::<String>()?.as_str()),
        _ if ty == gst::Caps::static_type() => {
            let caps = value.get::<gst::Caps>()?;
            quote(caps.to_string().as_str())
        }
        _ if ty == gst::Structure::static_type() => {
            let structure = value.get::<gst::Structure>()?;
            quote(structure.to_string().as_str())
        }
        _ if ty == gst::Fraction::static_type() => value.get::<gst::Fraction>()?.to_string(),
        _ if ty.is_a(glib::Type::ENUM) => enum_nick(ty, value)?,
        _ if ty.is_a(glib::Type::FLAGS) => flags_literal(ty, value)?,
        _ => {
            // Arrays, ranges and other GstValue types: GStreamer's own serialization is the syntax its
            // parser reads back. It may already be quoted (strings are handled above), so this is only
            // for types whose form is a token gst-parse accepts.
            let serialized = gst::prelude::GstValueExt::serialize(value)
                .map_err(|_| anyhow!("no gst-launch form for a {ty} value"))?;
            quote(serialized.as_str())
        }
    })
}

fn bool_literal(value: bool) -> String {
    if value { "true" } else { "false" }.to_string()
}

/// An enum by its nick (`smpte`, `ball`), the form the engine's own converter accepts.
fn enum_nick(ty: glib::Type, value: &glib::Value) -> anyhow::Result<String> {
    let class = glib::EnumClass::with_type(ty).ok_or_else(|| anyhow!("{ty} is not an enum"))?;
    let number = int_as(value)?;
    let entry = class
        .value(number)
        .ok_or_else(|| anyhow!("no enum value {number}"))?;
    Ok(entry.nick().to_string())
}

/// Flags as `a+b` (the empty string when none are set), the form `props.rs` reads.
fn flags_literal(ty: glib::Type, value: &glib::Value) -> anyhow::Result<String> {
    let class =
        glib::FlagsClass::with_type(ty).ok_or_else(|| anyhow!("{ty} is not a flags type"))?;
    let bits = uint_as(value)?;
    let mut names = Vec::new();
    let mut covered = 0u32;
    for flag in class.values() {
        let bit = flag.value();
        // A combined value in the class (readwrite) is skipped once its bits are already named.
        if bit != 0 && bits & bit == bit && bit & !covered != 0 {
            names.push(flag.nick());
            covered |= bit;
        }
    }
    ensure!(
        covered == bits,
        "cannot express the flags 0x{bits:x} as nicks"
    );
    if names.is_empty() {
        // `flags=""` is no flags; a bare `flags=` would be an empty value, not the empty string.
        Ok(quote(""))
    } else {
        Ok(names.join("+"))
    }
}

fn int_as(value: &glib::Value) -> anyhow::Result<i32> {
    Ok(value.transform_with_type(glib::Type::I32)?.get::<i32>()?)
}

fn uint_as(value: &glib::Value) -> anyhow::Result<u32> {
    Ok(value.transform_with_type(glib::Type::U32)?.get::<u32>()?)
}

/// A quoted, escaped string for gst-launch's lexer. Double quotes and backslashes are escaped, and a
/// literal newline/tab becomes its backslash form so the description stays one shell line.
fn quote(text: &str) -> String {
    let mut quoted = String::with_capacity(text.len() + 2);
    quoted.push('"');
    for ch in text.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            ch => quoted.push(ch),
        }
    }
    quoted.push('"');
    quoted
}

/// One read-only request: parse it, resolve a graph name through the KV store, and render.
pub async fn handle_request(
    store: &async_nats::jetstream::kv::Store,
    payload: &[u8],
) -> Result<String, ServiceFailure> {
    let graph = parse_launch_request(payload)?;
    let (spec, source) = match graph {
        Json::String(name) => {
            if !valid_graph_name(&name) {
                return Err(ServiceFailure::new(
                    400,
                    format!("graph \"{name}\" is not a graph id ([-_=a-zA-Z0-9]+)"),
                ));
            }
            let key = format!("gst.graph.{name}");
            let bytes = store
                .get(&key)
                .await
                .map_err(|err| ServiceFailure::new(500, format!("cannot read {key}: {err}")))?
                .ok_or_else(|| ServiceFailure::new(404, format!("no graph {key}")))?;
            let spec = serde_json::from_slice::<GraphSpec>(bytes.as_ref()).map_err(|err| {
                ServiceFailure::new(400, format!("{key} is not a GraphSpec: {err}"))
            })?;
            (spec, Some(key))
        }
        graph @ Json::Object(_) => (spec_from_object(graph)?, None),
        _ => {
            return Err(ServiceFailure::new(
                400,
                "graph must be a gst.graph.<graph> name or a GraphSpec object",
            ));
        }
    };

    let rendered = tokio::task::spawn_blocking(move || render(&spec))
        .await
        .map_err(|err| ServiceFailure::new(500, format!("the render task failed: {err}")))?;
    rendered.map_err(|err| {
        let source = source.as_deref().unwrap_or("the GraphSpec");
        ServiceFailure::new(400, format!("cannot render {source}: {err:#}"))
    })
}

/// The `{ graph }` request's payload, with the field present.
fn parse_launch_request(payload: &[u8]) -> Result<Json, ServiceFailure> {
    let request: LaunchRequest = serde_json::from_slice(payload)
        .map_err(|err| ServiceFailure::new(400, format!("invalid request: {err}")))?;
    Ok(request.graph)
}

/// A GraphSpec sent in the request itself (no KV read).
fn spec_from_object(graph: Json) -> Result<GraphSpec, ServiceFailure> {
    serde_json::from_value::<GraphSpec>(graph)
        .map_err(|err| ServiceFailure::new(400, format!("invalid GraphSpec: {err}")))
}

/// A graph id is one key token, `[-_=a-zA-Z0-9]+` (PLAYOUT §2.3).
fn valid_graph_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '='))
}

#[derive(Debug, Deserialize)]
struct LaunchRequest {
    graph: Json,
}

/// A service rejection: the HTTP-like code and the message that go in the standard service error headers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceFailure {
    pub code: u16,
    pub message: String,
}

impl ServiceFailure {
    fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ServiceFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ServiceFailure {}

/// A registered `gst.graph.launch` service. Keep it alive while the endpoint is served: dropping it
/// closes the endpoint's subscription.
pub struct LaunchService {
    _service: async_nats::service::Service,
    endpoint: async_nats::service::endpoint::Endpoint,
    store: async_nats::jetstream::kv::Store,
}

/// Registers `gst.graph.launch` and waits until the server has its subscription, so a request sent
/// after `ext.gst.ready` finds the endpoint.
pub async fn start(
    client: async_nats::Client,
    store: async_nats::jetstream::kv::Store,
) -> anyhow::Result<LaunchService> {
    // A per-process queue group: in a leafnode subject space every hub's engine receives the request, and
    // the local graph of the hub's playout is answered by its own engine (the WebRTC/stinger services do
    // the same; async-nats rejects an empty group).
    let queue_group = format!("gst-launch-{}", std::process::id());
    let service = client
        .service_builder()
        .description("Read-only gst-launch export of a GraphSpec (STROM.md ST16)")
        .queue_group(queue_group)
        .start(SERVICE_NAME, env!("CARGO_PKG_VERSION"))
        .await
        .map_err(|err| anyhow!("cannot start the {SERVICE_NAME} service: {err}"))?;
    let endpoint = service
        .endpoint(LAUNCH_SUBJECT)
        .await
        .map_err(|err| anyhow!("cannot add the {LAUNCH_SUBJECT} endpoint: {err}"))?;
    client
        .flush()
        .await
        .map_err(|err| anyhow!("cannot flush the {LAUNCH_SUBJECT} subscription: {err}"))?;
    tracing::info!(subject = LAUNCH_SUBJECT, "gst-launch export service ready");
    Ok(LaunchService {
        _service: service,
        endpoint,
        store,
    })
}

impl LaunchService {
    /// Serves the endpoint for the life of the engine: one task per request, so rendering never holds
    /// the next request.
    pub async fn run(mut self) -> anyhow::Result<()> {
        while let Some(request) = self.endpoint.next().await {
            let store = self.store.clone();
            tokio::spawn(async move {
                let response = match handle_request(&store, &request.message.payload).await {
                    Ok(launch) => {
                        let reply = serde_json::json!({ "launch": launch });
                        Ok(serde_json::to_vec(&reply)
                            .expect("a launch reply always serializes")
                            .into())
                    }
                    Err(failure) => Err(async_nats::service::error::Error {
                        status: failure.message,
                        code: usize::from(failure.code),
                    }),
                };
                if let Err(err) = request.respond(response).await {
                    tracing::warn!(%err, "cannot reply to a gst-launch export request");
                }
            });
        }
        bail!("the {LAUNCH_SUBJECT} endpoint closed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(value: Json) -> GraphSpec {
        gst::init().unwrap();
        serde_json::from_value(value).unwrap()
    }

    fn simple() -> GraphSpec {
        spec(json!({
            "elements": {
                "src": { "factory": "videotestsrc", "props": { "is-live": true, "num-buffers": 1 } },
                "conv": { "factory": "videoconvert" },
                "out": { "factory": "fakesink", "props": { "sync": false } }
            },
            "links": [["src", "conv"], ["conv", "out"]]
        }))
    }

    #[test]
    fn a_simple_graph_exports_its_factories_and_non_default_props() {
        let launch = render(&simple()).unwrap();
        assert_eq!(
            launch,
            "videoconvert name=conv fakesink name=out sync=false videotestsrc name=src is-live=true num-buffers=1 src. ! conv. conv. ! out."
        );
        assert!(
            !launch.contains("pattern="),
            "the default pattern is omitted"
        );
        assert!(
            !launch.contains("name=out sync=true"),
            "the fakesink default is omitted"
        );
    }

    #[test]
    fn the_output_is_deterministic() {
        let graph = simple();
        let first = render(&graph).unwrap();
        for _ in 0..5 {
            assert_eq!(render(&graph).unwrap(), first);
        }
        // Elements are emitted in name order, not in the JSON's insertion order.
        let reordered: GraphSpec = serde_json::from_str(
            r#"{
                "links": [["src", "conv"], ["conv", "out"]],
                "elements": {
                    "out": { "factory": "fakesink", "props": { "sync": false } },
                    "conv": { "factory": "videoconvert" },
                    "src": { "factory": "videotestsrc", "props": { "is-live": true, "num-buffers": 1 } }
                }
            }"#,
        )
        .unwrap();
        assert_eq!(render(&reordered).unwrap(), first);
    }

    #[test]
    fn a_prop_set_to_its_default_is_omitted() {
        let graph = spec(json!({
            "elements": {
                "src": { "factory": "videotestsrc", "props": { "is-live": false, "pattern": "smpte" } },
                "out": { "factory": "fakesink", "props": { "sync": true } }
            },
            "links": [["src", "out"]]
        }));
        let launch = render(&graph).unwrap();
        assert!(!launch.contains("is-live="), "{launch}");
        assert!(!launch.contains("pattern="), "{launch}");
        assert!(!launch.contains("sync="), "{launch}");
    }

    #[test]
    fn a_request_pad_and_a_named_pad_keep_their_references() {
        let request = spec(json!({
            "elements": {
                "q": { "factory": "queue" },
                "mix": { "factory": "compositor" },
                "out": { "factory": "fakesink" }
            },
            "links": [["q", "mix.sink_%u"], ["mix", "out"]]
        }));
        let launch = render(&request).unwrap();
        assert!(launch.contains("q. ! mix.sink_%u"), "{launch}");
        assert!(launch.contains("mix. ! out."), "{launch}");

        let named = spec(json!({
            "elements": {
                "parse": { "factory": "h264parse" },
                "mux": { "factory": "flvmux" },
                "out": { "factory": "fakesink" }
            },
            "links": [["parse", "mux.video"], ["mux", "out"]]
        }));
        let launch = render(&named).unwrap();
        assert!(launch.contains("parse. ! mux.video"), "{launch}");
        assert!(launch.contains("mux. ! out."), "{launch}");
    }

    #[test]
    fn a_media_endpoint_becomes_the_first_pad_reference() {
        // gst-launch cannot name a sometimes pad by media type; `.video`/`.audio` become `name.`, which
        // links the first pad that fits the downstream element (documented in the README).
        let graph = spec(json!({
            "elements": {
                "src": { "factory": "filesrc", "props": { "location": "/tmp/clip.mp4" } },
                "dec": { "factory": "decodebin" },
                "conv": { "factory": "videoconvert" },
                "out": { "factory": "fakesink" }
            },
            "links": [["src", "dec"], ["dec.video", "conv"], ["conv", "out"]]
        }));
        let launch = render(&graph).unwrap();
        assert!(launch.contains("dec. ! conv."), "{launch}");
        assert!(!launch.contains("dec.video"), "{launch}");
    }

    #[test]
    fn strings_are_quoted_and_escaped_and_caps_use_their_string_form() {
        let graph = spec(json!({
            "elements": {
                "src": { "factory": "videotestsrc", "props": { "num-buffers": 1 } },
                "cf": { "factory": "capsfilter", "props": { "caps": "video/x-raw,width=320,height=240" } },
                "txt": { "factory": "textoverlay", "props": { "text": "He said \"hi\" \\ bye" } },
                "out": { "factory": "fakesink" }
            },
            "links": [["src", "cf"], ["cf", "txt"], ["txt", "out"]]
        }));
        let launch = render(&graph).unwrap();
        assert!(
            launch.contains(r#"text="He said \"hi\" \\ bye""#),
            "{launch}"
        );
        assert!(launch.contains("caps=\"video/x-raw"), "{launch}");
        assert!(launch.contains("width=(int)320"), "{launch}");
    }

    #[test]
    fn enums_use_their_nick_and_flags_use_plus() {
        let graph = spec(json!({
            "elements": {
                "src": { "factory": "videotestsrc", "props": { "pattern": "ball", "num-buffers": 1 } },
                "out": { "factory": "fakesink" }
            },
            "links": [["src", "out"]]
        }));
        let launch = render(&graph).unwrap();
        assert!(launch.contains("pattern=ball"), "{launch}");

        // playbin's flags are the one common flags property; skip where the plugin is not installed.
        gst::init().unwrap();
        if gst::ElementFactory::find("playbin").is_none() {
            eprintln!("skipped: playbin is not installed");
            return;
        }
        let flags = spec(json!({
            "elements": { "play": { "factory": "playbin", "props": { "flags": "video+audio" } } }
        }));
        let launch = render(&flags).unwrap();
        assert!(launch.contains("flags=video+audio"), "{launch}");
    }

    #[test]
    fn a_broken_spec_is_an_error_that_names_what_is_wrong() {
        let err = render(&spec(json!({
            "elements": { "src": { "factory": "no-such-factory-element" } }
        })))
        .unwrap_err();
        assert!(err.to_string().contains("no element factory"), "{err:#}");

        let err = render(&spec(json!({
            "elements": { "src": { "factory": "videotestsrc", "props": { "no-such-prop": 1 } } }
        })))
        .unwrap_err();
        assert!(
            err.to_string().contains("no property \"no-such-prop\""),
            "{err:#}"
        );

        let err = render(&spec(json!({
            "elements": { "src": { "factory": "videotestsrc" }, "out": { "factory": "fakesink" } },
            "links": [["src", "out"], ["src", "missing"]]
        })))
        .unwrap_err();
        assert!(
            err.to_string().contains("no element named \"missing\""),
            "{err:#}"
        );

        let err = render(&spec(json!({
            "elements": { "Bad": { "factory": "videotestsrc" } }
        })))
        .unwrap_err();
        assert!(err.to_string().contains("not [a-z]"), "{err:#}");

        let err = render(&spec(json!({ "elements": {} }))).unwrap_err();
        assert!(err.to_string().contains("no elements"), "{err:#}");

        let err = render(&spec(json!({
            "state": "sideways",
            "elements": { "src": { "factory": "videotestsrc" } }
        })))
        .unwrap_err();
        assert!(format!("{err:#}").contains("state"), "{err:#}");
    }

    #[test]
    fn graph_ids_are_one_key_token() {
        assert!(valid_graph_name("playout=main=pgm"));
        assert!(valid_graph_name("bars"));
        assert!(valid_graph_name("a-b_c9"));
        assert!(!valid_graph_name(""));
        assert!(!valid_graph_name("a.b"));
        assert!(!valid_graph_name("a>b"));
        assert!(!valid_graph_name("a b"));
    }

    /// The exported string, split into the words a shell would pass, runs to completion.
    ///
    /// gst-launch escapes each argv itself (`gst_parse_launchv`), so it must get words, not one quoted
    /// argument. The test skips when `gst-launch-1.0` is not installed.
    #[test]
    fn a_rendered_simple_graph_runs_under_gst_launch() {
        let launch = render(&simple()).unwrap();
        // gst-launch escapes each argv itself (`gst_parse_launchv`), so it must get words, not one
        // quoted argument. The values of `simple()` contain no spaces, so splitting on whitespace is
        // exactly what a shell would pass.
        let words: Vec<&str> = launch.split_whitespace().collect();
        let output = match std::process::Command::new("gst-launch-1.0")
            .args(["-v"])
            .args(&words)
            .output()
        {
            Ok(output) => output,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                eprintln!("skipped: gst-launch-1.0 is not installed");
                return;
            }
            Err(err) => panic!("cannot run gst-launch-1.0: {err}"),
        };
        assert!(
            output.status.success(),
            "gst-launch-1.0 failed for {launch}\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn an_object_request_renders_without_touching_the_store() {
        gst::init().unwrap();
        let graph = parse_launch_request(
            serde_json::to_vec(&json!({
                "graph": {
                    "elements": {
                        "src": { "factory": "videotestsrc", "props": { "num-buffers": 1 } },
                        "out": { "factory": "fakesink" }
                    },
                    "links": [["src", "out"]]
                }
            }))
            .unwrap()
            .as_slice(),
        )
        .unwrap();
        let launch = render(&spec_from_object(graph).unwrap()).unwrap();
        assert!(launch.contains("videotestsrc"), "{launch}");
        assert!(launch.contains("src. ! out."), "{launch}");
    }

    #[test]
    fn an_invalid_request_is_a_400() {
        for payload in [b"not json".as_slice(), br#"{"other":1}"#, br#"{"graph":7}"#] {
            let failure = parse_launch_request(payload)
                .and_then(|graph| match graph {
                    Json::Object(_) => Ok(()),
                    Json::String(name) if valid_graph_name(&name) => Ok(()),
                    _ => Err(ServiceFailure::new(400, "not a name or an object")),
                })
                .expect_err("the request is not valid");
            assert_eq!(failure.code, 400, "{failure}");
        }

        let failure = spec_from_object(json!({ "elements": "not a map" })).unwrap_err();
        assert_eq!(failure.code, 400, "{failure}");
    }
}
