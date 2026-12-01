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
    let pairs: Vec<(&str, Value)> = props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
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
    let pairs: Vec<(&str, Value)> = props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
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
