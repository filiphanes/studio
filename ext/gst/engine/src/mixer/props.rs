//! The mapping from a channel layer runtime's pad groups to `glvideomixer` pad properties (PLAYOUT §2.4, A11).
//!
//! A layer's groups (`identity`, `transform`, `look`, `visibility`, `transition`; `levels` is T34) arrive
//! in the layer runtime record (`gst.channel.<c>.layer.<n>.pads.mix.sink_<p>`). The engine translates the whole pad
//! state whenever one of them changes, because some properties come from more than one group and from the
//! layer's transition:
//!
//! | §2.4 name | element property |
//! | --- | --- |
//! | `identity.layer` (and the side) | `zorder` = `layer · 4` for the outgoing side, `layer · 4 + 2` for the incoming one |
//! | `transform.x`, `y`, `width`, `height`, `anchor-x`, `anchor-y` | `xpos`, `ypos`, `width`, `height` (output pixels) |
//! | `transform.crop-*` (fractions of the source, A4) | `crop-left`, `crop-top`, `crop-right`, `crop-bottom` (source pixels) |
//! | `look.opacity` × `visibility.visibility` × the side's share of the transition | `alpha` |
//! | `look.blend` | `blend-function-src-rgb`, `blend-function-dst-rgb` |
//!
//! The incoming side (`b`) draws above the outgoing one (`a`) so a mix is a true cross-dissolve; the two
//! zorders differ by two so no other layer can fall between them. `dip` fades `a` out and then `b` in over
//! the layers below (v1 has no separate transition-colour pad; the channel background is what shows). A
//! `wipe` leaves both alphas at their own opacity and masks `b` in the `glshader` pass (`mixer::wipe`,
//! ST06); `push` and `slide` move the pads and keep both opaque.
//!
//! The alpha of a transition is a *function of its progress*, not a linear value: `cut` steps at 1, `dip`
//! is piecewise. It is therefore sampled over the tween (`crate::tween::bind_curve`), together with the
//! opacity and visibility tweens of the layer, so every easing and every style animate exactly.
//!
//! Pure: no GStreamer object is touched here, so the mapping is unit-tested without a GPU. `sizes` come
//! from the running graph (the mixer's src caps and each sink pad's caps), and a crop whose source size is
//! not negotiated yet leaves the pad's geometry pending until it is.

use std::collections::BTreeMap;

use serde_json::{Map, Value as Json};

use crate::mixer::blend::{self, Blend, Side, Style};
use crate::mixer::geometry::{self, Crop, GeometryError, PadPixels};
use crate::tween::TweenSpec;

/// One prop group as held: its values, its previous values (the group it replaced), and its tween.
#[derive(Debug, Clone, Default)]
pub struct Group {
    pub values: Map<String, Json>,
    pub previous: Map<String, Json>,
    pub tween: Option<TweenSpec>,
}

impl Group {
    /// The values of `key` in the group; a missing or non-numeric value is the default.
    fn num(&self, key: &str, default: f64) -> f64 {
        self.values
            .get(key)
            .and_then(Json::as_f64)
            .unwrap_or(default)
    }

    /// The same from the group's previous values (the start of a tween).
    fn previous_num(&self, key: &str, default: f64) -> f64 {
        self.previous
            .get(key)
            .and_then(Json::as_f64)
            .unwrap_or(default)
    }

    fn text<'a>(&'a self, key: &str, default: &'a str) -> &'a str {
        self.values
            .get(key)
            .and_then(Json::as_str)
            .unwrap_or(default)
    }
}

/// The sizes the mapping needs: the output frame, and each pad's source (only for a crop).
#[derive(Debug, Clone, Default)]
pub struct Sizes {
    pub output: Option<(i32, i32)>,
    pub sources: BTreeMap<String, (i32, i32)>,
}

/// A numeric property that changes over a tween: `from` at the start, `to` at the end.
#[derive(Debug, Clone, PartialEq)]
pub struct Ramp {
    pub from: f64,
    pub to: f64,
    pub tween: TweenSpec,
}

impl Ramp {
    /// The value at running time `rt` (ns), given where the tween starts on that timeline (`start_ns`).
    pub fn value_at(&self, rt: i64, start_ns: i64) -> f64 {
        let duration = (self.tween.duration.max(0.0) * 1e6).round() as i64;
        if duration <= 0 || rt >= start_ns.saturating_add(duration) {
            return self.to;
        }
        if rt <= start_ns {
            return self.from;
        }
        let t = (rt - start_ns) as f64 / duration as f64;
        self.from + (self.to - self.from) * crate::easing::ease(&self.tween.easing, t)
    }

    /// The running time the ramp ends at, from its start.
    pub fn end_ns(&self, start_ns: i64) -> i64 {
        start_ns.saturating_add((self.tween.duration.max(0.0) * 1e6).round() as i64)
    }
}

/// One pad's alpha: opacity × visibility × the side's share of the transition, each possibly tweened.
/// The `*_start` fields are the running times the ramps start at (filled by `plan` from the timeline).
#[derive(Debug, Clone, PartialEq)]
pub struct Alpha {
    /// The opacity when the look has no tween.
    pub value: f64,
    /// The visibility when the visibility group has no tween.
    pub visibility_value: f64,
    pub opacity: Option<Ramp>,
    pub visibility: Option<Ramp>,
    /// The transition progress, from the position it showed to the group's `transition-position`.
    pub progress: Option<Ramp>,
    pub style: Style,
    pub side: Side,
    pub opacity_start: i64,
    pub visibility_start: i64,
    pub progress_start: i64,
    /// The static transition position, when there is no tween.
    pub progress_value: f64,
}

impl Alpha {
    /// The alpha at running time `rt` (ns).
    pub fn value_at(&self, rt: i64) -> f64 {
        let opacity = match &self.opacity {
            Some(ramp) => ramp.value_at(rt, self.opacity_start),
            None => self.value,
        };
        let visibility = match &self.visibility {
            Some(ramp) => ramp.value_at(rt, self.visibility_start),
            None => self.visibility_value,
        };
        let p = match &self.progress {
            Some(ramp) => ramp.value_at(rt, self.progress_start),
            None => self.progress_value,
        };
        opacity * visibility * blend::side_factor(self.style, self.side, p)
    }

    /// The final alpha (the value at the end of every ramp).
    pub fn final_value(&self) -> f64 {
        let opacity = self.opacity.as_ref().map_or(self.value, |r| r.to);
        let visibility = self
            .visibility
            .as_ref()
            .map_or(self.visibility_value, |r| r.to);
        let p = self.progress.as_ref().map_or(self.progress_value, |r| r.to);
        opacity * visibility * blend::side_factor(self.style, self.side, p)
    }

    /// The running times of the first and last of its ramps.
    pub fn window(&self) -> Option<(i64, i64)> {
        let mut window: Option<(i64, i64)> = None;
        for (ramp, start) in [
            (&self.opacity, self.opacity_start),
            (&self.visibility, self.visibility_start),
            (&self.progress, self.progress_start),
        ] {
            if let Some(ramp) = ramp {
                let end = ramp.end_ns(start);
                window = Some(match window {
                    Some((a, b)) => (a.min(start), b.max(end)),
                    None => (start, end),
                });
            }
        }
        window
    }
}

/// One pad's plan: what the engine sets on it.
#[derive(Debug, Clone, PartialEq)]
pub struct PadPlan {
    pub pad: String,
    /// The layer whose transition the pad follows.
    pub layer: u32,
    pub zorder: u32,
    /// `None` until the output size (the mixer's src caps) or a crop's source size is known.
    pub geometry: Option<PadPixels>,
    pub alpha: Alpha,
    pub blend: Blend,
    /// The group has a transform that cannot be applied yet: apply again when the caps are negotiated.
    pub pending_geometry: bool,
    /// `push` and `slide` move the pad during the transition: its base `xpos` and the output width the
    /// shift is relative to. `xpos` is set by the shift curve instead of by the transform group then.
    pub shift: Option<Shift>,
}

/// The sideways movement of `push` and `slide` (STROM.md ST06, §2.4): the base position, the frame width
/// and whether `transition-reverse` swaps the direction.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shift {
    pub base: i32,
    pub output_width: f64,
    pub reverse: bool,
}

impl Shift {
    /// The pad's `xpos` at transition progress `p`.
    pub fn xpos_at(&self, style: Style, side: Side, p: f64) -> f64 {
        f64::from(self.base) + style.shift(side, p, self.output_width, self.reverse)
    }
}

/// The layer and side a pad's identity group names.
fn layer_of(groups: &BTreeMap<String, Group>) -> Option<(u32, Side)> {
    let identity = groups.get("identity")?;
    let layer = identity.values.get("layer")?.as_u64()?;
    let side = match identity.text("side", "a") {
        "b" => Side::B,
        _ => Side::A,
    };
    Some((u32::try_from(layer).ok()?, side))
}

/// A transition group's shape: style, target position, its tween and `transition-reverse`.
fn transition_of(groups: &BTreeMap<String, Group>) -> (Style, f64, Option<TweenSpec>, bool) {
    let Some(group) = groups.get("transition") else {
        return (Style::Cut, 0.0, None, false);
    };
    let name = group.text("transition-style", "cut");
    let style = Style::parse(name).unwrap_or_else(|| {
        tracing::warn!(
            name,
            "the transition style is not applied yet (T50); cut is used"
        );
        Style::Cut
    });
    let reverse = group
        .values
        .get("transition-reverse")
        .and_then(Json::as_bool)
        .unwrap_or(false);
    (
        style,
        group.num("transition-position", 0.0),
        group.tween.clone(),
        reverse,
    )
}

/// Plans every managed pad of one mixer. `positions` is the progress each layer's transition showed when
/// its group was last applied (the start of a new run). `start_of` maps a tween to its first running time
/// on the pipeline's timeline; a ramp's `*_start` is filled from it.
pub fn plan(
    pads: &BTreeMap<String, BTreeMap<String, Group>>,
    sizes: &Sizes,
    positions: &BTreeMap<u32, f64>,
    start_of: impl Fn(&TweenSpec) -> i64,
) -> Vec<PadPlan> {
    let mut managed: Vec<(&String, u32, Side, &BTreeMap<String, Group>)> = Vec::new();
    for (pad, groups) in pads {
        if let Some((layer, side)) = layer_of(groups) {
            managed.push((pad, layer, side, groups));
        }
    }
    // The transition group lives on the pad that shows identity side `a` (the outgoing side).
    let mut transitions: BTreeMap<u32, (Style, f64, Option<TweenSpec>, bool)> = BTreeMap::new();
    for (_, layer, side, groups) in &managed {
        if *side == Side::A && !transitions.contains_key(layer) {
            transitions.insert(*layer, transition_of(groups));
        }
    }

    let mut out = Vec::with_capacity(managed.len());
    for (pad, layer, side, groups) in managed {
        let look = groups.get("look");
        let transform = groups.get("transform");
        let visibility = groups.get("visibility");
        let (style, to, tween, reverse) =
            transitions
                .get(&layer)
                .cloned()
                .unwrap_or((Style::Cut, 0.0, None, false));
        let from = positions.get(&layer).copied().unwrap_or(0.0);
        let opacity = look.and_then(|group| {
            group.tween.clone().map(|tween| Ramp {
                from: group.previous_num("opacity", group.num("opacity", 1.0)),
                to: group.num("opacity", 1.0),
                tween,
            })
        });
        let visibility_ramp = visibility.and_then(|group| {
            group.tween.clone().map(|tween| Ramp {
                from: group.previous_num("visibility", group.num("visibility", 1.0)),
                to: group.num("visibility", 1.0),
                tween,
            })
        });
        let progress = tween.map(|tween| Ramp { from, to, tween });
        let mut alpha = Alpha {
            value: look.map_or(1.0, |group| group.num("opacity", 1.0)),
            visibility_value: visibility.map_or(1.0, |group| group.num("visibility", 1.0)),
            opacity,
            visibility: visibility_ramp,
            progress,
            style,
            side,
            opacity_start: 0,
            visibility_start: 0,
            progress_start: 0,
            progress_value: to,
        };
        if let Some(ramp) = &alpha.opacity {
            alpha.opacity_start = start_of(&ramp.tween);
        }
        if let Some(ramp) = &alpha.visibility {
            alpha.visibility_start = start_of(&ramp.tween);
        }
        if let Some(ramp) = &alpha.progress {
            alpha.progress_start = start_of(&ramp.tween);
        }

        let blend = look
            .and_then(|group| {
                let name = group.text("blend", "normal");
                let parsed = Blend::parse(name);
                if parsed.is_none() {
                    tracing::warn!(
                        name,
                        "blend mode is not supported yet (T34); normal is used"
                    );
                }
                parsed
            })
            .unwrap_or(Blend::Normal);

        let zorder = layer
            .saturating_mul(4)
            .saturating_add(if side == Side::B { 2 } else { 0 });
        let (geometry, pending_geometry) = match sizes.output {
            None => (None, true),
            Some(output) => {
                let transform = transform.cloned().unwrap_or_default();
                let crop = Crop {
                    left: transform.num("crop-left", 0.0),
                    top: transform.num("crop-top", 0.0),
                    right: transform.num("crop-right", 0.0),
                    bottom: transform.num("crop-bottom", 0.0),
                };
                let frame = geometry::Box {
                    x: transform.num("x", 0.0),
                    y: transform.num("y", 0.0),
                    width: transform.num("width", 1.0),
                    height: transform.num("height", 1.0),
                    anchor_x: transform.num("anchor-x", 0.0),
                    anchor_y: transform.num("anchor-y", 0.0),
                };
                let source = sizes.sources.get(pad).copied();
                match geometry::pad_pixels(frame, crop, output, source) {
                    Ok(pixels) => (Some(pixels), false),
                    Err(GeometryError::NeedsSourceSize) => (None, true),
                    Err(GeometryError::Invalid(message)) => {
                        tracing::warn!(pad, %message, "the transform is not usable; the pad keeps its place");
                        (None, false)
                    }
                }
            }
        };

        let shift = match (&geometry, sizes.output) {
            (Some(pixels), Some((width, _))) if matches!(style, Style::Push | Style::Slide) => {
                Some(Shift {
                    base: pixels.xpos,
                    output_width: f64::from(width),
                    reverse,
                })
            }
            _ => None,
        };

        out.push(PadPlan {
            pad: pad.clone(),
            layer,
            zorder,
            geometry,
            alpha,
            blend,
            pending_geometry,
            shift,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn group(values: Json) -> Group {
        Group {
            values: values.as_object().cloned().unwrap_or_default(),
            ..Group::default()
        }
    }

    fn tween(started_at: f64, duration: f64) -> TweenSpec {
        TweenSpec {
            started_at,
            duration,
            easing: "linear".into(),
            from: Default::default(),
        }
    }

    fn pads(a: Json, b: Json) -> BTreeMap<String, BTreeMap<String, Group>> {
        let mut a_groups: BTreeMap<String, Group> = BTreeMap::new();
        a_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "a" })));
        for (name, values) in a.as_object().unwrap() {
            a_groups.insert(name.clone(), group(values.clone()));
        }
        let mut b_groups: BTreeMap<String, Group> = BTreeMap::new();
        b_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "b" })));
        for (name, values) in b.as_object().unwrap() {
            b_groups.insert(name.clone(), group(values.clone()));
        }
        BTreeMap::from([
            ("sink_8".to_string(), a_groups),
            ("sink_10".to_string(), b_groups),
        ])
    }

    fn sizes() -> Sizes {
        Sizes {
            output: Some((1000, 500)),
            sources: BTreeMap::from([("sink_8".to_string(), (200, 100))]),
        }
    }

    #[test]
    fn a_full_frame_transform_is_the_output_frame_and_the_sides_do_not_share_a_zorder() {
        let pads = pads(
            json!({ "transform": { "x": 0, "y": 0, "width": 1, "height": 1 } }),
            json!({}),
        );
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
        let pixels = a.geometry.unwrap();
        assert_eq!(
            (pixels.xpos, pixels.ypos, pixels.width, pixels.height),
            (0, 0, 1000, 500)
        );
        assert_eq!(
            (a.zorder, b.zorder),
            (8, 10),
            "b draws above a, within the layer"
        );
    }

    #[test]
    fn a_box_and_its_crop_become_pixels_in_the_output_and_the_source() {
        let pads = pads(
            json!({ "transform": { "x": 0.5, "y": 0.5, "width": 0.5, "height": 0.5, "crop-left": 0.25 } }),
            json!({}),
        );
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        let pixels = a.geometry.unwrap();
        assert_eq!(pixels.crop_left, 50);
        // The kept source is 150 of 200 wide and keeps its scale (500 / 200 = 2.5 px per source px).
        assert_eq!(pixels.width, 375);
        assert_eq!(pixels.xpos, 625);
    }

    #[test]
    fn a_crop_waits_for_the_source_size() {
        let pads = pads(json!({ "transform": { "crop-left": 0.1 } }), json!({}));
        let plan = plan(
            &pads,
            &Sizes {
                output: Some((1000, 500)),
                ..Sizes::default()
            },
            &BTreeMap::new(),
            |_| 0,
        );
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        assert!(
            a.geometry.is_none() && a.pending_geometry,
            "no source caps yet"
        );
    }

    #[test]
    fn cut_mix_and_dip_give_each_side_its_share() {
        for (style, position, a_alpha, b_alpha) in [
            ("cut", 0.0, 1.0, 0.0),
            ("cut", 1.0, 0.0, 1.0),
            ("delayed-cut", 0.25, 1.0, 0.0),
            ("delayed-cut", 0.5, 0.0, 1.0),
            ("delayed-cut", 0.75, 0.0, 1.0),
            ("mix", 0.25, 1.0, 0.25),
            ("dip", 0.25, 0.5, 0.0),
            ("dip", 0.75, 0.0, 0.5),
            ("wipe", 0.0, 1.0, 1.0),
            ("wipe", 0.5, 1.0, 1.0),
        ] {
            let pads = pads(
                json!({ "transition": { "transition-style": style, "transition-position": position } }),
                json!({}),
            );
            let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
            let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
            let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
            assert_eq!(a.alpha.final_value(), a_alpha, "{style} at {position}: a");
            assert_eq!(b.alpha.final_value(), b_alpha, "{style} at {position}: b");
        }
    }

    #[test]
    fn opacity_visibility_and_the_transition_multiply() {
        let pads = pads(
            json!({
                "look": { "opacity": 0.5, "blend": "screen" },
                "visibility": { "visibility": 0.5 },
                "transition": { "transition-style": "mix", "transition-position": 0.5 }
            }),
            json!({ "look": { "opacity": 1 }, "visibility": { "visibility": 0.5 } }),
        );
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
        assert!((a.alpha.final_value() - 0.25).abs() < 1e-9, "0.5 × 0.5 × 1");
        assert!((b.alpha.final_value() - 0.25).abs() < 1e-9, "1 × 0.5 × 0.5");
        assert_eq!(a.blend, Blend::Screen);
    }

    #[test]
    fn a_transition_tween_samples_the_style_curve() {
        let mut a = group(json!({ "transition-style": "dip", "transition-position": 1 }));
        a.tween = Some(tween(1_000.0, 400.0));
        let mut groups: BTreeMap<String, Group> = BTreeMap::new();
        groups.insert("identity".into(), group(json!({ "layer": 2, "side": "a" })));
        groups.insert("transition".into(), a);
        let mut b_groups: BTreeMap<String, Group> = BTreeMap::new();
        b_groups.insert("identity".into(), group(json!({ "layer": 2, "side": "b" })));
        let pads = BTreeMap::from([
            ("sink_8".to_string(), groups),
            ("sink_10".to_string(), b_groups),
        ]);
        let start = |spec: &TweenSpec| (spec.started_at * 1e6) as i64;
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), start);
        let a = plan.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plan.iter().find(|p| p.pad == "sink_10").unwrap();
        let at = |ms: f64| (ms * 1e6) as i64;
        assert!(
            (a.alpha.value_at(at(1_000.0)) - 1.0).abs() < 1e-9,
            "a starts"
        );
        assert!(
            (a.alpha.value_at(at(1_100.0)) - 0.5).abs() < 1e-9,
            "a at p=0.25"
        );
        assert!(
            (a.alpha.value_at(at(1_200.0))).abs() < 1e-9,
            "a is gone at p=0.5"
        );
        assert!(
            (b.alpha.value_at(at(1_200.0))).abs() < 1e-9,
            "b has not come in yet"
        );
        assert!(
            (b.alpha.value_at(at(1_300.0)) - 0.5).abs() < 1e-9,
            "b at p=0.75"
        );
        assert!((b.alpha.value_at(at(1_400.0)) - 1.0).abs() < 1e-9, "b ends");
    }

    #[test]
    fn a_layer_without_an_identity_group_is_not_managed() {
        let pads = BTreeMap::from([(
            "sink_1".to_string(),
            BTreeMap::from([("look".to_string(), group(json!({ "opacity": 0.5 })))]),
        )]);
        assert!(plan(&pads, &sizes(), &BTreeMap::new(), |_| 0).is_empty());
    }

    #[test]
    fn push_and_slide_move_the_pads_sideways() {
        let push = pads(
            json!({ "transform": { "x": 0.0, "width": 1.0 }, "transition": { "transition-style": "push", "transition-position": 0.5 } }),
            json!({ "transform": { "x": 0.0, "width": 1.0 } }),
        );
        let plans = plan(&push, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
        let shift_a = a.shift.expect("push moves a");
        let shift_b = b.shift.expect("push moves b");
        assert_eq!(shift_a.xpos_at(a.alpha.style, a.alpha.side, 0.5), -500.0);
        assert_eq!(shift_b.xpos_at(b.alpha.style, b.alpha.side, 0.5), 500.0);
        assert_eq!(b.alpha.final_value(), 1.0, "both sides stay opaque");

        // slide leaves a still.
        let slide = pads(
            json!({ "transition": { "transition-style": "slide", "transition-position": 0.0 } }),
            json!({}),
        );
        let plans = plan(&slide, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
        assert_eq!(
            a.shift.unwrap().xpos_at(a.alpha.style, a.alpha.side, 0.0),
            0.0
        );
        assert_eq!(
            b.shift.unwrap().xpos_at(b.alpha.style, b.alpha.side, 0.0),
            1000.0,
            "b starts off frame"
        );

        // transition-reverse swaps the direction of a push and a slide.
        let reversed = pads(
            json!({ "transition": { "transition-style": "push", "transition-position": 0.5, "transition-reverse": true } }),
            json!({ "transform": { "x": 0.0, "width": 1.0 } }),
        );
        let plans = plan(&reversed, &sizes(), &BTreeMap::new(), |_| 0);
        let a = plans.iter().find(|p| p.pad == "sink_8").unwrap();
        let b = plans.iter().find(|p| p.pad == "sink_10").unwrap();
        assert_eq!(
            a.shift.unwrap().xpos_at(a.alpha.style, a.alpha.side, 0.5),
            500.0
        );
        assert_eq!(
            b.shift.unwrap().xpos_at(b.alpha.style, b.alpha.side, 0.5),
            -500.0
        );
    }

    #[test]
    fn an_unknown_blend_is_normal() {
        let pads = pads(json!({ "look": { "blend": "darken" } }), json!({}));
        let plan = plan(&pads, &sizes(), &BTreeMap::new(), |_| 0);
        assert!(plan.iter().all(|p| p.blend == Blend::Normal));
    }
}
