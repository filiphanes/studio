//! The channel mixer (`glvideomixer`): the pure parts of the mapping from playout's
//! semantic prop groups to the element's own pad properties, plus the two helpers the spike validated
//! (`geometry`, `blend`), the wipe pass (`wipe`) and the post-mix master FX pass
//! (`master_fx`).
//!
//! The element's pads do not understand playout's names: a layer's `x`, `y`, `width`, `height`, `opacity`,
//! `blend`, `transition-style` and `crop` are playout's vocabulary, and the engine translates them into
//! `xpos`, `ypos`, `width`, `height`, `alpha`, `blend-function-*`, `crop-*` and `zorder` (`props`). The
//! translation needs what only the running graph knows: the output frame's size (the mixer's src caps) and
//! each source's size (the sink pad's caps, for crop in source pixels).

pub mod blend;
pub mod geometry;
pub mod master_fx;
pub mod props;
pub mod wipe;

use std::sync::{Arc, Mutex};

use gst::prelude::*;
use gst_base::prelude::BaseTransformExt;
use gstreamer as gst;
use gstreamer_base as gst_base;

/// `u_start` while the first buffer of a run has not latched the real one. Far enough in the future that
/// `(time - u_start) / u_duration` clamps to 0 on any plausible PTS.
pub(crate) const PARKED_START: f32 = 1.0e30;

/// The shader's start latch (`wipe`, master FX): the buffer PTS that anchors an animated run's
/// `u_start`, installed as a one-shot BUFFER probe on the shader's sink pad. It is stored as GObject qdata
/// on the shader element, so it is released with the element (no global registry, no stale closures) and
/// there is exactly one latch per shader: a later apply retires the previous probe before installing its
/// own, and a static or identity apply retires it without a replacement.
#[derive(Default)]
struct Latch {
    state: Mutex<LatchState>,
    /// Test-only count of installed probe closures, so a test can prove a replaced latch is really gone.
    #[cfg(test)]
    live_probes: std::sync::atomic::AtomicUsize,
}

#[derive(Default)]
struct LatchState {
    /// Bumped whenever a latch is retired. A probe callback checks it before writing, so a probe that
    /// was already running while the shader was reapplied cannot overwrite the new run's uniforms.
    generation: u64,
    active: Option<ActiveLatch>,
}

struct ActiveLatch {
    pad: glib::WeakRef<gst::Pad>,
    id: gst::PadProbeId,
}

impl Latch {
    fn lock(&self) -> std::sync::MutexGuard<'_, LatchState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Retires the current latch and returns the generation the replacement should use.
    fn retire(&self) -> (u64, Option<ActiveLatch>) {
        let mut state = self.lock();
        state.generation = state.generation.wrapping_add(1);
        (state.generation, state.active.take())
    }
}

/// The element's latch, created on first use. GObject qdata ties it to the element's lifetime.
fn latch_of(element: &gst::Element) -> Arc<Latch> {
    const KEY: &str = "studio-gst-shader-start-latch";
    // SAFETY: KEY is private to this module and only ever stores an `Arc<Latch>`.
    unsafe {
        if let Some(data) = element.data::<Arc<Latch>>(KEY) {
            return data.as_ref().clone();
        }
        let latch = Arc::new(Latch::default());
        element.set_data::<Arc<Latch>>(KEY, Arc::clone(&latch));
        latch
    }
}

/// Retires the shader's pending start latch (a static or identity apply): no probe is left behind, and
/// any callback already in flight sees the new generation and leaves the uniforms alone.
pub(crate) fn cancel_start_latch(element: &gst::Element) {
    let latch = latch_of(element);
    let (_, active) = latch.retire();
    if let Some(active) = active
        && let Some(pad) = active.pad.upgrade()
    {
        pad.remove_probe(active.id);
    }
}

/// Installs (or replaces) the shader's one-shot start latch. `uniforms` is the parked value the shader
/// gets now; the first buffer rewrites only `u_start` from its PTS minus `elapsed_s`. Writing the parked
/// uniforms under the latch's lock means a callback from a previous latch can never land after them.
pub(crate) fn latch_start(element: &gst::Element, uniforms: gst::Structure, elapsed_s: f32) {
    let latch = latch_of(element);
    let (generation, previous) = {
        let mut state = latch.lock();
        state.generation = state.generation.wrapping_add(1);
        element.set_property("uniforms", uniforms);
        (state.generation, state.active.take())
    };
    if let Some(previous) = previous
        && let Some(pad) = previous.pad.upgrade()
    {
        pad.remove_probe(previous.id);
    }
    let Some(pad) = element.static_pad("sink") else {
        return;
    };
    let weak_element = element.downgrade();
    let probe_latch = Arc::clone(&latch);
    #[cfg(test)]
    {
        use std::sync::atomic::Ordering;
        latch.live_probes.fetch_add(1, Ordering::SeqCst);
    }
    #[cfg(test)]
    let guard = ProbeGuard(Arc::clone(&latch));
    let id = pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
        #[cfg(test)]
        let _ = &guard;
        let Some(element) = weak_element.upgrade() else {
            return gst::PadProbeReturn::Remove;
        };
        let pts = info
            .buffer()
            .and_then(|buffer| buffer.pts())
            .map(|pts| pts.nseconds() as f64 / 1e9)
            .unwrap_or(0.0);
        let mut state = probe_latch.lock();
        if state.generation == generation {
            state.active = None;
            write_start(&element, pts as f32 - elapsed_s);
        }
        drop(state);
        gst::PadProbeReturn::Remove
    });
    if let Some(id) = id {
        let mut state = latch.lock();
        if state.generation == generation {
            state.active = Some(ActiveLatch {
                pad: pad.downgrade(),
                id,
            });
        } else {
            // A concurrent apply won the race after this probe was added.
            drop(state);
            pad.remove_probe(id);
        }
    }
}

/// Writes the latched `u_start` into the shader's current uniforms, leaving the other fields as they are.
fn write_start(element: &gst::Element, start_s: f32) {
    if let Ok(current) = element.property_value("uniforms").get::<gst::Structure>() {
        let mut next = gst::Structure::new_empty("uniforms");
        for (name, value) in current.iter() {
            next.set_value(name, value.clone());
        }
        next.set("u_start", start_s);
        element.set_property("uniforms", next);
    }
}

/// Test-only: the number of probe closures currently installed for `element`'s latch.
#[cfg(test)]
pub(crate) fn live_start_probes(element: &gst::Element) -> usize {
    use std::sync::atomic::Ordering;
    latch_of(element).live_probes.load(Ordering::SeqCst)
}

/// Test-only: counts an installed probe closure and decrements when the pad drops it.
#[cfg(test)]
struct ProbeGuard(Arc<Latch>);

#[cfg(test)]
impl Drop for ProbeGuard {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;
        self.0.live_probes.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Switches a `glshader` between rendering and the identity pass. `glshader` is a `GstBaseTransform`,
/// so passthrough makes it forward its upstream GLMemory in 0 ns without binding an FBO or running the
/// fragment. The shader stays compiled, ready for the first active frame.
///
/// `passthrough` is a `GstBaseTransform` API method rather than a GObject property, so the helper
/// downcasts; an element that is not a base transform is left alone.
pub fn set_passthrough(element: &gst::Element, on: bool) {
    if let Some(transform) = element.downcast_ref::<gst_base::BaseTransform>() {
        transform.set_passthrough(on);
    }
}

/// Applies a shader group's fragment (once), its uniforms and, when animated, the first-buffer start latch.
pub(crate) fn apply_shader_group(
    element: &gst::Element,
    fragment: &str,
    animated: bool,
    uniforms: impl Fn(f32) -> gst::Structure,
    elapsed_s: f32,
    passthrough: bool,
) {
    if element.property::<Option<String>>("fragment").is_none() {
        element.set_property("fragment", fragment);
    }
    if animated {
        latch_start(element, uniforms(PARKED_START), elapsed_s.max(0.0));
    } else {
        cancel_start_latch(element);
        element.set_property("uniforms", uniforms(0.0));
    }
    set_passthrough(element, passthrough);
}
