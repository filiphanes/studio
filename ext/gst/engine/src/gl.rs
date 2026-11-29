//! The GL context of the channel mixer (`glvideomixer`, GSTREAMER.md §2.4, A6, A11): its renderer and version,
//! which `gst.status.gpu` reports, and the context's own GL thread, on which GL calls run.
//!
//! The calls go through libgstgl (`gst_gl_context_thread_add`, `gst_gl_context_get_proc_address`) and
//! `glGetString` from the context's proc table, as the S1 spike did (`examples/s1_glvideomixer.rs`), so no
//! GL crate is needed. Nothing here is a software fallback: a context that cannot be made is `None`.

use std::ffi::{CStr, CString, c_char, c_void};

use gstreamer as gst;
use gstreamer::prelude::*;

#[link(name = "gstgl-1.0")]
unsafe extern "C" {
    fn gst_gl_context_thread_add(
        ctx: *mut c_void,
        func: unsafe extern "C" fn(*mut c_void, *mut c_void),
        data: *mut c_void,
    );
    fn gst_gl_context_get_proc_address(ctx: *mut c_void, name: *const c_char) -> *const c_void;
}

/// What `glGetString` reports for a context (the strings of GL_VENDOR, GL_RENDERER, GL_VERSION and
/// GL_SHADING_LANGUAGE_VERSION).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct GlInfo {
    pub vendor: String,
    pub renderer: String,
    pub version: String,
    pub glsl: String,
}

/// The GL context of a GL element (its `context` property). None until the element has created it (its
/// first state change to READY).
pub fn context_of(element: &gst::Element) -> Option<gst::glib::Object> {
    element.property::<Option<gst::glib::Object>>("context")
}

/// The GL strings of `ctx`, read on the context's GL thread. None when the context has no `glGetString`.
pub fn info(ctx: &gst::glib::Object) -> Option<GlInfo> {
    let mut info = GlInfo::default();
    // SAFETY: `ctx` is a live GstGLContext for the duration of the call (the caller holds the object), and
    // `gl_info_cb` only runs while `gst_gl_context_thread_add` blocks, so `info` outlives it.
    unsafe {
        gst_gl_context_thread_add(
            ctx.as_ptr() as *mut c_void,
            gl_info_cb,
            &mut info as *mut GlInfo as *mut c_void,
        );
    }
    (!info.renderer.is_empty()).then_some(info)
}

/// Runs on the context's GL thread, with the context current.
unsafe extern "C" fn gl_info_cb(ctx: *mut c_void, data: *mut c_void) {
    type GetString = unsafe extern "C" fn(u32) -> *const u8;
    let Ok(name) = CString::new("glGetString") else {
        return;
    };
    // SAFETY: `ctx` is the context passed to `gst_gl_context_thread_add` and the name is NUL-terminated.
    let p = unsafe { gst_gl_context_get_proc_address(ctx, name.as_ptr()) };
    if p.is_null() {
        return;
    }
    // SAFETY: the proc address is `glGetString` of the current context, with this signature.
    let get: GetString = unsafe { std::mem::transmute::<*const c_void, GetString>(p) };
    let read = |e: u32| -> String {
        // SAFETY: a GL string is NUL-terminated and valid while the context is current.
        let s = unsafe { get(e) };
        if s.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(s as *const c_char) }
                .to_string_lossy()
                .into_owned()
        }
    };
    // SAFETY: `data` is the `GlInfo` `info` passed in, and it is not used elsewhere while the call blocks.
    let info = unsafe { &mut *(data as *mut GlInfo) };
    info.vendor = read(0x1F00); // GL_VENDOR
    info.renderer = read(0x1F01); // GL_RENDERER
    info.version = read(0x1F02); // GL_VERSION
    info.glsl = read(0x8B8C); // GL_SHADING_LANGUAGE_VERSION
}
