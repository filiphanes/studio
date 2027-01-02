//! Transport following. A Producer with a `gst/producer/<id>/transport` key plays
//! its media at the position the record names on the hub clock: the record has the shape and meaning of
//! `public/media-channel.js` (`{ paused, position, startedAt, speed, loop, start, end, duration? }`), and the
//! target is computed with the Rust ports of `mediaElapsed`, `mediaLimit` and `mediaEnded` below, which match
//! `ext/playout/test/transport.json`.
//!
//! The domain engine (`domain.rs`) owns one `Follow` per transport key and drives it: a seek (`FLUSH |
//! ACCURATE`) on a change of `paused`, `position`, `startedAt` or `speed`, an optional drift check every 500 ms
//! (`config.transportDrift`, off by default), and
//! the limit (a loop wraps to `start`, otherwise the Producer holds its last frame). This module holds the
//! arithmetic and the few GStreamer calls a seek is made of.
//!
//! **A loop has no gap.** A flush at the limit would throw away what is decoded and start over, which shows as a pause.
//! A playing loop is a chain of [`Round`]s instead: segment seeks, of which the demuxer says when it has read the last
//! one to its end (`SEGMENT_DONE`, well before it has played), and the next follows it without a flush
//! (`Producer::play_round`). Running time goes on across the rounds, so each ends exactly when `mediaElapsed` wraps.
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

/// A loop shorter than this (s) is not played in rounds: several would be on their way at any time, and a change of the
/// record would wait behind them. Playout holds the end of a media input by looping its last 40 ms.
const MIN_ROUND: f64 = 0.5;

/// How much later (s) than due the next `SEGMENT_DONE` may come before the loop is taken for stuck.
pub const ROUND_GRACE: f64 = 2.0;

/// The fields a change of which seeks.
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

/// One pass of a loop that plays without a gap: from `start` to `stop` (media seconds) at `rate`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Round {
    pub start: f64,
    pub stop: f64,
    pub rate: f64,
}

impl Round {
    /// The rounds `live` plays, or None when it does not loop, is held, or has no known end.
    pub fn of(live: &Json, duration: f64) -> Option<Self> {
        let round = Self {
            start: number_or_zero(field(live, "start")).max(0.0),
            stop: media_limit(live, duration),
            rate: media_rate(live),
        };
        (truthy(field(live, "loop")) && !media_held(live) && round.seconds() >= MIN_ROUND).then_some(round)
    }

    /// How long it plays.
    pub fn seconds(&self) -> f64 {
        (self.stop - self.start) / self.rate
    }

    /// Whether both wrap at the same points: a length measured anew may differ in its last digits.
    pub fn same(&self, other: &Self) -> bool {
        [(self.start, other.start), (self.stop, other.stop), (self.rate, other.rate)].iter().all(|(a, b)| (a - b).abs() < 1e-3)
    }
}

/// The round a Producer is in.
#[derive(Debug, Clone, Copy)]
pub struct Playing {
    pub round: Round,
    /// The number of its seek. A `SEGMENT_DONE` with a lower one is of a round that a later seek has thrown away.
    pub seqnum: gst::Seqnum,
    /// When its `SEGMENT_DONE` has to have come.
    pub due: tokio::time::Instant,
}

impl Playing {
    /// `round`, whose start plays in `after` seconds (it has when that is negative).
    pub fn new(round: Round, seqnum: gst::Seqnum, after: f64) -> Self {
        let wait = (after + round.seconds() + ROUND_GRACE).max(0.0);
        Self { round, seqnum, due: tokio::time::Instant::now() + std::time::Duration::from_secs_f64(wait) }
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
    /// Seeks the pipeline refused in a row (`Engine::seek_transport` retries the first few soon).
    pub refused: u32,
    /// The sinks' pad offset of the last seek, applied again to sinks a change adds.
    pub offset: Option<i64>,
    /// Not looping and at the limit: the graph holds its last frame (PAUSED) and the status says `eos`.
    pub at_end: bool,
    /// The position (s) in the last status written, and whether one has been written since the last seek.
    pub written: Option<f64>,
    pub written_since_seek: bool,
    /// The duration (s) in the last status written.
    pub duration: Option<f64>,
    /// The round of the loop that is being read, while it plays without a gap.
    pub playing: Option<Playing>,
    /// Its rounds did not fit together: it loops by a flushing seek from the limit, with a short pause.
    pub plain: bool,
}

impl Follow {
    pub fn new(record: Json) -> Self {
        Self {
            record,
            epoch: 0,
            next_tick: tokio::time::Instant::now(),
            pending: true,
            refused: 0,
            offset: None,
            at_end: false,
            written: None,
            written_since_seek: false,
            duration: None,
            playing: None,
            plain: false,
        }
    }

    /// The graph holds still: the record is paused (or blank), or it has stopped at its limit.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn holds(&self) -> bool {
        media_held(&self.record) || self.at_end
    }
}

/// A seek event on the time line from `start` to `stop`.
pub fn seek_event(rate: f64, flags: gst::SeekFlags, start: f64, stop: Option<f64>) -> gst::Event {
    let (stop_type, stop) = match stop {
        Some(stop) => (gst::SeekType::Set, Some(clock_time(stop))),
        None => (gst::SeekType::None, gst::ClockTime::NONE),
    };
    gst::event::Seek::new(rate, flags, gst::SeekType::Set, Some(clock_time(start)), stop_type, stop)
}

/// The start of the last frame before `limit`, as a seek target.
pub fn last_frame(limit: f64) -> f64 {
    (limit - END_MARGIN).max(0.0)
}

/// The GStreamer state a graph runs at: the spec's, except PLAYING becomes PAUSED while the transport holds.
pub fn effective(target: gst::State, holds: bool) -> gst::State {
    if holds && target == gst::State::Playing {
        gst::State::Paused
    } else {
        target
    }
}

pub fn clock_time(seconds: f64) -> gst::ClockTime {
    gst::ClockTime::from_nseconds((seconds.max(0.0) * 1e9).round() as u64)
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
#[path = "tests/transport.rs"]
mod tests;
