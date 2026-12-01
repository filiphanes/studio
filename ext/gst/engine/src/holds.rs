//! Prop groups (PLAYOUT §2.3 PropGroup; T12 holds them, T13 feeds and applies them).
//!
//! `Holds` keeps every known group of every primitive, by primitive key and target (`<el>.<group>` or
//! `<el>.<pad>.<group>`), with the KV revision it was written at, whether or not its unit or element exists.
//! The domain engine puts each `gst.producer|channel|consumer.<id>.prop.…` write here and applies it at once
//! to an element that runs (`apply_target`); a deleted key is only forgotten, so its properties keep their last
//! values. Every element that appears gets the groups held for it (`apply`): every element of a fresh build
//! (after its links, before the pipeline starts) and every element a hot-plugged Channel branch adds (after
//! its links, before it starts). A group whose pad does not exist yet waits, and `apply_waiting` applies it
//! once a change has made the pad (a request pad a branch requests on an element that stays).
//!
//! **Precedence** is per property: of the groups of one element (or pad) that set the same property, the
//! one with the higher revision wins, whatever order they are applied in. Values and tweens apply through
//! `tween::apply`.

use std::collections::BTreeMap;

use gst::prelude::*;
use gstreamer as gst;
use gstreamer_video as gst_video;
use serde_json::Value as Json;

use crate::mixer::props::{self, Group, Sizes};
use crate::tween::{self, Timeline, TweenSpec};

/// What a group sets: an element, or one of its pads, and the group's name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PropTarget {
    pub element: String,
    pub pad: Option<String>,
    pub group: String,
}

impl PropTarget {
    /// The target of a key below a graph: `prop.<el>.<group>` (an element) or `prop.<el>.<pad>.<group>` (a
    /// pad), told apart by the number of tokens. Any other key (`transport`, `status`) is not a group.
    pub fn parse(below_graph: &str) -> Option<Self> {
        let rest = below_graph.strip_prefix("prop.")?;
        let tokens: Vec<&str> = rest.split('.').collect();
        if tokens.iter().any(|token| token.is_empty()) {
            return None;
        }
        match tokens[..] {
            [element, group] => Some(Self {
                element: element.into(),
                pad: None,
                group: group.into(),
            }),
            [element, pad, group] => Some(Self {
                element: element.into(),
                pad: Some(pad.into()),
                group: group.into(),
            }),
            _ => None,
        }
    }

    /// Whether two targets set the same object (the same element, or the same pad of it).
    fn same_object(&self, other: &Self) -> bool {
        self.element == other.element && self.pad == other.pad
    }
}

/// A group as held: its revision, its value, whether it waits for its pad, and the group it replaced (the
/// start of a tween in the mixer mapping).
struct Held {
    revision: u64,
    group: Json,
    previous: Option<Json>,
    waiting: bool,
}

/// The groups of every graph, with the revision each was written at, and the transition progress each
/// layer's mixer showed when its group was last applied (PLAYOUT §2.4).
#[derive(Default)]
pub struct Holds {
    graphs: BTreeMap<String, BTreeMap<PropTarget, Held>>,
    mixer_positions: BTreeMap<String, BTreeMap<u32, f64>>,
}

impl Holds {
    /// Holds a group (a new one, or a newer value of one). The group it replaces is kept for the mixer's
    /// tween starts (an opacity or visibility fade begins at the value the pad had).
    pub fn put(&mut self, graph: &str, target: PropTarget, revision: u64, group: Json) {
        let previous = self
            .graphs
            .get(graph)
            .and_then(|groups| groups.get(&target))
            .map(|held| held.group.clone());
        self.graphs.entry(graph.to_string()).or_default().insert(
            target,
            Held {
                revision,
                group,
                previous,
                waiting: false,
            },
        );
    }

    /// Forgets a group whose key was deleted (the properties keep their last values).
    pub fn remove(&mut self, graph: &str, target: &PropTarget) {
        if let Some(groups) = self.graphs.get_mut(graph) {
            groups.remove(target);
            if groups.is_empty() {
                self.graphs.remove(graph);
            }
        }
    }

    /// The groups on `element` and its pads, oldest revision first.
    pub fn of_element(&self, graph: &str, element: &str) -> Vec<(&PropTarget, &Json)> {
        let mut groups: Vec<(&PropTarget, &Held)> = self
            .graphs
            .get(graph)
            .into_iter()
            .flatten()
            .filter(|(target, _)| target.element == element)
            .collect();
        groups.sort_by_key(|(_, held)| held.revision);
        groups
            .into_iter()
            .map(|(target, held)| (target, &held.group))
            .collect()
    }

    /// Applies the held groups of the element `name` of `graph` to `element`, which has just appeared. A pad
    /// it does not have yet keeps its group waiting; a value that cannot be set is logged and skipped.
    pub fn apply(
        &mut self,
        graph: &str,
        name: &str,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        let targets: Vec<PropTarget> = self
            .of_element(graph, name)
            .into_iter()
            .map(|(target, _)| target.clone())
            .collect();
        for target in targets {
            self.apply_target(graph, &target, element, timeline);
        }
    }

    /// Applies the groups that wait for a pad of an element in `elements`, once that pad exists.
    pub fn apply_waiting(
        &mut self,
        graph: &str,
        elements: &BTreeMap<String, gst::Element>,
        timeline: Option<&Timeline>,
    ) {
        let waiting: Vec<PropTarget> = self
            .graphs
            .get(graph)
            .into_iter()
            .flatten()
            .filter(|(_, held)| held.waiting)
            .map(|(target, _)| target.clone())
            .collect();
        for target in waiting {
            if let Some(element) = elements.get(&target.element) {
                self.apply_target(graph, &target, element, timeline);
            }
        }
    }

    /// Applies one held group to `element` (or its pad): each property the group wins (no other group of
    /// the same element or pad with a higher revision sets it). A missing pad makes the group wait.
    /// A `glvideomixer` pad is translated from playout's §2.4 names instead (see `apply_mixer`); a `wipe`
    /// group on a `glshader` is its uniforms and start latch (see `apply_wipe`).
    pub fn apply_target(
        &mut self,
        graph: &str,
        target: &PropTarget,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        if target.pad.is_some() && is_mixer(element) {
            self.apply_mixer(graph, &target.element, element, timeline);
            return;
        }
        if target.pad.is_none() && target.group == "wipe" && is_shader(element) {
            self.apply_wipe(graph, target, element, timeline);
            return;
        }
        if target.pad.is_none() && target.group == "fx" && is_shader(element) {
            self.apply_fx(graph, target, element, timeline);
            return;
        }
        let Some(groups) = self.graphs.get_mut(graph) else {
            return;
        };
        let object: gst::Object = match &target.pad {
            None => element.clone().upcast(),
            Some(pad) => match element.static_pad(pad) {
                Some(pad) => pad.upcast(),
                None => {
                    if let Some(held) = groups.get_mut(target) {
                        held.waiting = true;
                    }
                    return;
                }
            },
        };
        let Some(held) = groups.get(target) else {
            return;
        };
        let Some(values) = held.group.get("values").and_then(Json::as_object) else {
            tracing::warn!(graph, element = %target.element, pad = ?target.pad, group = %target.group, "a prop group without \"values\"");
            return;
        };
        let tween = TweenSpec::of_group(&held.group);
        for (prop, value) in values {
            let overridden = groups.iter().any(|(other, other_held)| {
                other != target
                    && other.same_object(target)
                    && other_held.revision > held.revision
                    && other_held
                        .group
                        .get("values")
                        .and_then(Json::as_object)
                        .is_some_and(|values| values.contains_key(prop))
            });
            if overridden {
                continue;
            }
            if let Err(err) = tween::apply(&object, prop, value, tween.as_ref(), timeline) {
                tracing::warn!(graph, element = %target.element, pad = ?target.pad, group = %target.group, %err, "a prop group value cannot be set");
            }
        }
        if let Some(held) = groups.get_mut(target) {
            held.waiting = false;
        }
    }

    /// Applies every mixer pad of `graph` (the channel mixer's groups need the whole layer, not one pad:
    /// alpha is opacity × visibility × the transition's share, and the transition lives on the other pad).
    /// Called when the caps are negotiated, because a box and a crop need the output and source sizes.
    pub fn apply_mixers(
        &mut self,
        graph: &str,
        elements: &BTreeMap<String, gst::Element>,
        timeline: Option<&Timeline>,
    ) {
        let mixers: Vec<(String, gst::Element)> = elements
            .iter()
            .filter(|(_, element)| is_mixer(element))
            .map(|(name, element)| (name.clone(), element.clone()))
            .collect();
        for (name, element) in mixers {
            self.apply_mixer(graph, &name, &element, timeline);
        }
    }

    /// Applies a `wipe` group to the `glshader` in front of an incoming layer side (STROM.md ST06): the
    /// shader's uniforms, and for an animated wipe the one-shot first-buffer start latch. The elapsed time
    /// since the transition's hub start is taken from the engine's timeline, so a graph rebuilt mid-take
    /// resumes where it should; on a live branch the PTS and the timeline differ, which is why the shader
    /// start comes from the buffer and not from a fixed conversion.
    fn apply_wipe(
        &mut self,
        graph: &str,
        target: &PropTarget,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        let Some(values) = self
            .graphs
            .get(graph)
            .and_then(|groups| groups.get(target))
            .and_then(|held| held.group.get("values"))
            .and_then(Json::as_object)
        else {
            tracing::warn!(graph, element = %target.element, group = %target.group, "a wipe group without \"values\"");
            return;
        };
        let duration_ms = values
            .get("u_duration")
            .and_then(Json::as_f64)
            .unwrap_or(0.0)
            .max(0.0);
        let start_ms = values.get("u_start").and_then(Json::as_f64);
        let elapsed = match (timeline, start_ms) {
            (Some(timeline), Some(start)) if duration_ms > 0.0 => {
                let elapsed = (timeline.now_ns() - timeline.running_ns(start)) as f64 / 1e9;
                elapsed.clamp(0.0, duration_ms / 1000.0) as f32
            }
            _ => 0.0,
        };
        crate::mixer::wipe::apply(element, values, elapsed);
    }

    /// Applies an `fx` group to the post-mix master FX shader (STROM.md ST07): the effect, its progress and,
    /// for an animated take, the same first-buffer start latch as the wipe pass. The elapsed time since the
    /// take's hub start is taken from the engine's timeline, so a graph rebuilt mid-take resumes at its
    /// position.
    fn apply_fx(
        &mut self,
        graph: &str,
        target: &PropTarget,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        let Some(values) = self
            .graphs
            .get(graph)
            .and_then(|groups| groups.get(target))
            .and_then(|held| held.group.get("values"))
            .and_then(Json::as_object)
        else {
            tracing::warn!(graph, element = %target.element, group = %target.group, "an fx group without \"values\"");
            return;
        };
        let settings = crate::mixer::master_fx::Settings::of(values);
        let elapsed = match (timeline, settings.start_ms) {
            (Some(timeline), Some(start)) if settings.animated() => {
                let elapsed = (timeline.now_ns() - timeline.running_ns(start)) as f64 / 1e9;
                elapsed.clamp(0.0, settings.duration_ms / 1000.0) as f32
            }
            _ => 0.0,
        };
        crate::mixer::master_fx::apply(element, values, elapsed);
    }

    /// Translates and applies one mixer's pad groups (§2.4, `mixer::props`): `zorder`, the box and crop in
    /// pixels, the product of opacity, visibility and the transition's share as `alpha`, and the blend
    /// pair. The alpha is a sampled curve while a transition, fade or opacity tween runs.
    fn apply_mixer(
        &mut self,
        graph: &str,
        name: &str,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        let Some(groups) = self.graphs.get(graph) else {
            return;
        };
        let mut pads: BTreeMap<String, BTreeMap<String, Group>> = BTreeMap::new();
        for (target, held) in groups {
            if target.element != name {
                continue;
            }
            let Some(pad) = &target.pad else {
                continue;
            };
            let Some(values) = held.group.get("values").and_then(Json::as_object) else {
                continue;
            };
            let previous = held
                .previous
                .as_ref()
                .and_then(|old| old.get("values"))
                .and_then(Json::as_object)
                .cloned()
                .unwrap_or_default();
            pads.entry(pad.clone()).or_default().insert(
                target.group.clone(),
                Group {
                    values: values.clone(),
                    previous,
                    tween: TweenSpec::of_group(&held.group),
                },
            );
        }
        if pads.is_empty() {
            return;
        }
        let sizes = Sizes {
            output: element.static_pad("src").and_then(|pad| video_size(&pad)),
            sources: pads
                .keys()
                .filter_map(|pad| {
                    let size = element.static_pad(pad).and_then(|sink| video_size(&sink))?;
                    Some((pad.clone(), size))
                })
                .collect(),
        };
        let positions = self.mixer_positions.get(graph).cloned().unwrap_or_default();
        let start_of = |spec: &TweenSpec| match timeline {
            Some(timeline) => timeline.running_ns(spec.started_at),
            None => 0,
        };
        let plans = props::plan(&pads, &sizes, &positions, start_of);
        let mut positions: BTreeMap<u32, f64> = BTreeMap::new();
        let now = timeline.map(|timeline| timeline.now_ns());
        for plan in &plans {
            let Some(pad) = element.static_pad(&plan.pad) else {
                continue;
            };
            let object: gst::Object = pad.clone().upcast();
            // The pad's zorder sorts the layer; the two sides never share one so `b` draws over `a`.
            set_value(&object, "zorder", &Json::from(plan.zorder));
            if let Some(pixels) = &plan.geometry {
                let transform_tween = pads
                    .get(&plan.pad)
                    .and_then(|groups| groups.get("transform"))
                    .and_then(|group| group.tween.clone());
                for (prop, value) in [
                    ("xpos", i64::from(pixels.xpos)),
                    ("ypos", i64::from(pixels.ypos)),
                    ("width", i64::from(pixels.width)),
                    ("height", i64::from(pixels.height)),
                    ("crop-left", i64::from(pixels.crop_left)),
                    ("crop-top", i64::from(pixels.crop_top)),
                    ("crop-right", i64::from(pixels.crop_right)),
                    ("crop-bottom", i64::from(pixels.crop_bottom)),
                ] {
                    // `push` and `slide` drive `xpos` from the transition's progress below.
                    if prop == "xpos" && plan.shift.is_some() {
                        continue;
                    }
                    let value = Json::from(value);
                    if let Err(err) =
                        tween::apply(&object, prop, &value, transform_tween.as_ref(), timeline)
                    {
                        tracing::warn!(graph, pad = %plan.pad, prop, %err, "a mixer property cannot be set");
                    }
                }
            }
            // `push` and `slide`: the pad moves with the transition, on the same progress curve as the alpha.
            if let Some(shift) = &plan.shift {
                let progress = &plan.alpha;
                let value_at = |rt: i64| {
                    let p = progress
                        .progress
                        .as_ref()
                        .map_or(progress.progress_value, |ramp| {
                            ramp.value_at(rt, progress.progress_start)
                        });
                    shift.xpos_at(progress.style, progress.side, p)
                };
                let applied = match (progress.progress.as_ref(), timeline, now) {
                    (Some(ramp), Some(_), Some(now)) => tween::bind_curve(
                        &object,
                        "xpos",
                        progress.progress_start,
                        ramp.end_ns(progress.progress_start),
                        now,
                        value_at,
                    ),
                    _ => tween::apply(&object, "xpos", &Json::from(value_at(0)), None, None),
                };
                if let Err(err) = applied {
                    tracing::warn!(graph, pad = %plan.pad, %err, "the mixer position cannot be set");
                }
            }
            // The alpha: a curve while any of its three factors animates, its final value otherwise.
            let applied = match (plan.alpha.window(), timeline, now) {
                (Some((start, end)), Some(_), Some(now)) => {
                    let alpha = &plan.alpha;
                    tween::bind_curve(&object, "alpha", start, end, now, |rt| alpha.value_at(rt))
                }
                _ => tween::apply(
                    &object,
                    "alpha",
                    &Json::from(plan.alpha.final_value()),
                    None,
                    None,
                ),
            };
            if let Err(err) = applied {
                tracing::warn!(graph, pad = %plan.pad, %err, "the mixer alpha cannot be set");
            }
            let (src, dst) = plan.blend.native();
            set_value(&object, "blend-function-src-rgb", &Json::from(src));
            set_value(&object, "blend-function-dst-rgb", &Json::from(dst));
            // What this layer's transition showed when the group was applied. For a running tween that is the
            // position it started from, so a later group change re-binds the same absolute curve.
            let position = plan
                .alpha
                .progress
                .as_ref()
                .map_or(plan.alpha.progress_value, |ramp| ramp.from);
            positions.insert(plan.layer, position);
        }
        self.mixer_positions
            .entry(graph.to_string())
            .or_default()
            .extend(positions);
    }
}

/// Whether `element` is the channel mixer (`glvideomixer`, A11).
fn is_mixer(element: &gst::Element) -> bool {
    element
        .factory()
        .is_some_and(|factory| factory.name() == "glvideomixer")
}

/// Whether `element` is a `glshader` (the wipe pass of ST06 or the master FX pass of ST07): a `wipe` or
/// `fx` group on it is uniforms, not a GObject property per value.
fn is_shader(element: &gst::Element) -> bool {
    element
        .factory()
        .is_some_and(|factory| factory.name() == "glshader")
}

/// A pad's negotiated frame size, from its current caps.
fn video_size(pad: &gst::Pad) -> Option<(i32, i32)> {
    let caps = pad.current_caps()?;
    let info = gst_video::VideoInfo::from_caps(&caps).ok()?;
    Some((info.width() as i32, info.height() as i32))
}

/// Sets one property, logging nothing on success (a mixer property that does not exist is reported by the
/// caller's `tween::apply`; the fixed ones here are enums and integers that always exist).
fn set_value(object: &gst::Object, prop: &str, value: &Json) {
    if let Err(err) = tween::apply(object, prop, value, None, None) {
        tracing::warn!(object = %object.name(), prop, %err, "a mixer property cannot be set");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gst::glib;
    use serde_json::json;

    fn target(element: &str, pad: Option<&str>, group: &str) -> PropTarget {
        PropTarget {
            element: element.into(),
            pad: pad.map(str::to_string),
            group: group.into(),
        }
    }

    #[test]
    fn keys_below_a_graph_tell_element_from_pad_by_their_tokens() {
        assert_eq!(
            PropTarget::parse("prop.vb.look"),
            Some(target("vb", None, "look"))
        );
        assert_eq!(
            PropTarget::parse("prop.mix.sink_0.xform"),
            Some(target("mix", Some("sink_0"), "xform"))
        );
        for other in [
            "transport",
            "status",
            "prop",
            "prop.vb",
            "prop.a.b.c.d",
            "prop..x",
            "props.vb.look",
        ] {
            assert_eq!(PropTarget::parse(other), None, "{other}");
        }
    }

    #[test]
    fn groups_apply_by_revision_per_property_and_wait_for_missing_pads() {
        gst::init().unwrap();
        let mut holds = Holds::default();
        holds.put(
            "g",
            target("src", None, "late"),
            9,
            json!({ "values": { "pattern": "snow" } }),
        );
        holds.put(
            "g",
            target("src", None, "early"),
            3,
            json!({ "values": { "pattern": "ball", "is-live": true } }),
        );
        holds.put(
            "g",
            target("mix", Some("sink_0"), "a"),
            4,
            json!({ "values": { "alpha": 0.25 } }),
        );
        holds.put(
            "other",
            target("src", None, "x"),
            5,
            json!({ "values": { "pattern": "red" } }),
        );
        assert_eq!(holds.of_element("g", "src").len(), 2);

        let src = gst::ElementFactory::make("videotestsrc").build().unwrap();
        holds.apply("g", "src", &src, None);
        let pattern = || {
            src.property_value("pattern")
                .transform_with_type(glib::Type::I32)
                .unwrap()
                .get::<i32>()
                .unwrap()
        };
        assert_eq!(
            pattern(),
            1,
            "snow (revision 9) wins over ball (revision 3)"
        );
        assert!(src.property::<bool>("is-live"));
        // The order of application does not matter: the older group never overrides the newer one.
        holds.apply_target("g", &target("src", None, "early"), &src, None);
        assert_eq!(pattern(), 1, "ball (revision 3) does not override snow");

        let mix = gst::ElementFactory::make("compositor").build().unwrap();
        holds.apply("g", "mix", &mix, None);
        let pad = mix.request_pad_simple("sink_%u").unwrap();
        assert_eq!(pad.name(), "sink_0");
        assert_eq!(
            pad.property::<f64>("alpha"),
            1.0,
            "held while the pad was missing"
        );
        let elements = BTreeMap::from([("mix".to_string(), mix.clone())]);
        holds.apply_waiting("g", &elements, None);
        assert_eq!(pad.property::<f64>("alpha"), 0.25);

        holds.remove("g", &target("mix", Some("sink_0"), "a"));
        assert!(holds.of_element("g", "mix").is_empty());
    }

    #[test]
    fn an_fx_group_sets_the_master_fx_fragment_and_uniforms() {
        gst::init().unwrap();
        let Some(shader) = gst::ElementFactory::make("glshader").build().ok() else {
            eprintln!("skipping the master FX group test: no glshader");
            return;
        };
        let mut holds = Holds::default();
        holds.put(
            "g",
            target("vfx", None, "fx"),
            1,
            json!({ "values": { "master-fx": "flash", "master-fx-progress": 0.5 } }),
        );
        holds.apply("g", "vfx", &shader, None);
        let fragment = shader
            .property::<Option<String>>("fragment")
            .expect("the fragment");
        assert!(
            fragment.contains("u_fx"),
            "the engine supplied its fragment"
        );
        let uniforms = shader.property::<gst::Structure>("uniforms");
        assert_eq!(uniforms.get::<i32>("u_fx").unwrap(), 2);
        assert_eq!(uniforms.get::<f32>("u_progress").unwrap(), 0.5);
    }
}
