//! The channel mixer (`glvideomixer`, PLAYOUT §2.4, A11): the pure parts of the mapping from playout's
//! semantic prop groups to the element's own pad properties, plus the two helpers the S1 spike validated
//! (`geometry`, `blend`), the wipe pass (`wipe`, STROM.md ST06) and the post-mix master FX pass
//! (`master_fx`, STROM.md ST07).
//!
//! The element's pads do not understand playout's names: a layer's `x`, `y`, `width`, `height`, `opacity`,
//! `blend`, `transition-style` and `crop` are §2.4's vocabulary, and the engine translates them into
//! `xpos`, `ypos`, `width`, `height`, `alpha`, `blend-function-*`, `crop-*` and `zorder` (`props`). The
//! translation needs what only the running graph knows: the output frame's size (the mixer's src caps) and
//! each source's size (the sink pad's caps, for crop in source pixels).

pub mod blend;
pub mod geometry;
pub mod master_fx;
pub mod props;
pub mod wipe;

use gst::prelude::*;
use gst_base::prelude::BaseTransformExt;
use gstreamer as gst;
use gstreamer_base as gst_base;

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
