//! The master FX pass (STROM.md ST07): a post-mix `glshader` whose fragment is [`FRAGMENT`] and whose
//! mode, progress and timing arrive in an `fx` prop group on the shader element.
//!
//! The pass is one fragment for every effect (the ported Strom bodies in `master_fx.glsl`), so a take
//! changes uniforms instead of recompiling a shader. The values are the group's names (`master-fx`,
//! `master-fx-progress`, `master-fx-start`, `master-fx-duration`, `master-fx-intensity`); the shader maps
//! hub time to branch PTS through the first-buffer start latch, exactly like the wipe pass (ST06), and a
//! group without a duration is a manual fader at `master-fx-progress`.
//!
//! The CPU reference below mirrors the fragment for the reference-frame tests; it is test-only.

use gst::prelude::*;
use gstreamer as gst;
use serde_json::{Map, Value as Json};

/// The fragment: the Strom master shaders combined into one `u_fx` switch.
pub const FRAGMENT: &str = include_str!("master_fx.glsl");

/// The effects of the pass. `WhipLeft` and `WhipRight` share one body and differ in direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FxKind {
    None,
    Glitch,
    Flash,
    WhipLeft,
    WhipRight,
    Punch,
    Pixelate,
    ZoomBlur,
    Spin,
    Roll,
    Negative,
    Ripple,
}

impl FxKind {
    /// Parses the `master-fx` value; an unknown name is `None` (the pass is then the identity, never a
    /// random effect).
    pub fn parse(name: &str) -> Self {
        match name {
            "glitch" => Self::Glitch,
            "flash" => Self::Flash,
            "whipLeft" => Self::WhipLeft,
            "whipRight" => Self::WhipRight,
            "punch" => Self::Punch,
            "pixelate" => Self::Pixelate,
            "zoomBlur" => Self::ZoomBlur,
            "spin" => Self::Spin,
            "roll" => Self::Roll,
            "negative" => Self::Negative,
            "ripple" => Self::Ripple,
            _ => Self::None,
        }
    }

    /// The `u_fx` code in the fragment; 0 is the identity.
    pub fn code(self) -> i32 {
        match self {
            Self::None => 0,
            Self::Glitch => 1,
            Self::Flash => 2,
            Self::WhipLeft | Self::WhipRight => 3,
            Self::Punch => 4,
            Self::Pixelate => 5,
            Self::ZoomBlur => 6,
            Self::Spin => 7,
            Self::Roll => 8,
            Self::Negative => 9,
            Self::Ripple => 10,
        }
    }

    /// The group's `master-fx` name (the tests' round trip; the engine's telemetry does not need it).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Glitch => "glitch",
            Self::Flash => "flash",
            Self::WhipLeft => "whipLeft",
            Self::WhipRight => "whipRight",
            Self::Punch => "punch",
            Self::Pixelate => "pixelate",
            Self::ZoomBlur => "zoomBlur",
            Self::Spin => "spin",
            Self::Roll => "roll",
            Self::Negative => "negative",
            Self::Ripple => "ripple",
        }
    }
}

/// One `fx` group's values in the shader's units.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Settings {
    pub kind: FxKind,
    /// The manual fader position (0..1); ignored while the run is animated.
    pub progress: f64,
    /// The take's hub start in ms (the first-buffer probe seeds the elapsed time).
    pub start_ms: Option<f64>,
    /// The run length in ms; 0 is the manual fader.
    pub duration_ms: f64,
    pub intensity: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            kind: FxKind::None,
            progress: 0.0,
            start_ms: None,
            duration_ms: 0.0,
            intensity: 1.0,
        }
    }
}

impl Settings {
    /// Reads an `fx` group's `values`. Missing values are the identity (`none`, intensity 1).
    pub fn of(values: &Map<String, Json>) -> Self {
        let num = |key: &str, default: f64| {
            values
                .get(key)
                .and_then(Json::as_f64)
                .filter(|v| v.is_finite())
                .unwrap_or(default)
        };
        let name = values
            .get("master-fx")
            .and_then(Json::as_str)
            .unwrap_or("none");
        let kind = FxKind::parse(name);
        if kind == FxKind::None && name != "none" {
            tracing::warn!(name, "unknown master FX; the pass is the identity");
        }
        Self {
            kind,
            progress: num("master-fx-progress", 0.0).clamp(0.0, 1.0),
            start_ms: values.get("master-fx-start").and_then(Json::as_f64),
            duration_ms: num("master-fx-duration", 0.0).max(0.0),
            intensity: num("master-fx-intensity", 1.0).clamp(0.0, 1.0),
        }
    }

    /// Whether the run animates itself from the buffer PTS (a first-buffer start latch).
    pub fn animated(&self) -> bool {
        self.duration_ms > 0.0 && self.kind != FxKind::None
    }

    /// Whether the pass is the identity: no effect selected, so the shader can be bypassed entirely.
    pub fn is_identity(&self) -> bool {
        self.kind == FxKind::None
    }

    /// The element's `uniforms`. `start_s` is the take's start on the branch's PTS, or the parked value
    /// while the probe waits for the first buffer.
    pub fn uniforms(&self, start_s: f32) -> gst::Structure {
        let mut structure = gst::Structure::new_empty("uniforms");
        structure.set("u_fx", self.kind.code());
        structure.set("u_progress", self.progress as f32);
        structure.set("u_start", start_s);
        structure.set("u_duration", (self.duration_ms / 1000.0) as f32);
        structure.set("u_intensity", self.intensity as f32);
        let (dir_x, dir_y): (f32, f32) = match self.kind {
            FxKind::WhipLeft => (-1.0, 0.0),
            FxKind::WhipRight => (1.0, 0.0),
            _ => (0.0, 0.0),
        };
        structure.set("u_dir_x", dir_x);
        structure.set("u_dir_y", dir_y);
        structure
    }
}

/// Applies an `fx` group to the post-mix `glshader`: its fragment (once), its uniforms, and for an
/// animated run the one-shot probe that latches `u_start` on the first buffer. `elapsed_s` is the time
/// since the take's hub start, so a graph rebuilt mid-take resumes at its position.
pub fn apply(element: &gst::Element, values: &Map<String, Json>, elapsed_s: f32) {
    if element.property::<Option<String>>("fragment").is_none() {
        element.set_property("fragment", FRAGMENT);
    }
    let settings = Settings::of(values);
    let start = if settings.animated() {
        crate::mixer::wipe::PARKED_START
    } else {
        0.0
    };
    element.set_property("uniforms", settings.uniforms(start));
    // `u_fx == 0` is an exact copy: a passthrough glshader does no FBO bind and no fragment pass.
    crate::mixer::set_passthrough(element, settings.is_identity());
    if settings.animated() {
        crate::mixer::wipe::latch_start(element, elapsed_s.max(0.0));
    }
}

// ── CPU reference (test-only) ─────────────────────────────────────────────────────────────────────

/// A test image: RGBA f32 in 0..1, row-major.
#[cfg(test)]
#[derive(Debug, Clone)]
pub struct Image {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<[f32; 4]>,
}

#[cfg(test)]
impl Image {
    pub fn from_rgba(bytes: &[u8], width: usize, height: usize) -> Self {
        let pixels = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|p| {
                [
                    f32::from(p[0]) / 255.0,
                    f32::from(p[1]) / 255.0,
                    f32::from(p[2]) / 255.0,
                    f32::from(p[3]) / 255.0,
                ]
            })
            .collect();
        Self {
            width,
            height,
            pixels,
        }
    }

    pub fn to_rgba(&self) -> Vec<u8> {
        self.pixels
            .iter()
            .flat_map(|p| p.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8))
            .collect()
    }

    fn at(&self, x: usize, y: usize) -> [f32; 4] {
        self.pixels[y * self.width + x]
    }

    /// Bilinear sample at normalized `(u, v)`, clamped to the image. GL maps `(x + 0.5) / width` to
    /// the centre of texel `x`, so the half-texel offset is part of the reference.
    fn sample(&self, u: f32, v: f32) -> [f32; 4] {
        let x = (u.clamp(0.0, 1.0) * self.width as f32 - 0.5)
            .max(0.0)
            .min(self.width.saturating_sub(1) as f32);
        let y = (v.clamp(0.0, 1.0) * self.height as f32 - 0.5)
            .max(0.0)
            .min(self.height.saturating_sub(1) as f32);
        let x0 = x.floor() as usize;
        let y0 = y.floor() as usize;
        let x1 = (x0 + 1).min(self.width - 1);
        let y1 = (y0 + 1).min(self.height - 1);
        let fx = x - x0 as f32;
        let fy = y - y0 as f32;
        std::array::from_fn(|c| {
            let top = self.at(x0, y0)[c] * (1.0 - fx) + self.at(x1, y0)[c] * fx;
            let bottom = self.at(x0, y1)[c] * (1.0 - fx) + self.at(x1, y1)[c] * fx;
            top * (1.0 - fy) + bottom * fy
        })
    }
}

#[cfg(test)]
fn hash12(p: (f32, f32)) -> f32 {
    let v = (p.0 * 12.9898 + p.1 * 78.233).sin() * 43_758.545;
    v - v.floor()
}

/// The CPU mirror of `master_fx.glsl` at `progress`, for a single frame with no clock (the manual form).
#[cfg(test)]
pub fn reference(kind: FxKind, input: &Image, progress: f32) -> Image {
    let p = progress.clamp(0.0, 1.0);
    let envelope = 4.0 * p * (1.0 - p);
    let (w, h) = (input.width as f32, input.height as f32);
    let dir = match kind {
        FxKind::WhipLeft => (-1.0f32, 0.0f32),
        FxKind::WhipRight => (1.0f32, 0.0f32),
        _ => (0.0, 0.0),
    };
    let mut out = Vec::with_capacity(input.pixels.len());
    for y in 0..input.height {
        for x in 0..input.width {
            let uv = (
                (x as f32 + 0.5) / input.width as f32,
                (y as f32 + 0.5) / input.height as f32,
            );
            let rgba = match kind {
                FxKind::None => input.sample(uv.0, uv.1),
                FxKind::Flash => {
                    let s = input.sample(uv.0, uv.1);
                    [
                        s[0] + (1.0 - s[0]) * envelope,
                        s[1] + (1.0 - s[1]) * envelope,
                        s[2] + (1.0 - s[2]) * envelope,
                        s[3],
                    ]
                }
                FxKind::Negative => {
                    let s = input.sample(uv.0, uv.1);
                    [
                        s[0] + (1.0 - 2.0 * s[0]) * envelope,
                        s[1] + (1.0 - 2.0 * s[1]) * envelope,
                        s[2] + (1.0 - 2.0 * s[2]) * envelope,
                        s[3],
                    ]
                }
                FxKind::WhipLeft | FxKind::WhipRight => {
                    let e = envelope;
                    let step = (dir.0 * e * 0.05, dir.1 * e * 0.05);
                    let mut sum = [0.0f32; 4];
                    for i in -4..=4 {
                        let s = input.sample(
                            (uv.0 + step.0 * i as f32).clamp(0.0, 1.0),
                            (uv.1 + step.1 * i as f32).clamp(0.0, 1.0),
                        );
                        for c in 0..4 {
                            sum[c] += s[c];
                        }
                    }
                    [sum[0] / 9.0, sum[1] / 9.0, sum[2] / 9.0, sum[3] / 9.0]
                }
                FxKind::Punch => {
                    let e = envelope.powf(0.5);
                    let zoom = 1.0 - 0.35 * e;
                    let t = (p * 30.0).floor();
                    let shake = (
                        (hash12((t, 1.0)) - 0.5) * 0.04 * e,
                        (hash12((t, 2.0)) - 0.5) * 0.04 * e,
                    );
                    input.sample(
                        ((uv.0 - 0.5) * zoom + 0.5 + shake.0).clamp(0.0, 1.0),
                        ((uv.1 - 0.5) * zoom + 0.5 + shake.1).clamp(0.0, 1.0),
                    )
                }
                FxKind::Pixelate => {
                    let e = envelope.powf(0.5);
                    let block = (e * 160.0).max(1.0);
                    let bx = block / w;
                    let by = block / h;
                    let q = (
                        ((uv.0 / bx).floor() + 0.5) * bx,
                        ((uv.1 / by).floor() + 0.5) * by,
                    );
                    input.sample(q.0, q.1)
                }
                FxKind::ZoomBlur => {
                    let e = envelope;
                    let d = (uv.0 - 0.5, uv.1 - 0.5);
                    let mut sum = [0.0f32; 4];
                    for i in 0..8 {
                        let t = i as f32 / 7.0;
                        let s = input.sample(uv.0 - d.0 * t * 0.3 * e, uv.1 - d.1 * t * 0.3 * e);
                        for c in 0..4 {
                            sum[c] += s[c];
                        }
                    }
                    [sum[0] / 8.0, sum[1] / 8.0, sum[2] / 8.0, sum[3] / 8.0]
                }
                FxKind::Spin => {
                    let e = envelope;
                    let ang = e * 0.45;
                    let (ca, sa) = (ang.cos(), ang.sin());
                    let asp = (w / h, 1.0);
                    let q = ((uv.0 - 0.5) * asp.0, uv.1 - 0.5);
                    let r = (q.0 * ca - q.1 * sa, q.0 * sa + q.1 * ca);
                    let o = (
                        r.0 / asp.0 * (1.0 - 0.18 * e) + 0.5,
                        r.1 * (1.0 - 0.18 * e) + 0.5,
                    );
                    input.sample(o.0.clamp(0.0, 1.0), o.1.clamp(0.0, 1.0))
                }
                FxKind::Roll => {
                    let n = 10.0;
                    let s = p * p * p * (p * (p * 6.0 - 15.0) + 10.0);
                    let roll = n * s;
                    let vel = n * 30.0 * p * p * (1.0 - p) * (1.0 - p);
                    let blur = (vel * 0.015).clamp(0.0, 0.45);
                    let yc = (uv.1 + roll).fract();
                    let seam = yc.min(1.0 - yc);
                    let tear = (1.0 - smoothstep(0.0, 0.12, seam)) * (vel * 0.03).clamp(0.0, 1.0);
                    let xoff = tear * 0.06 * (0.5 - yc).signum();
                    let mut acc = [0.0f32; 4];
                    for i in 0..7 {
                        let o = (i as f32 / 6.0 - 0.5) * blur;
                        let yy = (uv.1 + roll + o).fract();
                        let s = input.sample((uv.0 + xoff).clamp(0.0, 1.0), yy);
                        for c in 0..4 {
                            acc[c] += s[c];
                        }
                    }
                    let mut rgb = [acc[0] / 7.0, acc[1] / 7.0, acc[2] / 7.0];
                    let bar = (1.0 - smoothstep(0.0, 0.05, seam)) * (vel * 0.05).clamp(0.0, 1.0);
                    for channel in &mut rgb {
                        *channel *= 1.0 - 0.85 * bar;
                    }
                    let src = input.sample(uv.0, yc);
                    [rgb[0], rgb[1], rgb[2], src[3]]
                }
                FxKind::Ripple => {
                    let e = envelope;
                    let d = (uv.0 - 0.5, uv.1 - 0.5);
                    let r = (d.0 * d.0 + d.1 * d.1).sqrt();
                    let wave = (r * 50.0 - p * 32.0).sin() * 0.045 * e;
                    let q = (
                        uv.0 + (d.0 / r.max(0.001)) * wave,
                        uv.1 + (d.1 / r.max(0.001)) * wave,
                    );
                    input.sample(q.0.clamp(0.0, 1.0), q.1.clamp(0.0, 1.0))
                }
                FxKind::Glitch => {
                    // The hashed body is only checked structurally; this mirrors it for completeness.
                    let e = envelope.powf(0.4);
                    let t = (p * 30.0).floor();
                    let band = (uv.1 * 24.0).floor();
                    let shift = (hash12((band, t)) - 0.5)
                        * 0.55
                        * e
                        * if hash12((band, t + 13.0)) >= 0.35 {
                            1.0
                        } else {
                            0.0
                        };
                    let u = (uv.0 + shift).fract();
                    let vband = (u * 16.0).floor();
                    let v = (uv.1
                        + (hash12((vband, t + 29.0)) - 0.5)
                            * 0.25
                            * e
                            * if hash12((vband, t + 31.0)) >= 0.55 {
                                1.0
                            } else {
                                0.0
                            })
                    .fract();
                    let row = (v * h).floor();
                    let u = (u
                        + (hash12((row, t)) - 0.5)
                            * 0.05
                            * e
                            * if hash12((row, t + 7.0)) >= 0.8 {
                                1.0
                            } else {
                                0.0
                            })
                    .fract();
                    let ca = 0.03 * e;
                    let r = input.sample((u + ca).fract(), v)[0];
                    let c = input.sample(u, v);
                    let b = input.sample((u - ca).fract(), v)[2];
                    let noise = (hash12((u * w + t, v * h + t)) - 0.5) * 0.4 * e;
                    [
                        (r + noise).clamp(0.0, 1.0),
                        (c[1] + noise).clamp(0.0, 1.0),
                        (b + noise).clamp(0.0, 1.0),
                        c[3],
                    ]
                }
            };
            out.push(rgba);
        }
    }
    Image {
        width: input.width,
        height: input.height,
        pixels: out,
    }
}

#[cfg(test)]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_none_is_the_identity_pass() {
        assert!(Settings::default().is_identity());
        assert!(
            Settings::of(&serde_json::Map::from_iter([(
                "master-fx".into(),
                json!("none")
            )]))
            .is_identity()
        );
        for name in ["glitch", "flash", "whipLeft", "punch", "negative"] {
            let settings = Settings::of(&serde_json::Map::from_iter([(
                "master-fx".into(),
                json!(name),
            )]));
            assert!(!settings.is_identity(), "{name} must render");
        }
    }

    #[test]
    fn a_group_defaults_to_the_identity_and_parses_every_effect() {
        gst::init().unwrap();
        let names = [
            ("glitch", FxKind::Glitch),
            ("flash", FxKind::Flash),
            ("whipLeft", FxKind::WhipLeft),
            ("whipRight", FxKind::WhipRight),
            ("punch", FxKind::Punch),
            ("pixelate", FxKind::Pixelate),
            ("zoomBlur", FxKind::ZoomBlur),
            ("spin", FxKind::Spin),
            ("roll", FxKind::Roll),
            ("negative", FxKind::Negative),
            ("ripple", FxKind::Ripple),
        ];
        for (name, kind) in names {
            assert_eq!(FxKind::parse(name), kind);
            assert_eq!(kind.name(), name);
        }
        assert_eq!(FxKind::parse("none"), FxKind::None);
        assert_eq!(FxKind::parse("nope"), FxKind::None);
        let values = json!({ "master-fx": "flash" }).as_object().unwrap().clone();
        let settings = Settings::of(&values);
        assert_eq!(settings.kind, FxKind::Flash);
        assert_eq!(settings.intensity, 1.0);
        assert!(!settings.animated());
        let uniforms = settings.uniforms(0.0);
        assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 2);
    }

    #[test]
    fn whip_direction_and_the_timing_are_in_the_uniforms() {
        gst::init().unwrap();
        let values = json!({
            "master-fx": "whipLeft",
            "master-fx-start": 1000.0,
            "master-fx-duration": 500.0,
            "master-fx-intensity": 0.5
        })
        .as_object()
        .unwrap()
        .clone();
        let settings = Settings::of(&values);
        assert!(settings.animated());
        let uniforms = settings.uniforms(1.5);
        assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 3);
        assert_eq!(uniforms.get::<f32>("u_dir_x").unwrap(), -1.0);
        assert_eq!(uniforms.get::<f32>("u_duration").unwrap(), 0.5);
        assert_eq!(uniforms.get::<f32>("u_intensity").unwrap(), 0.5);
    }

    fn gradient(width: usize, height: usize) -> Image {
        let mut pixels = Vec::new();
        for y in 0..height {
            for x in 0..width {
                pixels.push([
                    x as f32 / width as f32,
                    y as f32 / height as f32,
                    ((x + y) % 7) as f32 / 6.0,
                    1.0,
                ]);
            }
        }
        Image {
            width,
            height,
            pixels,
        }
    }

    #[test]
    fn an_animated_group_parks_the_start_and_a_manual_one_uses_progress() {
        gst::init().unwrap();
        let Some(shader) = gst::ElementFactory::make("glshader").build().ok() else {
            eprintln!("skipping the master FX apply test: no glshader");
            return;
        };
        let animated = json!({
            "master-fx": "ripple",
            "master-fx-start": 1000.0,
            "master-fx-duration": 500.0
        })
        .as_object()
        .unwrap()
        .clone();
        apply(&shader, &animated, 0.2);
        let uniforms = shader.property::<gst::Structure>("uniforms");
        assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 10);
        assert_eq!(
            uniforms.get::<f32>("u_start").unwrap(),
            crate::mixer::wipe::PARKED_START,
            "the first-buffer probe will latch it"
        );
        let manual = json!({
            "master-fx": "flash",
            "master-fx-progress": 0.25,
            "master-fx-duration": 0
        })
        .as_object()
        .unwrap()
        .clone();
        apply(&shader, &manual, 0.0);
        let uniforms = shader.property::<gst::Structure>("uniforms");
        assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 2);
        assert_eq!(uniforms.get::<f32>("u_start").unwrap(), 0.0);
        assert_eq!(uniforms.get::<f32>("u_progress").unwrap(), 0.25);
    }

    #[test]
    fn the_reference_is_identity_at_both_ends() {
        let input = gradient(16, 9);
        for kind in [
            FxKind::Flash,
            FxKind::Negative,
            FxKind::WhipLeft,
            FxKind::WhipRight,
            FxKind::Punch,
            FxKind::Pixelate,
            FxKind::ZoomBlur,
            FxKind::Spin,
            FxKind::Roll,
            FxKind::Ripple,
        ] {
            for p in [0.0, 1.0] {
                let out = reference(kind, &input, p);
                for (a, b) in input.pixels.iter().zip(&out.pixels) {
                    for c in 0..4 {
                        assert!(
                            (a[c] - b[c]).abs() < 1e-4,
                            "{kind:?} at {p}: {a:?} vs {b:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn the_reference_changes_the_picture_at_the_peak() {
        let input = gradient(16, 9);
        for kind in [
            FxKind::Flash,
            FxKind::Negative,
            FxKind::WhipLeft,
            FxKind::Punch,
            FxKind::Pixelate,
            FxKind::ZoomBlur,
            FxKind::Spin,
            FxKind::Roll,
            FxKind::Ripple,
        ] {
            let out = reference(kind, &input, 0.5);
            let changed = input
                .pixels
                .iter()
                .zip(&out.pixels)
                .any(|(a, b)| (a[0] - b[0]).abs() > 1e-3);
            assert!(changed, "{kind:?} did not change the picture at the peak");
        }
    }
}
