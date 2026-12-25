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

/// A layer record is rewritten whole whenever any part of it changes (a T-bar, a fader). A group in it that did
/// not change must not restart its tween: an opacity fade keeps fading from where it started.
#[test]
fn rewriting_an_unchanged_group_keeps_its_running_tween() {
    gst::init().unwrap();
    let Some(mix) = gst::ElementFactory::make("glvideomixer").build().ok() else {
        eprintln!("skipping: no glvideomixer");
        return;
    };
    let pad = mix.request_pad_simple("sink_2").expect("layer 1 side a");
    let timeline = crate::tween::Timeline::new(
        Some(crate::clock::ClockSample {
            offset_ms: 1000.0,
            rtt_ms: 1.0,
        }),
        crate::engine_context::base_time(),
    )
    .unwrap();
    let hub_now = crate::clock::local_ms() + timeline.offset_ms;
    let elements = BTreeMap::from([("mix".to_string(), mix.clone())]);
    let identity = json!({ "values": { "layer": 1, "side": "a" } });
    let fade = json!({
        "values": { "opacity": 0.0 },
        "tween": { "startedAt": hub_now, "duration": 1000.0, "easing": "linear" }
    });
    let mut holds = Holds::default();
    holds.put("g", target("mix", Some("sink_2"), "identity"), 1, identity);
    holds.put(
        "g",
        target("mix", Some("sink_2"), "look"),
        1,
        json!({ "values": { "opacity": 1.0 } }),
    );
    holds.apply_mixers("g", &elements, Some(&timeline));
    holds.put("g", target("mix", Some("sink_2"), "look"), 2, fade.clone());
    holds.apply_mixers("g", &elements, Some(&timeline));
    let mid = gst::ClockTime::from_nseconds(timeline.running_ns(hub_now + 500.0) as u64);
    let alpha_at_mid = |pad: &gst::Pad| {
        pad.control_binding("alpha")
            .and_then(|binding| gst::prelude::ControlBindingExt::value(&binding, mid))
            .and_then(|value| value.get::<f64>().ok())
    };
    let before = alpha_at_mid(&pad).expect("the fade is a bound curve");
    assert!(
        (before - 0.5).abs() < 0.05,
        "half way through the fade: {before}"
    );

    // The same record again, as a write to another part of the layer sends it.
    holds.put("g", target("mix", Some("sink_2"), "look"), 3, fade);
    holds.apply_mixers("g", &elements, Some(&timeline));
    let after = alpha_at_mid(&pad);
    assert_eq!(
        after,
        Some(before),
        "the rewrite left the running fade alone"
    );
}

#[test]
fn an_unchanged_group_keeps_its_revision_and_previous() {
    let mut holds = Holds::default();
    let t = target("vol", None, "audio");
    assert!(holds.put("g", t.clone(), 1, json!({ "values": { "volume": 1.0 } })));
    assert!(holds.put("g", t.clone(), 2, json!({ "values": { "volume": 0.5 } })));
    assert!(
        !holds.put("g", t.clone(), 3, json!({ "values": { "volume": 0.5 } })),
        "the same value is not news"
    );
    let held = &holds.graphs["g"][&t];
    assert_eq!(held.revision, 2);
    assert_eq!(held.previous, Some(json!({ "values": { "volume": 1.0 } })));
}

#[test]
fn a_pad_is_placed_again_only_when_its_placement_changes() {
    gst::init().unwrap();
    let mix = gst::ElementFactory::make("compositor").build().unwrap();
    let pad = mix.request_pad_simple("sink_%u").unwrap();
    assert!(!same_geometry(&pad, "box 1".into()), "the first placement");
    assert!(
        same_geometry(&pad, "box 1".into()),
        "the same placement again"
    );
    assert!(!same_geometry(&pad, "box 2".into()), "a new placement");
    // A re-plugged branch gets a new pad object with the same name: it is placed again.
    mix.release_request_pad(&pad);
    let again = mix.request_pad_simple(pad.name().as_str()).unwrap();
    assert!(!same_geometry(&again, "box 2".into()));
}
