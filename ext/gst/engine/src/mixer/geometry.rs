//! The geometry of a layer side's pad (PLAYOUT §2.4, A4), as pure arithmetic: the transform's normalized box and
//! the crop fractions become the pad's own pixel properties.
//!
//! The box is `x`, `y`, `width`, `height` of the output frame (0..1), and the anchor `(anchor-x, anchor-y)` is a
//! fraction of the box that sits at `(x, y)`, so the box's top-left is `(x − anchor-x·width, y − anchor-y·height)`.
//! Its pixels are `xpos`, `ypos`, `width`, `height` on the pad, with the output size of the channel's capsfilter.
//!
//! **Crop (A4).** A crop value is the fraction of the source removed at that edge, and "the rest keeps its place
//! in the box": the source keeps the scale it has in the uncropped box, and the cropped edge moves the visible
//! part in. In pixels, with the source's size `(sw, sh)` (the `crop-*` properties count source pixels):
//! `crop-left = round(left·sw)`, the pad's `xpos` moves by `crop-left` source pixels at the box's scale, and its
//! `width` is the visible source width at that scale. A crop needs the source size, which the engine knows only
//! from the sink pad's negotiated caps, so `pad_pixels` takes it as an argument and says when it is missing.

/// The transform's box in normalized output coordinates, with the anchor as fractions of the box.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Box {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub anchor_x: f64,
    pub anchor_y: f64,
}

impl Box {
    /// The full frame, the default of a layer (§2.5). The mixer mapping writes the fields explicitly (a
    /// partial transform keeps the others' defaults), so only the geometry tests use this constant.
    #[allow(dead_code)]
    pub const FULL: Box = Box {
        x: 0.0,
        y: 0.0,
        width: 1.0,
        height: 1.0,
        anchor_x: 0.0,
        anchor_y: 0.0,
    };
}

/// The crop of a source, as fractions of the source at each edge (A4).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Crop {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

impl Crop {
    pub fn is_none(&self) -> bool {
        self.left == 0.0 && self.top == 0.0 && self.right == 0.0 && self.bottom == 0.0
    }
}

/// The pad's pixel properties: the placement and size in output pixels, and the crop in source pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PadPixels {
    pub xpos: i32,
    pub ypos: i32,
    pub width: i32,
    pub height: i32,
    pub crop_left: i32,
    pub crop_top: i32,
    pub crop_right: i32,
    pub crop_bottom: i32,
}

/// Why a geometry cannot be converted now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GeometryError {
    /// The crop needs the source size, which is not negotiated yet (the group waits for it).
    NeedsSourceSize,
    /// A value that cannot be a box or a crop (a negative size, or a crop that removes the whole source).
    Invalid(String),
}

/// Converts a normalized box and crop to the pad's pixels. `output` is the output frame's size (the channel
/// capsfilter's width and height); `source` is the source's size, required only when the crop is not none.
pub fn pad_pixels(
    b: Box,
    crop: Crop,
    output: (i32, i32),
    source: Option<(i32, i32)>,
) -> Result<PadPixels, GeometryError> {
    let finite = [b.x, b.y, b.width, b.height, b.anchor_x, b.anchor_y]
        .iter()
        .all(|v| v.is_finite());
    if !finite {
        return Err(GeometryError::Invalid(
            "a transform value is not finite".into(),
        ));
    }
    if b.width < 0.0 || b.height < 0.0 {
        return Err(GeometryError::Invalid(format!(
            "a negative size ({} × {})",
            b.width, b.height
        )));
    }
    let (out_w, out_h) = (f64::from(output.0), f64::from(output.1));
    // The uncropped box, in output pixels (its top-left folds the anchor in).
    let box_w = b.width * out_w;
    let box_h = b.height * out_h;
    let left = (b.x - b.anchor_x * b.width) * out_w;
    let top = (b.y - b.anchor_y * b.height) * out_h;
    if crop.is_none() {
        return Ok(PadPixels {
            xpos: round(left),
            ypos: round(top),
            width: round(box_w),
            height: round(box_h),
            crop_left: 0,
            crop_top: 0,
            crop_right: 0,
            crop_bottom: 0,
        });
    }
    if [crop.left, crop.top, crop.right, crop.bottom]
        .iter()
        .any(|v| !v.is_finite() || *v < 0.0)
    {
        return Err(GeometryError::Invalid(
            "a crop fraction is negative or not finite".into(),
        ));
    }
    let (sw, sh) = source.ok_or(GeometryError::NeedsSourceSize)?;
    if sw <= 0 || sh <= 0 {
        return Err(GeometryError::NeedsSourceSize);
    }
    let (sw, sh) = (f64::from(sw), f64::from(sh));
    let cl = round(crop.left * sw);
    let cr = round(crop.right * sw);
    let ct = round(crop.top * sh);
    let cb = round(crop.bottom * sh);
    if cl + cr >= sw as i32 || ct + cb >= sh as i32 {
        return Err(GeometryError::Invalid(
            "the crop removes the whole source".into(),
        ));
    }
    // The source keeps its scale in the box: one source pixel is box_w / sw output pixels.
    let (kept_w, kept_h) = (
        sw - f64::from(cl) - f64::from(cr),
        sh - f64::from(ct) - f64::from(cb),
    );
    let scale_x = box_w / sw;
    let scale_y = box_h / sh;
    Ok(PadPixels {
        xpos: round(left + f64::from(cl) * scale_x),
        ypos: round(top + f64::from(ct) * scale_y),
        width: round(kept_w * scale_x),
        height: round(kept_h * scale_y),
        crop_left: cl,
        crop_top: ct,
        crop_right: cr,
        crop_bottom: cb,
    })
}

/// Rounds half away from zero, as the mixer's integer properties take it.
fn round(v: f64) -> i32 {
    v.round() as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    const HD: (i32, i32) = (1920, 1080);

    fn boxed(x: f64, y: f64, width: f64, height: f64, ax: f64, ay: f64) -> Box {
        Box {
            x,
            y,
            width,
            height,
            anchor_x: ax,
            anchor_y: ay,
        }
    }

    #[test]
    fn the_full_frame_is_the_output_frame() {
        let px = pad_pixels(Box::FULL, Crop::default(), HD, None).unwrap();
        assert_eq!(
            px,
            PadPixels {
                xpos: 0,
                ypos: 0,
                width: 1920,
                height: 1080,
                crop_left: 0,
                crop_top: 0,
                crop_right: 0,
                crop_bottom: 0
            }
        );
    }

    #[test]
    fn a_centred_half_size_box_with_a_centre_anchor() {
        // The box's centre (0.5, 0.5) is the anchor point, at the centre of the output.
        let b = boxed(0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
        let px = pad_pixels(b, Crop::default(), HD, None).unwrap();
        assert_eq!(
            (px.xpos, px.ypos, px.width, px.height),
            (480, 270, 960, 540)
        );
    }

    #[test]
    fn anchors_fold_into_the_position() {
        // Anchor at the top-left: (x, y) is the top-left corner.
        let tl = pad_pixels(
            boxed(0.25, 0.1, 0.5, 0.5, 0.0, 0.0),
            Crop::default(),
            HD,
            None,
        )
        .unwrap();
        assert_eq!((tl.xpos, tl.ypos), (480, 108));
        // Anchor at the bottom-right: (x, y) is the bottom-right corner, so the top-left moves by one box.
        let br = pad_pixels(
            boxed(0.5, 0.5, 0.5, 0.5, 1.0, 1.0),
            Crop::default(),
            HD,
            None,
        )
        .unwrap();
        assert_eq!((br.xpos, br.ypos), (0, 0));
        // A quarter anchor: the box's point at a quarter of its width sits at x.
        let q = pad_pixels(
            boxed(0.5, 0.0, 0.25, 0.25, 0.25, 0.0),
            Crop::default(),
            HD,
            None,
        )
        .unwrap();
        assert_eq!(q.xpos, round((0.5 - 0.25 * 0.25) * 1920.0));
    }

    #[test]
    fn a_crop_keeps_the_source_scale_and_place_in_the_box() {
        // A full-frame box: crop the left 10% of a 1920-wide source. The visible part starts 192 px in, at 1:1.
        let crop = Crop {
            left: 0.1,
            ..Crop::default()
        };
        let px = pad_pixels(Box::FULL, crop, HD, Some((1920, 1080))).unwrap();
        assert_eq!(px.crop_left, 192);
        assert_eq!((px.xpos, px.width), (192, 1728));
        assert_eq!((px.ypos, px.height), (0, 1080));
    }

    #[test]
    fn a_crop_in_a_scaled_box_scales_the_visible_part() {
        // A box half the output wide, showing a 1920-wide source: the 192 px crop is 96 output px.
        let b = boxed(0.0, 0.0, 0.5, 1.0, 0.0, 0.0);
        let crop = Crop {
            left: 0.1,
            ..Crop::default()
        };
        let px = pad_pixels(b, crop, HD, Some((1920, 1080))).unwrap();
        assert_eq!((px.xpos, px.width), (96, 864));
    }

    #[test]
    fn crop_fractions_of_a_non_full_source_use_its_own_size() {
        // 1280×720 source, 25% crop on each side: 320 and 180 px, kept size 640×360 at 1:1 in a 640×360 box.
        let b = boxed(0.0, 0.0, 1.0 / 3.0, 0.5, 0.0, 0.0);
        let crop = Crop {
            left: 0.25,
            top: 0.25,
            right: 0.25,
            bottom: 0.25,
        };
        let px = pad_pixels(b, crop, HD, Some((1280, 720))).unwrap();
        assert_eq!(
            (px.crop_left, px.crop_top, px.crop_right, px.crop_bottom),
            (320, 180, 320, 180)
        );
        // The box is 640 × 540 px; a source pixel is 640/1280 = 0.5 output px wide and 540/720 = 0.75 tall.
        assert_eq!((px.width, px.height), (320, 270));
        assert_eq!((px.xpos, px.ypos), (160, 135));
    }

    #[test]
    fn a_crop_needs_the_source_size_and_the_box_must_be_sane() {
        let crop = Crop {
            left: 0.1,
            ..Crop::default()
        };
        assert_eq!(
            pad_pixels(Box::FULL, crop, HD, None),
            Err(GeometryError::NeedsSourceSize)
        );
        assert!(matches!(
            pad_pixels(
                boxed(0.0, 0.0, -0.5, 1.0, 0.0, 0.0),
                Crop::default(),
                HD,
                None
            ),
            Err(GeometryError::Invalid(_))
        ));
        let all = Crop {
            left: 0.6,
            right: 0.5,
            ..Crop::default()
        };
        assert!(matches!(
            pad_pixels(Box::FULL, all, HD, Some((1920, 1080))),
            Err(GeometryError::Invalid(_))
        ));
        // The zero crop never needs the source size, even when it is unknown.
        assert!(pad_pixels(Box::FULL, Crop::default(), HD, None).is_ok());
    }
}
