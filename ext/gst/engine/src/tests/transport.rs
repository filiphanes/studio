use super::*;
use serde_json::json;

/// `ext/playout/test/transport.json`, written by `ext/playout/test/gen-vectors.mjs` from `public/media-channel.js`.
fn vectors() -> Vec<Json> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../ext/playout/test/transport.json"
    );
    let text = std::fs::read_to_string(path).expect("ext/playout/test/transport.json");
    serde_json::from_str(&text).expect("transport.json parses")
}

#[test]
fn the_ports_match_the_transport_vectors() {
    let cases = vectors();
    assert_eq!(cases.len(), 52, "the generator writes 52 cases");
    for (i, case) in cases.iter().enumerate() {
        let live = &case["live"];
        let now = case["now"].as_f64().unwrap();
        let duration = case["duration"].as_f64().unwrap();
        let expected = &case["expected"];
        let elapsed = media_elapsed(live, now, duration);
        let limit = media_limit(live, duration);
        let ended = media_ended(live, now, duration);
        let want_elapsed = expected["elapsed"].as_f64().unwrap();
        let want_limit = expected["limit"].as_f64().unwrap();
        assert!(
            (elapsed - want_elapsed).abs() <= 1e-9,
            "case {i} elapsed: {elapsed} != {want_elapsed} ({live})"
        );
        assert!(
            (limit - want_limit).abs() <= 1e-9,
            "case {i} limit: {limit} != {want_limit} ({live})"
        );
        assert_eq!(
            ended,
            expected["ended"].as_bool().unwrap(),
            "case {i} ended ({live})"
        );
    }
}

#[test]
fn numbers_and_truthiness_follow_javascript() {
    assert!(js_number(None).is_nan());
    assert_eq!(js_number(Some(&json!(null))), 0.0);
    assert_eq!(js_number(Some(&json!(true))), 1.0);
    assert_eq!(js_number(Some(&json!(" 2.5 "))), 2.5);
    assert_eq!(js_number(Some(&json!(""))), 0.0);
    assert!(js_number(Some(&json!("x"))).is_nan());
    assert!(js_number(Some(&json!({}))).is_nan());
    assert!(!truthy(None));
    assert!(!truthy(Some(&json!(0))));
    assert!(!truthy(Some(&json!(""))));
    assert!(truthy(Some(&json!("a"))));
    assert!(truthy(Some(&json!([]))));
    // A missing speed plays at 1, null at the lowest rate (Number(null) is 0).
    assert_eq!(media_rate(&json!({})), 1.0);
    assert_eq!(media_rate(&json!({ "speed": null })), 0.25);
}

#[test]
fn only_paused_position_started_at_and_speed_seek() {
    let a = json!({ "paused": false, "position": 3, "startedAt": 10, "speed": 1, "loop": false, "end": 0 });
    assert!(seeks(None, &a));
    assert!(!seeks(Some(&a), &a));
    for (name, value) in [
        ("paused", json!(true)),
        ("position", json!(4)),
        ("startedAt", json!(11)),
        ("speed", json!(2)),
    ] {
        let mut b = a.clone();
        b[name] = value;
        assert!(seeks(Some(&a), &b), "{name}");
    }
    for (name, value) in [
        ("loop", json!(true)),
        ("end", json!(5)),
        ("start", json!(1)),
        ("duration", json!(9)),
    ] {
        let mut b = a.clone();
        b[name] = value;
        assert!(!seeks(Some(&a), &b), "{name}");
    }
    // A field that appears counts as a change.
    assert!(seeks(Some(&json!({})), &json!({ "speed": 1 })));
}

#[test]
fn a_loop_compares_the_phase_across_its_boundary() {
    let live = json!({ "loop": true, "start": 0, "end": 0, "duration": 10 });
    // Just wrapped (target 0.1) while the pipeline is still at 9.95: 0.15 s, not a whole cycle.
    assert!((drift(&live, 0.1, 9.95, 0.0) - 0.15).abs() < 1e-9);
    assert!((drift(&live, 9.95, 0.1, 0.0) + 0.15).abs() < 1e-9);
    // Without a loop the raw difference stands.
    let once = json!({ "loop": false, "duration": 10 });
    assert!((drift(&once, 0.1, 9.95, 0.0) + 9.85).abs() < 1e-9);
}

#[test]
fn a_plan_aims_ahead_wraps_a_loop_and_stops_short_of_the_limit() {
    let timeline = Timeline {
        offset_ms: 1000.0,
        base_ns: 0,
    };
    let now = 50_000.0;
    let playing = json!({ "paused": false, "position": 3, "startedAt": now, "speed": 1 });
    let seek = plan(&playing, now, 10.0, &timeline);
    assert!((seek.position - 3.1).abs() < 1e-9, "{seek:?}");
    assert_eq!(seek.stop, Some(10.0));
    assert_eq!(seek.offset, timeline.running_ns(now + LEAD_MS));
    assert!(!seek.held && !seek.at_end);

    // Past the end with a loop: back to the start, plus the overshoot.
    let looped = json!({ "paused": false, "position": 12, "startedAt": now, "loop": true });
    let seek = plan(&looped, now, 10.0, &timeline);
    assert!((seek.position - 2.1).abs() < 1e-9, "{seek:?}");
    assert!(!seek.at_end);

    // Past the end without one: the last frame, held.
    let once = json!({ "paused": false, "position": 12, "startedAt": now });
    let seek = plan(&once, now, 10.0, &timeline);
    assert!((seek.position - (10.0 - END_MARGIN)).abs() < 1e-9);
    assert!(seek.at_end);

    // Paused: the committed position, at half speed the rate follows.
    let paused =
        json!({ "paused": true, "position": 4.5, "startedAt": now - 9000.0, "speed": 0.5 });
    let seek = plan(&paused, now, 10.0, &timeline);
    assert_eq!(seek.position, 4.5);
    assert_eq!(seek.rate, 0.5);
    assert!(seek.held);

    // No duration known and no trim: no stop.
    assert_eq!(plan(&playing, now, 0.0, &timeline).stop, None);
}

#[test]
fn a_playing_loop_with_a_known_end_has_rounds() {
    let live = json!({ "loop": true, "start": 1, "end": 4, "speed": 2, "startedAt": 1 });
    let round = Round::of(&live, 10.0).unwrap();
    assert_eq!(round, Round { start: 1.0, stop: 4.0, rate: 2.0 });
    assert_eq!(round.seconds(), 1.5);
    assert!(round.same(&Round { stop: 4.0004, ..round }) && !round.same(&Round { stop: 4.1, ..round }));
    for (why, change) in [
        ("no loop", json!({ "loop": false })),
        ("paused", json!({ "paused": true })),
        ("the held end of a media input", json!({ "start": 3.96 })),
    ] {
        let mut other = live.clone();
        other.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        assert_eq!(Round::of(&other, 10.0), None, "{why}");
    }
    assert_eq!(Round::of(&json!({ "loop": true }), 0.0), None, "no known end");
}

#[test]
fn a_held_transport_pauses_a_playing_graph_only() {
    assert_eq!(effective(gst::State::Playing, true), gst::State::Paused);
    assert_eq!(effective(gst::State::Playing, false), gst::State::Playing);
    assert_eq!(effective(gst::State::Null, true), gst::State::Null);
    let mut follow = Follow::new(json!({ "paused": false }));
    assert!(!follow.holds());
    follow.at_end = true;
    assert!(follow.holds());
    assert!(Follow::new(json!({ "paused": true })).holds());
}
