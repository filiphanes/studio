use super::*;
use serde_json::json;

fn element(factory: &str) -> gst::Element {
    gst::init().unwrap();
    gst::ElementFactory::make(factory).build().unwrap()
}

/// The property read back as an i32 (enums read through their number).
fn read_i32(element: &gst::Element, name: &str) -> i32 {
    element
        .property_value(name)
        .transform_with_type(glib::Type::I32)
        .unwrap()
        .get::<i32>()
        .unwrap()
}

#[test]
fn booleans_integers_floats_and_strings() {
    let src = element("videotestsrc");
    set_property(&src, "is-live", &json!(true)).unwrap();
    assert!(src.property::<bool>("is-live"));
    set_property(&src, "num-buffers", &json!(7)).unwrap();
    assert_eq!(src.property::<i32>("num-buffers"), 7);
    let tone = element("audiotestsrc");
    set_property(&tone, "freq", &json!(220.5)).unwrap();
    assert_eq!(tone.property::<f64>("freq"), 220.5);
    set_property(&tone, "volume", &json!(0.25)).unwrap();
    assert!((tone.property::<f64>("volume") - 0.25).abs() < 1e-9);
    let queue = element("queue");
    set_property(&queue, "max-size-time", &json!(123_456_789_u64)).unwrap();
    assert_eq!(queue.property::<u64>("max-size-time"), 123_456_789);
    set_property(&queue, "max-size-buffers", &json!(9)).unwrap();
    assert_eq!(queue.property::<u32>("max-size-buffers"), 9);
    let text = element("textoverlay");
    set_property(&text, "text", &json!("LOWER THIRD")).unwrap();
    assert_eq!(text.property::<String>("text"), "LOWER THIRD");
}

#[test]
fn enums_by_nick_or_number() {
    let src = element("videotestsrc");
    set_property(&src, "pattern", &json!("ball")).unwrap();
    assert_eq!(
        read_i32(&src, "pattern"),
        18,
        "ball is GstVideoTestSrcPattern 18"
    );
    set_property(&src, "pattern", &json!(1)).unwrap();
    assert_eq!(read_i32(&src, "pattern"), 1);
    let err = set_property(&src, "pattern", &json!("no-such-nick")).unwrap_err();
    assert!(err.to_string().contains(".pattern: no enum value"), "{err}");
}

#[test]
fn flags_as_plus_separated_nicks() {
    fn as_u32(value: glib::Value) -> u32 {
        value
            .transform_with_type(glib::Type::U32)
            .unwrap()
            .get::<u32>()
            .unwrap()
    }
    let play = element("playbin");
    let spec = play.find_property("flags").unwrap();
    assert_eq!(
        as_u32(to_value(&spec, &json!("video+audio")).unwrap()),
        0b11,
        "video is bit 0, audio bit 1"
    );
    assert_eq!(
        as_u32(to_value(&spec, &json!("")).unwrap()),
        0,
        "the empty string is no flags"
    );
    assert!(to_value(&spec, &json!("video+no-such-flag")).is_err());
    set_property(&play, "flags", &json!("video")).unwrap();
    assert_eq!(
        as_u32(play.property_value("flags")) & 0b11,
        0b01,
        "the element keeps the video flag"
    );
}

#[test]
fn caps_and_structures_from_strings() {
    let filter = element("capsfilter");
    set_property(&filter, "caps", &json!("video/x-raw,width=320,height=240")).unwrap();
    let caps = filter.property::<gst::Caps>("caps");
    let structure = caps.structure(0).unwrap();
    assert_eq!(structure.get::<i32>("width").unwrap(), 320);
    assert!(set_property(&filter, "caps", &json!("not caps ((")).is_err());

    // A GstStructure property of this GStreamer build is a pad property: audiomixer's converter-config.
    let mixer = element("audiomixer");
    let pad = mixer.request_pad_simple("sink_%u").unwrap();
    let spec = pad.find_property("converter-config").unwrap();
    let value = to_value(
        &spec,
        &json!("GstAudioConverter,dither-method=(string)none"),
    )
    .unwrap();
    pad.set_property_from_value("converter-config", &value);
    assert_eq!(
        pad.property::<gst::Structure>("converter-config").name(),
        "GstAudioConverter"
    );
    assert!(
        to_value(&spec, &json!(3)).is_err(),
        "a number is not a structure"
    );
}

#[test]
fn object_valued_and_unknown_properties_are_errors_that_name_the_property() {
    let play = element("playbin");
    let err = set_property(&play, "video-sink", &json!("fakesink")).unwrap_err();
    assert!(err.to_string().contains("object-valued"), "{err}");
    assert!(
        err.to_string()
            .starts_with(&format!("{}.video-sink", play.name())),
        "{err}"
    );
    let err = set_property(&play, "no-such-property", &json!(1)).unwrap_err();
    assert!(
        err.to_string().contains("no property \"no-such-property\""),
        "{err}"
    );
    let src = element("videotestsrc");
    assert!(
        set_property(&src, "is-live", &json!("yes")).is_err(),
        "a string is not a boolean"
    );
}
