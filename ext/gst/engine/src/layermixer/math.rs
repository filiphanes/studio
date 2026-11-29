//! The pure part of `layermixer`: pad property enums, the layer transform and crop, the edge
//! antialiasing scale, the transition weights, colour matrices, tweens and the adapter choice. Nothing
//! here touches the GPU or GStreamer, so all of it is unit-tested without either.

use crate::easing;

/// `side` (§2.4 identity): `b` is the incoming side of a transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, glib::Enum)]
#[enum_type(name = "GstLayerMixerSide")]
pub enum Side {
    #[default]
    #[enum_value(name = "a: the current side of the layer", nick = "a")]
    A,
    #[enum_value(name = "b: the incoming side of a transition", nick = "b")]
    B,
}

/// `blend` (§2.4; phase 2 has normal, add, multiply and screen).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, glib::Enum)]
#[enum_type(name = "GstLayerMixerBlend")]
pub enum Blend {
    #[default]
    #[enum_value(name = "Normal", nick = "normal")]
    Normal,
    #[enum_value(name = "Add (linear dodge, clamped)", nick = "add")]
    Add,
    #[enum_value(name = "Multiply", nick = "multiply")]
    Multiply,
    #[enum_value(name = "Screen", nick = "screen")]
    Screen,
}

impl Blend {
    /// The id the composite shader switches on.
    pub fn id(self) -> f32 {
        match self {
            Blend::Normal => 0.0,
            Blend::Add => 1.0,
            Blend::Multiply => 2.0,
            Blend::Screen => 3.0,
        }
    }
}

/// `key-mode` (phase 2: `none` or `alpha`). `none` treats the source as opaque; `alpha` keys it with its
/// own alpha channel (the default, so sources with transparency, such as browser pages, just work).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, glib::Enum)]
#[enum_type(name = "GstLayerMixerKeyMode")]
pub enum KeyMode {
    #[enum_value(name = "None: the source is opaque", nick = "none")]
    None,
    #[default]
    #[enum_value(name = "Alpha: the source's own alpha", nick = "alpha")]
    Alpha,
}

/// `transition-style` (phase 2: cut, mix, dip).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, glib::Enum)]
#[enum_type(name = "GstLayerMixerTransitionStyle")]
pub enum TransitionStyle {
    #[default]
    #[enum_value(name = "Cut", nick = "cut")]
    Cut,
    #[enum_value(name = "Mix", nick = "mix")]
    Mix,
    #[enum_value(name = "Dip", nick = "dip")]
    Dip,
}

/// The transform of a pad (§2.4): normalized to the output frame, rotation in degrees.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Transform {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub anchor_x: f64,
    pub anchor_y: f64,
    pub rotation: f64,
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
            anchor_x: 0.0,
            anchor_y: 0.0,
            rotation: 0.0,
        }
    }
}

pub type Mat3 = [[f64; 3]; 3];

fn mul(a: &Mat3, b: &Mat3) -> Mat3 {
    let mut out = [[0.0; 3]; 3];
    for (i, row) in out.iter_mut().enumerate() {
        for (j, cell) in row.iter_mut().enumerate() {
            *cell = (0..3).map(|k| a[i][k] * b[k][j]).sum();
        }
    }
    out
}

fn invert(m: &Mat3) -> Option<Mat3> {
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    if !det.is_finite() || det.abs() < 1e-12 {
        return None;
    }
    let d = 1.0 / det;
    Some([
        [
            (m[1][1] * m[2][2] - m[1][2] * m[2][1]) * d,
            (m[0][2] * m[2][1] - m[0][1] * m[2][2]) * d,
            (m[0][1] * m[1][2] - m[0][2] * m[1][1]) * d,
        ],
        [
            (m[1][2] * m[2][0] - m[1][0] * m[2][2]) * d,
            (m[0][0] * m[2][2] - m[0][2] * m[2][0]) * d,
            (m[0][2] * m[1][0] - m[0][0] * m[1][2]) * d,
        ],
        [
            (m[1][0] * m[2][1] - m[1][1] * m[2][0]) * d,
            (m[0][1] * m[2][0] - m[0][0] * m[2][1]) * d,
            (m[0][0] * m[1][1] - m[0][1] * m[1][0]) * d,
        ],
    ])
}

/// Where the source lands on the output: source uv (0..1, y down) → output uv. The source fills a box
/// of `width` × `height` (fractions of the output frame); the box point (`anchor-x`, `anchor-y`) (box
/// fractions) sits at (`x`, `y`) on the output, and the box turns `rotation` degrees clockwise about it.
/// The rotation happens in pixels, so angles look right whatever the output aspect ratio is.
pub fn forward_matrix(t: &Transform, out_w: f64, out_h: f64) -> Mat3 {
    let r = t.rotation.to_radians();
    let (sin, cos) = r.sin_cos();
    let to_anchor = [
        [1.0, 0.0, -t.anchor_x],
        [0.0, 1.0, -t.anchor_y],
        [0.0, 0.0, 1.0],
    ];
    let scale = [
        [t.width * out_w, 0.0, 0.0],
        [0.0, t.height * out_h, 0.0],
        [0.0, 0.0, 1.0],
    ];
    let rotate = [[cos, -sin, 0.0], [sin, cos, 0.0], [0.0, 0.0, 1.0]];
    let place = [
        [1.0, 0.0, t.x * out_w],
        [0.0, 1.0, t.y * out_h],
        [0.0, 0.0, 1.0],
    ];
    let to_uv = [
        [1.0 / out_w, 0.0, 0.0],
        [0.0, 1.0 / out_h, 0.0],
        [0.0, 0.0, 1.0],
    ];
    mul(
        &to_uv,
        &mul(&place, &mul(&rotate, &mul(&scale, &to_anchor))),
    )
}

/// The inverse the shader uses: output uv → source uv (a general 3×3 with a perspective divide, so the
/// corner pin of T34 goes through the same path). None for a degenerate box (zero width or height).
pub fn source_matrix(t: &Transform, out_w: f64, out_h: f64) -> Option<Mat3> {
    if out_w <= 0.0 || out_h <= 0.0 {
        return None;
    }
    invert(&forward_matrix(t, out_w, out_h))
}

/// Applies a 3×3 to a 2D point (with the divide).
#[cfg(test)]
pub fn apply(m: &Mat3, p: [f64; 2]) -> [f64; 2] {
    let x = m[0][0] * p[0] + m[0][1] * p[1] + m[0][2];
    let y = m[1][0] * p[0] + m[1][1] * p[1] + m[1][2];
    let z = m[2][0] * p[0] + m[2][1] * p[1] + m[2][2];
    [x / z, y / z]
}

/// The crop of a pad (§2.4, source space): the fraction of the source removed at each edge. The rest
/// of the source keeps its place in the box (a crop masks, it does not stretch), as CasparCG's crop.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Crop {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

/// The visible source rectangle `[left, top, right, bottom]` in source uv, None when nothing is left.
pub fn crop_rect(c: &Crop) -> Option<[f64; 4]> {
    let rect = [c.left, c.top, 1.0 - c.right, 1.0 - c.bottom];
    (rect[2] > rect[0] && rect[3] > rect[1]).then_some(rect)
}

/// Output pixels per unit of source u and v, for an affine `source_matrix`: the shader turns a
/// distance to a crop edge (source uv) into output pixels with it and covers the pixel that the edge
/// crosses partially (a one-pixel antialiased edge). Smooth edges also keep hardware and software
/// adapters within ±2/255: a hard edge would flip whole pixels on rounding differences.
pub fn edge_scale(source: &Mat3, out_w: f64, out_h: f64) -> [f64; 2] {
    let per_pixel = |row: usize| (source[row][0] / out_w).hypot(source[row][1] / out_h);
    let scale = |g: f64| if g > 1e-12 { 1.0 / g } else { 1e12 };
    [scale(per_pixel(0)), scale(per_pixel(1))]
}

/// The weights of a layer's parts during a transition: side `a`, side `b` and the dip colour. The
/// layer image is `a·A + b·B + color·C` (premultiplied, so a mix is a true cross-dissolve).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Weights {
    pub a: f64,
    pub b: f64,
    pub color: f64,
}

/// The transition at `position` (0 = a only, 1 = b only, clamped):
///
/// - **cut**: `a` until the position reaches 1, then `b` (as a CasparCG cut with a duration, which cuts
///   at the end);
/// - **mix**: `a` weighs `1 − p` and `b` weighs `p`;
/// - **dip**: over the first half `a` fades into `transition-color` (`a = 1 − 2p`, colour `2p`), over the
///   second half `b` fades in from it (`colour = 2 − 2p`, `b = 2p − 1`); at 0.5 the layer is the colour
///   alone. The colour fills the whole output frame and keeps its own alpha (a transparent colour makes
///   the dip a fade-out followed by a fade-in).
pub fn transition_weights(style: TransitionStyle, position: f64) -> Weights {
    let p = if position.is_nan() {
        0.0
    } else {
        position.clamp(0.0, 1.0)
    };
    match style {
        TransitionStyle::Cut if p >= 1.0 => Weights {
            a: 0.0,
            b: 1.0,
            color: 0.0,
        },
        TransitionStyle::Cut => Weights {
            a: 1.0,
            b: 0.0,
            color: 0.0,
        },
        TransitionStyle::Mix => Weights {
            a: 1.0 - p,
            b: p,
            color: 0.0,
        },
        TransitionStyle::Dip if p <= 0.5 => Weights {
            a: 1.0 - 2.0 * p,
            b: 0.0,
            color: 2.0 * p,
        },
        TransitionStyle::Dip => Weights {
            a: 0.0,
            b: 2.0 * p - 1.0,
            color: 2.0 - 2.0 * p,
        },
    }
}

/// `0xRRGGBBAA` → straight RGBA in 0..1.
pub fn rgba(v: u32) -> [f64; 4] {
    [
        f64::from((v >> 24) as u8) / 255.0,
        f64::from((v >> 16) as u8) / 255.0,
        f64::from((v >> 8) as u8) / 255.0,
        f64::from(v as u8) / 255.0,
    ]
}

/// `0xRRGGBBAA` → premultiplied RGBA in 0..1.
pub fn premultiplied(v: u32) -> [f64; 4] {
    let [r, g, b, a] = rgba(v);
    [r * a, g * a, b * a, a]
}

/// Rows of the 8-bit Y'CbCr → R'G'B' matrix for `(Y, U, V, 1)` read as unorm 0..1 values (offsets
/// included). `kr`/`kb` name the matrix (BT.709: 0.2126/0.0722), `full_range` the range.
pub fn yuv_to_rgb(kr: f64, kb: f64, full_range: bool) -> [[f64; 4]; 3] {
    let kg = 1.0 - kr - kb;
    // Normalized y' = ys·Y + yo, c = cs·C + co (C = U or V).
    let (ys, yo, cs, co) = if full_range {
        (1.0, 0.0, 1.0, -128.0 / 255.0)
    } else {
        (255.0 / 219.0, -16.0 / 219.0, 255.0 / 224.0, -128.0 / 224.0)
    };
    let rv = 2.0 * (1.0 - kr);
    let bu = 2.0 * (1.0 - kb);
    let gu = -kb * bu / kg;
    let gv = -kr * rv / kg;
    let row = |u: f64, v: f64| [ys, u * cs, v * cs, yo + (u + v) * co];
    [row(0.0, rv), row(gu, gv), row(bu, 0.0)]
}

/// Rows of the R'G'B' → 8-bit Y'CbCr matrix for `(R, G, B, 1)`, giving unorm 0..1 values (offsets
/// included): the inverse of `yuv_to_rgb`.
pub fn rgb_to_yuv(kr: f64, kb: f64, full_range: bool) -> [[f64; 4]; 3] {
    let kg = 1.0 - kr - kb;
    let (ys, yo, cs, co) = if full_range {
        (1.0, 0.0, 1.0, 128.0 / 255.0)
    } else {
        (219.0 / 255.0, 16.0 / 255.0, 224.0 / 255.0, 128.0 / 255.0)
    };
    let u = [-kr / (2.0 * (1.0 - kb)), -kg / (2.0 * (1.0 - kb)), 0.5];
    let v = [0.5, -kg / (2.0 * (1.0 - kr)), -kb / (2.0 * (1.0 - kr))];
    [
        [kr * ys, kg * ys, kb * ys, yo],
        [u[0] * cs, u[1] * cs, u[2] * cs, co],
        [v[0] * cs, v[1] * cs, v[2] * cs, co],
    ]
}

/// One active tween of a pad property (the `tween` action signal). `from` is the property's value when
/// the signal was emitted; nothing changes before `start`; from `start` the value follows the easing
/// for `duration` ns of running time and then stays at `to` (a zero duration jumps at `start`).
#[derive(Debug, Clone, PartialEq)]
pub struct Tween {
    pub pad: String,
    pub property: String,
    pub from: f64,
    pub to: f64,
    pub start: u64,
    pub duration: u64,
    pub easing: String,
}

impl Tween {
    /// The value at running time `rt` (ns) and whether the tween has finished; None before the start.
    pub fn at(&self, rt: u64) -> Option<(f64, bool)> {
        if rt < self.start {
            return None;
        }
        let elapsed = rt - self.start;
        if self.duration == 0 || elapsed >= self.duration {
            return Some((self.to, true));
        }
        let t = elapsed as f64 / self.duration as f64;
        let k = easing::ease(&self.easing, t);
        Some((self.from + (self.to - self.from) * k, false))
    }
}

/// The kind of an adapter, as wgpu reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdapterKind {
    Discrete,
    Integrated,
    Virtual,
    Other,
    /// A software adapter: WARP, lavapipe, llvmpipe.
    Cpu,
}

/// One adapter wgpu enumerated.
#[derive(Debug, Clone, PartialEq)]
pub struct AdapterDesc {
    pub name: String,
    pub backend: &'static str,
    pub kind: AdapterKind,
}

/// Picks the adapter for the `adapter` property (§2.4) from the enumerated ones:
///
/// - `auto` (or empty): the best hardware adapter (discrete, then integrated, virtual, other), else the
///   software (fallback) adapter;
/// - `software`: the software adapter, or an error when the machine has none;
/// - anything else: the adapter with exactly that name (case-insensitive), or an error that lists them.
pub fn choose_adapter(selection: &str, adapters: &[AdapterDesc]) -> Result<usize, String> {
    let list = || {
        if adapters.is_empty() {
            "wgpu found no adapter".to_string()
        } else {
            let names: Vec<String> = adapters
                .iter()
                .map(|a| format!("{:?} ({}, {:?})", a.name, a.backend, a.kind))
                .collect();
            format!("wgpu found {}", names.join(", "))
        }
    };
    let rank = |kind: AdapterKind| match kind {
        AdapterKind::Discrete => 0,
        AdapterKind::Integrated => 1,
        AdapterKind::Virtual => 2,
        AdapterKind::Other => 3,
        AdapterKind::Cpu => 4,
    };
    let best = |software: bool| {
        adapters
            .iter()
            .enumerate()
            .filter(|(_, a)| (a.kind == AdapterKind::Cpu) == software)
            .min_by_key(|(i, a)| (rank(a.kind), *i))
            .map(|(i, _)| i)
    };
    match selection.trim() {
        "auto" | "" => best(false)
            .or_else(|| best(true))
            .ok_or_else(|| format!("no GPU adapter and no software adapter: {}", list())),
        "software" => best(true).ok_or_else(|| {
            format!(
                "no software adapter (WARP, lavapipe or llvmpipe) on this machine: {}",
                list()
            )
        }),
        name => adapters
            .iter()
            .position(|a| a.name.eq_ignore_ascii_case(name))
            .ok_or_else(|| format!("no adapter named {name:?}: {}", list())),
    }
}

/// The `adapter-info` JSON (§2.4): `{ backend, adapter, software }`.
pub fn adapter_info_json(desc: &AdapterDesc) -> String {
    serde_json::json!({
        "backend": desc.backend,
        "adapter": desc.name,
        "software": desc.kind == AdapterKind::Cpu,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: [f64; 2], b: [f64; 2]) -> bool {
        (a[0] - b[0]).abs() < 1e-9 && (a[1] - b[1]).abs() < 1e-9
    }

    #[test]
    fn the_default_transform_is_full_frame() {
        let m = source_matrix(&Transform::default(), 1920.0, 1080.0).unwrap();
        for p in [[0.0, 0.0], [1.0, 1.0], [0.3, 0.7]] {
            assert!(close(apply(&m, p), p));
        }
    }

    #[test]
    fn a_centred_half_size_box() {
        let t = Transform {
            x: 0.5,
            y: 0.5,
            width: 0.5,
            height: 0.5,
            anchor_x: 0.5,
            anchor_y: 0.5,
            rotation: 0.0,
        };
        let m = source_matrix(&t, 320.0, 180.0).unwrap();
        assert!(close(apply(&m, [0.25, 0.25]), [0.0, 0.0]));
        assert!(close(apply(&m, [0.75, 0.75]), [1.0, 1.0]));
        assert!(close(apply(&m, [0.5, 0.5]), [0.5, 0.5]));
        // The same box with anchor 0 placed at its top-left corner.
        let t2 = Transform {
            x: 0.25,
            y: 0.25,
            anchor_x: 0.0,
            anchor_y: 0.0,
            ..t
        };
        let m2 = source_matrix(&t2, 320.0, 180.0).unwrap();
        assert!(close(apply(&m2, [0.4, 0.6]), apply(&m, [0.4, 0.6])));
    }

    #[test]
    fn rotation_turns_clockwise_in_pixels_about_the_anchor() {
        // 90° clockwise about the centre of a 200x100 frame, the box is the full frame.
        let t = Transform {
            x: 0.5,
            y: 0.5,
            anchor_x: 0.5,
            anchor_y: 0.5,
            rotation: 90.0,
            ..Transform::default()
        };
        let f = forward_matrix(&t, 200.0, 100.0);
        // The source's top-right corner (pixel offset +100, -50 from the centre) goes to (+50, +100)
        // from the centre in pixels: (150, 150) px = (0.75, 1.5) uv; y down, so clockwise.
        assert!(close(apply(&f, [1.0, 0.0]), [0.75, 1.5]));
        let m = source_matrix(&t, 200.0, 100.0).unwrap();
        assert!(close(apply(&m, [0.75, 1.5]), [1.0, 0.0]));
        // 45°: the source centre stays put.
        let t45 = Transform {
            rotation: 45.0,
            ..t
        };
        let m45 = source_matrix(&t45, 200.0, 100.0).unwrap();
        assert!(close(apply(&m45, [0.5, 0.5]), [0.5, 0.5]));
    }

    #[test]
    fn a_degenerate_box_has_no_matrix() {
        let t = Transform {
            width: 0.0,
            ..Transform::default()
        };
        assert!(source_matrix(&t, 320.0, 180.0).is_none());
    }

    #[test]
    fn crop_removes_fractions_of_each_edge() {
        let c = Crop {
            left: 0.1,
            top: 0.2,
            right: 0.3,
            bottom: 0.05,
        };
        let r = crop_rect(&c).unwrap();
        assert!((r[0] - 0.1).abs() < 1e-12);
        assert!((r[1] - 0.2).abs() < 1e-12);
        assert!((r[2] - 0.7).abs() < 1e-12);
        assert!((r[3] - 0.95).abs() < 1e-12);
        assert_eq!(crop_rect(&Crop::default()), Some([0.0, 0.0, 1.0, 1.0]));
        let gone = Crop {
            left: 0.6,
            right: 0.4,
            ..Crop::default()
        };
        assert!(crop_rect(&gone).is_none());
    }

    #[test]
    fn edge_scale_is_output_pixels_per_source_unit() {
        // Full frame at 320x180: one source unit is 320 px across and 180 px down.
        let m = source_matrix(&Transform::default(), 320.0, 180.0).unwrap();
        let s = edge_scale(&m, 320.0, 180.0);
        assert!((s[0] - 320.0).abs() < 1e-6 && (s[1] - 180.0).abs() < 1e-6);
        // A half-size box halves both.
        let t = Transform {
            width: 0.5,
            height: 0.5,
            ..Transform::default()
        };
        let m = source_matrix(&t, 320.0, 180.0).unwrap();
        let s = edge_scale(&m, 320.0, 180.0);
        assert!((s[0] - 160.0).abs() < 1e-6 && (s[1] - 90.0).abs() < 1e-6);
        // Rotation keeps lengths.
        let t = Transform {
            rotation: 45.0,
            ..Transform::default()
        };
        let m = source_matrix(&t, 320.0, 180.0).unwrap();
        let s = edge_scale(&m, 320.0, 180.0);
        assert!((s[0] - 320.0).abs() < 1e-6 && (s[1] - 180.0).abs() < 1e-6);
    }

    #[test]
    fn transition_weights_of_cut_mix_and_dip() {
        let w = |s, p| {
            let w = transition_weights(s, p);
            (w.a, w.b, w.color)
        };
        use TransitionStyle::*;
        assert_eq!(w(Cut, 0.0), (1.0, 0.0, 0.0));
        assert_eq!(w(Cut, 0.99), (1.0, 0.0, 0.0));
        assert_eq!(w(Cut, 1.0), (0.0, 1.0, 0.0));
        assert_eq!(w(Mix, 0.0), (1.0, 0.0, 0.0));
        assert_eq!(w(Mix, 0.5), (0.5, 0.5, 0.0));
        assert_eq!(w(Mix, 1.0), (0.0, 1.0, 0.0));
        assert_eq!(w(Dip, 0.0), (1.0, 0.0, 0.0));
        assert_eq!(w(Dip, 0.25), (0.5, 0.0, 0.5));
        assert_eq!(w(Dip, 0.5), (0.0, 0.0, 1.0));
        assert_eq!(w(Dip, 0.75), (0.0, 0.5, 0.5));
        assert_eq!(w(Dip, 1.0), (0.0, 1.0, 0.0));
        // Out of range and NaN clamp.
        assert_eq!(w(Mix, -1.0), (1.0, 0.0, 0.0));
        assert_eq!(w(Mix, 2.0), (0.0, 1.0, 0.0));
        assert_eq!(w(Dip, f64::NAN), (1.0, 0.0, 0.0));
        // Every weight set sums to 1: the layer keeps its strength through a transition.
        for style in [Cut, Mix, Dip] {
            for i in 0..=20 {
                let w = transition_weights(style, f64::from(i) / 20.0);
                assert!((w.a + w.b + w.color - 1.0).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn colours_unpack_from_rrggbbaa() {
        assert_eq!(rgba(0x000000FF), [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(rgba(0xFF000080)[0], 1.0);
        assert_eq!(premultiplied(0xFFFFFF00), [0.0, 0.0, 0.0, 0.0]);
        let p = premultiplied(0xFF0000FF);
        assert_eq!(p, [1.0, 0.0, 0.0, 1.0]);
    }

    #[test]
    fn yuv_matrices_invert_each_other() {
        for (kr, kb) in [(0.2126, 0.0722), (0.299, 0.114), (0.2627, 0.0593)] {
            for full in [false, true] {
                let to_yuv = rgb_to_yuv(kr, kb, full);
                let to_rgb = yuv_to_rgb(kr, kb, full);
                for rgb in [
                    [0.0, 0.0, 0.0],
                    [1.0, 1.0, 1.0],
                    [0.8, 0.2, 0.4],
                    [0.1, 0.9, 0.3],
                ] {
                    let v = [rgb[0], rgb[1], rgb[2], 1.0];
                    let yuv: Vec<f64> = to_yuv
                        .iter()
                        .map(|r| (0..4).map(|k| r[k] * v[k]).sum())
                        .collect();
                    let w = [yuv[0], yuv[1], yuv[2], 1.0];
                    for (c, want) in to_rgb.iter().zip(rgb) {
                        let got: f64 = (0..4).map(|k| c[k] * w[k]).sum();
                        assert!((got - want).abs() < 1e-9, "{kr} {full} {rgb:?}");
                    }
                }
            }
        }
        // Limited-range BT.709 white is Y 235, neutral chroma is 128.
        let m = rgb_to_yuv(0.2126, 0.0722, false);
        let y: f64 = m[0].iter().take(3).sum::<f64>() + m[0][3];
        assert!((y * 255.0 - 235.0).abs() < 1e-9);
        assert!((m[1][3] * 255.0 - 128.0).abs() < 1e-9);
    }

    #[test]
    fn a_tween_holds_before_the_start_and_lands_on_its_value() {
        let tw = Tween {
            pad: "sink_0".into(),
            property: "opacity".into(),
            from: 0.0,
            to: 1.0,
            start: 100,
            duration: 1000,
            easing: "easeInQuad".into(),
        };
        assert_eq!(tw.at(99), None);
        assert_eq!(tw.at(100), Some((0.0, false)));
        let (v, done) = tw.at(600).unwrap();
        assert!((v - 0.25).abs() < 1e-12 && !done);
        assert_eq!(tw.at(1100), Some((1.0, true)));
        assert_eq!(tw.at(5000), Some((1.0, true)));
        let jump = Tween {
            duration: 0,
            ..tw.clone()
        };
        assert_eq!(jump.at(100), Some((1.0, true)));
        // From/to in any direction, any easing name of the vectors.
        let down = Tween {
            from: 0.8,
            to: 0.2,
            easing: "easeOutCubic".into(),
            ..tw
        };
        let (v, _) = down.at(100 + 500).unwrap();
        assert!((v - (0.8 - 0.6 * 0.875)).abs() < 1e-12);
    }

    fn desc(name: &str, kind: AdapterKind) -> AdapterDesc {
        AdapterDesc {
            name: name.into(),
            backend: "vulkan",
            kind,
        }
    }

    #[test]
    fn auto_prefers_hardware_and_falls_back_to_software() {
        let only_metal = [AdapterDesc {
            name: "Apple M5 Pro".into(),
            backend: "metal",
            kind: AdapterKind::Integrated,
        }];
        assert_eq!(choose_adapter("auto", &only_metal), Ok(0));
        assert_eq!(choose_adapter("", &only_metal), Ok(0));
        let mixed = [
            desc("llvmpipe", AdapterKind::Cpu),
            desc("Intel UHD", AdapterKind::Integrated),
            desc("RTX 4090", AdapterKind::Discrete),
        ];
        assert_eq!(choose_adapter("auto", &mixed), Ok(2));
        let software_only = [desc("lavapipe", AdapterKind::Cpu)];
        assert_eq!(choose_adapter("auto", &software_only), Ok(0));
        assert!(choose_adapter("auto", &[]).is_err());
    }

    #[test]
    fn software_needs_a_software_adapter() {
        let mixed = [
            desc("RTX 4090", AdapterKind::Discrete),
            desc("Microsoft Basic Render Driver", AdapterKind::Cpu),
        ];
        assert_eq!(choose_adapter("software", &mixed), Ok(1));
        let only_metal = [AdapterDesc {
            name: "Apple M5 Pro".into(),
            backend: "metal",
            kind: AdapterKind::Integrated,
        }];
        let err = choose_adapter("software", &only_metal).unwrap_err();
        assert!(err.contains("no software adapter"), "{err}");
        assert!(err.contains("Apple M5 Pro"), "{err}");
    }

    #[test]
    fn a_name_picks_that_adapter() {
        let mixed = [
            desc("RTX 4090", AdapterKind::Discrete),
            desc("llvmpipe (LLVM 17.0.6, 256 bits)", AdapterKind::Cpu),
        ];
        assert_eq!(
            choose_adapter("llvmpipe (LLVM 17.0.6, 256 bits)", &mixed),
            Ok(1)
        );
        assert_eq!(choose_adapter("rtx 4090", &mixed), Ok(0));
        let err = choose_adapter("Radeon", &mixed).unwrap_err();
        assert!(err.contains("no adapter named \"Radeon\""), "{err}");
    }

    #[test]
    fn adapter_info_has_the_spec_shape() {
        let json: serde_json::Value = serde_json::from_str(&adapter_info_json(&AdapterDesc {
            name: "Apple M5 Pro".into(),
            backend: "metal",
            kind: AdapterKind::Integrated,
        }))
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "backend": "metal", "adapter": "Apple M5 Pro", "software": false })
        );
    }
}
