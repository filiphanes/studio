use super::*;
use serde_json::json;

const MS: i64 = 1_000_000;

fn tween(easing: &str, start: i64, duration_ms: u64) -> Tween {
    Tween {
        start,
        duration: duration_ms * MS as u64,
        from: 0.0,
        to: 1.0,
        easing: easing.into(),
    }
}

/// `ext/playout/test/vectors/easing.json` (the reference values of the 41 easings).
fn vectors() -> Json {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../ext/playout/test/vectors/easing.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn a_tween_follows_the_easing_vectors_within_1e_9() {
    let vectors = vectors();
    let ts = vectors["ts"].as_array().unwrap();
    let values = vectors["values"].as_object().unwrap();
    assert_eq!(values.len(), 41);
    for name in easing::EASINGS {
        // 0 → 1 over 1000 ms from running time 5 s: the value at start + t × 1000 ms is the vector at t.
        let tw = tween(name, 5000 * MS, 1000);
        for (t, want) in ts.iter().zip(values[name].as_array().unwrap()) {
            let rt = tw.start + (t.as_f64().unwrap() * 1000.0).round() as i64 * MS;
            let got = tw.value_at(rt);
            let want = want.as_f64().unwrap();
            assert!(
                (got - want).abs() <= 1e-9,
                "{name}({t}) = {got}, vector {want}"
            );
        }
    }
}

#[test]
fn before_the_start_is_from_and_from_the_end_on_is_to() {
    let tw = Tween {
        from: 3.0,
        to: -1.0,
        ..tween("easeOutBack", 100 * MS, 500)
    };
    assert_eq!(tw.value_at(0), 3.0);
    assert_eq!(tw.value_at(600 * MS), -1.0);
    assert_eq!(tw.value_at(10_000 * MS), -1.0);
    assert!(tw.done_at(600 * MS) && !tw.done_at(599 * MS));
    assert!(tween("linear", 0, 0).done_at(-5));
}

/// Reads a control source at running time `rt`.
fn sample(source: &gst_controller::InterpolationControlSource, rt: i64) -> f64 {
    gst::prelude::ControlSourceExt::value(source, gst::ClockTime::from_nseconds(rt as u64)).unwrap()
}

#[test]
fn the_control_points_reproduce_every_easing_through_gstcontroller() {
    gst::init().unwrap();
    // Through GstController itself, as the generic path binds it: every 41 easings over a 500 ms tween,
    // read every 0.5 ms. Cubic through the sampled points stays within 0.005 of the easing on a 0 → 1
    // tween (the worst is about 2e-3, easeOutBounce at its kinks).
    let mut worst = (0.0f64, "");
    let mut count = 0;
    for name in easing::EASINGS {
        let tw = tween(name, 2000 * MS, 500);
        let source = gst_controller::InterpolationControlSource::new();
        source.set_mode(tw.mode());
        let points = tw.control_points(None);
        assert_eq!(points.first().unwrap(), &(tw.start as u64, 0.0), "{name}");
        assert_eq!(points.last().unwrap(), &(tw.end() as u64, 1.0), "{name}");
        count = count.max(points.len());
        for (rt, value) in points {
            source.set(gst::ClockTime::from_nseconds(rt), value);
        }
        for half_ms in 0..=1000 {
            let rt = tw.start + half_ms * MS / 2;
            let error = (sample(&source, rt) - tw.value_at(rt)).abs();
            if error > worst.0 {
                worst = (error, name);
            }
        }
        assert_eq!(
            sample(&source, tw.end() + 300 * MS),
            1.0,
            "{name} holds its final value"
        );
    }
    eprintln!(
        "worst GstController error over the 41 easings: {:.2e} ({}); at most {count} points",
        worst.0, worst.1
    );
    assert!(worst.0 <= 0.005, "{worst:?}");
}

#[test]
fn two_points_alone_would_make_cubic_linear() {
    // Why the points in between exist: GStreamer's cubic mode with two points is linear.
    gst::init().unwrap();
    let source = gst_controller::InterpolationControlSource::new();
    source.set_mode(gst_controller::InterpolationMode::Cubic);
    source.set(gst::ClockTime::from_mseconds(1000), 0.0);
    source.set(gst::ClockTime::from_mseconds(2000), 1.0);
    assert!((sample(&source, 1250 * MS) - 0.25).abs() < 1e-9);
}

#[test]
fn points_are_cut_at_running_time_zero_and_clamped_to_the_range() {
    let tw = Tween {
        from: 0.0,
        to: 2.0,
        ..tween("linear", -250 * MS, 1000)
    };
    assert_eq!(
        tw.control_points(None),
        vec![(0, 0.5), (750 * MS as u64, 2.0)]
    );
    let back = Tween {
        to: 2.0,
        ..tween("easeInBack", 0, 1000)
    };
    let points = back.control_points(Some((0.0, 2.0)));
    assert!(points.iter().all(|(_, v)| (0.0..=2.0).contains(v)));
    assert!(
        points.iter().any(|(_, v)| *v == 0.0),
        "the undershoot is clamped"
    );
}

fn timeline_now() -> Timeline {
    gst::init().unwrap();
    Timeline::new(
        Some(ClockSample {
            offset_ms: 1000.0,
            rtt_ms: 1.0,
        }),
        crate::engine_context::base_time(),
    )
    .unwrap()
}

fn hub_now(timeline: &Timeline) -> f64 {
    local_ms() + timeline.offset_ms
}

#[test]
fn values_without_a_tween_or_with_one_run_out_are_set_now() {
    let timeline = timeline_now();
    let vb = gst::ElementFactory::make("videobalance").build().unwrap();
    let object = vb.upcast_ref::<gst::Object>();
    assert_eq!(
        apply(object, "saturation", &json!(1.5), None, Some(&timeline)).unwrap(),
        Applied::Set
    );
    assert_eq!(vb.property::<f64>("saturation"), 1.5);

    let run_out = TweenSpec::of_group(&json!({ "values": {}, "tween": {
        "startedAt": hub_now(&timeline) - 5000.0, "duration": 1000, "easing": "easeInOutSine", "from": { "saturation": 0 }
    }}))
    .unwrap();
    assert_eq!(
        apply(
            object,
            "saturation",
            &json!(0.25),
            Some(&run_out),
            Some(&timeline)
        )
        .unwrap(),
        Applied::Set
    );
    assert_eq!(
        vb.property::<f64>("saturation"),
        0.25,
        "a run-out tween lands on its final value"
    );
    assert!(object.control_binding("saturation").is_none());

    // A tween in progress binds a control source; a direct value afterwards removes it.
    let running = TweenSpec {
        started_at: hub_now(&timeline),
        duration: 10_000.0,
        easing: "easeInQuad".into(),
        from: Map::new(),
    };
    assert_eq!(
        apply(
            object,
            "saturation",
            &json!(2.0),
            Some(&running),
            Some(&timeline)
        )
        .unwrap(),
        Applied::Controlled
    );
    assert!(object.control_binding("saturation").is_some());
    apply(object, "saturation", &json!(0.75), None, Some(&timeline)).unwrap();
    assert!(object.control_binding("saturation").is_none());
    assert_eq!(vb.property::<f64>("saturation"), 0.75);

    // Without the hub clock a tween cannot be placed: the final value applies.
    assert_eq!(
        apply(object, "saturation", &json!(1.25), Some(&running), None).unwrap(),
        Applied::Set
    );
    assert_eq!(vb.property::<f64>("saturation"), 1.25);
    // A non-numeric value of a tweened group applies at once.
    let src = gst::ElementFactory::make("videotestsrc").build().unwrap();
    assert_eq!(
        apply(
            src.upcast_ref(),
            "pattern",
            &json!("ball"),
            Some(&running),
            Some(&timeline)
        )
        .unwrap(),
        Applied::Set
    );
    assert!(apply(object, "no-such-prop", &json!(1), None, None).is_err());
}
