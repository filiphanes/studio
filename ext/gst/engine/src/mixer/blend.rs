//! Blends and transitions as pure values (PLAYOUT §2.4, A4): the element's blend function pairs, the premultiplied
//! pairs of the pass below full opacity, and the alpha each side of a transition takes at its position.
//!
//! The blend pairs are the S1 measurements (`ext/gst/README.md`, S1 on `glvideomixer`, workload C): `normal` and
//! `add` are exact at any opacity with the element's own pairs; `multiply` and `screen` are exact at full opacity
//! with their native pairs, and below it the premultiplied pass (`pre_<n>_<side>`, a glshader in front of the pad)
//! gives `(colour·opacity, opacity)` with the pad's alpha at 1, which takes the premultiplied pairs.

/// The blends of phase 2 (`blend` in layers.js). Any other name is a graph error until T34.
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
    /// The pass itself is T34; the pair is kept here with the S1 measurement it comes from.
    #[allow(dead_code)]
    pub fn premultiplied(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Multiply => Some(("dst-color", "one-minus-src-alpha")),
            Self::Screen => Some(("one", "one-minus-src-color")),
            Self::Normal | Self::Add => None,
        }
    }
}

/// The transition styles of phase 2 (`transition-style`). `push` and `slide` move the pads' `xpos`; `wipe`
/// masks the incoming side in a `glshader` pass (ST06); `sting` needs its own clip (T50).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Style {
    Cut,
    /// A cut at the envelope's peak: the ST07 cut-family effects switch under their most obscured frame
    /// (STROM.md `MasterBase::DelayedCut`). Not a playout transition style; playout writes it as the base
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
    /// still `a`, `push` moves both (STROM.md ST06, §2.4). Both sides are opaque; the movement is the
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

/// The alpha factor of one side at transition position `p`, from §2.4's transitions table. `cut` switches at 1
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
        // pass, so both pads stay at their own opacity (§2.4, ST06).
        (Style::Push | Style::Slide | Style::Wipe, _) => 1.0,
    }
}

/// A4's dip, as the alphas of `a` and `b` over a solid colour pad of the colour's own alpha: `(a, b)`. At `p ≤ ½`
/// `a` fades to 1 − 2p and the colour takes the rest (2p), and at `p > ½` `b` fades in from it (2p − 1). Over an
/// opaque colour pad these alphas give A4's weights: at 0.25 half `a` and half the colour, at 0.5 the colour
/// alone, at 0.75 half the colour and half `b`. The colour pad's weight is what the alphas leave, so it needs no
/// alpha of its own (`dip_weights`' third value is that weight, for reference).
pub fn dip_weights(p: f64) -> (f64, f64, f64) {
    let p = p.clamp(0.0, 1.0);
    if p <= 0.5 {
        (1.0 - 2.0 * p, 0.0, 2.0 * p)
    } else {
        (0.0, 2.0 * p - 1.0, 2.0 - 2.0 * p)
    }
}

/// `0xRRGGBBAA` (the engine's colour, as layers.js writes it) as `0xAARRGGBB`, the `foreground-color` of
/// `videotestsrc` (big-endian ARGB, gst-inspect). The dip colour pad of T34 uses it.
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
mod tests {
    use super::*;

    #[test]
    fn the_blends_are_the_s1_pairs() {
        assert_eq!(
            Blend::parse("normal").unwrap().native(),
            ("src-alpha", "one-minus-src-alpha")
        );
        assert_eq!(Blend::parse("add").unwrap().native(), ("src-alpha", "one"));
        assert_eq!(
            Blend::parse("multiply").unwrap().native(),
            ("dst-color", "one-minus-src-alpha")
        );
        assert_eq!(
            Blend::parse("screen").unwrap().native(),
            ("src-alpha", "one-minus-src-color")
        );
        assert_eq!(
            Blend::Multiply.premultiplied(),
            Some(("dst-color", "one-minus-src-alpha"))
        );
        assert_eq!(
            Blend::Screen.premultiplied(),
            Some(("one", "one-minus-src-color"))
        );
        assert_eq!(Blend::Normal.premultiplied(), None);
        assert_eq!(Blend::Add.premultiplied(), None);
        assert!(
            Blend::parse("darken").is_none(),
            "the full blend list is T34"
        );
    }

    #[test]
    fn the_transition_styles_of_phase_two_only() {
        assert_eq!(Style::parse("cut"), Some(Style::Cut));
        assert_eq!(Style::parse("delayed-cut"), Some(Style::DelayedCut));
        assert_eq!(Style::parse("mix"), Some(Style::Mix));
        assert_eq!(Style::parse("dip"), Some(Style::Dip));
        assert_eq!(Style::parse("push"), Some(Style::Push));
        assert_eq!(Style::parse("slide"), Some(Style::Slide));
        assert_eq!(Style::parse("wipe"), Some(Style::Wipe));
        assert!(Style::parse("sting").is_none(), "sting is T50");
    }

    #[test]
    fn slide_moves_b_over_a_and_push_moves_both() {
        // A 1000 px frame: b enters from the right.
        assert_eq!(Style::Slide.shift(Side::B, 0.0, 1000.0, false), 1000.0);
        assert_eq!(Style::Slide.shift(Side::B, 0.5, 1000.0, false), 500.0);
        assert_eq!(Style::Slide.shift(Side::B, 1.0, 1000.0, false), 0.0);
        assert_eq!(
            Style::Slide.shift(Side::A, 0.5, 1000.0, false),
            0.0,
            "a stays"
        );
        assert_eq!(Style::Push.shift(Side::B, 0.0, 1000.0, false), 1000.0);
        assert_eq!(Style::Push.shift(Side::A, 0.0, 1000.0, false), 0.0);
        assert_eq!(Style::Push.shift(Side::A, 0.5, 1000.0, false), -500.0);
        assert_eq!(Style::Push.shift(Side::A, 1.0, 1000.0, false), -1000.0);
        assert_eq!(
            Style::Mix.shift(Side::B, 0.5, 1000.0, false),
            0.0,
            "a mix does not move"
        );
        // `transition-reverse` swaps the direction.
        assert_eq!(Style::Slide.shift(Side::B, 0.0, 1000.0, true), -1000.0);
        assert_eq!(Style::Push.shift(Side::A, 0.25, 1000.0, true), 250.0);
        assert_eq!(side_factor(Style::Push, Side::A, 0.5), 1.0);
        assert_eq!(side_factor(Style::Slide, Side::B, 0.5), 1.0);
        assert_eq!(
            side_factor(Style::Wipe, Side::A, 0.5),
            1.0,
            "the wipe masks b in its shader: a stays"
        );
        assert_eq!(side_factor(Style::Wipe, Side::B, 0.5), 1.0);
    }

    #[test]
    fn cut_switches_at_one_and_mix_fades_b_in() {
        assert_eq!(side_factor(Style::Cut, Side::A, 0.0), 1.0);
        assert_eq!(side_factor(Style::Cut, Side::A, 0.999), 1.0);
        assert_eq!(side_factor(Style::Cut, Side::A, 1.0), 0.0);
        assert_eq!(side_factor(Style::Cut, Side::B, 0.5), 0.0);
        assert_eq!(side_factor(Style::Cut, Side::B, 1.0), 1.0);
        assert_eq!(side_factor(Style::Mix, Side::A, 0.5), 1.0);
        assert_eq!(side_factor(Style::Mix, Side::B, 0.5), 0.5);
        assert_eq!(
            side_factor(Style::Mix, Side::B, 1.7),
            1.0,
            "an overshoot is clamped"
        );
        assert_eq!(side_factor(Style::Mix, Side::B, -0.2), 0.0);
    }

    #[test]
    fn the_dip_weights_match_a4_at_its_points() {
        // A4's dip: 0.25 is half a and half the colour, 0.5 the colour alone, 0.75 half the colour and half b.
        assert_eq!(dip_weights(0.0), (1.0, 0.0, 0.0));
        assert_eq!(dip_weights(0.25), (0.5, 0.0, 0.5));
        assert_eq!(dip_weights(0.5), (0.0, 0.0, 1.0));
        assert_eq!(dip_weights(0.75), (0.0, 0.5, 0.5));
        assert_eq!(dip_weights(1.0), (0.0, 1.0, 0.0));
        // The weights of the colour and the sides always add up to one.
        for i in 0..=100 {
            let (a, b, c) = dip_weights(f64::from(i) / 100.0);
            assert!((a + b + c - 1.0).abs() < 1e-12);
        }
        assert_eq!(side_factor(Style::Dip, Side::A, 0.25), 0.5);
        assert_eq!(side_factor(Style::Dip, Side::B, 0.75), 0.5);
    }

    #[test]
    fn colours_go_from_rgba_to_argb() {
        assert_eq!(argb_of_rgba(0x11223344), 0x44112233);
        assert_eq!(argb_of_rgba(0x000000ff), 0xff000000);
    }
}
