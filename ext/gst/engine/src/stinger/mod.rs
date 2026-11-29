//! Stinger clips (STROM.md ST08, PLAYOUT.md T50): what a clip is, and how a take plans it.
//!
//! A stinger is an overlay clip played while the program changes beneath it. Its layout is one of:
//!
//! - **Classic:** one picture with an alpha channel; the program cuts or mixes where the graphic covers the
//!   frame.
//! - **Side-by-side** or **stacked:** two standard frames, graphic and matte, next to or above each other (the
//!   OBS track-matte layouts). Black in the matte shows the old source, white the new one; grey blends.
//! - **Mask only:** one grey, opaque picture that is the matte itself; there is no graphic.
//!
//! This module is pure: [`detect_layout`] reads a clip's shape and [`plan_clip`] turns its settings and
//! analysis into the clip's [`ClipPlan`]. Decoding lives in [`analysis`], off the streaming path.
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

impl StingerLayout {
    /// The variant a layout plays as, before any downgrade.
    pub fn variant(self) -> Option<StingerVariant> {
        match self {
            StingerLayout::Auto => None,
            StingerLayout::Classic => Some(StingerVariant::Classic),
            StingerLayout::SideBySide | StingerLayout::Stacked => Some(StingerVariant::TrackMatte),
            StingerLayout::MaskOnly => Some(StingerVariant::MaskOnly),
        }
    }
}

/// How a stinger switches the program beneath the clip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StingerVariant {
    /// Cut or mix at a cut point while the graphic covers the frame.
    Classic,
    /// The clip's matte decides, pixel by pixel, where the new source shows.
    TrackMatte,
    /// Like track matte, with no graphic on top.
    MaskOnly,
}

impl StingerVariant {
    /// Whether this variant composites a matte, which needs the GPU mixer.
    pub fn uses_matte(self) -> bool {
        !matches!(self, StingerVariant::Classic)
    }
}

/// What a classic stinger does to the program at its cut point.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StingerBeneath {
    /// Switch on the cut point's frame.
    #[default]
    Cut,
    /// Mix from the old source to the new one, starting at the cut point.
    Mix,
}

/// Per-clip stinger settings, stored with the clip in playout.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StingerClipSettings {
    /// Clip layout. `auto` detects it from the analysis.
    #[serde(default)]
    pub layout: StingerLayout,
    /// Classic: how far into the clip the program changes. `None` takes it from the clip: the frame where
    /// the graphic covers most, or where the matte crosses half way.
    #[serde(default)]
    pub cut_point_ms: Option<u64>,
    /// Classic: cut or mix at the cut point.
    #[serde(default)]
    pub beneath: StingerBeneath,
    /// Classic: length of the mix beneath, when `beneath` is `mix`.
    #[serde(default)]
    pub mix_ms: u64,
    /// The graphic's colour is premultiplied by its alpha (After Effects' "Premultiplied (Matted)" export).
    #[serde(default)]
    pub premultiplied: bool,
    /// Swap black and white in the matte.
    #[serde(default)]
    pub invert_matte: bool,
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

/// How one take plays one clip on one mixer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipPlan {
    /// What runs.
    pub variant: StingerVariant,
    /// What the clip asked for, when that could not run here.
    pub downgraded_from: Option<StingerVariant>,
    /// The clip's layout, resolved (never `Auto`).
    pub layout: StingerLayout,
    /// Clip length.
    pub duration_ms: u64,
    /// Classic: where the program starts to change, into the clip.
    pub cut_point_ms: Option<u64>,
    /// Classic: how long the change takes (0 = cut).
    pub mix_ms: u64,
    pub premultiplied: bool,
    pub invert_matte: bool,
}

/// Work out how a clip plays.
///
/// `info` is the clip's analysis when it has run; without it the layout must be set explicitly or is taken
/// as classic, and the cut point falls back to the middle of `fallback_duration_ms`.
pub fn plan_clip(
    settings: &StingerClipSettings,
    info: Option<&StingerClipInfo>,
    matte_supported: bool,
    fallback_duration_ms: Option<u64>,
) -> Result<ClipPlan, String> {
    let duration_ms = info
        .map(|info| info.duration_ms)
        .filter(|duration| *duration > 0)
        .or(fallback_duration_ms.filter(|duration| *duration > 0))
        .ok_or_else(|| "the clip has no readable length".to_string())?;

    let layout = match settings.layout {
        StingerLayout::Auto => info
            .map(|info| info.detected_layout)
            .unwrap_or(StingerLayout::Classic),
        explicit => explicit,
    };
    let wanted = layout.variant().unwrap_or(StingerVariant::Classic);
    let (variant, downgraded_from) = if wanted.uses_matte() && !matte_supported {
        (StingerVariant::Classic, Some(wanted))
    } else {
        (wanted, None)
    };

    let last_ms = duration_ms.saturating_sub(1);
    let (cut_point_ms, mix_ms) = if variant != StingerVariant::Classic {
        (None, 0)
    } else if downgraded_from == Some(StingerVariant::MaskOnly) {
        // No graphic to hide a cut behind: mix across the span where the matte moves, or across the middle
        // third without an analysis. A cut point the operator set is a classic cut point: it cuts or mixes
        // as `beneath` says, and the mix ends with the clip.
        match settings.cut_point_ms {
            Some(cut) => {
                let cut = cut.min(last_ms);
                let mix = match settings.beneath {
                    StingerBeneath::Cut => 0,
                    StingerBeneath::Mix => settings.mix_ms.min(duration_ms - cut),
                };
                (Some(cut), mix)
            }
            None => {
                let span = info.and_then(|info| Some((info.matte_start_ms?, info.matte_end_ms?)));
                match span {
                    Some((start, end)) if end > start => {
                        (Some(start.min(last_ms)), (end - start).min(duration_ms))
                    }
                    _ => (Some(duration_ms / 3), duration_ms / 3),
                }
            }
        }
    } else {
        let cut = settings
            .cut_point_ms
            .or_else(|| {
                let info = info?;
                if downgraded_from.is_some() {
                    // A track-matte clip's matte says where the switch is.
                    info.matte_midpoint_ms.or(info.cover_peak_ms)
                } else {
                    info.cover_peak_ms.filter(|_| info.cover_peak >= 0.5)
                }
            })
            .unwrap_or(duration_ms / 2)
            .min(last_ms);
        let mix = match settings.beneath {
            StingerBeneath::Cut => 0,
            StingerBeneath::Mix => settings.mix_ms.min(duration_ms - cut),
        };
        (Some(cut), mix)
    };

    Ok(ClipPlan {
        variant,
        downgraded_from,
        layout,
        duration_ms,
        cut_point_ms,
        mix_ms,
        premultiplied: settings.premultiplied,
        invert_matte: settings.invert_matte,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(layout: StingerLayout) -> StingerClipInfo {
        StingerClipInfo {
            width: 1920,
            height: 1080,
            framerate_num: 30,
            framerate_den: 1,
            frames: 45,
            duration_ms: 1500,
            has_alpha: true,
            detected_layout: layout,
            cover_peak_ms: Some(700),
            cover_peak: 1.0,
            matte_midpoint_ms: Some(800),
            matte_start_ms: Some(300),
            matte_end_ms: Some(1100),
            analysis_ms: 1,
        }
    }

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

    #[test]
    fn a_classic_clip_cuts_where_its_graphic_covers_most() {
        let plan = plan_clip(
            &StingerClipSettings::default(),
            Some(&info(StingerLayout::Classic)),
            true,
            None,
        )
        .unwrap();
        assert_eq!(plan.variant, StingerVariant::Classic);
        assert_eq!(plan.cut_point_ms, Some(700));
        assert_eq!(plan.mix_ms, 0);
    }

    #[test]
    fn a_16_9_a_4_3_and_a_vertical_clip_are_one_picture() {
        for (width, height) in [(1920, 1080), (1440, 1080), (1080, 1920)] {
            assert_eq!(
                detect_layout(width, height, true, false),
                StingerLayout::Classic,
                "{width}x{height}"
            );
            let mut clip = info(StingerLayout::Classic);
            clip.width = width;
            clip.height = height;
            let plan = plan_clip(&StingerClipSettings::default(), Some(&clip), true, None).unwrap();
            assert_eq!(plan.variant, StingerVariant::Classic, "{width}x{height}");
            assert_eq!(plan.cut_point_ms, Some(700), "{width}x{height}");
        }
    }

    #[test]
    fn a_declared_cut_point_wins_and_stays_inside_the_clip() {
        let settings = StingerClipSettings {
            cut_point_ms: Some(5_000),
            beneath: StingerBeneath::Mix,
            mix_ms: 400,
            ..Default::default()
        };
        let plan = plan_clip(&settings, Some(&info(StingerLayout::Classic)), true, None).unwrap();
        assert_eq!(plan.cut_point_ms, Some(1499));
        assert_eq!(plan.mix_ms, 1, "the mix ends with the clip");
    }

    #[test]
    fn track_matte_runs_on_the_gpu_and_downgrades_on_the_cpu() {
        let side_by_side = info(StingerLayout::SideBySide);
        let gpu = plan_clip(
            &StingerClipSettings::default(),
            Some(&side_by_side),
            true,
            None,
        )
        .unwrap();
        assert_eq!(gpu.variant, StingerVariant::TrackMatte);
        assert_eq!(gpu.cut_point_ms, None);

        let cpu = plan_clip(
            &StingerClipSettings::default(),
            Some(&side_by_side),
            false,
            None,
        )
        .unwrap();
        assert_eq!(cpu.variant, StingerVariant::Classic);
        assert_eq!(cpu.downgraded_from, Some(StingerVariant::TrackMatte));
        assert_eq!(cpu.cut_point_ms, Some(800), "cuts where the matte switches");
        assert_eq!(cpu.layout, StingerLayout::SideBySide);

        let stacked = info(StingerLayout::Stacked);
        let plan = plan_clip(&StingerClipSettings::default(), Some(&stacked), true, None).unwrap();
        assert_eq!(plan.variant, StingerVariant::TrackMatte);
        assert_eq!(plan.layout, StingerLayout::Stacked);
    }

    #[test]
    fn a_mask_downgrades_to_a_mix_across_the_matte() {
        let plan = plan_clip(
            &StingerClipSettings::default(),
            Some(&info(StingerLayout::MaskOnly)),
            false,
            None,
        )
        .unwrap();
        assert_eq!(plan.variant, StingerVariant::Classic);
        assert_eq!(plan.downgraded_from, Some(StingerVariant::MaskOnly));
        assert_eq!(plan.cut_point_ms, Some(300));
        assert_eq!(plan.mix_ms, 800);
    }

    #[test]
    fn a_downgraded_mask_with_a_cut_point_honours_cut() {
        let settings = StingerClipSettings {
            cut_point_ms: Some(1000),
            beneath: StingerBeneath::Cut,
            mix_ms: 1000,
            ..Default::default()
        };
        let plan = plan_clip(&settings, Some(&info(StingerLayout::MaskOnly)), false, None).unwrap();
        assert_eq!(plan.downgraded_from, Some(StingerVariant::MaskOnly));
        assert_eq!(plan.cut_point_ms, Some(1000));
        assert_eq!(plan.mix_ms, 0, "beneath = cut switches without a mix");
    }

    #[test]
    fn a_downgraded_mask_mix_ends_with_the_clip() {
        let settings = StingerClipSettings {
            cut_point_ms: Some(1000),
            beneath: StingerBeneath::Mix,
            mix_ms: 1000,
            ..Default::default()
        };
        // The analysed clip is 1500 ms long.
        let plan = plan_clip(&settings, Some(&info(StingerLayout::MaskOnly)), false, None).unwrap();
        assert_eq!(plan.downgraded_from, Some(StingerVariant::MaskOnly));
        assert_eq!(plan.cut_point_ms, Some(1000));
        assert_eq!(plan.mix_ms, 500, "the mix may not outlast the clip");
    }

    #[test]
    fn without_analysis_the_layout_must_be_set_or_is_classic() {
        let plan = plan_clip(&StingerClipSettings::default(), None, true, Some(1000)).unwrap();
        assert_eq!(plan.variant, StingerVariant::Classic);
        assert_eq!(plan.cut_point_ms, Some(500));
        assert!(plan_clip(&StingerClipSettings::default(), None, true, None).is_err());
    }

    #[test]
    fn an_explicit_layout_plans_without_analysis() {
        let settings = StingerClipSettings {
            layout: StingerLayout::SideBySide,
            ..Default::default()
        };
        let plan = plan_clip(&settings, None, true, Some(2000)).unwrap();
        assert_eq!(plan.variant, StingerVariant::TrackMatte);
        assert_eq!(plan.layout, StingerLayout::SideBySide);
        assert_eq!(plan.duration_ms, 2000);
    }
}
