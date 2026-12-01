//! Prop-group values and tweens (PLAYOUT §2.3 PropGroup, T13).
//!
//! A group is `{ values: { name: value }, tween?: { startedAt, duration, easing, from? } }`. Without a
//! tween its values apply now. With one, each numeric value animates from `from` (or the property's current
//! value) to its value, from hub time `startedAt` (ms) for `duration` ms with one of the 41 easings
//! (`crate::easing`); the other values apply at once, and a tween that has already run out lands on its
//! final value.
//!
//! **How a property animates.** A `layermixer` pad gets its element's `tween` action signal (§2.4), which
//! evaluates the easing on every output frame. Any other element or pad gets a GstController
//! `InterpolationControlSource` bound absolutely (`DirectControlBinding::new_absolute`): mode linear for
//! `linear`, cubic otherwise, with control points at `start` and `start + duration` in running time
//! (`clock::hub_ms_to_running_time` on the shared base time) **and** points sampled from the easing in
//! between (`SEGMENT_NS` apart). The in-between points are needed because GStreamer's cubic mode falls
//! back to linear interpolation with fewer than three points, so two points alone would make every easing
//! linear. Points are clamped to the property's range (Back and Elastic overshoot), and the element applies
//! them as it syncs its values on each buffer (`gst_object_sync_values`, with the buffer's stream time,
//! which is its running time on the engine's live pipelines).
//!
//! **A direct value** (no tween, a run-out tween, a non-numeric value, or a property GstController cannot
//! drive) removes the property's control binding first, so an older tween stops overwriting it, and on a
//! `layermixer` pad setting the property cancels that pad's tween.

use anyhow::{anyhow, ensure};
use gst::glib;
use gstreamer as gst;
use gstreamer_controller as gst_controller;
use gstreamer_controller::prelude::*;
use serde_json::{Map, Value as Json};

use crate::clock::{ClockSample, hub_ms_to_running_time, local_ms};
use crate::easing;

/// The spacing of the control points sampled from a non-linear easing, in running time.
const SEGMENT_NS: u64 = 10_000_000;
/// At least this many segments, however short the tween.
const MIN_SEGMENTS: u64 = 16;
/// At most this many segments, however long the tween (a 10 s tween is sampled every 10 ms).
const MAX_SEGMENTS: u64 = 1000;
/// A segment is halved while the easing bends more than this (of the tween's span) from its chord.
const REFINE_TOLERANCE: f64 = 1e-3;
/// The narrowest segment refinement makes, in running time.
const MIN_SEGMENT_NS: u64 = 50_000;

/// A group's `tween`, as written: hub time and milliseconds.
#[derive(Debug, Clone, PartialEq)]
pub struct TweenSpec {
    pub started_at: f64,
    pub duration: f64,
    pub easing: String,
    pub from: Map<String, Json>,
}

impl TweenSpec {
    /// The `tween` of a group, `None` when it has none. A tween without a numeric `startedAt` or
    /// `duration` is not a tween (its values apply now); an absent easing is `linear`.
    pub fn of_group(group: &Json) -> Option<Self> {
        let tween = group.get("tween")?.as_object()?;
        Some(Self {
            started_at: tween.get("startedAt")?.as_f64()?,
            duration: tween.get("duration")?.as_f64()?,
            easing: tween
                .get("easing")
                .and_then(Json::as_str)
                .unwrap_or("linear")
                .to_string(),
            from: tween
                .get("from")
                .and_then(Json::as_object)
                .cloned()
                .unwrap_or_default(),
        })
    }
}

/// Where hub time lands on the pipelines' running time: the hub clock offset and the shared base time.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Timeline {
    pub offset_ms: f64,
    pub base_ns: u64,
}

impl Timeline {
    /// The timeline of the best clock sample on `base` (`None` before the hub clock is sampled).
    pub fn new(sample: Option<ClockSample>, base: gst::ClockTime) -> Option<Self> {
        sample.map(|sample| Self {
            offset_ms: sample.offset_ms,
            base_ns: base.nseconds(),
        })
    }

    /// The running time (ns) of a hub instant; negative before the base time.
    pub fn running_ns(&self, hub_ms: f64) -> i64 {
        hub_ms_to_running_time(hub_ms, self.offset_ms, self.base_ns)
    }

    /// The running time now.
    pub fn now_ns(&self) -> i64 {
        (local_ms() * 1e6).round() as i64 - self.base_ns as i64
    }
}

/// One property's tween: from `from` to `to`, from running time `start` (ns) for `duration` ns.
#[derive(Debug, Clone, PartialEq)]
pub struct Tween {
    pub start: i64,
    pub duration: u64,
    pub from: f64,
    pub to: f64,
    pub easing: String,
}

impl Tween {
    /// The tween of one value of a group on `timeline`.
    pub fn new(spec: &TweenSpec, from: f64, to: f64, timeline: &Timeline) -> Self {
        Self {
            start: timeline.running_ns(spec.started_at),
            duration: (spec.duration.max(0.0) * 1e6).round() as u64,
            from,
            to,
            easing: spec.easing.clone(),
        }
    }

    /// The running time it ends at.
    pub fn end(&self) -> i64 {
        self.start.saturating_add(self.duration as i64)
    }

    /// Whether it has run out at running time `rt` (a zero duration has always run out).
    pub fn done_at(&self, rt: i64) -> bool {
        self.duration == 0 || rt >= self.end()
    }

    /// The value at running time `rt`: `from` before the start, `to` from the end on, the easing between.
    pub fn value_at(&self, rt: i64) -> f64 {
        if self.done_at(rt) {
            return self.to;
        }
        let t = (rt - self.start) as f64 / self.duration as f64;
        self.from + (self.to - self.from) * easing::ease(&self.easing, t)
    }

    /// The interpolation mode of its control source: linear for `linear`, cubic otherwise (§2.3).
    pub fn mode(&self) -> gst_controller::InterpolationMode {
        if self.linear() {
            gst_controller::InterpolationMode::Linear
        } else {
            gst_controller::InterpolationMode::Cubic
        }
    }

    fn linear(&self) -> bool {
        !easing::is_known(&self.easing) || self.easing == "linear"
    }

    /// The control points (running time ns, value): `start` and `end`, and for a non-linear easing the
    /// easing sampled in between: every `SEGMENT_NS`, and more densely where the curve bends faster than
    /// that grid can follow (`REFINE_TOLERANCE`, down to `MIN_SEGMENT_NS`, for the steep ends of Circ and
    /// Expo and the kinks of Bounce). A part before running time 0 is cut at 0 (with the value the tween
    /// has there). Values are clamped to `range`.
    pub fn control_points(&self, range: Option<(f64, f64)>) -> Vec<(u64, f64)> {
        let clamp = |v: f64| match range {
            Some((min, max)) => v.clamp(min, max),
            None => v,
        };
        let mut ts = vec![0.0];
        if !self.linear() {
            let segments = self
                .duration
                .div_ceil(SEGMENT_NS)
                .clamp(MIN_SEGMENTS, MAX_SEGMENTS);
            let min_width = MIN_SEGMENT_NS as f64 / self.duration.max(1) as f64;
            for i in 0..segments {
                let (a, b) = (i as f64 / segments as f64, (i + 1) as f64 / segments as f64);
                self.refine(a, b, min_width, &mut ts);
                ts.push(b);
            }
        }
        ts.push(1.0);
        ts.dedup();
        let mut points: Vec<(u64, f64)> = Vec::with_capacity(ts.len() + 1);
        if self.start < 0 && self.end() > 0 {
            points.push((0, clamp(self.value_at(0))));
        }
        for t in ts {
            let rt = if t >= 1.0 {
                self.end()
            } else {
                self.start + (self.duration as f64 * t).round() as i64
            };
            if rt < 0 || points.last().is_some_and(|(last, _)| *last >= rt as u64) {
                continue;
            }
            let k = easing::ease(&self.easing, t);
            points.push((rt as u64, clamp(self.from + (self.to - self.from) * k)));
        }
        points
    }

    /// Adds the progress points strictly inside `a..b` that the easing needs for linear pieces to stay
    /// within `REFINE_TOLERANCE` of it, halving down to `min_width`.
    fn refine(&self, a: f64, b: f64, min_width: f64, ts: &mut Vec<f64>) {
        let mid = (a + b) / 2.0;
        if b - a <= min_width {
            return;
        }
        let ease = |t| easing::ease(&self.easing, t);
        let chord = (ease(a) + ease(b)) / 2.0;
        if (ease(mid) - chord).abs() <= REFINE_TOLERANCE {
            return;
        }
        self.refine(a, mid, min_width, ts);
        ts.push(mid);
        self.refine(mid, b, min_width, ts);
    }
}

/// How a value was applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    /// Set now (no tween, a run-out tween, a non-numeric value, or a property that cannot be animated).
    Set,
    /// Handed to a `layermixer`'s `tween` signal.
    Signal,
    /// Bound to a GstController control source.
    Controlled,
}

/// Applies one value of a group to an element or a pad: now, or animated by `tween` (see the module docs).
/// Without a `timeline` (the hub clock is not sampled yet) a tween cannot be placed, so its final value
/// applies now. A property that is missing, not writable or construct-only is an error.
pub fn apply(
    object: &gst::Object,
    prop: &str,
    json: &Json,
    tween: Option<&TweenSpec>,
    timeline: Option<&Timeline>,
) -> anyhow::Result<Applied> {
    let spec = object
        .find_property(prop)
        .ok_or_else(|| anyhow!("no property \"{prop}\""))?;
    let flags = spec.flags();
    ensure!(
        flags.contains(glib::ParamFlags::WRITABLE)
            && !flags.contains(glib::ParamFlags::CONSTRUCT_ONLY),
        "{prop} cannot be set on a running element"
    );
    let (Some(tween), Some(timeline), Some(to)) = (tween, timeline, json.as_f64()) else {
        set(object, &spec, json)?;
        return Ok(Applied::Set);
    };
    if !is_numeric(spec.value_type()) {
        set(object, &spec, json)?;
        return Ok(Applied::Set);
    }
    let from = match tween.from.get(prop) {
        Some(from) => Some(
            from.as_f64()
                .ok_or_else(|| anyhow!("{prop}: tween.from is not a number"))?,
        ),
        None => None,
    };
    let current = || current_f64(object, prop).unwrap_or(to);
    let mut animation = Tween::new(tween, from.unwrap_or_else(current), to, timeline);
    if animation.done_at(timeline.now_ns()) {
        set(object, &spec, json)?;
        return Ok(Applied::Set);
    }

    if let Some(mixer) = layermixer_of(object) {
        // The signal takes its `from` from the pad's value when it is emitted, and a running time that
        // cannot be negative: a tween that began before the base time starts from its value at 0.
        if animation.start < 0 {
            animation.from = animation.value_at(0);
            animation.duration = animation.end() as u64;
            animation.start = 0;
            set(object, &spec, &Json::from(animation.from))?;
        } else if let Some(from) = from {
            set(object, &spec, &Json::from(from))?;
        }
        let pad = object.name();
        let accepted = mixer.emit_by_name::<bool>(
            "tween",
            &[
                &pad.as_str(),
                &prop,
                &animation.to,
                &(animation.start as u64),
                &animation.duration,
                &animation.easing.as_str(),
            ],
        );
        if accepted {
            return Ok(Applied::Signal);
        }
        // Not a tweenable double of the mixer (`layer` is a uint): the generic path below.
    }

    if let Some(binding) = object.control_binding(prop) {
        object.remove_control_binding(&binding);
    }
    let range = range_of(&spec);
    if from.is_some() {
        let from = animation.from;
        let from = range.map_or(from, |(min, max)| from.clamp(min, max));
        set(object, &spec, &Json::from(from))?;
    }
    let source = gst_controller::InterpolationControlSource::new();
    source.set_mode(animation.mode());
    for (rt, value) in animation.control_points(range) {
        source.set(gst::ClockTime::from_nseconds(rt), value);
    }
    let binding = gst_controller::DirectControlBinding::new_absolute(object, prop, &source);
    if object.add_control_binding(&binding).is_err() {
        tracing::warn!(object = %object.name(), prop, "the property cannot be animated (not controllable); its final value applies");
        set(object, &spec, json)?;
        return Ok(Applied::Set);
    }
    Ok(Applied::Controlled)
}

/// Binds `prop` to a sampled curve over the running-time window `start..end` (ns), evaluated by `value`.
///
/// This is the mixer mapping's animation path (PLAYOUT §2.4): a pad's `alpha` is not linear in the tween's
/// progress (`cut` steps at the end, `dip` is piecewise, and the layer's opacity and visibility may tween
/// at other times), so its points are sampled from the composed function every 10 ms rather than from
/// `from` and `to`. A window already over at `now`, or an empty one, sets the final value at once. Points
/// are clamped to the property's range; the control source interpolates linearly between them.
pub fn bind_curve(
    object: &gst::Object,
    prop: &str,
    start: i64,
    end: i64,
    now: i64,
    value: impl Fn(i64) -> f64,
) -> anyhow::Result<Applied> {
    let spec = object
        .find_property(prop)
        .ok_or_else(|| anyhow!("no property \"{prop}\""))?;
    let flags = spec.flags();
    ensure!(
        flags.contains(glib::ParamFlags::WRITABLE)
            && !flags.contains(glib::ParamFlags::CONSTRUCT_ONLY),
        "{prop} cannot be set on a running element"
    );
    let final_value = value(end);
    if end <= now || end - start < 1_000_000 || !is_numeric(spec.value_type()) {
        set(object, &spec, &Json::from(final_value))?;
        return Ok(Applied::Set);
    }
    if let Some(binding) = object.control_binding(prop) {
        object.remove_control_binding(&binding);
    }
    let range = range_of(&spec);
    let clamp = |v: f64| range.map_or(v, |(min, max)| v.clamp(min, max));
    let from = start.max(0);
    let span = (end - from).max(1) as u64;
    let step = (span / 200).clamp(1_000_000, SEGMENT_NS);
    let source = gst_controller::InterpolationControlSource::new();
    source.set_mode(gst_controller::InterpolationMode::Linear);
    let mut at = from;
    while at < end {
        source.set(gst::ClockTime::from_nseconds(at as u64), clamp(value(at)));
        at += step as i64;
    }
    source.set(
        gst::ClockTime::from_nseconds(end as u64),
        clamp(final_value),
    );
    let binding = gst_controller::DirectControlBinding::new_absolute(object, prop, &source);
    if object.add_control_binding(&binding).is_err() {
        tracing::warn!(object = %object.name(), prop, "the property cannot be animated (not controllable); its final value applies");
        set(object, &spec, &Json::from(final_value))?;
        return Ok(Applied::Set);
    }
    Ok(Applied::Controlled)
}

/// Sets a property now, after removing a control binding that would overwrite it.
fn set(object: &gst::Object, spec: &glib::ParamSpec, json: &Json) -> anyhow::Result<()> {
    let prop = spec.name();
    if let Some(binding) = object.control_binding(prop) {
        object.remove_control_binding(&binding);
    }
    let value = crate::props::to_value(spec, json).map_err(|err| anyhow!("{prop}: {err}"))?;
    object.set_property_from_value(prop, &value);
    Ok(())
}

/// The `layermixer` whose sink pad `object` is.
fn layermixer_of(object: &gst::Object) -> Option<gst::Element> {
    let pad = object.downcast_ref::<gst::Pad>()?;
    let element = pad.parent_element()?;
    let factory = element.factory()?;
    (factory.name() == "layermixer").then_some(element)
}

fn is_numeric(ty: glib::Type) -> bool {
    [
        glib::Type::I8,
        glib::Type::U8,
        glib::Type::I32,
        glib::Type::U32,
        glib::Type::I_LONG,
        glib::Type::U_LONG,
        glib::Type::I64,
        glib::Type::U64,
        glib::Type::F32,
        glib::Type::F64,
    ]
    .contains(&ty)
}

/// A numeric property's value as a double.
fn current_f64(object: &gst::Object, prop: &str) -> Option<f64> {
    object
        .property_value(prop)
        .transform_with_type(glib::Type::F64)
        .ok()?
        .get::<f64>()
        .ok()
}

/// The range a numeric property accepts.
fn range_of(spec: &glib::ParamSpec) -> Option<(f64, f64)> {
    macro_rules! range {
        ($($ty:ty),*) => {
            $(if let Some(s) = spec.downcast_ref::<$ty>() {
                return Some((s.minimum() as f64, s.maximum() as f64));
            })*
        };
    }
    range!(
        glib::ParamSpecDouble,
        glib::ParamSpecFloat,
        glib::ParamSpecInt,
        glib::ParamSpecUInt,
        glib::ParamSpecInt64,
        glib::ParamSpecUInt64,
        glib::ParamSpecLong,
        glib::ParamSpecULong,
        glib::ParamSpecChar,
        glib::ParamSpecUChar
    );
    None
}

#[cfg(test)]
mod tests {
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

    /// `test/vectors/easing.json` (the reference values of the 41 easings).
    fn vectors() -> Json {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../test/vectors/easing.json"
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
        gst::prelude::ControlSourceExt::value(source, gst::ClockTime::from_nseconds(rt as u64))
            .unwrap()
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

    #[test]
    fn a_layermixer_pad_is_tweened_by_its_signal() {
        let timeline = timeline_now();
        let _ = crate::layermixer::register();
        let mixer = gst::ElementFactory::make("layermixer").build().unwrap();
        let pad = mixer.request_pad_simple("sink_%u").unwrap();
        let object = pad.upcast_ref::<gst::Object>();
        let spec = TweenSpec {
            started_at: hub_now(&timeline) + 100.0,
            duration: 500.0,
            easing: "easeOutCubic".into(),
            from: serde_json::from_value(json!({ "opacity": 0.25 })).unwrap(),
        };
        assert_eq!(
            apply(object, "opacity", &json!(1.0), Some(&spec), Some(&timeline)).unwrap(),
            Applied::Signal
        );
        assert_eq!(
            pad.property::<f64>("opacity"),
            0.25,
            "`from` is set before the signal"
        );
        assert!(object.control_binding("opacity").is_none());
        // `layer` is a uint the signal does not tween: it takes the generic path (the pad's properties are
        // not controllable, so its final value applies).
        let applied = apply(object, "layer", &json!(4), Some(&spec), Some(&timeline)).unwrap();
        assert_eq!(applied, Applied::Set);
        assert_eq!(pad.property::<u32>("layer"), 4);
    }
}
