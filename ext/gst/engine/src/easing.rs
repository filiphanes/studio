//! The 41 tween easings (PLAYOUT §2.4): `linear`, plus
//! `ease{In,Out,InOut,OutIn}{Quad,Cubic,Quart,Quint,Sine,Expo,Circ,Elastic,Back,Bounce}`.
//!
//! A port of `ext/playout/easing.js` (Robert Penner's equations, as in CasparCG's tweener): Back
//! overshoots with s = 1.70158 (scaled by 1.525 inside easeInOutBack) and Elastic runs with amplitude 1
//! and period 0.3 (scaled by 1.5 inside easeInOutElastic). `easeOutIn*` is the half/half composition of
//! `easeOut*` and `easeIn*`. Expo uses the clean Penner forms, without Tweener's ±0.001 fudge, so the
//! ends are exact. The values match `ext/playout/test/vectors/easing.json` (written from the JS module) within 1e-9.
//!
//! Pure and standalone: the engine's generic property tweens use it (T13).

/// The 41 names of §2.4, in family order.
pub const EASINGS: [&str; 41] = [
    "linear",
    "easeInQuad",
    "easeOutQuad",
    "easeInOutQuad",
    "easeOutInQuad",
    "easeInCubic",
    "easeOutCubic",
    "easeInOutCubic",
    "easeOutInCubic",
    "easeInQuart",
    "easeOutQuart",
    "easeInOutQuart",
    "easeOutInQuart",
    "easeInQuint",
    "easeOutQuint",
    "easeInOutQuint",
    "easeOutInQuint",
    "easeInSine",
    "easeOutSine",
    "easeInOutSine",
    "easeOutInSine",
    "easeInExpo",
    "easeOutExpo",
    "easeInOutExpo",
    "easeOutInExpo",
    "easeInCirc",
    "easeOutCirc",
    "easeInOutCirc",
    "easeOutInCirc",
    "easeInElastic",
    "easeOutElastic",
    "easeInOutElastic",
    "easeOutInElastic",
    "easeInBack",
    "easeOutBack",
    "easeInOutBack",
    "easeOutInBack",
    "easeInBounce",
    "easeOutBounce",
    "easeInOutBounce",
    "easeOutInBounce",
];

const BACK_S: f64 = 1.70158;
const ELASTIC_P: f64 = 0.3;
const TAU: f64 = 2.0 * std::f64::consts::PI;
const HALF_PI: f64 = std::f64::consts::FRAC_PI_2;

/// Whether `name` is one of the 41 easings (`ease` treats any other name as `linear`).
pub fn is_known(name: &str) -> bool {
    EASINGS.contains(&name)
}

/// The easing `name` at `t`, clamped to 0..1: exactly 0 at t ≤ 0 (and for NaN), exactly 1 at t ≥ 1, so
/// a tween that has run out lands on its final value. An unknown name is `linear`. Back and Elastic
/// leave 0..1 in between by design.
pub fn ease(name: &str, t: f64) -> f64 {
    if t.is_nan() || t <= 0.0 {
        return 0.0;
    }
    if t >= 1.0 {
        return 1.0;
    }
    curve(name, t)
}

#[derive(Clone, Copy)]
enum Kind {
    In,
    Out,
    InOut,
    OutIn,
}

type Curve = fn(f64) -> f64;

fn curve(name: &str, t: f64) -> f64 {
    let Some(rest) = name.strip_prefix("ease") else {
        return t;
    };
    // The longer prefixes first: "InOut" before "In", "OutIn" before "Out".
    let (kind, family) = if let Some(family) = rest.strip_prefix("InOut") {
        (Kind::InOut, family)
    } else if let Some(family) = rest.strip_prefix("OutIn") {
        (Kind::OutIn, family)
    } else if let Some(family) = rest.strip_prefix("In") {
        (Kind::In, family)
    } else if let Some(family) = rest.strip_prefix("Out") {
        (Kind::Out, family)
    } else {
        return t;
    };
    let (into, out): (Curve, Curve) = match family {
        "Quad" => (in_quad, out_quad),
        "Cubic" => (in_cubic, out_cubic),
        "Quart" => (in_quart, out_quart),
        "Quint" => (in_quint, out_quint),
        "Sine" => (in_sine, out_sine),
        "Expo" => (in_expo, out_expo),
        "Circ" => (in_circ, out_circ),
        "Elastic" => (in_elastic, out_elastic),
        "Back" => (in_back, out_back),
        "Bounce" => (in_bounce, out_bounce),
        _ => return t,
    };
    match kind {
        Kind::In => into(t),
        Kind::Out => out(t),
        // Penner's published easeInOut* for Elastic and Back scale their parameters instead of
        // composing the halves; every other family is the half/half composition.
        Kind::InOut => match family {
            "Elastic" => in_out_elastic(t),
            "Back" => in_out_back(t),
            _ => halves(into, out, t),
        },
        Kind::OutIn => halves(out, into, t),
    }
}

/// `first` on the first half of the curve and `second` on the second, each squeezed into its half.
fn halves(first: Curve, second: Curve, t: f64) -> f64 {
    if t < 0.5 {
        first(2.0 * t) / 2.0
    } else {
        second(2.0 * t - 1.0) / 2.0 + 0.5
    }
}

fn in_quad(t: f64) -> f64 {
    t * t
}
fn out_quad(t: f64) -> f64 {
    1.0 - (1.0 - t) * (1.0 - t)
}
fn in_cubic(t: f64) -> f64 {
    t * t * t
}
fn out_cubic(t: f64) -> f64 {
    let u = t - 1.0;
    u * u * u + 1.0
}
fn in_quart(t: f64) -> f64 {
    t * t * t * t
}
fn out_quart(t: f64) -> f64 {
    let u = t - 1.0;
    1.0 - u * u * u * u
}
fn in_quint(t: f64) -> f64 {
    t * t * t * t * t
}
fn out_quint(t: f64) -> f64 {
    let u = t - 1.0;
    u * u * u * u * u + 1.0
}
fn in_sine(t: f64) -> f64 {
    1.0 - (t * HALF_PI).cos()
}
fn out_sine(t: f64) -> f64 {
    (t * HALF_PI).sin()
}
fn in_expo(t: f64) -> f64 {
    2f64.powf(10.0 * (t - 1.0))
}
fn out_expo(t: f64) -> f64 {
    1.0 - 2f64.powf(-10.0 * t)
}
fn in_circ(t: f64) -> f64 {
    1.0 - (1.0 - t * t).sqrt()
}
fn out_circ(t: f64) -> f64 {
    let u = t - 1.0;
    (1.0 - u * u).sqrt()
}
fn in_elastic(t: f64) -> f64 {
    let u = t - 1.0;
    -(2f64.powf(10.0 * u) * (((u - ELASTIC_P / 4.0) * TAU) / ELASTIC_P).sin())
}
fn out_elastic(t: f64) -> f64 {
    2f64.powf(-10.0 * t) * (((t - ELASTIC_P / 4.0) * TAU) / ELASTIC_P).sin() + 1.0
}
fn in_back(t: f64) -> f64 {
    t * t * ((BACK_S + 1.0) * t - BACK_S)
}
fn out_back(t: f64) -> f64 {
    let u = t - 1.0;
    u * u * ((BACK_S + 1.0) * u + BACK_S) + 1.0
}
fn out_bounce(t: f64) -> f64 {
    if t < 1.0 / 2.75 {
        7.5625 * t * t
    } else if t < 2.0 / 2.75 {
        let u = t - 1.5 / 2.75;
        7.5625 * u * u + 0.75
    } else if t < 2.5 / 2.75 {
        let u = t - 2.25 / 2.75;
        7.5625 * u * u + 0.9375
    } else {
        let u = t - 2.625 / 2.75;
        7.5625 * u * u + 0.984375
    }
}
fn in_bounce(t: f64) -> f64 {
    1.0 - out_bounce(1.0 - t)
}

/// Penner's easeInOutBack: the overshoot scaled by 1.525 across the whole curve.
fn in_out_back(t: f64) -> f64 {
    let s = BACK_S * 1.525;
    let x = 2.0 * t;
    if x < 1.0 {
        (x * x * ((s + 1.0) * x - s)) / 2.0
    } else {
        let u = x - 2.0;
        (u * u * ((s + 1.0) * u + s) + 2.0) / 2.0
    }
}

/// Penner's easeInOutElastic: the period scaled by 1.5 across the whole curve.
fn in_out_elastic(t: f64) -> f64 {
    let p = ELASTIC_P * 1.5;
    let x = 2.0 * t;
    let u = x - 1.0;
    let wave = (((u - p / 4.0) * TAU) / p).sin();
    if x < 1.0 {
        -0.5 * (2f64.powf(10.0 * u) * wave)
    } else {
        2f64.powf(-10.0 * u) * wave * 0.5 + 1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `ext/playout/test/vectors/easing.json`, written by `ext/playout/test/vectors/gen.mjs` from `ext/playout/easing.js`.
    fn vectors() -> serde_json::Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../ext/playout/test/vectors/easing.json"
        );
        let text = std::fs::read_to_string(path).expect("ext/playout/test/vectors/easing.json");
        serde_json::from_str(&text).expect("easing.json parses")
    }

    #[test]
    fn every_easing_matches_the_vectors_within_1e_9() {
        let vectors = vectors();
        let ts: Vec<f64> = vectors["ts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t.as_f64().unwrap())
            .collect();
        let values = vectors["values"].as_object().unwrap();
        assert_eq!(values.len(), 41, "the vectors cover 41 names");
        let mut worst = 0.0f64;
        for name in EASINGS {
            let expected = values[name].as_array().unwrap_or_else(|| panic!("{name}"));
            assert_eq!(expected.len(), ts.len());
            for (t, want) in ts.iter().zip(expected) {
                let want = want.as_f64().unwrap();
                let got = ease(name, *t);
                let diff = (got - want).abs();
                worst = worst.max(diff);
                assert!(diff <= 1e-9, "{name}({t}) = {got}, vector {want}");
            }
        }
        assert!(worst <= 1e-9);
    }

    #[test]
    fn the_names_are_the_41_of_the_spec_and_the_vectors() {
        let vectors = vectors();
        let mut from_vectors: Vec<&str> = vectors["values"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut ours = EASINGS.to_vec();
        from_vectors.sort_unstable();
        ours.sort_unstable();
        ours.dedup();
        assert_eq!(ours.len(), 41);
        assert_eq!(ours, from_vectors);
        assert!(EASINGS.iter().all(|name| is_known(name)));
        assert!(!is_known("easeInFoo"));
    }

    #[test]
    fn ends_are_exact_and_out_of_range_clamps() {
        for name in EASINGS {
            assert_eq!(ease(name, 0.0), 0.0, "{name}");
            assert_eq!(ease(name, 1.0), 1.0, "{name}");
            assert_eq!(ease(name, -3.0), 0.0, "{name}");
            assert_eq!(ease(name, 7.0), 1.0, "{name}");
            assert_eq!(ease(name, f64::NAN), 0.0, "{name}");
        }
    }

    #[test]
    fn unknown_names_are_linear() {
        for name in ["", "nope", "ease", "easeIn", "easeInFoo", "EaseInQuad"] {
            assert_eq!(ease(name, 0.25), 0.25, "{name:?}");
        }
    }
}
