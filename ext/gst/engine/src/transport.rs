//! Transport following (PLAYOUT §2.3 "Transport", T14). A Producer with a `gst.producer.<id>.transport` key plays
//! its media at the position the record names on the hub clock: the record has the shape and meaning of
//! `public/media-channel.js` (`{ paused, position, startedAt, speed, loop, start, end, duration? }`), and the
//! target is computed with the Rust ports of `mediaElapsed`, `mediaLimit` and `mediaEnded` below, which match
//! `test/vectors/transport.json`.
//!
//! The domain engine (`domain.rs`) owns one `Follow` per transport key and drives it: a seek (`FLUSH |
//! ACCURATE`) on a change of `paused`, `position`, `startedAt` or `speed`, an optional drift check every 500 ms
//! (`config.transportDrift`, off by default), and
//! the limit (a loop wraps to `start`, otherwise the Producer holds its last frame). This module holds the
//! arithmetic and the few GStreamer calls a seek is made of.
//!
//! **Hub time on the pipeline.** The pipelines share one base time and run with `start-time = NONE`, so a
//! flushing seek starts the new segment at running time 0, which is long past. The sinks' sink pads get an
//! offset instead: the running time of the hub instant the seek target belongs to. A buffer at media second
//! `p` after a seek to `s` at rate `r` then runs at `offset + (p − s) / r`, which is exactly when the hub
//! clock reaches the instant `mediaElapsed` gives `p` for.

use gst::prelude::*;
use gstreamer as gst;
use serde_json::Value as Json;

use crate::tween::Timeline;

/// The drift (s) between the actual and the target position past which the drift check seeks again (when
/// `config.transportDrift` is on).
pub const DRIFT_LIMIT: f64 = 0.25;

/// A tick writes the status when the position has moved this far (s) from the one last written.
pub const STATUS_STEP: f64 = 0.25;

/// How often (ms) the transport ticks run while a transport key exists: they report the position, and (when
/// `transportDrift` is on) they check the drift.
pub const CHECK_MS: u64 = 500;

/// A seek aims this far (ms) ahead of now: the target frame is decoded and prerolled before its instant,
/// so it is shown on time instead of late.
pub const LEAD_MS: f64 = 100.0;

/// A seek to the limit lands this far (s) before it, so an accurate seek decodes the last frame rather than
/// nothing (a segment that starts at the end is empty).
const END_MARGIN: f64 = 0.001;

/// The fields a change of which seeks (§2.3).
const SEEK_FIELDS: [&str; 4] = ["paused", "position", "startedAt", "speed"];

// ---- the ports of public/media-channel.js ------------------------------------------------------------------

/// JavaScript's `Number(value)` for a JSON value (`undefined` for a missing field): NaN for a missing field,
/// an object or an array; 0 for null, false and an empty string; a string parses as a decimal number.
pub fn js_number(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(b)) => f64::from(u8::from(*b)),
        Some(Json::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Json::String(s)) => {
            let s = s.trim();
            if s.is_empty() {
                0.0
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
        Some(Json::Array(_) | Json::Object(_)) => f64::NAN,
    }
}

/// JavaScript truthiness of a JSON field (a missing field is `undefined`, falsy).
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Json::String(s)) => !s.is_empty(),
        Some(Json::Array(_) | Json::Object(_)) => true,
    }
}

/// `Number(x) || 0`.
fn number_or_zero(value: Option<&Json>) -> f64 {
    let n = js_number(value);
    if n.is_nan() { 0.0 } else { n }
}

/// The record's field, `undefined` when it is not an object (`live || {}`).
fn field<'a>(live: &'a Json, name: &str) -> Option<&'a Json> {
    live.as_object().and_then(|object| object.get(name))
}

/// `mediaLimit(live, fallbackDuration)`: the out point (the trim end when it is after the trim in, else the
/// duration, the loaded media's when known), 0 when there is none after `start`.
pub fn media_limit(live: &Json, fallback_duration: f64) -> f64 {
    let start = number_or_zero(field(live, "start")).max(0.0);
    let end = number_or_zero(field(live, "end")).max(0.0);
    let duration = if fallback_duration > 0.0 {
        fallback_duration
    } else {
        number_or_zero(field(live, "duration")).max(0.0)
    };
    let mut limit = if end > start { end } else { duration };
    if duration > 0.0 && limit > duration {
        limit = duration;
    }
    if limit > start { limit } else { 0.0 }
}

/// The playback rate of a record: `speed` clamped to 0.25–4, 1 when it is not a number.
pub fn media_rate(live: &Json) -> f64 {
    let speed = js_number(field(live, "speed"));
    if speed.is_finite() {
        speed.clamp(0.25, 4.0)
    } else {
        1.0
    }
}

/// Whether the record holds its position (`blank || paused`).
pub fn media_held(live: &Json) -> bool {
    truthy(field(live, "blank")) || truthy(field(live, "paused"))
}

/// `mediaElapsed(live, now, fallbackDuration)`: the media second at hub time `now` (ms).
pub fn media_elapsed(live: &Json, now: f64, fallback_duration: f64) -> f64 {
    let position = js_number(field(live, "position"));
    let base = if position.is_finite() { position } else { 0.0 };
    if media_held(live) {
        return base.max(0.0);
    }
    let origin = js_number(field(live, "startedAt"));
    if !origin.is_finite() || origin <= 0.0 {
        return base.max(0.0);
    }
    let mut elapsed = base + ((now - origin).max(0.0) / 1000.0) * media_rate(live);
    let start = number_or_zero(field(live, "start")).max(0.0);
    let limit = media_limit(live, fallback_duration);
    if start > 0.0 && elapsed < start {
        elapsed = start;
    }
    if limit > start && elapsed >= limit {
        elapsed = if truthy(field(live, "loop")) {
            start + ((elapsed - start) % (limit - start))
        } else {
            limit
        };
    }
    elapsed.max(0.0)
}

/// `mediaEnded(live, now, fallbackDuration)`: a non-looping item with a file has reached its out point.
/// (As in the JS, the playing case reads `mediaElapsed` without the fallback duration.) The engine itself
/// uses `at_limit`, because a transport record has no `file`; this port is kept with the vectors.
#[cfg_attr(not(test), allow(dead_code))]
pub fn media_ended(live: &Json, now: f64, fallback_duration: f64) -> bool {
    if !truthy(field(live, "file")) || truthy(field(live, "loop")) {
        return false;
    }
    let limit = media_limit(live, fallback_duration);
    if limit.is_nan() || limit <= 0.0 {
        return false;
    }
    let at = if truthy(field(live, "paused")) {
        number_or_zero(field(live, "position")).max(0.0)
    } else {
        media_elapsed(live, now, 0.0)
    };
    at >= limit - 1e-3
}

// ---- following ---------------------------------------------------------------------------------------------

/// Whether a new record must seek: a first record, or a change of `paused`, `position`, `startedAt` or
/// `speed`. The other fields (`loop`, `start`, `end`, `duration`) are taken by the drift check (when enabled)
/// and the limit.
pub fn seeks(old: Option<&Json>, new: &Json) -> bool {
    let Some(old) = old else {
        return true;
    };
    SEEK_FIELDS
        .iter()
        .any(|name| field(old, name) != field(new, name))
}

/// Whether the record is at its limit at hub time `now`: not looping, with a limit, and the target there.
/// (The engine's `mediaEnded`: a transport has no `file`, and the loaded duration counts.)
pub fn at_limit(live: &Json, now: f64, duration: f64) -> bool {
    let limit = media_limit(live, duration);
    !truthy(field(live, "loop"))
        && limit > 0.0
        && media_elapsed(live, now, duration) >= limit - 1e-3
}

/// The drift (s) of `actual` from `target`. While a loop plays, across its boundary the raw difference is
/// a whole cycle, so the phase is compared instead (the rule of `mediaSync`).
pub fn drift(live: &Json, target: f64, actual: f64, duration: f64) -> f64 {
    let mut drift = target - actual;
    let start = number_or_zero(field(live, "start")).max(0.0);
    let limit = media_limit(live, duration);
    if !media_held(live) && truthy(field(live, "loop")) && limit > start {
        let span = limit - start;
        drift = ((drift % span) + span) % span;
        if drift > span / 2.0 {
            drift -= span;
        }
    }
    drift
}

/// One seek: where the media goes, at which rate, where it stops, the running-time offset of the sinks,
/// and whether the graph holds still (paused, or at the limit without a loop).
#[derive(Debug, Clone, PartialEq)]
pub struct Seek {
    /// The media second to seek to.
    pub position: f64,
    pub rate: f64,
    /// The segment stop (the limit), so the out point ends the stream; `None` without a limit.
    pub stop: Option<f64>,
    /// The running time (ns) the target position belongs to: the sinks' pad offset.
    pub offset: i64,
    /// The record is paused (or blank): the graph pauses on the target frame.
    pub held: bool,
    /// The target is at the limit and the record does not loop: the graph holds the last frame.
    pub at_end: bool,
}

/// The seek for `live` at hub time `now` (ms) on `timeline`, with the loaded `duration` (0 when unknown).
pub fn plan(live: &Json, now: f64, duration: f64, timeline: &Timeline) -> Seek {
    let at = now + LEAD_MS;
    let limit = media_limit(live, duration);
    let mut position = media_elapsed(live, at, duration);
    let at_end = at_limit(live, at, duration);
    if limit > 0.0 {
        position = position.min(limit - END_MARGIN);
    }
    Seek {
        position: position.max(0.0),
        rate: media_rate(live),
        stop: (limit > 0.0).then_some(limit),
        offset: timeline.running_ns(at),
        held: media_held(live),
        at_end,
    }
}

/// One Producer's transport as the domain engine follows it.
#[derive(Debug, Clone)]
pub struct Follow {
    /// The record as last written.
    pub record: Json,
    /// The tick chain this follower runs: a tick of another epoch is dropped. Every seek starts a new chain.
    pub epoch: u64,
    /// When the current chain's next tick is due.
    pub next_tick: tokio::time::Instant,
    /// A seek waits for the graph: no pipeline yet, a state change under way, or no hub clock sample.
    pub pending: bool,
    /// The sinks' pad offset of the last seek, applied again to sinks a change adds.
    pub offset: Option<i64>,
    /// Not looping and at the limit: the graph holds its last frame (PAUSED) and the status says `eos`.
    pub at_end: bool,
    /// The position (s) in the last status written, and whether one has been written since the last seek.
    pub written: Option<f64>,
    pub written_since_seek: bool,
    /// The duration (s) in the last status written.
    pub duration: Option<f64>,
}

impl Follow {
    pub fn new(record: Json) -> Self {
        Self {
            record,
            epoch: 0,
            next_tick: tokio::time::Instant::now(),
            pending: true,
            offset: None,
            at_end: false,
            written: None,
            written_since_seek: false,
            duration: None,
        }
    }

    /// The graph holds still: the record is paused (or blank), or it has stopped at its limit.
    pub fn holds(&self) -> bool {
        media_held(&self.record) || self.at_end
    }
}

/// The GStreamer state a graph runs at: the spec's, except PLAYING becomes PAUSED while the transport holds.
pub fn effective(target: gst::State, holds: bool) -> gst::State {
    if holds && target == gst::State::Playing {
        gst::State::Paused
    } else {
        target
    }
}

fn seconds(time: gst::ClockTime) -> f64 {
    time.nseconds() as f64 / 1e9
}

fn clock_time(seconds: f64) -> gst::ClockTime {
    gst::ClockTime::from_nseconds((seconds.max(0.0) * 1e9).round() as u64)
}

/// The media position (s) the pipeline reports.
pub fn position(pipeline: &gst::Pipeline) -> Option<f64> {
    pipeline.query_position::<gst::ClockTime>().map(seconds)
}

/// The media duration (s) the pipeline reports.
pub fn duration(pipeline: &gst::Pipeline) -> Option<f64> {
    pipeline
        .query_duration::<gst::ClockTime>()
        .map(seconds)
        .filter(|duration| *duration > 0.0)
}

/// Gives the sink pads of every sink of the pipeline the running-time offset `offset` (ns).
pub fn set_offset(pipeline: &gst::Pipeline, offset: i64) {
    for sink in pipeline.iterate_sinks().into_iter().filter_map(Result::ok) {
        for pad in sink.sink_pads() {
            pad.set_offset(offset);
        }
    }
}

/// Moves the pipeline to `seek`: the sinks' offset, then a flushing, accurate seek at its rate, with the
/// limit as the segment stop.
pub fn seek(pipeline: &gst::Pipeline, seek: &Seek) -> anyhow::Result<()> {
    set_offset(pipeline, seek.offset);
    let (stop_type, stop) = match seek.stop {
        Some(stop) => (gst::SeekType::Set, Some(clock_time(stop))),
        None => (gst::SeekType::None, gst::ClockTime::NONE),
    };
    pipeline
        .seek(
            seek.rate,
            gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE,
            gst::SeekType::Set,
            Some(clock_time(seek.position)),
            stop_type,
            stop,
        )
        .map_err(|err| anyhow::anyhow!("the seek to {:.3} s failed: {err}", seek.position))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `test/vectors/transport.json`, written by `test/vectors/gen.mjs` from `public/media-channel.js`.
    fn vectors() -> Vec<Json> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../test/vectors/transport.json"
        );
        let text = std::fs::read_to_string(path).expect("test/vectors/transport.json");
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
}
