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
        "the full blend list comes later"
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
    assert!(Style::parse("sting").is_none(), "sting comes later");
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
    // The dip: 0.25 is half a and half the colour, 0.5 the colour alone, 0.75 half the colour and half b.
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
