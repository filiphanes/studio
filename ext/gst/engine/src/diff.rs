//! The element-level diff (PLAYOUT §3 T12): a changed GraphSpec is applied to the running pipeline in place,
//! so an element whose name the change does not touch stays the same GStreamer object and keeps running.
//!
//! What changes, by the old spec against the new one:
//!
//! - **an added element** is made (with its props and taps), added, linked, given its held prop groups and
//!   started with `sync_state_with_parent`, downstream first;
//! - **a removed element** has the links to the elements that stay undone with their source pad blocked
//!   (below), then it goes to NULL, upstream first, and out of the bin, on the caller's thread;
//! - **a changed factory** (or tap) is a removal and an addition under the same name;
//! - **a changed prop** is set in place; a prop the new spec no longer sets goes back to its default. A prop
//!   that cannot change in the element's current state (construct-only, or flagged mutable only in READY or
//!   PAUSED) replaces the element instead, as does any prop change on a tapped appsink (its tap owns some of
//!   its props);
//! - **a changed link** is unlinked and linked again with its source pad blocked meanwhile;
//! - **a changed `state`** is applied by the reconciler after the diff.
//!
//! **Blocking** is the S3 method (`examples/s3_add_remove.rs`, README "S3") with an IDLE probe: the probe
//! (`IDLE | BLOCK_DOWNSTREAM`) fires as soon as no data is passing the pad, at once on a pad that is not
//! streaming, and the old link is undone in it. A pad of an element that stays is then held (its data waits)
//! until its new links are made and the new elements downstream have started; a pad of an element that goes,
//! or a request pad that is released, drops its data instead until the element is gone. A pad that does not
//! go idle within a second fails the diff, and the reconciler rebuilds the graph instead.
//!
//! Everything that can fail without touching the pipeline (names, endpoints, factories, prop values) is
//! checked first. A diff that fails later leaves a pipeline the reconciler throws away.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, anyhow, bail, ensure};
use gst::glib;
use gst::prelude::*;
use gstreamer as gst;
use serde_json::Value as Json;

use crate::graph::{self, Endpoint, GraphSpec, LinkKey, Live, Source};
use crate::kv::Streams;
use crate::props;
use crate::streams;

/// How long a pad may take to go idle before the diff gives up on it.
const IDLE_TIMEOUT: Duration = Duration::from_secs(1);

/// What a change does to a running graph.
#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    /// Old elements that go: removed, or replaced under the same name.
    pub remove: BTreeSet<String>,
    /// New elements to make: added, or the replacements.
    pub add: BTreeSet<String>,
    /// The changed props of elements that stay: a new value, or `None` to go back to the default.
    pub props: BTreeMap<String, Vec<(String, Option<Json>)>>,
    /// Old links to undo.
    pub unlink: Vec<LinkKey>,
    /// New links to make.
    pub link: Vec<LinkKey>,
}

impl Plan {
    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.remove.is_empty()
            && self.add.is_empty()
            && self.props.is_empty()
            && self.unlink.is_empty()
            && self.link.is_empty()
    }
}

/// The props of an element that changed: a new or changed value, or `None` for a prop the new spec no
/// longer sets.
pub fn changed_props(
    old: &graph::ElementSpec,
    new: &graph::ElementSpec,
) -> Vec<(String, Option<Json>)> {
    let mut changed: Vec<(String, Option<Json>)> = new
        .props
        .iter()
        .filter(|(prop, value)| old.props.get(*prop) != Some(*value))
        .map(|(prop, value)| (prop.clone(), Some(value.clone())))
        .collect();
    changed.extend(
        old.props
            .keys()
            .filter(|prop| !new.props.contains_key(*prop))
            .map(|prop| (prop.clone(), None)),
    );
    changed
}

/// The plan from `old` to `new`. `replace` names elements that stay by name and factory but must be made
/// again (a prop that cannot change while they run).
pub fn plan(old: &GraphSpec, new: &GraphSpec, replace: &BTreeSet<String>) -> Plan {
    let mut plan = Plan::default();
    for (name, was) in &old.elements {
        let Some(now) = new.elements.get(name) else {
            plan.remove.insert(name.clone());
            continue;
        };
        let changed = changed_props(was, now);
        let remake = was.factory != now.factory
            || was.tap != now.tap
            || was.wipe != now.wipe
            || was.master_fx != now.master_fx
            || was.display != now.display
            || replace.contains(name)
            || (now.tap.is_some() && !changed.is_empty());
        if remake {
            plan.remove.insert(name.clone());
            plan.add.insert(name.clone());
        } else if !changed.is_empty() {
            plan.props.insert(name.clone(), changed);
        }
    }
    for name in new.elements.keys() {
        if !old.elements.contains_key(name) {
            plan.add.insert(name.clone());
        }
    }
    let old_links = graph::link_keys(&old.links);
    let new_links = graph::link_keys(&new.links);
    let old_set: BTreeSet<&LinkKey> = old_links.iter().collect();
    let new_set: BTreeSet<&LinkKey> = new_links.iter().collect();
    let remade = |key: &LinkKey| {
        plan.remove.contains(key.source_element()) || plan.remove.contains(key.sink_element())
    };
    plan.unlink = old_links
        .iter()
        .filter(|key| remade(key) || !new_set.contains(key))
        .cloned()
        .collect();
    plan.link = new_links
        .iter()
        .filter(|key| remade(key) || !old_set.contains(key))
        .cloned()
        .collect();
    plan
}

/// Whether `prop` of a running element cannot be set where it is now, so the element must be made again: a
/// prop that is not writable or only settable at construction, or one that its element flags as mutable only
/// up to READY or PAUSED while the element is past that. A prop the element does not have is not a reason:
/// setting it reports the error.
pub fn needs_replace(element: &gst::Element, prop: &str) -> bool {
    let Some(spec) = element.find_property(prop) else {
        return false;
    };
    let flags = spec.flags();
    let state = element.current_state().max(element.pending_state());
    let mutable_later = |flag: glib::ParamFlags| flags.intersects(flag);
    !flags.contains(glib::ParamFlags::WRITABLE)
        || flags.contains(glib::ParamFlags::CONSTRUCT_ONLY)
        || (flags.contains(gst::PARAM_FLAG_MUTABLE_READY)
            && !mutable_later(gst::PARAM_FLAG_MUTABLE_PAUSED | gst::PARAM_FLAG_MUTABLE_PLAYING)
            && state > gst::State::Ready)
        || (flags.contains(gst::PARAM_FLAG_MUTABLE_PAUSED)
            && !mutable_later(gst::PARAM_FLAG_MUTABLE_PLAYING)
            && state > gst::State::Paused)
}

/// Applies the change from `old` to `new` to the running `bin`, whose built graph is `live`. Each element
/// made by the change is handed to `appeared` once it is linked and before it starts (the point where held
/// prop groups apply). The meters of `new` are checked and set up again. The state is left to the caller.
pub fn apply(
    bin: &gst::Bin,
    live: &mut Live,
    old: &GraphSpec,
    new: &GraphSpec,
    streams: &Streams,
    appeared: &mut dyn FnMut(&str, &gst::Element),
) -> anyhow::Result<()> {
    // Checks that touch nothing: names, endpoints, and the props that make an element stay or go.
    for name in new.elements.keys() {
        ensure!(
            graph::valid_element_name(name),
            "element name \"{name}\" is not [a-z][a-z0-9_]*"
        );
    }
    for [from, to] in &new.links {
        Endpoint::parse(from)?;
        Endpoint::parse(to)?;
    }
    let mut replace = BTreeSet::new();
    for (name, now) in &new.elements {
        if let (Some(was), Some(element)) = (old.elements.get(name), live.elements.get(name))
            && was.factory == now.factory
            && changed_props(was, now)
                .iter()
                .any(|(prop, _)| needs_replace(element, prop))
        {
            replace.insert(name.clone());
        }
    }
    let plan = plan(old, new, &replace);

    // The new elements, made with their props, and the prop values for the elements that stay: a missing
    // factory or a bad value fails here, before the pipeline is touched.
    let mut made = BTreeMap::new();
    for name in &plan.add {
        made.insert(
            name.clone(),
            graph::make_element(name, &new.elements[name])?,
        );
    }
    let mut defaults = Vec::new();
    for (name, changes) in &plan.props {
        let element = &live.elements[name];
        for (prop, value) in changes {
            let spec = element
                .find_property(prop)
                .ok_or_else(|| anyhow!("{name}: no property \"{prop}\""))?;
            match value {
                Some(json) => {
                    props::to_value(&spec, json).map_err(|err| anyhow!("{name}.{prop}: {err}"))?;
                }
                None => {
                    defaults.push((element.clone(), prop.clone(), spec.default_value().clone()))
                }
            }
        }
    }

    // 1. Undo the links that go, each with its source pad blocked. The pads of elements that stay are held
    //    until step 5.
    let mut held: Vec<Blocked> = Vec::new();
    for key in &plan.unlink {
        let Some(mut link) = live.links.remove(key) else {
            continue;
        };
        if let Some((element, handler)) = link.pad_added.take() {
            element.disconnect(handler);
        }
        let src_stays = !plan.remove.contains(key.source_element());
        let sink_stays = !plan.remove.contains(key.sink_element());
        let src = link
            .src
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(src) = src
            && (src_stays || sink_stays)
        {
            let release = src_stays && is_request(&src);
            if src_stays && !release {
                held.push(block(&src, Some(&link.sink), Mode::Hold)?);
            } else {
                // The probe stays: it drops whatever the pad gets until the element is gone or the pad released.
                block(&src, Some(&link.sink), Mode::Drop)?;
                if release {
                    release_request_pad(&src);
                }
            }
        }
        if sink_stays && is_request(&link.sink) {
            release_request_pad(&link.sink);
        }
    }

    // 2. The elements that go: to NULL upstream first (a tap chain before its appsink), then out of the bin.
    let mut going = Vec::new();
    for name in upstream_first(&plan.remove, &old.links) {
        // The window goes with its element: drop the guard before the appsink leaves the bin.
        live.displays.remove(&name);
        let element = live
            .elements
            .remove(&name)
            .expect("a removed element was built");
        if let Some(head) = live.heads.remove(&name) {
            going.extend(tap_chain(&head, &element));
        } else {
            going.push(element);
        }
    }
    for element in &going {
        element
            .set_state(gst::State::Null)
            .with_context(|| format!("{}: cannot go to NULL", element.name()))?;
    }
    for element in &going {
        bin.remove(element)
            .with_context(|| format!("{}: cannot leave the pipeline", element.name()))?;
    }

    // 3. The new elements, their taps, and the links that start at them (nothing flows on these yet).
    for (name, element) in made {
        bin.add(&element)
            .with_context(|| format!("{name}: cannot add the element"))?;
        if let Some(display) = &new.elements[&name].display {
            let guard = crate::display::attach(&name, &element, display)?;
            live.displays.insert(name.clone(), guard);
        }
        live.elements.insert(name, element);
    }
    for name in &plan.add {
        if let Some(tap) = &new.elements[name].tap {
            let head = streams::tap(bin, name, &live.elements[name], tap, streams)?;
            live.heads.insert(name.clone(), head);
        }
    }
    for key in plan
        .link
        .iter()
        .filter(|key| plan.add.contains(key.source_element()))
    {
        let made = graph::link(live, &key.from, &key.to)?;
        live.links.insert(key.clone(), made);
    }

    // 4. Props of the elements that stay, the held prop groups of the new ones, then the new ones start,
    //    downstream first (an appsink before its tap chain, the chain from its tail).
    for (name, changes) in &plan.props {
        for (prop, value) in changes {
            if let Some(json) = value {
                props::set_property(&live.elements[name], prop, json)?;
            }
        }
    }
    for (element, prop, value) in &defaults {
        element.set_property_from_value(prop, value);
    }
    for name in &plan.add {
        appeared(name, &live.elements[name]);
    }
    let mut starting = Vec::new();
    for name in upstream_first(&plan.add, &new.links) {
        let element = &live.elements[&name];
        match live.heads.get(&name) {
            Some(head) => starting.extend(tap_chain(head, element)),
            None => starting.push(element.clone()),
        }
    }
    for element in starting.iter().rev() {
        element
            .sync_state_with_parent()
            .with_context(|| format!("{}: cannot follow the pipeline's state", element.name()))?;
    }

    // 5. The links that start at elements that stay, each made with its source pad blocked; then every
    //    held pad lets its data through.
    for key in plan
        .link
        .iter()
        .filter(|key| !plan.add.contains(key.source_element()))
    {
        let linked = (|| {
            let sink = graph::sink(live, &key.to)?;
            Ok::<_, anyhow::Error>(match graph::source(live, &key.from)? {
                Source::Media(element, kind) => graph::connect_media(&element, kind, sink),
                Source::Pad(src) => {
                    if !held.iter().any(|blocked| blocked.pad == src) {
                        held.push(block(&src, None, Mode::Hold)?);
                    }
                    graph::connect(&src, sink)?
                }
            })
        })()
        .map_err(|err| err.context(format!("link {} → {}", key.from, key.to)))?;
        live.links.insert(key.clone(), linked);
    }
    for blocked in held {
        blocked.pad.remove_probe(blocked.probe);
    }

    // 6. Meters: every meter of the new spec lists level elements that exist (a removed level element can no
    //    longer be listed), and they post their levels.
    for (name, element) in &new.elements {
        if let Some(meter) = &element.meter {
            streams::configure_meter(bin, name, meter)?;
        }
    }
    Ok(())
}

/// What a blocked pad does with the data that reaches it after its link is undone.
#[derive(Clone, Copy)]
enum Mode {
    /// Waits (the pad stays blocked) until the probe is removed.
    Hold,
    /// Drops it: the element goes, or the pad is released.
    Drop,
}

struct Blocked {
    pad: gst::Pad,
    probe: gst::PadProbeId,
}

/// Blocks `pad` with an IDLE probe and, once no data is passing it, unlinks it from `peer` (if given).
/// Returns when that has happened, with the probe still in place.
fn block(pad: &gst::Pad, peer: Option<&gst::Pad>, mode: Mode) -> anyhow::Result<Blocked> {
    let (idle_tx, idle_rx) = std::sync::mpsc::sync_channel(1);
    let peer = peer.cloned();
    let fired = AtomicBool::new(false);
    let probe = pad
        .add_probe(
            gst::PadProbeType::IDLE | gst::PadProbeType::BLOCK_DOWNSTREAM,
            move |pad, info| {
                if !fired.swap(true, Ordering::SeqCst) {
                    if let Some(peer) = &peer
                        && pad.peer().as_ref() == Some(peer)
                    {
                        let _ = pad.unlink(peer);
                    }
                    let _ = idle_tx.try_send(());
                }
                match (mode, &info.data) {
                    (Mode::Drop, Some(_)) => gst::PadProbeReturn::Drop,
                    _ => gst::PadProbeReturn::Ok,
                }
            },
        )
        .ok_or_else(|| anyhow!("{}: cannot block the pad", pad_path(pad)))?;
    if idle_rx.recv_timeout(IDLE_TIMEOUT).is_err() {
        pad.remove_probe(probe);
        bail!(
            "{}: the pad did not go idle within {IDLE_TIMEOUT:?}",
            pad_path(pad)
        );
    }
    Ok(Blocked {
        pad: pad.clone(),
        probe,
    })
}

fn pad_path(pad: &gst::Pad) -> String {
    match pad.parent_element() {
        Some(element) => format!("{}.{}", element.name(), pad.name()),
        None => pad.name().to_string(),
    }
}

fn is_request(pad: &gst::Pad) -> bool {
    pad.pad_template()
        .is_some_and(|template| template.presence() == gst::PadPresence::Request)
}

fn release_request_pad(pad: &gst::Pad) {
    if let Some(element) = pad.parent_element() {
        element.release_request_pad(pad);
    }
}

/// `names` ordered upstream first along `links`: an element comes after every listed element that feeds it.
/// Names in a cycle (which GStreamer refuses anyway) follow in name order.
pub fn upstream_first(names: &BTreeSet<String>, links: &[[String; 2]]) -> Vec<String> {
    let mut feeds: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut inputs: BTreeMap<&str, usize> = names.iter().map(|name| (name.as_str(), 0)).collect();
    for [from, to] in links {
        let (from, to) = (graph::element_of(from), graph::element_of(to));
        if from != to && names.contains(from) && names.contains(to) {
            feeds.entry(from).or_default().push(to);
            *inputs.get_mut(to).expect("listed") += 1;
        }
    }
    let mut order = Vec::with_capacity(names.len());
    let mut ready: Vec<&str> = inputs
        .iter()
        .filter(|(_, count)| **count == 0)
        .map(|(name, _)| *name)
        .rev()
        .collect();
    while let Some(name) = ready.pop() {
        order.push(name.to_string());
        for to in feeds.get(name).into_iter().flatten() {
            let count = inputs.get_mut(to).expect("listed");
            *count -= 1;
            if *count == 0 {
                ready.push(to);
            }
        }
    }
    for name in names {
        if !order.contains(name) {
            order.push(name.clone());
        }
    }
    order
}

/// The elements of a tap chain from its head to the tapped appsink, in stream order.
fn tap_chain(head: &gst::Element, sink: &gst::Element) -> Vec<gst::Element> {
    let mut chain = vec![head.clone()];
    let mut current = head.clone();
    while &current != sink && chain.len() < 16 {
        let Some(next) = current
            .static_pad("src")
            .and_then(|pad| pad.peer())
            .and_then(|peer| peer.parent_element())
        else {
            break;
        };
        chain.push(next.clone());
        current = next;
    }
    if chain.last() != Some(sink) {
        chain.push(sink.clone());
    }
    chain
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(value: Json) -> GraphSpec {
        serde_json::from_value(value).unwrap()
    }

    fn names(list: &[&str]) -> BTreeSet<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    fn keys(links: &[(&str, &str)]) -> Vec<LinkKey> {
        links
            .iter()
            .map(|(from, to)| LinkKey {
                from: from.to_string(),
                to: to.to_string(),
                nth: 0,
            })
            .collect()
    }

    fn base() -> Json {
        json!({
            "elements": {
                "a": { "factory": "videotestsrc", "props": { "pattern": "ball" } },
                "q": { "factory": "queue" },
                "mix": { "factory": "compositor" },
                "out": { "factory": "fakesink" }
            },
            "links": [["a", "q"], ["q", "mix.sink_%u"], ["mix", "out"]]
        })
    }

    #[test]
    fn an_unchanged_spec_plans_nothing() {
        let old = spec(base());
        assert!(plan(&old, &old.clone(), &BTreeSet::new()).is_empty());
    }

    #[test]
    fn added_and_removed_elements_take_their_links_with_them() {
        let old = spec(base());
        let mut grown = base();
        grown["elements"]["b"] = json!({ "factory": "videotestsrc" });
        grown["links"]
            .as_array_mut()
            .unwrap()
            .push(json!(["b", "mix.sink_%u"]));
        let new = spec(grown);
        let added = plan(&old, &new, &BTreeSet::new());
        assert_eq!(added.add, names(&["b"]));
        assert!(added.remove.is_empty() && added.unlink.is_empty());
        assert_eq!(added.link, keys(&[("b", "mix.sink_%u")]));

        let removed = plan(&new, &old, &BTreeSet::new());
        assert_eq!(removed.remove, names(&["b"]));
        assert_eq!(removed.unlink, keys(&[("b", "mix.sink_%u")]));
        assert!(removed.add.is_empty() && removed.link.is_empty());
    }

    #[test]
    fn a_changed_factory_or_tap_replaces_the_element_and_relinks_it() {
        let old = spec(base());
        let mut changed = base();
        changed["elements"]["q"] = json!({ "factory": "identity" });
        let new = spec(changed);
        let replaced = plan(&old, &new, &BTreeSet::new());
        assert_eq!(replaced.remove, names(&["q"]));
        assert_eq!(replaced.add, names(&["q"]));
        assert_eq!(replaced.unlink, keys(&[("a", "q"), ("q", "mix.sink_%u")]));
        assert_eq!(replaced.link, keys(&[("a", "q"), ("q", "mix.sink_%u")]));

        let forced = plan(&old, &old.clone(), &names(&["a"]));
        assert_eq!(forced.remove, names(&["a"]));
        assert_eq!(forced.link, keys(&[("a", "q")]));

        // The ST07 marker selects the engine's fragment, so a change replaces the shader.
        let mut plain = base();
        plain["elements"]["fx"] = json!({ "factory": "glshader" });
        let mut marked = plain.clone();
        marked["elements"]["fx"]["master-fx"] = json!(true);
        let replaced = plan(&spec(plain), &spec(marked), &BTreeSet::new());
        assert_eq!(replaced.remove, names(&["fx"]));
        assert_eq!(replaced.add, names(&["fx"]));
    }

    #[test]
    fn changed_props_are_set_and_dropped_ones_go_back_to_their_default() {
        let old = spec(base());
        let mut changed = base();
        changed["elements"]["a"]["props"] = json!({ "is-live": true });
        let new = spec(changed);
        let planned = plan(&old, &new, &BTreeSet::new());
        assert!(planned.add.is_empty() && planned.remove.is_empty());
        assert!(planned.unlink.is_empty() && planned.link.is_empty());
        assert_eq!(
            planned.props["a"],
            vec![
                ("is-live".to_string(), Some(json!(true))),
                ("pattern".to_string(), None)
            ]
        );
    }

    #[test]
    fn a_changed_link_is_undone_and_made_again() {
        let old = spec(base());
        let mut changed = base();
        changed["links"] = json!([["a", "q"], ["q", "out"], ["mix", "out"]]);
        let new = spec(changed);
        let planned = plan(&old, &new, &BTreeSet::new());
        assert_eq!(planned.unlink, keys(&[("q", "mix.sink_%u")]));
        assert_eq!(planned.link, keys(&[("q", "out")]));
        assert!(planned.add.is_empty() && planned.remove.is_empty());
    }

    #[test]
    fn a_repeated_pair_is_two_links() {
        let keys = graph::link_keys(&[
            ["t.src_%u".into(), "m.sink_%u".into()],
            ["t.src_%u".into(), "m.sink_%u".into()],
        ]);
        assert_eq!(keys[0].nth, 0);
        assert_eq!(keys[1].nth, 1);
        assert_eq!(keys[0].source_element(), "t");
        assert_eq!(keys[1].sink_element(), "m");
    }

    #[test]
    fn elements_go_down_and_up_in_stream_order() {
        let links = [
            ["src".to_string(), "cap".to_string()],
            ["cap".to_string(), "q".to_string()],
            ["q".to_string(), "mix.sink_%u".to_string()],
        ];
        assert_eq!(
            upstream_first(&names(&["q", "src", "cap"]), &links),
            vec!["src", "cap", "q"]
        );
        assert_eq!(
            upstream_first(&names(&["q", "mix", "z"]), &links),
            vec!["q", "mix", "z"]
        );
    }

    #[test]
    fn a_prop_that_cannot_change_while_running_replaces_its_element() {
        gst::init().unwrap();
        let pipeline = gst::parse::launch(&format!(
            "filesrc name=src location={}/Cargo.toml ! fakesink",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap()
        .downcast::<gst::Bin>()
        .unwrap();
        let src = pipeline.by_name("src").unwrap();
        assert!(!needs_replace(&src, "location"), "settable at NULL");
        pipeline.set_state(gst::State::Paused).unwrap();
        let _ = pipeline.state(gst::ClockTime::from_seconds(5));
        assert!(
            needs_replace(&src, "location"),
            "filesrc location changes only up to READY"
        );
        assert!(!needs_replace(&src, "num-buffers"));
        assert!(!needs_replace(&src, "no-such-prop"));
        pipeline.set_state(gst::State::Null).unwrap();
    }
}
