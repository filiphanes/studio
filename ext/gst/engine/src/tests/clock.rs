use super::*;

#[test]
fn the_hub_is_at_the_middle_of_the_round_trip() {
    // Sent at 100 ms, received at 110 ms; the hub answered 1000 ms, which is taken to be at 105 ms.
    let s = sample_from(100.0, 110.0, 1000.0);
    assert_eq!(s.rtt_ms, 10.0);
    assert_eq!(s.offset_ms, 895.0);
    assert_eq!(105.0 + s.offset_ms, 1000.0);
    // On receipt the hub has moved on by half the round trip.
    assert_eq!(110.0 + s.offset_ms, 1005.0);
}

#[test]
fn the_best_sample_is_the_lowest_round_trip_of_the_window() {
    let mut window = ClockWindow::default();
    for (rtt_ms, offset_ms) in [(20.0, 1.0), (10.0, 2.0), (30.0, 3.0)] {
        window.push(ClockSample { offset_ms, rtt_ms });
    }
    assert_eq!(
        window.best(),
        Some(ClockSample {
            offset_ms: 2.0,
            rtt_ms: 10.0
        })
    );
    // The best sample leaves the window once WINDOW newer ones have arrived.
    for i in 0..WINDOW {
        window.push(ClockSample {
            offset_ms: 100.0 + i as f64,
            rtt_ms: 50.0,
        });
    }
    assert_eq!(window.best().map(|s| s.rtt_ms), Some(50.0));
    // On a tie the older sample is kept.
    assert_eq!(window.best().map(|s| s.offset_ms), Some(100.0));
}

#[test]
fn hub_time_maps_to_running_time_through_the_offset_and_the_base_time() {
    let s = sample_from(100.0, 110.0, 1000.0);
    // Hub 1005 is local 110 ms. With the base time at local 10 ms, the running time is 100 ms.
    assert_eq!(
        hub_ms_to_running_time(1005.0, s.offset_ms, 10_000_000),
        100_000_000
    );
    // Hub 1000 is local 105 ms. With the base time at local 200 ms, it lies before the base time.
    assert_eq!(
        hub_ms_to_running_time(1000.0, s.offset_ms, 200_000_000),
        -95_000_000
    );
}

#[test]
fn a_reply_carries_the_time_and_the_master() {
    let v = serde_json::json!({ "t": 1234.5, "by": "abc" });
    assert_eq!(parse_reply(&v), Some((1234.5, "abc".to_string())));
    assert_eq!(parse_reply(&serde_json::json!(1234.5)), None, "a bare number is no clock/time reply");
}

#[test]
fn clearing_the_window_forgets_the_old_master() {
    let mut w = ClockWindow::default();
    w.push(sample_from(0.0, 2.0, 100.0));
    w.clear();
    assert_eq!(w.best(), None);
}
