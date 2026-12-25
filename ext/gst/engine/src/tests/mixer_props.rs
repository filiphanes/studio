use super::*;
use serde_json::json;

fn group(values: Json) -> Group {
    Group {
        values: values.as_object().cloned().unwrap_or_default(),
        ..Group::default()
    }
}

fn tween(started_at: f64, duration: f64) -> TweenSpec {
    TweenSpec {
        started_at,
        duration,
        easing: "linear".into(),
        from: Default::default(),
    }
}

fn pads(a: Json, b: Json) -> BTreeMap<String, BTreeMap<String, Group>> {
    let mut a_groups: BTreeMap<String, Group> = BTreeMap::new();
    a_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "a" })));
    for (name, values) in a.as_object().unwrap() {
        a_groups.insert(name.clone(), group(values.clone()));
    }
    let mut b_groups: BTreeMap<String, Group> = BTreeMap::new();
    b_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "b" })));
    for (name, values) in b.as_object().unwrap() {
        b_groups.insert(name.clone(), group(values.clone()));
    }
    BTreeMap::from([
        ("sink_8".to_string(), a_groups),
        ("sink_10".to_string(), b_groups),
    ])
}

fn sizes() -> Sizes {
    Sizes {
        output: Some((1000, 500)),
        sources: BTreeMap::from([("sink_8".to_string(), (200, 100))]),
    }
}

#[test]
fn a_full_frame_transform_is_the_output_frame_and_the_sides_do_not_share_a_zorder() {
    let pads = pads(
        json!({ "transform": { "x": 0, "y": 0, "width": 1, "height": 1 } }),
        json!({}),
    );
    let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
    let pixels = a.geometry.unwrap();
    assert_eq!(
        (pixels.xpos, pixels.ypos, pixels.width, pixels.height),
        (0, 0, 1000, 500)
    );
    assert_eq!(
        (a.zorder, b.zorder),
        (8, 10),
        "b draws above a, within the layer"
    );
}

#[test]
fn a_box_and_its_crop_become_pixels_in_the_output_and_the_source() {
    let pads = pads(
        json!({ "transform": { "x": 0.5, "y": 0.5, "width": 0.5, "height": 0.5, "crop-left": 0.25 } }),
        json!({}),
    );
    let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
    let pixels = a.geometry.unwrap();
    assert_eq!(pixels.crop_left, 50);
    // The kept source is 150 of 200 wide and keeps its scale (500 / 200 = 2.5 px per source px).
    assert_eq!(pixels.width, 375);
    assert_eq!(pixels.xpos, 625);
}

#[test]
fn a_crop_waits_for_the_source_size() {
    let pads = pads(json!({ "transform": { "crop-left": 0.1 } }), json!({}));
    let plan = plan(
        &pads,
        &Sizes {
            output: Some((1000, 500)),
            ..Sizes::default()
        },
        &BTreeMap::new(),
        |_| 0,
    );
    let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
    assert!(
        a.geometry.is_none() && a.pending_geometry,
        "no source caps yet"
    );
}

#[test]
fn cut_mix_and_dip_give_each_side_its_share() {
    for (style, position, a_alpha, b_alpha) in [
        ("cut", 0.0, 1.0, 0.0),
        ("cut", 1.0, 0.0, 1.0),
        ("delayed-cut", 0.25, 1.0, 0.0),
        ("delayed-cut", 0.5, 0.0, 1.0),
        ("delayed-cut", 0.75, 0.0, 1.0),
        ("mix", 0.25, 1.0, 0.25),
        ("dip", 0.25, 0.5, 0.0),
        ("dip", 0.75, 0.0, 0.5),
        ("wipe", 0.0, 1.0, 1.0),
        ("wipe", 0.5, 1.0, 1.0),
    ] {
        let pads = pads(
            json!({ "transition": { "transition-style": style, "transition-position": position } }),
            json!({}),
        );
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
        assert_eq!(a.alpha.final_value(), a_alpha, "{style} at {position}: a");
        assert_eq!(b.alpha.final_value(), b_alpha, "{style} at {position}: b");
    }
}

#[test]
fn opacity_visibility_and_the_transition_multiply() {
    let pads = pads(
        json!({
            "look": { "opacity": 0.5, "blend": "screen" },
            "visibility": { "visibility": 0.5 },
            "transition": { "transition-style": "mix", "transition-position": 0.5 }
        }),
        json!({ "look": { "opacity": 1 }, "visibility": { "visibility": 0.5 } }),
    );
    let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
    assert!((a.alpha.final_value() - 0.25).abs() < 1e-9, "0.5 × 0.5 × 1");
    assert!((b.alpha.final_value() - 0.25).abs() < 1e-9, "1 × 0.5 × 0.5");
    assert_eq!(a.blend, Blend::Screen);
}

#[test]
fn a_transition_tween_samples_the_style_curve() {
    let mut a = group(json!({ "transition-style": "dip", "transition-position": 1 }));
    a.tween = Some(tween(1_000.0, 400.0));
    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    groups.insert("identity".into(), group(json!({ "layer": 2, "side": "a" })));
    groups.insert("transition".into(), a);
    let mut b_groups: BTreeMap<String, Group> = BTreeMap::new();
    b_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "b" })));
    let pads = BTreeMap::from([
        ("sink_8".to_string(), groups),
        ("sink_10".to_string(), b_groups),
    ]);
    let start = |spec: &TweenSpec| (spec.started_at * 1e6) as i64;
    let plan = plan(&pads, &sizes(), &BTreeMap::new(), start);
    let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
    let at = |ms: f64| (ms * 1e6) as i64;
    assert!(
        (a.alpha.value_at(at(1_000.0)) - 1.0).abs() < 1e-9,
        "a starts"
    );
    assert!(
        (a.alpha.value_at(at(1_100.0)) - 0.5).abs() < 1e-9,
        "a at p=0.25"
    );
    assert!(
        (a.alpha.value_at(at(1_200.0))).abs() < 1e-9,
        "a is gone at p=0.5"
    );
    assert!(
        (b.alpha.value_at(at(1_200.0))).abs() < 1e-9,
        "b has not come in yet"
    );
    assert!(
        (b.alpha.value_at(at(1_300.0)) - 0.5).abs() < 1e-9,
        "b at p=0.75"
    );
    assert!((b.alpha.value_at(at(1_400.0)) - 1.0).abs() < 1e-9, "b ends");
}

#[test]
fn a_layer_without_an_identity_group_is_not_managed() {
    let pads = BTreeMap::from([(
        "sink_1".to_string(),
        BTreeMap::from([("look".to_string(), group(json!({ "opacity": 0.5 })))]),
    )]);
    assert!(plan(&pads, &sizes(), &BTreeMap::new(), |_| 0).is_empty());
}

#[test]
fn push_and_slide_move_the_pads_sideways() {
    let push = pads(
        json!({ "transform": { "x": 0.0, "width": 1.0 }, "transition": { "transition-style": "push", "transition-position": 0.5 } }),
        json!({ "transform": { "x": 0.0, "width": 1.0 } }),
    );
    let plans = plan(&push, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
    let shift_a = a.shift.expect("push moves a");
    let shift_b = b.shift.expect("push moves b");
    assert_eq!(shift_a.xpos_at(a.alpha.style, a.alpha.side, 0.5), -500.0);
    assert_eq!(shift_b.xpos_at(b.alpha.style, b.alpha.side, 0.5), 500.0);
    assert_eq!(b.alpha.final_value(), 1.0, "both sides stay opaque");

    // slide leaves a still.
    let slide = pads(
        json!({ "transition": { "transition-style": "slide", "transition-position": 0.0 } }),
        json!({}),
    );
    let plans = plan(&slide, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
    assert_eq!(
        a.shift.unwrap().xpos_at(a.alpha.style, a.alpha.side, 0.0),
        0.0
    );
    assert_eq!(
        b.shift.unwrap().xpos_at(b.alpha.style, b.alpha.side, 0.0),
        1000.0,
        "b starts off frame"
    );

    // transition-reverse swaps the direction of a push and a slide.
    let reversed = pads(
        json!({ "transition": { "transition-style": "push", "transition-position": 0.5, "transition-reverse": true } }),
        json!({ "transform": { "x": 0.0, "width": 1.0 } }),
    );
    let plans = plan(&reversed, &sizes(), &BTreeMap::new(), |_| 0);
    let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
    let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
    assert_eq!(
        a.shift.unwrap().xpos_at(a.alpha.style, a.alpha.side, 0.5),
        500.0
    );
    assert_eq!(
        b.shift.unwrap().xpos_at(b.alpha.style, b.alpha.side, 0.5),
        -500.0
    );
}

#[test]
fn an_unknown_blend_is_normal() {
    let pads = pads(json!({ "look": { "blend": "darken" } }), json!({}));
    let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
    assert!(plan.iter().all(|p| p.blend == Blend::Normal));
}
