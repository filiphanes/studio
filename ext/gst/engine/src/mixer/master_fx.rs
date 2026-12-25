//! The master FX pass: a post-mix `glshader` whose fragment is [`FRAGMENT`] and whose
//! mode, progress and timing arrive in an `fx` prop group on the shader element.
//!
//! The pass is one fragment for every effect (the ported Strom bodies in `master_fx.glsl`), so a take
//! changes uniforms instead of recompiling a shader. The values are the group's names (`master-fx`,
//! `master-fx-progress`, `master-fx-start`, `master-fx-duration`, `master-fx-intensity`); the shader maps
//! hub time to branch PTS through the first-buffer start latch, exactly like the wipe pass, and a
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
    if settings.animated() {
        crate::mixer::latch_start(
            element,
            settings.uniforms(crate::mixer::PARKED_START),
            elapsed_s.max(0.0),
        );
    } else {
        crate::mixer::cancel_start_latch(element);
        element.set_property("uniforms", settings.uniforms(0.0));
    }
    // `u_fx == 0` is an exact copy: a passthrough glshader does no FBO bind and no fragment pass.
    crate::mixer::set_passthrough(element, settings.is_identity());
}

#[cfg(test)]
#[path = "../tests/mixer_master_fx.rs"]
mod tests;
