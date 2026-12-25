//! The engine's shared clock and GL context.
//!
//! Every Producer, Channel and Consumer is its own `gst::Pipeline`, but they are one engine:
//!
//! - **One clock, one base time.** The pipelines run on the same `SystemClock` with the same base time and
//!   `start-time = NONE`, so a running time means the same instant in all of them (the hub clock mapping in
//!   `tween.rs` and `transport.rs` relies on it).
//! - **One GL display and application context.** `glvideomixer` pads and `glshader` passes only share
//!   `video/x-raw(memory:GLMemory)` across pipelines when the elements use the same `GstGLDisplay` and the same
//!   application `GstGLContext`. Without this, every pipeline creates its own context and an `intersink`
//!   between a Channel branch and its mixer falls back to a CPU copy (or refuses to link at all).
//!
//! `configure_pipeline_gl` answers the two context requests GStreamer posts on the bus
//! (`gst.gl.GLDisplay` and `gst.gl.app_context`) from that one pair, and also sets the application context on
//! the pipeline's GL elements directly once it is created, so an element that never asks still gets it.
//!
//! Creating the GL pair needs a window system on some platforms. When it cannot be made the engine keeps
//! running on per-pipeline contexts (`init` logs it, `configure_pipeline_gl` returns the error once); a show
//! using GL memory then pays the copy, but nothing is fatal.

use std::sync::OnceLock;

use anyhow::Context;
use glib::translate::{ToGlibPtr, from_glib_full};
use gstreamer as gst;
use gstreamer_gl as gst_gl;
use gstreamer_gl::prelude::*;

/// The process clock and the base time every pipeline shares. The base time is the first instant this is
/// called: the hub clock mapping turns a hub millisecond into a running time against it.
pub fn clock_and_base_time() -> &'static (gst::Clock, gst::ClockTime) {
    static CLOCK: OnceLock<(gst::Clock, gst::ClockTime)> = OnceLock::new();
    CLOCK.get_or_init(|| {
        let clock = gst::SystemClock::obtain();
        let base = clock.time();
        (clock, base)
    })
}

/// The engine's base time (the shared running-time origin).
pub fn base_time() -> gst::ClockTime {
    clock_and_base_time().1
}

/// Puts `pipeline` on the engine clock: the shared `SystemClock`, the shared base time and no start time.
/// A hardware audio source or sink can no longer make the pipeline slave to its own clock.
pub fn configure_pipeline_clock(pipeline: &gst::Pipeline) {
    let (clock, base) = clock_and_base_time();
    pipeline.use_clock(Some(clock));
    pipeline.set_base_time(*base);
    pipeline.set_start_time(gst::ClockTime::NONE);
}

/// A GL context of `display`, not yet created. None when no GL platform fits the machine: GStreamer returns NULL
/// then, which `GLContext::new` takes for a context.
fn new_context(display: &gst_gl::GLDisplay) -> Option<gst_gl::GLContext> {
    // SAFETY: `display` is a live GstGLDisplay for the duration of the call, which returns NULL or a context the caller
    // owns.
    unsafe { from_glib_full(gst_gl::ffi::gst_gl_context_new(display.to_glib_none().0)) }
}

/// The process GL display and application context, made once. `Err` carries why it could not be made.
fn gl_objects() -> Result<&'static (gst_gl::GLDisplay, gst_gl::GLContext), String> {
    static GL: OnceLock<Result<(gst_gl::GLDisplay, gst_gl::GLContext), String>> = OnceLock::new();
    GL.get_or_init(|| {
        let display = gst_gl::GLDisplay::new();
        let context = new_context(&display).ok_or("GStreamer has no GL platform for this machine")?;
        context
            .create(gst_gl::GLContext::NONE)
            .map_err(|err| format!("cannot create the shared GL context: {err}"))?;
        tracing::info!("shared GL display and application context created");
        Ok((display, context))
    })
    .as_ref()
    .map_err(Clone::clone)
}

/// Makes the shared GL pair at engine startup, so a broken context is logged once and not on the first
/// pipeline. Returns whether the engine has one.
pub fn init() -> bool {
    match gl_objects() {
        Ok(_) => true,
        Err(err) => {
            tracing::warn!(%err, "no shared GL context; GL elements use their own");
            false
        }
    }
}

/// The shared application context, on whose GPU every GL element renders. None when it could not be made.
pub fn gl_context() -> Option<&'static gst_gl::GLContext> {
    gl_objects().ok().map(|(_, context)| context)
}

/// Answers the GL context requests of `pipeline`'s bus from the engine's shared pair, so every GL element in
/// every pipeline renders on the same display and context. The bus handler also passes every message on to the
/// ordinary watch.
pub fn configure_pipeline_gl(pipeline: &gst::Pipeline) -> anyhow::Result<()> {
    let (display, context) = gl_objects().map_err(anyhow::Error::msg)?;
    let bus = pipeline
        .bus()
        .context("a pipeline without a bus cannot receive the GL context")?;
    let display = display.clone();
    let context = context.clone();
    bus.set_sync_handler(move |_, message| {
        if let gst::MessageView::NeedContext(need) = message.view() {
            let context_type = need.context_type();
            if let Some(element) = message
                .src()
                .and_then(|src| src.downcast_ref::<gst::Element>())
            {
                if context_type == "gst.gl.GLDisplay" {
                    let mut owned = gst::Context::new("gst.gl.GLDisplay", true);
                    if let Some(context) = owned.get_mut() {
                        context.set_gl_display(&display);
                    }
                    element.set_context(&owned);
                } else if context_type == "gst.gl.app_context" {
                    let mut owned = gst::Context::new("gst.gl.app_context", true);
                    if let Some(context_ref) = owned.get_mut() {
                        context_ref.structure_mut().set("context", &context);
                    }
                    element.set_context(&owned);
                }
            }
        }
        gst::BusSyncReply::Pass
    });
    Ok(())
}

/// The whole pipeline setup every Producer, Channel and Consumer does before it starts: the shared clock and,
/// when it exists, the shared GL pair. A GL failure is logged here and never fails the pipeline.
pub fn configure_pipeline(pipeline: &gst::Pipeline) {
    configure_pipeline_clock(pipeline);
    if let Err(err) = configure_pipeline_gl(pipeline) {
        tracing::debug!(%err, "the pipeline runs without the shared GL context");
    }
}

#[cfg(test)]
#[path = "tests/engine_context.rs"]
mod tests;
