use super::*;
use serde_json::json;

const FRAME: (f32, f32) = (320.0, 180.0);

fn all() -> Vec<WipePattern> {
    [
        1, 2, 3, 4, 5, 6, 7, 8, 21, 22, 23, 24, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
        111, 112, 113, 114, 115, 116,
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
    let frame = |ix: usize| pattern.mask(((ix as f32 + 0.5) / 8.0, 0.5), 0.5, 0.0, (8.0, 4.0), 0.0);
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

    let uniforms = settings.uniforms(crate::mixer::PARKED_START);
    assert_eq!(uniforms.get::<i32>("u_pattern").unwrap(), 21);
    assert_eq!(uniforms.get::<f32>("u_duration").unwrap(), 0.5);
    assert_eq!(
        uniforms.get::<f32>("u_start").unwrap(),
        crate::mixer::PARKED_START
    );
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

fn shader() -> Option<gst::Element> {
    gst::init().unwrap();
    gst::ElementFactory::make("glshader").build().ok()
}

fn animated_wipe() -> Map<String, Json> {
    json!({ "u_duration": 500.0, "u_start": 1000.0 })
        .as_object()
        .unwrap()
        .clone()
}

#[test]
fn reapplying_an_animated_wipe_before_the_first_buffer_replaces_the_latch() {
    let Some(shader) = shader() else {
        eprintln!("skipping the wipe latch test: no glshader");
        return;
    };
    apply(&shader, &animated_wipe(), 0.1);
    assert_eq!(crate::mixer::live_start_probes(&shader), 1);
    // A second write before any buffer must not leave the first probe behind: two probes would race
    // different elapsed values into the first frame.
    apply(&shader, &animated_wipe(), 0.4);
    assert_eq!(
        crate::mixer::live_start_probes(&shader),
        1,
        "one managed latch per shader"
    );
    let uniforms = shader.property::<gst::Structure>("uniforms");
    assert_eq!(
        uniforms.get::<f32>("u_start").unwrap(),
        crate::mixer::PARKED_START,
        "the replacement still waits for its first buffer"
    );
}

#[test]
fn a_static_or_identity_wipe_cancels_the_pending_latch() {
    let Some(shader) = shader() else {
        eprintln!("skipping the wipe latch cancellation test: no glshader");
        return;
    };
    apply(&shader, &animated_wipe(), 0.2);
    assert_eq!(crate::mixer::live_start_probes(&shader), 1);
    let statics = Map::from_iter([
        ("u_duration".to_string(), json!(0.0)),
        ("u_position".to_string(), json!(0.5)),
    ]);
    apply(&shader, &statics, 0.0);
    assert_eq!(
        crate::mixer::live_start_probes(&shader),
        0,
        "a static apply must drop the animated probe"
    );
    let uniforms = shader.property::<gst::Structure>("uniforms");
    assert_eq!(uniforms.get::<f32>("u_start").unwrap(), 0.0);
    // An animated apply arms a fresh latch; the fully-revealed identity cancels it again.
    apply(&shader, &animated_wipe(), 0.0);
    assert_eq!(crate::mixer::live_start_probes(&shader), 1);
    apply(&shader, &Map::new(), 0.0);
    assert_eq!(crate::mixer::live_start_probes(&shader), 0);
    let uniforms = shader.property::<gst::Structure>("uniforms");
    assert_eq!(uniforms.get::<f32>("u_position").unwrap(), 1.0);
}

#[test]
fn dropping_the_shader_releases_the_latch_probe() {
    let Some(shader) = shader() else {
        eprintln!("skipping the wipe latch teardown test: no glshader");
        return;
    };
    let weak = shader.downgrade();
    apply(&shader, &animated_wipe(), 0.0);
    assert_eq!(crate::mixer::live_start_probes(&shader), 1);
    drop(shader);
    assert!(
        weak.upgrade().is_none(),
        "the probe closure must not keep the shader (or its pad) alive"
    );
}
