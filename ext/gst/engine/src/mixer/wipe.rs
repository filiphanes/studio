//! Wipe masks and their `glshader` pass (STROM.md ST06, PLAYOUT §2.4).
//!
//! Ported from Eyevinn/strom, commit b06d0a99bfad93d633a8fe6e653d124cb55a1209 (`backend/src/gst/shaders/mod.rs`
//! and `backend/src/gst/shaders/glsl/wipe_*.glsl`). Copyright (c) 2025 Eyevinn Technology AB, licensed under
//! the Apache License, Version 2.0; a copy is in `ext/gst/third_party/strom/LICENSE-APACHE`. See
//! `ext/gst/THIRD_PARTY.md`.
//!
//! The channel graph puts a `glshader` with [`FRAGMENT`] (the ported Strom wipe shader, `wipe.glsl`) in
//! front of every layer side's mixer pad. A playout prop group named `wipe` on that element carries the
//! pattern, edge, border and timing; [`apply`] turns it into the element's `uniforms` GstStructure. The
//! shader then computes its own progress from `glshader`'s `time` uniform (the buffer PTS in seconds): no
//! per-frame KV, no timer and no GstController.
//!
//! **Timing.** A buffer's PTS is the branch's own timebase, not the mixer's running time: a preloaded
//! media producer starts at PTS 0 whenever its graph starts, while the channel has been running for
//! longer. The engine therefore writes the uniforms with `u_start` parked in the future and, for an
//! animated wipe, attaches a one-shot BUFFER probe to the shader's sink pad. The first buffer after the
//! group lands sets `u_start` from its own PTS minus the time already elapsed since the transition's hub
//! start (so a graph rebuilt mid-take resumes at the right position instead of restarting). A static
//! wipe (`u_duration` 0, a fader) uses `u_position` and needs no probe.
//!
//! **Patterns.** `u_pattern` is the SMPTE wipe number for 1–8 and 21–24, and a number above 100 for the
//! Strom masks that have no SMPTE code. [`WipePattern`] is the same table on the CPU, which is the
//! reference the unit tests check: `p = 0` reveals nothing, `p = 1` everything, and every pixel's mask is
//! monotonic in `p`. `wipe.glsl` is the GPU implementation of the same functions; the two must be kept in
//! step (the GL test in `reconcile` reads back every pattern's endpoints and a few shapes at 0.5).

use gst::prelude::*;
use gstreamer as gst;
use serde_json::{Map, Value as Json};

/// The fragment source: the ported shader with its upstream header.
pub const FRAGMENT: &str = include_str!("wipe.glsl");

/// `u_start` while the first buffer of a run has not latched the real one. Far enough in the future that
/// `(time - u_start) / u_duration` clamps to 0 on any plausible PTS.
pub(crate) const PARKED_START: f32 = 1.0e30;

/// The wipe masks the engine implements: SMPTE 1–8 and 21–24, then Strom's masks as 101+.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WipePattern {
    // SMPTE 1–8, 21–24.
    LinearLeft,
    LinearDown,
    BoxTopLeft,
    BoxTopRight,
    BoxBottomRight,
    BoxBottomLeft,
    FourBoxCorners,
    FourBoxCenters,
    BarnDoorsVertical,
    BarnDoorsHorizontal,
    BoxTopCenter,
    BoxRightCenter,
    // Strom's masks (no SMPTE code): 101+.
    LinearRight,
    LinearUp,
    Blinds,
    Checker,
    Clock,
    IrisOpen,
    IrisClose,
    Luma,
    Melt,
    Noise,
    Heart,
    Star,
    Pinwheel,
    Crosshatch,
    Hex,
    Warp,
}

#[cfg_attr(not(test), allow(dead_code))]
impl WipePattern {
    /// The pattern of a `wipe-pattern` value. Unknown codes are the first linear wipe (the manifest's
    /// default, SMPTE 1).
    pub fn parse(code: i64) -> Self {
        match code {
            2 => Self::LinearDown,
            3 => Self::BoxTopLeft,
            4 => Self::BoxTopRight,
            5 => Self::BoxBottomRight,
            6 => Self::BoxBottomLeft,
            7 => Self::FourBoxCorners,
            8 => Self::FourBoxCenters,
            21 => Self::BarnDoorsVertical,
            22 => Self::BarnDoorsHorizontal,
            23 => Self::BoxTopCenter,
            24 => Self::BoxRightCenter,
            101 => Self::LinearRight,
            102 => Self::LinearUp,
            103 => Self::Blinds,
            104 => Self::Checker,
            105 => Self::Clock,
            106 => Self::IrisOpen,
            107 => Self::IrisClose,
            108 => Self::Luma,
            109 => Self::Melt,
            110 => Self::Noise,
            111 => Self::Heart,
            112 => Self::Star,
            113 => Self::Pinwheel,
            114 => Self::Crosshatch,
            115 => Self::Hex,
            116 => Self::Warp,
            _ => Self::LinearLeft,
        }
    }

    /// The `wipe-pattern` number that selects this pattern.
    pub fn code(self) -> i64 {
        match self {
            Self::LinearLeft => 1,
            Self::LinearDown => 2,
            Self::BoxTopLeft => 3,
            Self::BoxTopRight => 4,
            Self::BoxBottomRight => 5,
            Self::BoxBottomLeft => 6,
            Self::FourBoxCorners => 7,
            Self::FourBoxCenters => 8,
            Self::BarnDoorsVertical => 21,
            Self::BarnDoorsHorizontal => 22,
            Self::BoxTopCenter => 23,
            Self::BoxRightCenter => 24,
            Self::LinearRight => 101,
            Self::LinearUp => 102,
            Self::Blinds => 103,
            Self::Checker => 104,
            Self::Clock => 105,
            Self::IrisOpen => 106,
            Self::IrisClose => 107,
            Self::Luma => 108,
            Self::Melt => 109,
            Self::Noise => 110,
            Self::Heart => 111,
            Self::Star => 112,
            Self::Pinwheel => 113,
            Self::Crosshatch => 114,
            Self::Hex => 115,
            Self::Warp => 116,
        }
    }

    /// The stable name (the same strings as the upstream `WipeKind::name` where one exists).
    pub fn name(self) -> &'static str {
        match self {
            Self::LinearLeft => "wipe_left",
            Self::LinearRight => "wipe_right",
            Self::LinearUp => "wipe_up",
            Self::LinearDown => "wipe_down",
            Self::BoxTopLeft => "box_wipe_tl",
            Self::BoxTopRight => "box_wipe_tr",
            Self::BoxBottomRight => "box_wipe_br",
            Self::BoxBottomLeft => "box_wipe_bl",
            Self::FourBoxCorners => "four_box_wipe_ci",
            Self::FourBoxCenters => "four_box_wipe_co",
            Self::BarnDoorsVertical => "barn_doors_v",
            Self::BarnDoorsHorizontal => "barn_doors_h",
            Self::BoxTopCenter => "box_wipe_tc",
            Self::BoxRightCenter => "box_wipe_rc",
            Self::Blinds => "blinds",
            Self::Checker => "checker_wipe",
            Self::Clock => "clock_wipe",
            Self::IrisOpen => "iris_open",
            Self::IrisClose => "iris_close",
            Self::Luma => "luma_wipe",
            Self::Melt => "melt",
            Self::Noise => "noise_dissolve",
            Self::Heart => "heart_iris",
            Self::Star => "star_wipe",
            Self::Pinwheel => "pinwheel",
            Self::Crosshatch => "crosshatch",
            Self::Hex => "hex_dissolve",
            Self::Warp => "warp_wipe",
        }
    }

    /// The ordering value of a pixel: the sweep passes it when `d <= p`. `uv` is top-left origin,
    /// normalized; `frame` is `(width, height)`; `luma` is the source pixel's luma for the luma wipe.
    /// Checker and hex do not use an ordering (see [`mask`]).
    pub fn order(self, uv: (f32, f32), frame: (f32, f32), luma: f32) -> f32 {
        let (u, v) = uv;
        let aspect = frame.0 / frame.1;
        match self {
            Self::LinearLeft | Self::Warp => u,
            Self::LinearDown => v,
            Self::LinearRight => 1.0 - u,
            Self::LinearUp => 1.0 - v,
            Self::BoxTopLeft => u.max(v),
            Self::BoxTopRight => (1.0 - u).max(v),
            Self::BoxBottomRight => (1.0 - u).max(1.0 - v),
            Self::BoxBottomLeft => u.max(1.0 - v),
            Self::FourBoxCorners => {
                let tl = u.max(v);
                let tr = (1.0 - u).max(v);
                let bl = u.max(1.0 - v);
                let br = (1.0 - u).max(1.0 - v);
                tl.min(tr).min(bl).min(br)
            }
            Self::FourBoxCenters => {
                let q = (u * 2.0, v * 2.0);
                let c = (q.0.floor() + 0.5, q.1.floor() + 0.5);
                let dq = ((q.0 - c.0).abs(), (q.1 - c.1).abs());
                dq.0.max(dq.1) * 2.0
            }
            Self::BarnDoorsVertical => (u - 0.5).abs() * 2.0,
            Self::BarnDoorsHorizontal => (v - 0.5).abs() * 2.0,
            Self::BoxTopCenter => ((u - 0.5).abs() * 2.0).max(v),
            Self::BoxRightCenter => ((v - 0.5).abs() * 2.0).max(1.0 - u),
            Self::Blinds => fract(v * 12.0),
            Self::Clock => (u - 0.5).atan2(-(v - 0.5)) / std::f32::consts::TAU + 0.5,
            Self::IrisOpen | Self::IrisClose => {
                let d = ((u - 0.5) * aspect, v - 0.5);
                let maxr = ((0.5 * aspect) * (0.5 * aspect) + 0.25).sqrt();
                let r = (d.0 * d.0 + d.1 * d.1).sqrt() / maxr;
                if self == Self::IrisClose { 1.0 - r } else { r }
            }
            Self::Luma => luma,
            Self::Melt => {
                // GLSL: floor(uv.x * width / max(width / 48, 2)); 48 columns on a normal frame.
                let colw = (frame.0 / 48.0).max(2.0);
                let off = hash12(((u * frame.0 / colw).floor(), 7.0));
                v * 0.7 + off * 0.3
            }
            Self::Noise => {
                let q = (u * frame.0 / 90.0, v * frame.1 / 90.0);
                0.65 * vnoise(q) + 0.35 * vnoise((q.0 * 2.7 + 13.1, q.1 * 2.7 + 13.1))
            }
            Self::Heart => {
                let s = heart_scale(heart_q(uv, aspect));
                let smax = heart_scale(heart_q((0.0, 0.0), aspect))
                    .max(heart_scale(heart_q((1.0, 0.0), aspect)))
                    .max(heart_scale(heart_q((0.0, 1.0), aspect)))
                    .max(heart_scale(heart_q((1.0, 1.0), aspect)));
                (s / smax.max(0.001)).clamp(0.0, 1.0)
            }
            Self::Star => {
                let q = ((u - 0.5) * aspect, v - 0.5);
                let seg = std::f32::consts::TAU / 5.0;
                let a = q.0.atan2(-q.1) + seg * 0.5;
                let k = ((a % seg) - seg * 0.5).abs() / (seg * 0.5);
                let rr = 1.0 + (0.42 - 1.0) * k;
                let corner = ((0.5 * aspect) * (0.5 * aspect) + 0.25).sqrt();
                ((q.0 * q.0 + q.1 * q.1).sqrt() / rr) * 0.42 / corner
            }
            Self::Pinwheel => {
                let q = ((u - 0.5) * aspect, v - 0.5);
                let a = q.0.atan2(-q.1) / std::f32::consts::TAU + 0.5;
                fract(a * 6.0)
            }
            Self::Crosshatch => {
                let px = (u * frame.0, v * frame.1);
                let diag1 = 0.5 + 0.5 * ((px.0 + px.1) * 0.12).sin();
                let diag2 = 0.5 + 0.5 * ((px.0 - px.1) * 0.12).sin();
                let grain = hash12(((px.0 / 3.0).floor() + 0.5, (px.1 / 3.0).floor() + 0.5));
                0.4 * grain + 0.3 * diag1 + 0.3 * diag2
            }
            Self::Checker | Self::Hex => 0.0,
        }
    }

    /// The mask at progress `p`, in 0..1: `p = 0` is 0, `p = 1` is 1. `luma` is the source pixel's luma
    /// (the luma wipe); `frame` is the frame size (pixel-scaled masks).
    pub fn mask(self, uv: (f32, f32), p: f32, softness: f32, frame: (f32, f32), luma: f32) -> f32 {
        let p = p.clamp(0.0, 1.0);
        match self {
            Self::Checker => {
                let cell = ((uv.0 * 20.0).floor(), (uv.1 * 11.0).floor());
                let offset = hash12((cell.0 + 0.5, cell.1 + 0.5)) * 0.75;
                ((p - offset) * 4.0).clamp(0.0, 1.0)
            }
            Self::Hex => {
                let px = (uv.0 * frame.0 / 48.0, uv.1 * frame.1 / 48.0);
                let r = (1.0, 1.7320508);
                let h = (r.0 * 0.5, r.1 * 0.5);
                let a = (px.0 % r.0 - h.0, px.1 % r.1 - h.1);
                let b = ((px.0 + h.0) % r.0 - h.0, (px.1 + h.1) % r.1 - h.1);
                let g = if a.0 * a.0 + a.1 * a.1 < b.0 * b.0 + b.1 * b.1 {
                    a
                } else {
                    b
                };
                let id = (px.0 - g.0, px.1 - g.1);
                let offset = hash12((
                    (id.0 * 8.0).floor() / 8.0 + 0.5,
                    (id.1 * 8.0).floor() / 8.0 + 0.5,
                )) * 0.75;
                ((p - offset) * 4.0).clamp(0.0, 1.0)
            }
            _ => reveal(self.order(uv, frame, luma).clamp(0.0, 1.0), p, softness),
        }
    }

    /// The border's strength at a pixel: a line at the mask's moving edge, 0 elsewhere. Only while the
    /// edge is inside the frame (`0 < p < 1`); a static 0 or 1 has no edge to draw.
    pub fn border(self, uv: (f32, f32), p: f32, width: f32, frame: (f32, f32), luma: f32) -> f32 {
        if width <= 0.0 || !(0.0001..=0.9999).contains(&p) {
            return 0.0;
        }
        let d = self.order(uv, frame, luma).clamp(0.0, 1.0);
        1.0 - smoothstep(0.0, width, (d - p).abs())
    }
}

/// The uniforms of one `wipe` prop group (STROM.md ST06): the shader's inputs, already in the units the
/// shader uses. `u_start` is hub ms in the group and becomes seconds (or [`PARKED_START`]) in the element.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Settings {
    pub pattern: WipePattern,
    pub softness: f32,
    pub border: f32,
    /// `0xRRGGBBAA` as layers.js writes it; the shader uses the RGB (the line is opaque).
    pub border_color: u32,
    /// The transition's hub start in ms (the probe latches the branch PTS; this seeds the elapsed time).
    pub start_ms: Option<f64>,
    /// The run length in ms; 0 is a static wipe at `position`.
    pub duration_ms: f64,
    pub invert: bool,
    pub position: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            pattern: WipePattern::LinearLeft,
            softness: 0.0,
            border: 0.0,
            border_color: 0x0000_00ff,
            start_ms: None,
            duration_ms: 0.0,
            invert: false,
            position: 1.0,
        }
    }
}

impl Settings {
    /// Reads a `wipe` group's `values` (the names in `layers.js`). Missing values are the identity
    /// (full reveal: `u_position` 1, no animation), so a cleared group cannot hide the pad.
    pub fn of(values: &Map<String, Json>) -> Self {
        let num =
            |key: &str, default: f64| values.get(key).and_then(Json::as_f64).unwrap_or(default);
        let boolean = |key: &str| {
            values
                .get(key)
                .map(|v| {
                    v.as_bool()
                        .unwrap_or_else(|| v.as_f64().is_some_and(|n| n != 0.0))
                })
                .unwrap_or(false)
        };
        let code = num("u_pattern", 1.0);
        let code = if code.is_finite() {
            code.round() as i64
        } else {
            1
        };
        let pattern = WipePattern::parse(code);
        if pattern.code() != code {
            tracing::warn!(code, "unknown wipe pattern; the first linear wipe is used");
        }
        Self {
            pattern,
            softness: num("u_softness", 0.0).max(0.0) as f32,
            border: num("u_border", 0.0).max(0.0) as f32,
            border_color: num("u_border_color", f64::from(0x0000_00ffu32)).max(0.0) as u32,
            start_ms: values.get("u_start").and_then(Json::as_f64),
            duration_ms: num("u_duration", 0.0).max(0.0),
            invert: boolean("u_invert"),
            position: num("u_position", 1.0).clamp(0.0, 1.0),
        }
    }

    /// The element's `uniforms`: `u_start` is the given seconds, or parked when the run is animated (the
    /// first-buffer probe replaces it). `u_duration` is seconds; `u_border_color` is 0xRRGGBB / 2^24.
    pub fn uniforms(&self, start_s: f32) -> gst::Structure {
        let mut structure = gst::Structure::new_empty("uniforms");
        structure.set("u_pattern", self.pattern.code() as i32);
        structure.set("u_softness", self.softness);
        structure.set("u_border", self.border);
        structure.set(
            "u_border_color",
            ((self.border_color >> 8) & 0x00ff_ffff) as f32 / 16_777_216.0,
        );
        structure.set("u_start", start_s);
        structure.set("u_duration", (self.duration_ms / 1000.0) as f32);
        structure.set("u_invert", if self.invert { 1.0f32 } else { 0.0f32 });
        structure.set("u_position", self.position as f32);
        structure
    }

    /// Whether the run is animated (needs the first-buffer start latch).
    pub fn animated(&self) -> bool {
        self.duration_ms > 0.0
    }

    /// Whether the mask is the identity: a static mask fully showing the incoming side. The shader can
    /// then be bypassed; an animated run stays active so its latch and timing are not lost.
    pub fn is_identity(&self) -> bool {
        !self.animated() && self.position >= 1.0
    }
}

/// Applies a `wipe` group's values to a `glshader`: its uniforms, and (for an animated wipe) the one-shot
/// probe that latches `u_start` on the first buffer. `elapsed_s` is the time since the transition's hub
/// start, so a graph rebuilt mid-take resumes at its position instead of restarting.
pub fn apply(element: &gst::Element, values: &Map<String, Json>, elapsed_s: f32) {
    if element.property::<Option<String>>("fragment").is_none() {
        element.set_property("fragment", FRAGMENT);
    }
    let settings = Settings::of(values);
    let start = if settings.animated() {
        PARKED_START
    } else {
        0.0
    };
    element.set_property("uniforms", settings.uniforms(start));
    crate::mixer::set_passthrough(element, settings.is_identity());
    if settings.animated() {
        latch_start(element, elapsed_s.max(0.0));
    }
}

/// The one-shot BUFFER probe: the first buffer's PTS becomes the shader's `u_start` (minus the elapsed
/// time), and the probe removes itself. `u_start` is written into whatever uniforms the element has now,
/// so a probe left over from an older group can never restore that group's values.
pub(crate) fn latch_start(element: &gst::Element, elapsed_s: f32) {
    let Some(pad) = element.static_pad("sink") else {
        return;
    };
    let element = element.clone();
    pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
        let pts = info
            .buffer()
            .and_then(|buffer| buffer.pts())
            .map(|pts| pts.nseconds() as f64 / 1e9)
            .unwrap_or(0.0);
        let start = pts as f32 - elapsed_s;
        if let Ok(current) = element.property_value("uniforms").get::<gst::Structure>() {
            let mut next = gst::Structure::new_empty("uniforms");
            for (name, value) in current.iter() {
                next.set_value(name, value.clone());
            }
            next.set("u_start", start);
            element.set_property("uniforms", next);
        }
        gst::PadProbeReturn::Remove
    });
}

/// Upstream LIB.reveal: the soft-edged reveal of an ordering value at progress `p`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn reveal(d: f32, p: f32, softness: f32) -> f32 {
    let s = softness.max(0.0001);
    smoothstep(0.0, s, p * (1.0 + 2.0 * s) - d)
}

#[cfg_attr(not(test), allow(dead_code))]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// GLSL's `fract`: `x - floor(x)`, positive for negative inputs too (Rust's `fract` truncates).
#[cfg_attr(not(test), allow(dead_code))]
fn fract(x: f32) -> f32 {
    x - x.floor()
}

#[cfg_attr(not(test), allow(dead_code))]
fn hash12(p: (f32, f32)) -> f32 {
    fract((p.0 * 12.9898 + p.1 * 78.233).sin() * 43_758.547)
}

#[cfg_attr(not(test), allow(dead_code))]
fn vnoise(p: (f32, f32)) -> f32 {
    let i = (p.0.floor(), p.1.floor());
    let mut f = (fract(p.0), fract(p.1));
    f = (f.0 * f.0 * (3.0 - 2.0 * f.0), f.1 * f.1 * (3.0 - 2.0 * f.1));
    let a = hash12((i.0 + 0.5, i.1 + 0.5));
    let b = hash12((i.0 + 1.5, i.1 + 0.5));
    let c = hash12((i.0 + 0.5, i.1 + 1.5));
    let d = hash12((i.0 + 1.5, i.1 + 1.5));
    let x1 = a + (b - a) * f.0;
    let x2 = c + (d - c) * f.0;
    x1 + (x2 - x1) * f.1
}

#[cfg_attr(not(test), allow(dead_code))]
fn in_heart(q: (f32, f32), s: f32) -> f32 {
    let s = s.max(0.001);
    let q = (q.0 / s, q.1 / s);
    let a = q.0 * q.0 + q.1 * q.1 - 1.0;
    q.0 * q.0 * q.1 * q.1 * q.1 - a * a * a
}

#[cfg_attr(not(test), allow(dead_code))]
fn heart_q(uv: (f32, f32), aspect: f32) -> (f32, f32) {
    let q = ((uv.0 - 0.5) * aspect * 1.5, (uv.1 - 0.5) * 1.5);
    (q.0, -q.1 + 0.1)
}

#[cfg_attr(not(test), allow(dead_code))]
fn heart_scale(q: (f32, f32)) -> f32 {
    let mut lo = 0.01;
    let mut hi = 3.0;
    if in_heart(q, hi) < 0.0 {
        return hi;
    }
    for _ in 0..14 {
        let mid = 0.5 * (lo + hi);
        if in_heart(q, mid) > 0.0 {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    hi
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const FRAME: (f32, f32) = (320.0, 180.0);

    fn all() -> Vec<WipePattern> {
        [
            1, 2, 3, 4, 5, 6, 7, 8, 21, 22, 23, 24, 101, 102, 103, 104, 105, 106, 107, 108, 109,
            110, 111, 112, 113, 114, 115, 116,
        ]
        .into_iter()
        .map(WipePattern::parse)
        .collect()
    }

    fn luma_at(uv: (f32, f32)) -> f32 {
        0.2 + 0.6 * uv.0
    }

    #[test]
    fn the_smpte_codes_map_to_the_smpte_masks_and_back() {
        let table = [
            (1, WipePattern::LinearLeft, "wipe_left"),
            (2, WipePattern::LinearDown, "wipe_down"),
            (3, WipePattern::BoxTopLeft, "box_wipe_tl"),
            (4, WipePattern::BoxTopRight, "box_wipe_tr"),
            (5, WipePattern::BoxBottomRight, "box_wipe_br"),
            (6, WipePattern::BoxBottomLeft, "box_wipe_bl"),
            (7, WipePattern::FourBoxCorners, "four_box_wipe_ci"),
            (8, WipePattern::FourBoxCenters, "four_box_wipe_co"),
            (21, WipePattern::BarnDoorsVertical, "barn_doors_v"),
            (22, WipePattern::BarnDoorsHorizontal, "barn_doors_h"),
            (23, WipePattern::BoxTopCenter, "box_wipe_tc"),
            (24, WipePattern::BoxRightCenter, "box_wipe_rc"),
        ];
        for (code, pattern, name) in table {
            assert_eq!(WipePattern::parse(code), pattern, "code {code}");
            assert_eq!(pattern.code(), code);
            assert_eq!(pattern.name(), name);
        }
        assert_eq!(
            WipePattern::parse(999),
            WipePattern::LinearLeft,
            "unknown is SMPTE 1"
        );
    }

    #[test]
    fn p_zero_hides_and_p_one_reveals_every_pattern_at_every_pixel() {
        for pattern in all() {
            for iy in 0..=18 {
                for ix in 0..=32 {
                    let uv = (ix as f32 / 32.0, iy as f32 / 18.0);
                    let luma = luma_at(uv);
                    let at = |p: f32| pattern.mask(uv, p, 0.04, FRAME, luma);
                    assert!(
                        at(0.0).abs() < 1e-6,
                        "{} at {uv:?} p=0: {}",
                        pattern.name(),
                        at(0.0)
                    );
                    assert!(
                        (at(1.0) - 1.0).abs() < 1e-5,
                        "{} at {uv:?} p=1: {}",
                        pattern.name(),
                        at(1.0)
                    );
                }
            }
        }
    }

    #[test]
    fn the_mask_never_goes_backwards_along_p() {
        for pattern in all() {
            for iy in 0..=9 {
                for ix in 0..=16 {
                    let uv = (ix as f32 / 16.0, iy as f32 / 9.0);
                    let luma = luma_at(uv);
                    let mut last = 0.0;
                    for step in 0..=100 {
                        let p = step as f32 / 100.0;
                        let m = pattern.mask(uv, p, 0.02, FRAME, luma);
                        assert!(
                            m + 1e-6 >= last,
                            "{} at {uv:?}: {last} then {m} at p={p}",
                            pattern.name()
                        );
                        last = m;
                    }
                }
            }
        }
    }

    #[test]
    fn a_reference_frame_at_half_progress_has_the_expected_shape() {
        // 8×4 at p=0.5, hard edge: the left half is revealed by the linear wipe, the right half is not.
        let pattern = WipePattern::LinearLeft;
        let frame =
            |ix: usize| pattern.mask(((ix as f32 + 0.5) / 8.0, 0.5), 0.5, 0.0, (8.0, 4.0), 0.0);
        assert_eq!(
            (0..8).map(frame).collect::<Vec<_>>(),
            vec![1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0]
        );
        // The four corners of a top-left box at p=0.5: covered for x,y < 0.5.
        let boxed = WipePattern::BoxTopLeft;
        assert_eq!(boxed.mask((0.25, 0.25), 0.5, 0.0, FRAME, 0.0), 1.0);
        assert_eq!(boxed.mask((0.75, 0.25), 0.5, 0.0, FRAME, 0.0), 0.0);
        assert_eq!(boxed.mask((0.25, 0.75), 0.5, 0.0, FRAME, 0.0), 0.0);
        assert_eq!(boxed.mask((0.75, 0.75), 0.5, 0.0, FRAME, 0.0), 0.0);
        // Barn doors: the centre is revealed first.
        let doors = WipePattern::BarnDoorsVertical;
        assert_eq!(doors.mask((0.5, 0.5), 0.5, 0.0, FRAME, 0.0), 1.0);
        assert_eq!(doors.mask((0.05, 0.5), 0.5, 0.0, FRAME, 0.0), 0.0);
        // Clock: 12 o'clock (the top edge) first, 6 o'clock last at the half.
        let clock = WipePattern::Clock;
        assert_eq!(clock.mask((0.5, 0.02), 0.5, 0.0, FRAME, 0.0), 1.0);
        assert_eq!(clock.mask((0.5, 0.98), 0.5, 0.0, FRAME, 0.0), 0.0);
        // Iris open: the centre first, the corners last at the half.
        let iris = WipePattern::IrisOpen;
        assert_eq!(iris.mask((0.5, 0.5), 0.5, 0.0, FRAME, 0.0), 1.0);
        assert_eq!(iris.mask((0.02, 0.02), 0.5, 0.0, FRAME, 0.0), 0.0);
    }

    #[test]
    fn a_border_is_a_line_at_the_moving_edge() {
        let pattern = WipePattern::LinearLeft;
        let width = 0.02;
        assert_eq!(pattern.border((0.5, 0.5), 0.5, width, FRAME, 0.0), 1.0);
        assert!(pattern.border((0.9, 0.5), 0.5, width, FRAME, 0.0) < 1e-6);
        assert_eq!(pattern.border((0.5, 0.5), 0.0, width, FRAME, 0.0), 0.0);
        assert_eq!(pattern.border((0.5, 0.5), 1.0, width, FRAME, 0.0), 0.0);
        assert_eq!(pattern.border((0.5, 0.5), 0.5, 0.0, FRAME, 0.0), 0.0);
    }

    #[test]
    fn settings_read_the_layer_group_and_park_an_animated_start() {
        gst::init().unwrap();
        let values = json!({
            "u_pattern": 21, "u_softness": 0.1, "u_border": 0.02, "u_border_color": 0xff0000ffu32,
            "u_start": 1764150000000.0, "u_duration": 500, "u_invert": true, "u_position": 0.25
        });
        let settings = Settings::of(values.as_object().unwrap());
        assert_eq!(settings.pattern, WipePattern::BarnDoorsVertical);
        assert_eq!(settings.softness, 0.1);
        assert_eq!(settings.border, 0.02);
        assert!(settings.invert);
        assert_eq!(settings.start_ms, Some(1764150000000.0));
        assert_eq!(settings.duration_ms, 500.0);
        assert_eq!(settings.position, 0.25);

        let uniforms = settings.uniforms(PARKED_START);
        assert_eq!(uniforms.get::<i32>("u_pattern").unwrap(), 21);
        assert_eq!(uniforms.get::<f32>("u_duration").unwrap(), 0.5);
        assert_eq!(uniforms.get::<f32>("u_start").unwrap(), PARKED_START);
        assert_eq!(uniforms.get::<f32>("u_invert").unwrap(), 1.0);
        assert_eq!(uniforms.get::<f32>("u_position").unwrap(), 0.25);
        let red = uniforms.get::<f32>("u_border_color").unwrap();
        assert!((red * 16_777_216.0 - 16_711_680.0).abs() < 1.0, "{red}");

        let empty = Settings::of(&Map::new());
        assert_eq!(empty.pattern, WipePattern::LinearLeft);
        assert!(!empty.animated());
        assert_eq!(empty.position, 1.0, "identity: the whole incoming picture");
        assert!(empty.is_identity(), "the identity pass can be bypassed");
        let identity = empty.uniforms(0.0);
        assert_eq!(identity.get::<f32>("u_position").unwrap(), 1.0);

        let half = Settings::of(&Map::from_iter([("u_position".into(), json!(0.5))]));
        assert!(!half.is_identity(), "a half reveal renders the mask");
        let animated = Settings::of(&Map::from_iter([("u_duration".into(), json!(500.0))]));
        assert!(!animated.is_identity(), "an animated run needs its latch");
        assert_eq!(identity.get::<f32>("u_duration").unwrap(), 0.0);
    }
}
