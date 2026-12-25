//! Blends and transitions as pure values: the element's blend function pairs, the premultiplied
//! pairs of the pass below full opacity, and the alpha each side of a transition takes at its position.
//!
//! The blend pairs are the measurements (`ext/gst/README.md`, on `glvideomixer`, workload C): `normal` and
//! `add` are exact at any opacity with the element's own pairs; `multiply` and `screen` are exact at full opacity
//! with their native pairs, and below it the premultiplied pass (`pre_<n>_<side>`, a glshader in front of the pad)
//! gives `(color·opacity, opacity)` with the pad's alpha at 1, which takes the premultiplied pairs.

/// The blends (`blend` in layers.js). Any other name is a graph error for now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blend {
    Normal,
    Add,
    Multiply,
    Screen,
}

impl Blend {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "normal" => Self::Normal,
            "add" => Self::Add,
            "multiply" => Self::Multiply,
            "screen" => Self::Screen,
            _ => return None,
        })
    }

    /// The element's `blend-function-src-rgb` and `blend-function-dst-rgb` for this blend at any opacity
    /// (normal and add) or at full opacity (multiply and screen).
    pub fn native(self) -> (&'static str, &'static str) {
        match self {
            Self::Normal => ("src-alpha", "one-minus-src-alpha"),
            Self::Add => ("src-alpha", "one"),
            Self::Multiply => ("dst-color", "one-minus-src-alpha"),
            Self::Screen => ("src-alpha", "one-minus-src-color"),
        }
    }

    /// The pair for a premultiplied source (the pass below full opacity). Only multiply and screen need the pass.
    /// The pass itself comes later; the pair is kept here with the measurement it comes from.
    #[allow(dead_code)]
    pub fn premultiplied(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Multiply => Some(("dst-color", "one-minus-src-alpha")),
            Self::Screen => Some(("one", "one-minus-src-color")),
            Self::Normal | Self::Add => None,
        }
    }
}

/// The transition styles (`transition-style`). `push` and `slide` move the pads' `xpos`; `wipe`
/// masks the incoming side in a `glshader` pass; `sting` needs its own clip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Style {
    Cut,
    /// A cut at the envelope's peak: the cut-family effects switch under their most obscured frame
    /// (`MasterBase::DelayedCut`). Not a playout transition style; playout writes it as the base
    /// of `glitch`, `punch`, `pixelate`, `zoomBlur`, `spin` and `roll`.
    DelayedCut,
    Mix,
    Dip,
    Push,
    Slide,
    Wipe,
}

impl Style {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "cut" => Self::Cut,
            "delayed-cut" => Self::DelayedCut,
            "mix" => Self::Mix,
            "dip" => Self::Dip,
            "push" => Self::Push,
            "slide" => Self::Slide,
            "wipe" => Self::Wipe,
            _ => return None,
        })
    }

    /// How far a side's pad moves sideways at progress `p`, in output pixels: `slide` moves `b` over a
    /// still `a`, `push` moves both. Both sides are opaque; the movement is the
    /// transition. `reverse` swaps the direction (`transition-reverse`). A wipe or a sting is a pass, not
    /// a move.
    pub fn shift(self, side: Side, p: f64, output_width: f64, reverse: bool) -> f64 {
        let p = p.clamp(0.0, 1.0);
        let sign = if reverse { -1.0 } else { 1.0 };
        match (self, side) {
            (Self::Push, Side::A) => -sign * p * output_width,
            (Self::Push, Side::B) | (Self::Slide, Side::B) => sign * (1.0 - p) * output_width,
            _ => 0.0,
        }
    }
}

/// Which side of a layer's transition a pad is: `a` is the picture the transition starts from, `b` the incoming one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    A,
    B,
}

/// The alpha factor of one side at transition position `p`, from the transitions table. `cut` switches at 1
/// (position 0 shows `a` only, 1 shows `b` only), `mix` takes `b` from 0 to 1, and `dip` is `dip_weights`.
pub fn side_factor(style: Style, side: Side, p: f64) -> f64 {
    match (style, side) {
        (Style::Cut, Side::A) => {
            if p < 1.0 {
                1.0
            } else {
                0.0
            }
        }
        (Style::Cut, Side::B) => {
            if p < 1.0 {
                0.0
            } else {
                1.0
            }
        }
        (Style::DelayedCut, Side::A) => {
            if p < 0.5 {
                1.0
            } else {
                0.0
            }
        }
        (Style::DelayedCut, Side::B) => {
            if p < 0.5 {
                0.0
            } else {
                1.0
            }
        }
        (Style::Mix, Side::A) => 1.0,
        (Style::Mix, Side::B) => p.clamp(0.0, 1.0),
        (Style::Dip, Side::A) => dip_weights(p).0,
        (Style::Dip, Side::B) => dip_weights(p).1,
        // `slide` and `push` show both pictures and move them instead; a `wipe` masks `b` in its shader
        // pass, so both pads stay at their own opacity.
        (Style::Push | Style::Slide | Style::Wipe, _) => 1.0,
    }
}

/// The dip, as the alphas of `a` and `b` over a solid color pad of the color's own alpha: `(a, b)`. At `p ≤ ½`
/// `a` fades to 1 − 2p and the color takes the rest (2p), and at `p > ½` `b` fades in from it (2p − 1). Over an
/// opaque color pad these alphas give the weights: at 0.25 half `a` and half the color, at 0.5 the color
/// alone, at 0.75 half the color and half `b`. The color pad's weight is what the alphas leave, so it needs no
/// alpha of its own (`dip_weights`' third value is that weight, for reference).
pub fn dip_weights(p: f64) -> (f64, f64, f64) {
    let p = p.clamp(0.0, 1.0);
    if p <= 0.5 {
        (1.0 - 2.0 * p, 0.0, 2.0 * p)
    } else {
        (0.0, 2.0 * p - 1.0, 2.0 - 2.0 * p)
    }
}

/// `0xRRGGBBAA` (the engine's color, as layers.js writes it) as `0xAARRGGBB`, the `foreground-color` of
/// `videotestsrc` (big-endian ARGB, gst-inspect). The dip color pad uses it.
#[allow(dead_code)]
pub fn argb_of_rgba(rgba: u32) -> u32 {
    let (r, g, b, a) = (
        (rgba >> 24) & 0xff,
        (rgba >> 16) & 0xff,
        (rgba >> 8) & 0xff,
        rgba & 0xff,
    );
    (a << 24) | (r << 16) | (g << 8) | b
}

#[cfg(test)]
#[path = "../tests/mixer_blend.rs"]
mod tests;
