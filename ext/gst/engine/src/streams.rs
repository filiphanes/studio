//! Meters and loudness: the high-rate streams a channel publishes on the bus.
//!
//! - A **meter** lists `level` elements: they post their levels every 40 ms, the channel's bus watch collects
//!   them (`Meter`) and publishes one packed frame every 40 ms (25 Hz), four bytes per element.
//! - **Loudness** reads a `stromdsp-meter`'s message and publishes the JSON shape.
//!
//! Frames go through the bounded stream queue and are dropped when it is full, never queued for a slow
//! connection.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use gstreamer as gst;
use serde::Deserialize;

use crate::kv::Publish;

/// A meter: one frame of `[peakL, peakR, rmsL, rmsR]` per listed `level` element, published on `subject`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MeterSpec {
    pub subject: String,
    pub elements: Vec<String>,
}

/// The level elements' message interval and the meter's frame period: 40 ms (25 Hz).
pub const METER_PERIOD: Duration = Duration::from_millis(40);

/// A `stromdsp-meter` element publishes its loudness message as this JSON shape on `subject` at the
/// element's interval (2 Hz by default). `element` is the element the spec belongs to; when it is missing the
/// channel's element name is used.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct LoudnessSpec {
    pub subject: String,
    #[serde(default)]
    pub element: Option<String>,
    #[serde(default = "default_loudness_interval")]
    pub interval: u64,
}

fn default_loudness_interval() -> u64 {
    500
}

/// A loudness stream of one running channel: the element to read and the subject to publish on.
#[derive(Debug, Clone, PartialEq)]
pub struct Loudness {
    pub element: String,
    pub subject: String,
}

impl Loudness {
    /// The loudness stream of `element` (its `loudness` spec). A spec with an `element` names another meter;
    /// the graph builder always names its own element.
    pub fn new(element: &str, spec: &LoudnessSpec) -> Self {
        Self {
            element: spec.element.clone().unwrap_or_else(|| element.to_string()),
            subject: spec.subject.clone(),
        }
    }

    /// The JSON payload of a `stromdsp-meter` element message. Silence is −200 from the element and is
    /// kept; missing fields are left out rather than written as NaN.
    pub fn payload(&self, structure: &gst::StructureRef, now_ms: f64) -> Option<serde_json::Value> {
        let f = |name: &str| structure.get::<f64>(name).ok();
        let array = |name: &str| -> Option<Vec<f64>> {
            let values = structure.get::<gst::glib::ValueArray>(name).ok()?;
            values.iter().map(|value| value.get::<f64>().ok()).collect()
        };
        let mut out = serde_json::Map::new();
        for (field, name) in [
            ("momentary", "momentary"),
            ("shortTerm", "short-term"),
            ("integrated", "integrated"),
            ("range", "loudness-range"),
            ("truePeak", "true-peak-max"),
            ("samplePeak", "sample-peak-max"),
            ("correlation", "correlation"),
        ] {
            if let Some(value) = f(name) {
                out.insert(field.to_string(), serde_json::json!(value));
            }
        }
        if let Some(rms) = array("rms") {
            out.insert("rms".to_string(), serde_json::json!(rms));
        }
        if let Ok(channels) = structure.get::<i32>("channels") {
            out.insert("channels".to_string(), serde_json::json!(channels));
        }
        out.insert("time".to_string(), serde_json::json!(now_ms));
        Some(serde_json::Value::Object(out))
    }
}

/// How often a channel publishes its frame gauge (`gst/channel/<id>/@stats`).
pub const STATS_PERIOD: Duration = Duration::from_secs(1);

/// How many frame intervals the gauge averages over: two seconds at 30 fps. A single raw gap between two
/// frames is mostly the operating system's scheduler waking the compositor late or early; an average over
/// this many frames drops that noise but keeps a real stall, which owes its time to every later frame in the
/// window.
pub const STALL_WINDOW: usize = 60;

/// The arrival intervals of a channel's programme frames, kept as the worst average over
/// [`STALL_WINDOW`] consecutive frames. Fed by a pad probe on the channel's video output, read by its bus
/// watch once a second (published on `gst/channel/<id>/@stats`).
pub struct FrameStats {
    started: Instant,
    /// The arrival of the last frame, for the interval to the next one.
    last: Option<Instant>,
    /// The intervals of the current window, oldest first.
    window: VecDeque<Duration>,
    sum: Duration,
    frames: u64,
    /// The worst [`STALL_WINDOW`]-frame average seen, once a whole window has been.
    worst: Option<f64>,
}

impl Default for FrameStats {
    fn default() -> Self {
        Self::new(Instant::now())
    }
}

impl FrameStats {
    pub fn new(started: Instant) -> Self {
        Self {
            started,
            last: None,
            window: VecDeque::with_capacity(STALL_WINDOW),
            sum: Duration::ZERO,
            frames: 0,
            worst: None,
        }
    }

    /// One programme frame arrived.
    pub fn record(&mut self, now: Instant) {
        self.frames += 1;
        let Some(last) = self.last.replace(now) else {
            return;
        };
        let interval = now.saturating_duration_since(last);
        self.sum += interval;
        self.window.push_back(interval);
        if self.window.len() > STALL_WINDOW
            && let Some(old) = self.window.pop_front()
        {
            self.sum -= old;
        }
        if self.window.len() == STALL_WINDOW {
            let average = self.average_ms();
            self.worst = Some(self.worst.map_or(average, |worst| worst.max(average)));
        }
    }

    /// The average interval of the current window in ms (the last frames when it is not full yet).
    fn average_ms(&self) -> f64 {
        if self.window.is_empty() {
            return 0.0;
        }
        self.sum.as_secs_f64() * 1000.0 / self.window.len() as f64
    }

    /// The gauge as the `@stats` payload: the frames seen and their rate since the channel started, the
    /// average interval of the last window, and the worst such average (null until a window is full).
    pub fn snapshot(&self, now: Instant) -> serde_json::Value {
        let elapsed = now.saturating_duration_since(self.started).as_secs_f64();
        let round = |value: f64| (value * 10.0).round() / 10.0;
        serde_json::json!({
            "frames": self.frames,
            "fps": if elapsed > 0.0 { round(self.frames as f64 / elapsed) } else { 0.0 },
            "intervalMs": round(self.average_ms()),
            "worstMs": self.worst.map(round),
            "window": self.window.len(),
            "since": (elapsed * 1000.0).round() as u64,
        })
    }
}

/// A level element that has not posted for this long reads as silence.
const METER_STALE: Duration = Duration::from_millis(120);

/// One level in dBFS as a meter byte: `round(clamp((dB + 60) / 60, 0, 1) × 255)`; NaN (and silence, which
/// is far below -60 dB) is 0.
pub fn db_byte(db: f64) -> u8 {
    if db.is_nan() {
        return 0;
    }
    (((db + 60.0) / 60.0).clamp(0.0, 1.0) * 255.0).round() as u8
}

/// The levels of one `level` message: `[peakL, peakR, rmsL, rmsR]` in dB. A mono source reads channel 0
/// for both sides.
pub fn level_db(structure: &gst::StructureRef) -> Option<[f64; 4]> {
    let channels = |field: &str| -> Option<(f64, f64)> {
        let values = structure.get::<gst::glib::ValueArray>(field).ok()?;
        let left = values.first()?.get::<f64>().ok()?;
        let right = values
            .get(1)
            .and_then(|value| value.get::<f64>().ok())
            .unwrap_or(left);
        Some((left, right))
    };
    let (peak_l, peak_r) = channels("peak")?;
    let (rms_l, rms_r) = channels("rms")?;
    Some([peak_l, peak_r, rms_l, rms_r])
}

/// The meter of a running channel: the last levels of each listed element, sampled into a frame at 25 Hz by
/// the channel's bus watch.
pub struct Meter {
    subject: String,
    elements: Vec<String>,
    last: Vec<Option<(Instant, [f64; 4])>>,
    /// Whether the last frame published carried any level (so one silent frame follows the end).
    sounding: bool,
}

impl Meter {
    pub fn new(spec: &MeterSpec) -> Self {
        Self {
            subject: spec.subject.clone(),
            elements: spec.elements.clone(),
            last: vec![None; spec.elements.len()],
            sounding: false,
        }
    }

    /// Takes the levels of a `level` message from `element`, if this meter lists it.
    pub fn update(&mut self, element: &str, levels: [f64; 4], now: Instant) {
        for (listed, slot) in self.elements.iter().zip(&mut self.last) {
            if listed == element {
                *slot = Some((now, levels));
            }
        }
    }

    /// The frame to publish now: `None` while no listed element has posted recently, except for one last
    /// silent frame after the levels stop (so the meters fall to zero instead of freezing).
    pub fn frame(&mut self, now: Instant) -> Option<Publish> {
        let mut fresh = false;
        for slot in &self.last {
            if matches!(slot, Some((at, _)) if now.saturating_duration_since(*at) <= METER_STALE) {
                fresh = true;
                break;
            }
        }
        if !fresh && !self.sounding {
            return None;
        }
        self.sounding = fresh;
        // One pass, one allocation: four bytes per listed element, pushed straight into the payload. The old
        // code built a `Vec<[f64; 4]>` every 40 ms before packing it, which was two allocations and two passes
        // for a frame that is at most a few hundred bytes.
        let mut payload = Vec::with_capacity(self.last.len() * 4);
        for slot in &self.last {
            match slot {
                Some((at, levels)) if now.saturating_duration_since(*at) <= METER_STALE => {
                    for &db in levels {
                        payload.push(db_byte(db));
                    }
                }
                _ => payload.extend_from_slice(&[0, 0, 0, 0]),
            }
        }
        Some(Publish::bytes(self.subject.clone(), payload))
    }
}

#[cfg(test)]
#[path = "tests/streams.rs"]
mod tests;
