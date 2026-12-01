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
