//! Prop groups: the holds, and the feeding and applying of them.
//!
//! `Holds` keeps every known group of every primitive, by primitive key and target (`<el>.<group>` or
//! `<el>.<pad>.<group>`), with the KV revision it was written at, whether or not its unit or element exists.
//! The domain engine expands a channel runtime record into these groups and applies them at once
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
use serde_json::{Map, Value as Json};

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
/// layer's mixer showed when its group was last applied.
#[derive(Default)]
pub struct Holds {
    graphs: BTreeMap<String, BTreeMap<PropTarget, Held>>,
    mixer_positions: BTreeMap<String, BTreeMap<u32, f64>>,
}

impl Holds {
    /// Holds a group (a new one, or a newer value of one) and returns whether it is news. The group it replaces
    /// is kept for the mixer's tween starts (an opacity or visibility fade begins at the value the pad had). The
    /// same group again is not news and changes nothing: a runtime record is rewritten whole when any part of it
    /// changes, and an unchanged group in it must keep its revision and the start of its running tween.
    pub fn put(&mut self, graph: &str, target: PropTarget, revision: u64, group: Json) -> bool {
        let held = self
            .graphs
            .get(graph)
            .and_then(|groups| groups.get(&target));
        if held.is_some_and(|held| held.group == group) {
            return false;
        }
        let previous = held.map(|held| held.group.clone());
        self.graphs.entry(graph.to_string()).or_default().insert(
            target,
            Held {
                revision,
                group,
                previous,
                waiting: false,
            },
        );
        true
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
        // The mixer's pads are planned together (one pass over every pad group), not once per group.
        let mixer = is_mixer(element);
        for target in targets
            .iter()
            .filter(|target| !mixer || target.pad.is_none())
        {
            self.apply_target(graph, target, element, timeline);
        }
        if mixer && targets.iter().any(|target| target.pad.is_some()) {
            self.apply_mixer(graph, name, element, timeline, None);
        }
    }

    /// Applies one held group to `element` (or its pad): each property the group wins (no other group of
    /// the same element or pad with a higher revision sets it). A missing pad makes the group wait.
    /// A `glvideomixer` pad is translated from playout's names instead (see `apply_mixer`); a `wipe`
    /// group on a `glshader` is its uniforms and start latch (see `apply_wipe`).
    pub fn apply_target(
        &mut self,
        graph: &str,
        target: &PropTarget,
        element: &gst::Element,
        timeline: Option<&Timeline>,
    ) {
        if target.pad.is_some() && is_mixer(element) {
            self.apply_mixer(graph, &target.element, element, timeline, None);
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
        self.apply_mixers_for(graph, elements, timeline, None);
    }

    /// `apply_mixers` for the pads of `layers` only (both sides of each: the transition group of one side
    /// drives the other's alpha), or every pad with `None`.
    pub fn apply_mixers_for(
        &mut self,
        graph: &str,
        elements: &BTreeMap<String, gst::Element>,
        timeline: Option<&Timeline>,
        layers: Option<&std::collections::BTreeSet<u32>>,
    ) {
        let mixers: Vec<(String, gst::Element)> = elements
            .iter()
            .filter(|(_, element)| is_mixer(element))
            .map(|(name, element)| (name.clone(), element.clone()))
            .collect();
        for (name, element) in mixers {
            self.apply_mixer(graph, &name, &element, timeline, layers);
        }
    }

    /// The `values` object of the group held for `target` in `graph`.
    fn group_values<'a>(&'a self, graph: &str, target: &PropTarget) -> Option<&'a Map<String, Json>> {
        self.graphs
            .get(graph)
            .and_then(|groups| groups.get(target))
            .and_then(|held| held.group.get("values"))
            .and_then(Json::as_object)
    }

    /// Applies a `wipe` group to the `glshader` in front of an incoming layer side: the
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
        let Some(values) = self.group_values(graph, target) else {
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

    /// Applies an `fx` group to the post-mix master FX shader: the effect, its progress and,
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
        let Some(values) = self.group_values(graph, target) else {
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

    /// Translates and applies one mixer's pad groups (`mixer::props`): `zorder`, the box and crop in
    /// pixels, the product of opacity, visibility and the transition's share as `alpha`, and the blend
    /// pair. The alpha is a sampled curve while a transition, fade or opacity tween runs.
    fn apply_mixer(
        &mut self,
        graph: &str,
        name: &str,
        element: &gst::Element,
        timeline: Option<&Timeline>,
        layers: Option<&std::collections::BTreeSet<u32>>,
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
            if let Some(layers) = layers
                && !pad_layer(pad).is_some_and(|layer| layers.contains(&layer))
            {
                continue;
            }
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
                // A pad is re-planned for reasons that leave its placement alone (a T-bar on its layer, a take
                // that re-plugs another branch, a state change). The same placement again is skipped: a
                // transform tween applied again mid-flight would restart from the pad's current value.
                let signature = format!(
                    "{pixels:?} {transform_tween:?} {} {}",
                    plan.shift.is_some(),
                    timeline.is_some()
                );
                if !same_geometry(&pad, signature) {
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

/// The layer of a mixer pad: `sink_<k>` is layer `k / 2` (side `a` is `2·n`, side `b` is `2·n + 1`).
pub(crate) fn pad_layer(pad: &str) -> Option<u32> {
    pad.strip_prefix("sink_")?
        .parse::<u32>()
        .ok()
        .map(|k| k / 2)
}

/// Whether `pad` already has the placement `signature`, recording it when not. GObject qdata ties it to the
/// pad, so a re-plugged branch (a new pad object with the same name) is placed again.
fn same_geometry(pad: &gst::Pad, signature: String) -> bool {
    const KEY: &str = "studio-gst-mixer-geometry";
    // SAFETY: KEY is private to this function and only ever stores a `String`.
    unsafe {
        if pad
            .data::<String>(KEY)
            .is_some_and(|held| held.as_ref() == &signature)
        {
            return true;
        }
        pad.set_data::<String>(KEY, signature);
    }
    false
}

/// Whether `element` is the channel mixer (`glvideomixer`).
fn is_mixer(element: &gst::Element) -> bool {
    element
        .factory()
        .is_some_and(|factory| factory.name() == "glvideomixer")
}

/// Whether `element` is a `glshader` (the wipe pass or the master FX pass): a `wipe` or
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
#[path = "tests/holds.rs"]
mod tests;
