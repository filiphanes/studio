//! The geometry of a layer side's pad, as pure arithmetic: the transform's normalized box and
//! the crop fractions become the pad's own pixel properties.
//!
//! The box is `x`, `y`, `width`, `height` of the output frame (0..1), and the anchor `(anchor-x, anchor-y)` is a
//! fraction of the box that sits at `(x, y)`, so the box's top-left is `(x − anchor-x·width, y − anchor-y·height)`.
//! Its pixels are `xpos`, `ypos`, `width`, `height` on the pad, with the output size of the channel's capsfilter.
//!
//! **Crop.** A crop value is the fraction of the source removed at that edge, and "the rest keeps its place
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
    /// The full frame, the default of a layer. The mixer mapping writes the fields explicitly (a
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

/// The crop of a source, as fractions of the source at each edge.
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
#[path = "../tests/mixer_geometry.rs"]
mod tests;
