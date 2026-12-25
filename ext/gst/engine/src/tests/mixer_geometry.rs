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
