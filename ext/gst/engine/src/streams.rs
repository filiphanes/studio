//! Taps and meters (PLAYOUT §2.3, T15): the high-rate streams a channel publishes on the bus.
//!
//! - A **tap** is an `appsink` with a `tap`: the engine puts a throttle and scaler chain in front of it
//!   (leaky queue → `videorate` → framerate caps → `videoscale` → width caps → `videoconvert` → `jpegenc`)
//!   and publishes every JPEG it receives on the tap's subject as raw bytes.
//! - A **meter** lists `level` elements: they post their levels every 40 ms, the channel's bus watch collects
//!   them (`Meter`) and publishes one packed frame every 40 ms (25 Hz), four bytes per element.
//!
//! Both are streams: frames go through the bounded stream queue (`kv::send_stream`) and are dropped when it
//! is full, never queued for a slow connection.

use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, ensure};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use serde::Deserialize;

use crate::kv::{Publish, Streams, send_stream};

/// A tap on an `appsink`: JPEG frames at `fps`, scaled to `width` (the height follows the aspect ratio).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct TapSpec {
    pub subject: String,
    #[serde(default = "jpeg")]
    pub kind: String,
    #[serde(default = "two")]
    pub fps: f64,
    #[serde(default)]
    pub width: Option<u32>,
}

fn jpeg() -> String {
    "jpeg".to_string()
}

fn two() -> f64 {
    2.0
}

/// A meter: one frame of `[peakL, peakR, rmsL, rmsR]` per listed `level` element, published on `subject`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MeterSpec {
    pub subject: String,
    pub elements: Vec<String>,
}

/// The level elements' message interval and the meter's frame period: 40 ms (25 Hz).
pub const METER_PERIOD: Duration = Duration::from_millis(40);

/// ST03: a `stromdsp-meter` element publishes its loudness message as this JSON shape on `subject` at the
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

    /// The JSON payload of a `stromdsp-meter` element message (ST03). Silence is −200 from the element and is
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

/// Readies a loudness meter: it must be a `stromdsp-meter`, its subject valid, and its interval the spec's.
pub fn configure_loudness(bin: &gst::Bin, name: &str, spec: &LoudnessSpec) -> anyhow::Result<()> {
    ensure!(
        valid_subject(&spec.subject),
        "{name}: loudness subject \"{}\" is not a subject",
        spec.subject
    );
    let element = bin
        .by_name(name)
        .ok_or_else(|| anyhow!("{name}: no element"))?;
    let factory = element.factory().map(|f| f.name().to_string());
    ensure!(
        factory.as_deref() == Some("stromdsp-meter"),
        "{name}: loudness needs a stromdsp-meter, not {}",
        factory.as_deref().unwrap_or("an unknown element")
    );
    ensure!(
        (10..=60_000).contains(&spec.interval),
        "{name}: loudness interval {} ms is not 10..60000",
        spec.interval
    );
    // The element's `interval` prop is set at construction (`channel.rs` writes it); re-setting it here
    // after construction deadlocks in the plugin, so only its declaration is checked.
    element
        .find_property("interval")
        .ok_or_else(|| anyhow!("{name}: stromdsp-meter has no interval property"))?;
    Ok(())
}

/// A level element that has not posted for this long reads as silence.
const METER_STALE: Duration = Duration::from_millis(120);

/// Whether `subject` can be published to: dot-separated tokens, none empty, no wildcard or whitespace.
pub fn valid_subject(subject: &str) -> bool {
    !subject.is_empty()
        && subject.split('.').all(|token| {
            !token.is_empty()
                && !token
                    .chars()
                    .any(|c| c.is_whitespace() || c == '*' || c == '>')
        })
}

/// Puts the tap chain in front of `sink` (an `appsink` already in `bin`) and has the sink publish what it
/// receives. Returns the head of the chain: the links that target the tapped element go there.
pub fn tap(
    bin: &gst::Bin,
    name: &str,
    sink: &gst::Element,
    tap: &TapSpec,
    streams: &Streams,
) -> anyhow::Result<gst::Element> {
    let factory = sink.factory().map(|f| f.name().to_string());
    ensure!(
        factory.as_deref() == Some("appsink"),
        "{name}: a tap needs an appsink, not {}",
        factory.as_deref().unwrap_or("an unknown element")
    );
    ensure!(
        tap.kind == "jpeg",
        "{name}: tap kind \"{}\" is not jpeg",
        tap.kind
    );
    ensure!(
        valid_subject(&tap.subject),
        "{name}: tap subject \"{}\" is not a subject",
        tap.subject
    );
    ensure!(
        tap.fps.is_finite() && tap.fps > 0.0,
        "{name}: tap fps {} is not above 0",
        tap.fps
    );
    let rate = gst::Fraction::approximate_f64(tap.fps)
        .ok_or_else(|| anyhow!("{name}: tap fps {} has no fraction", tap.fps))?;

    let make = |factory: &str, part: &str| {
        gst::ElementFactory::make(factory)
            .name(format!("{name}-tap-{part}"))
            .build()
            .map_err(|_| anyhow!("{name}: the tap needs the element factory \"{factory}\""))
    };
    // A leaky queue: the tap never holds back the branch it hangs on.
    let queue = make("queue", "queue")?;
    queue.set_property_from_str("leaky", "downstream");
    queue.set_property("max-size-buffers", 1u32);
    queue.set_property("max-size-bytes", 0u32);
    queue.set_property("max-size-time", 0u64);
    let videorate = make("videorate", "rate")?;
    videorate.set_property("drop-only", true);
    videorate.set_property("skip-to-first", true);
    let rate_caps = make("capsfilter", "rate-caps")?;
    rate_caps.set_property(
        "caps",
        gst::Caps::builder("video/x-raw")
            .field("framerate", rate)
            .build(),
    );
    let mut chain = vec![queue, videorate, rate_caps];
    if let Some(width) = tap.width {
        let width = i32::try_from(width).context("tap width")?;
        let scale = make("videoscale", "scale")?;
        // Bilinear (1) is plenty for preview thumbnails and much faster than sharper taps on 4K inputs.
        scale.set_property_from_str("method", "bilinear");
        let size_caps = make("capsfilter", "size-caps")?;
        size_caps.set_property(
            "caps",
            gst::Caps::builder("video/x-raw")
                .field("width", width)
                .field("pixel-aspect-ratio", gst::Fraction::new(1, 1))
                .build(),
        );
        chain.push(scale);
        chain.push(size_caps);
    }
    chain.push(make("videoconvert", "convert")?);
    let jpegenc = make("jpegenc", "jpegenc")?;
    jpegenc.set_property("quality", 80i32);
    chain.push(jpegenc);
    bin.add_many(&chain)
        .with_context(|| format!("{name}: cannot add the tap"))?;
    chain.push(sink.clone());
    gst::Element::link_many(&chain).with_context(|| format!("{name}: cannot link the tap"))?;

    sink.set_property("sync", false);
    sink.set_property("max-buffers", 1u32);
    sink.set_property("drop", true);
    let appsink = sink
        .downcast_ref::<gst_app::AppSink>()
        .ok_or_else(|| anyhow!("{name}: not an appsink"))?;
    let subject = tap.subject.clone();
    let streams = streams.clone();
    appsink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                if let Some(buffer) = sample.buffer()
                    && let Ok(map) = buffer.map_readable()
                {
                    send_stream(&streams, Publish::bytes(subject.clone(), map.to_vec()));
                }
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    Ok(chain[0].clone())
}

/// Readies the meter's `level` elements: each must be one, and posts its levels every 40 ms.
pub fn configure_meter(bin: &gst::Bin, name: &str, meter: &MeterSpec) -> anyhow::Result<()> {
    ensure!(
        valid_subject(&meter.subject),
        "{name}: meter subject \"{}\" is not a subject",
        meter.subject
    );
    ensure!(
        !meter.elements.is_empty(),
        "{name}: the meter lists no level element"
    );
    for listed in &meter.elements {
        let element = bin
            .by_name(listed)
            .ok_or_else(|| anyhow!("{name}: the meter lists \"{listed}\", which is no element"))?;
        let factory = element.factory().map(|f| f.name().to_string());
        ensure!(
            factory.as_deref() == Some("level"),
            "{name}: the meter lists \"{listed}\", which is not a level element"
        );
        element.set_property("post-messages", true);
        element.set_property("interval", METER_PERIOD.as_nanos() as u64);
    }
    Ok(())
}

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

/// Packs the levels of a meter's elements, in order, four bytes each.
pub fn pack_frame(levels: &[[f64; 4]]) -> Vec<u8> {
    levels.iter().flatten().map(|&db| db_byte(db)).collect()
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
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn decibels_pack_into_bytes() {
        assert_eq!(db_byte(0.0), 255);
        assert_eq!(db_byte(6.0), 255, "above full scale clamps");
        assert_eq!(db_byte(-60.0), 0);
        assert_eq!(db_byte(-90.0), 0, "below the floor clamps");
        assert_eq!(db_byte(-30.0), 128, "round(0.5 × 255)");
        assert_eq!(db_byte(-6.0), 230, "round(0.9 × 255)");
        assert_eq!(db_byte(f64::NAN), 0);
        assert_eq!(db_byte(f64::NEG_INFINITY), 0);
        assert_eq!(db_byte(-f64::MAX), 0);
        assert_eq!(
            pack_frame(&[[0.0, -60.0, -30.0, f64::NAN], [-6.0, -6.0, -90.0, 0.0]]),
            vec![255, 0, 128, 0, 230, 230, 0, 255]
        );
    }

    /// The levels of the first `level` message of a half-volume sine: mono, or panned hard left to stereo.
    fn first_level(stereo: bool) -> [f64; 4] {
        gst::init().unwrap();
        let pan = if stereo {
            "audiopanorama panorama=-1 method=simple ! "
        } else {
            ""
        };
        let pipeline = gst::parse::launch(&format!(
            "audiotestsrc num-buffers=20 volume=0.5 ! audio/x-raw,channels=1 ! {pan}\
             level post-messages=true interval=10000000 ! fakesink"
        ))
        .unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        let bus = pipeline.bus().unwrap();
        let levels = loop {
            let msg = bus
                .timed_pop_filtered(
                    gst::ClockTime::from_seconds(5),
                    &[gst::MessageType::Element],
                )
                .expect("a level message");
            if let Some(structure) = msg.structure()
                && structure.name() == "level"
            {
                break level_db(structure).expect("peak and rms");
            }
        };
        pipeline.set_state(gst::State::Null).unwrap();
        levels
    }

    #[test]
    fn a_level_message_reads_both_sides_and_mono_doubles_channel_zero() {
        let [peak_l, peak_r, rms_l, rms_r] = first_level(true);
        assert!(
            (peak_l + 6.0).abs() < 0.5,
            "a half-volume sine peaks at -6 dB: {peak_l}"
        );
        assert!(peak_r < -60.0, "the right side is silent: {peak_r}");
        assert!(rms_l < peak_l && rms_r < -60.0);
        let [peak_l, peak_r, rms_l, rms_r] = first_level(false);
        assert_eq!(peak_l, peak_r, "mono reads channel 0 for both sides");
        assert_eq!(rms_l, rms_r);
        assert!((peak_l + 6.0).abs() < 0.5, "{peak_l}");
        assert_eq!(level_db(&gst::Structure::new_empty("level")), None);
    }

    #[test]
    fn a_loudness_payload_keeps_silence_and_uses_the_st03_field_names() {
        gst::init().unwrap();
        let spec = LoudnessSpec {
            subject: "playout.main.loudness".into(),
            element: None,
            interval: 500,
        };
        let stream = Loudness::new("master-meter", &spec);
        assert_eq!(stream.element, "master-meter");
        let structure = gst::Structure::builder("stromdsp-meter")
            .field("momentary", -23.1f64)
            .field("short-term", -23.0f64)
            .field("integrated", -23.2f64)
            .field("loudness-range", 4.1f64)
            .field("true-peak-max", -1.2f64)
            .field("sample-peak-max", -1.0f64)
            .field("correlation", 0.98f64)
            .field("channels", 2i32)
            .build();
        let payload = stream
            .payload(&structure, 1730000000000.0)
            .expect("a payload");
        assert_eq!(payload["momentary"], -23.1);
        assert_eq!(payload["shortTerm"], -23.0);
        assert_eq!(payload["integrated"], -23.2);
        assert_eq!(payload["range"], 4.1);
        assert_eq!(payload["truePeak"], -1.2);
        assert_eq!(payload["samplePeak"], -1.0);
        assert_eq!(payload["correlation"], 0.98);
        assert_eq!(payload["channels"], 2);
        assert_eq!(payload["time"], 1730000000000.0);
        // Silence is -200 from the element (never NaN or -Infinity).
        let silent = gst::Structure::builder("stromdsp-meter")
            .field("momentary", -200.0f64)
            .field("integrated", -200.0f64)
            .build();
        let payload = stream.payload(&silent, 1.0).expect("a payload");
        assert_eq!(payload["momentary"], -200.0);
        assert_eq!(payload["integrated"], -200.0);
    }

    #[test]
    fn a_meter_frames_its_elements_in_order_and_falls_silent_once() {
        let mut meter = Meter::new(&MeterSpec {
            subject: "m".into(),
            elements: vec!["a".into(), "b".into()],
        });
        let start = Instant::now();
        assert_eq!(meter.frame(start), None, "nothing before the first level");
        meter.update("b", [0.0, 0.0, -60.0, -60.0], start);
        let frame = meter.frame(start).unwrap();
        assert_eq!(frame.payload, vec![0, 0, 0, 0, 255, 255, 0, 0]);
        assert!(frame.bytes);
        let later = start + Duration::from_secs(1);
        assert_eq!(
            meter.frame(later).unwrap().payload,
            vec![0; 8],
            "one silent frame after the levels stop"
        );
        assert_eq!(meter.frame(later), None, "then nothing");
    }

    #[test]
    fn subjects_are_checked() {
        assert!(valid_subject("playout.thumb.bars"));
        assert!(!valid_subject(""));
        assert!(!valid_subject("a..b"));
        assert!(!valid_subject("a.*"));
        assert!(!valid_subject("a b"));
    }

    fn tap_spec() -> TapSpec {
        TapSpec {
            subject: "test.thumb".into(),
            kind: "jpeg".into(),
            fps: 10.0,
            width: Some(160),
        }
    }

    #[test]
    fn a_tap_publishes_scaled_jpeg_frames() {
        gst::init().unwrap();
        let pipeline = gst::Pipeline::new();
        let src = gst::ElementFactory::make("videotestsrc")
            .property("is-live", true)
            .build()
            .unwrap();
        let size = gst::ElementFactory::make("capsfilter")
            .property(
                "caps",
                gst::Caps::builder("video/x-raw")
                    .field("width", 640i32)
                    .field("height", 360i32)
                    .build(),
            )
            .build()
            .unwrap();
        let sink = gst::ElementFactory::make("appsink")
            .name("th")
            .build()
            .unwrap();
        pipeline.add_many([&src, &size, &sink]).unwrap();
        gst::Element::link_many([&src, &size]).unwrap();
        let (tx, mut frames) = mpsc::channel(crate::kv::STREAM_QUEUE);
        let head = tap(pipeline.upcast_ref(), "th", &sink, &tap_spec(), &tx).unwrap();
        size.static_pad("src")
            .unwrap()
            .link(&head.static_pad("sink").unwrap())
            .unwrap();
        pipeline.set_state(gst::State::Playing).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut received = 0;
        while received < 3 && Instant::now() < deadline {
            match frames.try_recv() {
                Ok(frame) => {
                    assert_eq!(frame.subject, "test.thumb");
                    assert!(frame.bytes);
                    assert_eq!(&frame.payload[..2], &[0xFF, 0xD8], "a JPEG starts with SOI");
                    received += 1;
                }
                Err(_) => std::thread::sleep(Duration::from_millis(20)),
            }
        }
        assert_eq!(received, 3, "three JPEG frames within 5 s");
        let sink = pipeline.by_name("th").unwrap();
        let caps = sink.static_pad("sink").unwrap().current_caps().unwrap();
        let s = caps.structure(0).unwrap();
        assert_eq!(s.name(), "image/jpeg");
        assert_eq!(s.get::<i32>("width").unwrap(), 160);
        assert_eq!(
            s.get::<i32>("height").unwrap(),
            90,
            "the aspect ratio is kept"
        );
        pipeline.set_state(gst::State::Null).unwrap();
    }

    #[test]
    fn a_tap_on_anything_but_an_appsink_is_an_error() {
        gst::init().unwrap();
        let pipeline = gst::Pipeline::new();
        let sink = gst::ElementFactory::make("fakesink").build().unwrap();
        pipeline.add(&sink).unwrap();
        let (tx, _rx) = mpsc::channel(crate::kv::STREAM_QUEUE);
        let err = tap(pipeline.upcast_ref(), "th", &sink, &tap_spec(), &tx).unwrap_err();
        assert!(format!("{err:#}").contains("needs an appsink"), "{err:#}");
    }

    #[test]
    fn a_meter_needs_level_elements_and_sets_them_up() {
        gst::init().unwrap();
        let pipeline = gst::Pipeline::new();
        let src = gst::ElementFactory::make("audiotestsrc")
            .name("src")
            .build()
            .unwrap();
        let level = gst::ElementFactory::make("level")
            .name("lv")
            .build()
            .unwrap();
        let out = gst::ElementFactory::make("fakesink").build().unwrap();
        pipeline.add_many([&src, &level, &out]).unwrap();
        gst::Element::link_many([&src, &level, &out]).unwrap();
        let spec = MeterSpec {
            subject: "m".into(),
            elements: vec!["lv".into()],
        };
        let wrong = MeterSpec {
            subject: "m".into(),
            elements: vec!["src".into()],
        };
        let err = configure_meter(pipeline.upcast_ref(), "m", &wrong).unwrap_err();
        assert!(
            format!("{err:#}").contains("not a level element"),
            "{err:#}"
        );
        configure_meter(pipeline.upcast_ref(), "m", &spec).unwrap();
        assert!(level.property::<bool>("post-messages"));
        assert_eq!(level.property::<u64>("interval"), 40_000_000);
    }
}
