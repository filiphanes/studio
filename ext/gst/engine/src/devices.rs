//! The device list, `gst.devices` (PLAYOUT §2.3): a GstDeviceMonitor over video and audio sources,
//! written at start and after every hotplug. The monitor runs on its own thread because its bus
//! blocks; each new list goes to the async side, which writes it.

use std::collections::HashSet;

use async_nats::jetstream::kv::Store;
use gst::prelude::*;
use gstreamer as gst;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;

use crate::kv;

pub const DEVICES_KEY: &str = "gst.devices";

const CLASSES: [&str; 2] = ["Video/Source", "Audio/Source"];

/// Metadata properties of a device (`GstDevice:properties`, not element properties) that identify it
/// across restarts, in order of preference. The id is made from the first one the device has, or else
/// from its name.
const ID_PROPERTIES: [&str; 4] = [
    "object.path",
    "device.serial",
    "device.path",
    "device.uniqueid",
];

/// Starts the monitor on its own thread. It sends the device list (a JSON array) once at start and
/// again after each hotplug event.
pub fn spawn(out: mpsc::UnboundedSender<Value>) {
    let spawned = std::thread::Builder::new()
        .name("gst-devices".into())
        .spawn(move || {
            let monitor = gst::DeviceMonitor::new();
            for class in CLASSES {
                monitor.add_filter(Some(class), None);
            }
            if let Err(err) = monitor.start() {
                tracing::warn!(%err, "the device monitor did not start; gst.devices stays empty");
                return;
            }
            let mut warned = HashSet::new();
            if out.send(snapshot(&monitor, &mut warned)).is_err() {
                return;
            }
            let bus = monitor.bus();
            let device_messages = [
                gst::MessageType::DeviceAdded,
                gst::MessageType::DeviceRemoved,
            ];
            // `None` waits without a timeout. The pop returns for a device message, and returns
            // nothing only when the bus is flushed, which ends the loop.
            while bus
                .timed_pop_filtered(None::<gst::ClockTime>, &device_messages)
                .is_some()
            {
                if out.send(snapshot(&monitor, &mut warned)).is_err() {
                    break;
                }
            }
        });
    if let Err(err) = spawned {
        tracing::warn!(%err, "cannot start the device monitor thread");
    }
}

/// Writes every new device list to `gst.devices`.
pub async fn publish(store: Store, mut lists: mpsc::UnboundedReceiver<Value>) {
    while let Some(devices) = lists.recv().await {
        if let Err(err) = kv::put_json(&store, DEVICES_KEY, &devices).await {
            tracing::warn!(%err, "cannot write gst.devices");
        }
    }
}

/// The current devices as `[{ id, name, class, element, props, caps }]`. `warned` holds the ids of the
/// devices whose element could not be made, so each is warned about once.
fn snapshot(monitor: &gst::DeviceMonitor, warned: &mut HashSet<String>) -> Value {
    let mut taken = HashSet::new();
    let mut list = Vec::new();
    for device in monitor.devices().iter() {
        list.push(describe(device, &mut taken, warned));
    }
    Value::Array(list)
}

fn describe(
    device: &gst::Device,
    taken: &mut HashSet<String>,
    warned: &mut HashSet<String>,
) -> Value {
    let name = device.display_name().to_string();
    let class = device.device_class().to_string();
    // The device's metadata (`device.api`, `avf.unique_id`, `object.path`, …) only names the device for
    // its id; it is not published, because a graph sets `props` on the element and the element has none
    // of these.
    let metadata = device
        .properties()
        .map(|structure| structure_json(&structure))
        .unwrap_or_default();
    let id = unique(device_id(&name, &metadata), taken);
    // The element the device creates, already set up to capture from it: its factory is `element` in
    // §2.3 and the properties it was given for the device are `props`.
    let (element, props) = match device.create_element(None) {
        Ok(element) => (
            element.factory().map(|factory| factory.name().to_string()),
            element_props(&element),
        ),
        Err(err) => {
            if warned.insert(id.clone()) {
                tracing::warn!(%err, device = %name, "cannot make the element of a device; its props stay empty");
            }
            (None, Map::new())
        }
    };
    let caps: Vec<String> = device
        .caps()
        .map(|caps| caps.iter().map(|structure| structure.to_string()).collect())
        .unwrap_or_default();
    json!({
        "id": id,
        "name": name,
        "class": class,
        "element": element,
        "props": props,
        "caps": caps,
    })
}

/// Properties that never select a device (the same ones `gst-device-monitor-1.0` leaves out of the
/// launch line it prints for a device).
const IGNORED_PROPERTIES: [&str; 5] = ["name", "parent", "direction", "template", "caps"];

/// The properties of `element` that differ from a fresh element of the same factory: what
/// `GstDevice::create_element` set to select the device, so the same factory with these props captures
/// from the same device. This is how `gst-device-monitor-1.0` prints a device's launch line. Only readable,
/// writable, non-deprecated properties with a JSON form (boolean, number, string, enum nick) are kept.
///
/// Checked with `gst-inspect-1.0` 1.28.9 on macOS: `avfvideosrc` (Video/Source) gets `device-index`
/// (Integer, default -1); `osxaudiosrc` (Audio/Source) gets `unique-id` (String, default null; its
/// `device` integer stays at its default and is not published).
fn element_props(element: &gst::Element) -> Map<String, Value> {
    let pristine = element
        .factory()
        .and_then(|factory| factory.create().build().ok());
    let mut props = Map::new();
    for spec in element.list_properties().iter() {
        let flags = spec.flags();
        let name = spec.name();
        if !flags.contains(gst::glib::ParamFlags::READWRITE)
            || flags.contains(gst::glib::ParamFlags::DEPRECATED)
            || IGNORED_PROPERTIES.contains(&name)
        {
            continue;
        }
        let Some(value) = property_json(&element.property_value(name)) else {
            continue;
        };
        let default = pristine
            .as_ref()
            .and_then(|pristine| property_json(&pristine.property_value(name)));
        if default.as_ref() != Some(&value) {
            props.insert(name.to_owned(), value);
        }
    }
    props
}

/// A property value as JSON in the form `props.rs` reads back: booleans, numbers, strings and enums by
/// nick. A null string, a non-finite float and any other type have none.
fn property_json(value: &gst::glib::Value) -> Option<Value> {
    use gst::glib::Type;
    let ty = value.type_();
    if ty == Type::BOOL {
        return value.get::<bool>().ok().map(Value::from);
    }
    if ty == Type::STRING {
        return value
            .get::<Option<String>>()
            .ok()
            .flatten()
            .map(Value::from);
    }
    if ty.is_a(Type::ENUM) {
        return gst::glib::EnumValue::from_value(value).map(|(_, v)| Value::from(v.nick()));
    }
    if ty == Type::F32 || ty == Type::F64 {
        let f = value
            .transform_with_type(Type::F64)
            .ok()?
            .get::<f64>()
            .ok()?;
        return serde_json::Number::from_f64(f).map(Value::Number);
    }
    if ty == Type::U64 || ty == Type::U_LONG {
        return value
            .transform_with_type(Type::U64)
            .ok()?
            .get::<u64>()
            .ok()
            .map(Value::from);
    }
    if [
        Type::I8,
        Type::U8,
        Type::I32,
        Type::U32,
        Type::I_LONG,
        Type::I64,
    ]
    .contains(&ty)
    {
        return value
            .transform_with_type(Type::I64)
            .ok()?
            .get::<i64>()
            .ok()
            .map(Value::from);
    }
    None
}

fn structure_json(structure: &gst::StructureRef) -> Map<String, Value> {
    structure
        .iter()
        .map(|(name, value)| (name.to_string(), value_json(value)))
        .collect()
}

/// A GValue as JSON: booleans, numbers and strings; anything else is null.
fn value_json(value: &gst::glib::SendValue) -> Value {
    if let Ok(v) = value.get::<bool>() {
        return json!(v);
    }
    if let Ok(v) = value.get::<i32>() {
        return json!(v);
    }
    if let Ok(v) = value.get::<u32>() {
        return json!(v);
    }
    if let Ok(v) = value.get::<i64>() {
        return json!(v);
    }
    if let Ok(v) = value.get::<u64>() {
        return json!(v);
    }
    if let Ok(v) = value.get::<f64>() {
        return json!(v);
    }
    if let Ok(Some(v)) = value.get::<Option<String>>() {
        return json!(v);
    }
    Value::Null
}

/// The id of a device: a slug of its first identifying metadata property, else of its name.
fn device_id(name: &str, metadata: &Map<String, Value>) -> String {
    let source = ID_PROPERTIES
        .iter()
        .find_map(|key| metadata.get(*key).and_then(Value::as_str))
        .unwrap_or(name);
    slug(source)
}

/// A lowercase, dash-separated token made of ASCII letters and digits.
fn slug(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "device".to_owned()
    } else {
        out
    }
}

/// `id` if no device has it yet, else `id-2`, `id-3`, …
fn unique(id: String, taken: &mut HashSet<String>) -> String {
    if taken.insert(id.clone()) {
        return id;
    }
    let mut n = 2;
    loop {
        let candidate = format!("{id}-{n}");
        if taken.insert(candidate.clone()) {
            return candidate;
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_lowercase_dash_separated_tokens() {
        assert_eq!(slug("Built-in Microphone"), "built-in-microphone");
        assert_eq!(slug("v4l2:/dev/video0"), "v4l2-dev-video0");
        assert_eq!(slug("  --  "), "device");
    }

    #[test]
    fn the_id_prefers_a_stable_property_over_the_name() {
        let mut props = Map::new();
        props.insert("device.serial".into(), json!("ABC 1"));
        assert_eq!(device_id("FaceTime HD", &props), "abc-1");
        props.insert("object.path".into(), json!("avf:0:1"));
        assert_eq!(device_id("FaceTime HD", &props), "avf-0-1");
        assert_eq!(device_id("FaceTime HD", &Map::new()), "facetime-hd");
    }

    fn made(factory: &str, props: &[(&str, Value)]) -> gst::Element {
        gst::init().unwrap();
        let made = gst::ElementFactory::make(factory)
            .name("dev")
            .build()
            .unwrap();
        let class = gst::glib::object::ObjectClass::from_type(
            gst::ElementFactory::find(factory).unwrap().element_type(),
        )
        .unwrap();
        for (name, value) in props {
            let spec = class.find_property(name).expect("the property exists");
            let value = crate::props::to_value(&spec, value).unwrap();
            made.set_property_from_value(name, &value);
        }
        made
    }

    #[test]
    fn element_props_are_what_differs_from_a_fresh_element() {
        let src = made(
            "videotestsrc",
            &[
                ("pattern", json!("ball")),
                ("is-live", json!(true)),
                ("num-buffers", json!(5)),
            ],
        );
        let props = element_props(&src);
        assert_eq!(
            Value::Object(props),
            json!({ "pattern": "ball", "is-live": true, "num-buffers": 5 }),
            "the name, read-only properties and defaults are left out"
        );
        assert!(element_props(&made("videotestsrc", &[])).is_empty());
        let file = made("filesrc", &[("location", json!("/tmp/clip.mov"))]);
        assert_eq!(
            Value::Object(element_props(&file)),
            json!({ "location": "/tmp/clip.mov" })
        );
    }

    #[test]
    fn element_props_set_on_the_same_factory_give_the_same_element() {
        let src = made(
            "audiotestsrc",
            &[
                ("wave", json!("square")),
                ("freq", json!(880.5)),
                ("volume", json!(0.25)),
            ],
        );
        let props = element_props(&src);
        assert_eq!(props.get("wave"), Some(&json!("square")));
        let pairs: Vec<(&str, Value)> =
            props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        let again = made("audiotestsrc", &pairs);
        assert_eq!(element_props(&again), props);
    }

    /// On a machine with a camera: the first video device's published `element` and `props` make, through
    /// the graph's own element builder, a source that plays into a fakesink and delivers a buffer.
    /// Run with `cargo test -- --ignored camera`; macOS asks for camera access the first time.
    #[test]
    #[ignore]
    fn the_first_camera_plays_from_its_published_props() {
        gst::init().unwrap();
        let monitor = gst::DeviceMonitor::new();
        monitor.add_filter(Some("Video/Source"), None);
        monitor.start().unwrap();
        let devices = monitor.devices();
        monitor.stop();
        let device = devices.front().expect("no video device");
        let record = describe(device, &mut HashSet::new(), &mut HashSet::new());
        eprintln!(
            "published: element={} props={}",
            record["element"], record["props"]
        );
        let props = record["props"].as_object().unwrap();
        assert!(!props.is_empty(), "the device's element got no props");
        assert!(
            props.keys().all(|key| !key.contains('.')),
            "metadata such as device.api is not an element property: {props:?}"
        );
        let pairs: Vec<(&str, Value)> =
            props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        let src = made(record["element"].as_str().unwrap(), &pairs);
        let sink = gst::ElementFactory::make("fakesink").build().unwrap();
        let pipeline = gst::Pipeline::new();
        pipeline.add_many([&src, &sink]).unwrap();
        src.link(&sink).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        sink.static_pad("sink")
            .unwrap()
            .add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                let _ = tx.send(());
                gst::PadProbeReturn::Remove
            });
        pipeline.set_state(gst::State::Playing).unwrap();
        let bus = pipeline.bus().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut outcome = Err("no buffer within 10 s".to_owned());
        while std::time::Instant::now() < deadline {
            if rx
                .recv_timeout(std::time::Duration::from_millis(100))
                .is_ok()
            {
                outcome = Ok(());
                break;
            }
            if let Some(msg) = bus.pop_filtered(&[gst::MessageType::Error]) {
                if let gst::MessageView::Error(err) = msg.view() {
                    outcome = Err(format!("{} ({:?})", err.error(), err.debug()));
                }
                break;
            }
        }
        pipeline.set_state(gst::State::Null).unwrap();
        outcome.unwrap();
    }

    #[test]
    fn duplicate_ids_get_a_counter() {
        let mut taken = HashSet::new();
        assert_eq!(unique("cam".into(), &mut taken), "cam");
        assert_eq!(unique("cam".into(), &mut taken), "cam-2");
        assert_eq!(unique("cam".into(), &mut taken), "cam-3");
    }
}
