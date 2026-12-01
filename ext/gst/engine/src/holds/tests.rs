use super::*;
use gst::glib;
use serde_json::json;

fn target(element: &str, pad: Option<&str>, group: &str) -> PropTarget {
    PropTarget {
        element: element.into(),
        pad: pad.map(str::to_string),
        group: group.into(),
    }
}

#[test]
fn groups_apply_by_revision_per_property_and_wait_for_missing_pads() {
    gst::init().unwrap();
    let mut holds = Holds::default();
    holds.put(
        "g",
        target("src", None, "late"),
        9,
        json!({ "values": { "pattern": "snow" } }),
    );
    holds.put(
        "g",
        target("src", None, "early"),
        3,
        json!({ "values": { "pattern": "ball", "is-live": true } }),
    );
    holds.put(
        "g",
        target("mix", Some("sink_0"), "a"),
        4,
        json!({ "values": { "alpha": 0.25 } }),
    );
    holds.put(
        "other",
        target("src", None, "x"),
        5,
        json!({ "values": { "pattern": "red" } }),
    );
    assert_eq!(holds.of_element("g", "src").len(), 2);

    let src = gst::ElementFactory::make("videotestsrc").build().unwrap();
    holds.apply("g", "src", &src, None);
    let pattern = || {
        src.property_value("pattern")
            .transform_with_type(glib::Type::I32)
            .unwrap()
            .get::<i32>()
            .unwrap()
    };
    assert_eq!(
        pattern(),
        1,
        "snow (revision 9) wins over ball (revision 3)"
    );
    assert!(src.property::<bool>("is-live"));
    // The order of application does not matter: the older group never overrides the newer one.
    holds.apply_target("g", &target("src", None, "early"), &src, None);
    assert_eq!(pattern(), 1, "ball (revision 3) does not override snow");

    let mix = gst::ElementFactory::make("compositor").build().unwrap();
    holds.apply("g", "mix", &mix, None);
    let pad = mix.request_pad_simple("sink_%u").unwrap();
    assert_eq!(pad.name(), "sink_0");
    assert_eq!(
        pad.property::<f64>("alpha"),
        1.0,
        "held while the pad was missing"
    );
    holds.remove("g", &target("mix", Some("sink_0"), "a"));
    assert!(holds.of_element("g", "mix").is_empty());
}

#[test]
fn an_fx_group_sets_the_master_fx_fragment_and_uniforms() {
    gst::init().unwrap();
    let Some(shader) = gst::ElementFactory::make("glshader").build().ok() else {
        eprintln!("skipping the master FX group test: no glshader");
        return;
    };
    let mut holds = Holds::default();
    holds.put(
        "g",
        target("vfx", None, "fx"),
        1,
        json!({ "values": { "master-fx": "flash", "master-fx-progress": 0.5 } }),
    );
    holds.apply("g", "vfx", &shader, None);
    let fragment = shader
        .property::<Option<String>>("fragment")
        .expect("the fragment");
    assert!(
        fragment.contains("u_fx"),
        "the engine supplied its fragment"
    );
    let uniforms = shader.property::<gst::Structure>("uniforms");
    assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 2);
    assert_eq!(uniforms.get::<f32>("u_progress").unwrap(), 0.5);
}
