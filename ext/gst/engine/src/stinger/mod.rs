//! Stinger clips (STROM.md ST08, PLAYOUT.md T50): what a clip is.
//!
//! A stinger is an overlay clip played while the program changes beneath it. Its layout is one of:
//!
//! - **Classic:** one picture with an alpha channel; the program cuts or mixes where the graphic covers the
//!   frame.
//! - **Side-by-side** or **stacked:** two standard frames, graphic and matte, next to or above each other (the
//!   OBS track-matte layouts). Black in the matte shows the old source, white the new one; grey blends.
//! - **Mask only:** one grey, opaque picture that is the matte itself; there is no graphic.
//!
//! This module is pure: [`detect_layout`] reads a clip's shape and [`StingerClipInfo`] is the analysis
//! reply. Planning a take is playout's (`ext/playout/server/stinger.js`), which owns the operator record;
//! decoding lives in [`analysis`], off the streaming path.
//!
//! Ported from Eyevinn/strom's `backend/src/stinger/mod.rs` and `types/src/stinger.rs` at commit
//! `b06d0a9` (MIT OR Apache-2.0, Copyright (c) 2025 Eyevinn Technology), rewritten against the types here;
//! `ext/gst/THIRD_PARTY.md` records the source and license.

pub mod analysis;

use serde::{Deserialize, Serialize};

/// The frame shapes a stinger is made in: 16:9, 4:3 and vertical 9:16. A clip made of two of them side by
/// side or stacked is a track-matte clip; anything else is one picture.
const FRAME_SHAPES: [f64; 3] = [16.0 / 9.0, 4.0 / 3.0, 9.0 / 16.0];

/// How a stinger clip lays out its graphic and matte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StingerLayout {
    /// Detect from the clip: its shape and whether it carries alpha. Resolved before a take.
    #[default]
    Auto,
    /// The whole frame is the graphic, keyed by its alpha channel.
    Classic,
    /// Graphic on the left half, matte on the right half (OBS "horizontal").
    SideBySide,
    /// Graphic on the top half, matte on the bottom half (OBS "vertical").
    Stacked,
    /// The whole frame is a matte; there is no graphic.
    MaskOnly,
}

/// What analysing a clip found (the reply shape of `gst.stinger.analyze`).
///
/// Times are into the clip from its first frame; `coverPeak` is the largest share of the frame the graphic
/// covers (0…1). A clip with no graphic (`MaskOnly`) has no cover, and a clip with no matte has no matte
/// marks: both are `null`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StingerClipInfo {
    /// Decoded frame size of the whole clip.
    pub width: u32,
    pub height: u32,
    /// Frame rate as a fraction.
    pub framerate_num: i32,
    pub framerate_den: i32,
    /// Number of decoded frames.
    pub frames: u32,
    /// Length of the clip.
    pub duration_ms: u64,
    /// Whether the decoded frames carry an alpha channel.
    pub has_alpha: bool,
    /// Layout read from the clip's shape and alpha. Never `Auto`.
    pub detected_layout: StingerLayout,
    /// Where the graphic covers the largest part of the frame, and how much.
    pub cover_peak_ms: Option<u64>,
    pub cover_peak: f32,
    /// Where the matte first shows more of the new source than the old.
    pub matte_midpoint_ms: Option<u64>,
    /// Where the matte starts and finishes moving: the first frame with any of the new source, and the
    /// first with all of it.
    pub matte_start_ms: Option<u64>,
    pub matte_end_ms: Option<u64>,
    /// How long the analysis took.
    pub analysis_ms: u64,
}

/// How a clip of `width`x`height` lays out, from the clip alone, given whether its frames carry alpha and
/// look grey.
///
/// A clip made of two standard frames side by side (32:9 for HD) or one above the other (16:18) is a
/// track-matte clip, the two OBS layouts. Anything else is one picture: a graphic when it carries alpha or
/// colour, a mask when it is grey and opaque. The program's format plays no part: a clip is what it is,
/// whatever the production runs.
pub fn detect_layout(width: u32, height: u32, has_alpha: bool, looks_grey: bool) -> StingerLayout {
    let single = || {
        if has_alpha || !looks_grey {
            StingerLayout::Classic
        } else {
            StingerLayout::MaskOnly
        }
    };
    if width == 0 || height == 0 {
        return single();
    }
    let aspect = f64::from(width) / f64::from(height);
    let near = |target: f64| (aspect - target).abs() <= target * 0.04;
    if FRAME_SHAPES.iter().any(|shape| near(shape * 2.0)) {
        StingerLayout::SideBySide
    } else if FRAME_SHAPES.iter().any(|shape| near(shape / 2.0)) {
        StingerLayout::Stacked
    } else {
        single()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_follows_shape_and_alpha() {
        // The three program shapes are one picture when the clip is one frame.
        assert_eq!(
            detect_layout(1920, 1080, true, false),
            StingerLayout::Classic,
            "16:9 with alpha"
        );
        assert_eq!(
            detect_layout(1440, 1080, true, false),
            StingerLayout::Classic,
            "4:3 with alpha"
        );
        assert_eq!(
            detect_layout(1080, 1920, true, false),
            StingerLayout::Classic,
            "9:16 with alpha"
        );

        // Two 16:9 frames.
        assert_eq!(
            detect_layout(3840, 1080, false, false),
            StingerLayout::SideBySide
        );
        assert_eq!(
            detect_layout(1920, 2160, false, false),
            StingerLayout::Stacked
        );

        // Two 4:3 frames.
        assert_eq!(
            detect_layout(2880, 1080, false, false),
            StingerLayout::SideBySide
        );
        assert_eq!(
            detect_layout(1440, 2160, false, false),
            StingerLayout::Stacked
        );

        // Two 9:16 frames.
        assert_eq!(
            detect_layout(2160, 1920, true, false),
            StingerLayout::SideBySide
        );
        assert_eq!(
            detect_layout(1080, 3840, true, false),
            StingerLayout::Stacked
        );

        // A mask is one grey, opaque picture; colour or alpha makes it a graphic.
        assert_eq!(
            detect_layout(1920, 1080, false, true),
            StingerLayout::MaskOnly
        );
        assert_eq!(
            detect_layout(1280, 720, false, false),
            StingerLayout::Classic
        );
        // A square graphic is one picture.
        assert_eq!(
            detect_layout(1080, 1080, true, false),
            StingerLayout::Classic
        );
        // No frame size: fall back to the single-picture rule.
        assert_eq!(detect_layout(0, 0, true, false), StingerLayout::Classic);
        assert_eq!(detect_layout(0, 0, false, true), StingerLayout::MaskOnly);
    }
}
