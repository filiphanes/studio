// S1 spike on `glvideomixer` (GSTREAMER.md S1, amendment A11). Throwaway: it measures the mixer and the
// `glshader` passes, and writes nothing into the repo. Media lives in the scratchpad (SRC_DIR).
//
// Modes (default `all`):
//   probe     glshader dialect, orientation, uniforms, the GL renderer string
//   formats   the formats the glvideomixer sink pads accept from system memory (LAYER_CAPS)
//   a [avdec_h264|vtdec] [RGBA|NV12] [seconds] [latency_ms]
//             workload A: eight live 1920x1080@50 inputs decoded from files, output on the clock
//             (diagnostics: S1_HASH=1 prints the first output hashes; S1_ONLY=<n> connects input n alone)
//   b         workload B: four crop+levels+luma-key layers and a wipe mask layer (each pass vs CPU, and mixed)
//   c         workload C: blend pairs normal/add/multiply/screen at 100% and 50%, native and premultiplied
//   d         workload D: crop by pad properties vs in a shader; rotation by gltransformation vs a shader
//
// The CPU references are written here, not borrowed from the GPU code. Tolerances are in 8-bit units.

#![allow(dead_code)]

use std::ffi::{CStr, CString, c_char, c_void};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use gst::prelude::*;
use gst_video::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

const W: usize = 1920;
const H: usize = 1080;
const FPS: i32 = 50;
const FRAME_NS: u64 = 20_000_000;
const FRAME_BYTES: u64 = (W * H * 4) as u64;
const SRC_DIR: &str = "/private/tmp/claude-502/-Volumes-projects-studio/81882646-b4b1-4a5b-907a-90722a5098f0/scratchpad/s1";
const TOL: i32 = 2; // ±2/255, the spec's tolerance

// ---------------------------------------------------------------------------
// FFI: GL context (libgstgl, from the opengl plugin) and process CPU time
// ---------------------------------------------------------------------------

#[link(name = "gstgl-1.0")]
unsafe extern "C" {
    fn gst_gl_context_thread_add(
        ctx: *mut c_void,
        func: unsafe extern "C" fn(*mut c_void, *mut c_void),
        data: *mut c_void,
    );
    fn gst_gl_context_get_proc_address(ctx: *mut c_void, name: *const c_char) -> *const c_void;
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Timeval {
    sec: i64,
    usec: i32,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct Rusage {
    utime: Timeval,
    stime: Timeval,
    rest: [i64; 14],
}

unsafe extern "C" {
    fn getrusage(who: i32, usage: *mut Rusage) -> i32;
}

/// User + system CPU seconds of this process (all threads).
fn cpu_seconds() -> f64 {
    let mut ru = Rusage::default();
    unsafe { getrusage(0, &mut ru) };
    let t = |v: Timeval| v.sec as f64 + v.usec as f64 / 1e6;
    t(ru.utime) + t(ru.stime)
}

#[derive(Default, Clone)]
pub struct GlInfo {
    pub vendor: String,
    pub renderer: String,
    pub version: String,
    pub glsl: String,
}

unsafe extern "C" fn gl_info_cb(ctx: *mut c_void, data: *mut c_void) {
    type GetString = unsafe extern "C" fn(u32) -> *const u8;
    let name = CString::new("glGetString").unwrap();
    let p = unsafe { gst_gl_context_get_proc_address(ctx, name.as_ptr()) };
    if p.is_null() {
        return;
    }
    let get: GetString = unsafe { std::mem::transmute(p) };
    let read = |e: u32| -> String {
        let s = unsafe { get(e) };
        if s.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(s as *const c_char) }
                .to_string_lossy()
                .into_owned()
        }
    };
    let info = unsafe { &mut *(data as *mut GlInfo) };
    info.vendor = read(0x1F00); // GL_VENDOR
    info.renderer = read(0x1F01); // GL_RENDERER
    info.version = read(0x1F02); // GL_VERSION
    info.glsl = read(0x8B8C); // GL_SHADING_LANGUAGE_VERSION
}

/// The GL renderer and version of the context a GL element uses (A6: the mixer's context).
fn gl_info(element: &gst::Element) -> Result<GlInfo> {
    let ctx: Option<gst::glib::Object> = element.property("context");
    let ctx = ctx.ok_or_else(|| anyhow!("{} has no GL context", element.name()))?;
    let mut info = GlInfo::default();
    unsafe {
        gst_gl_context_thread_add(
            ctx.as_ptr() as *mut c_void,
            gl_info_cb,
            &mut info as *mut GlInfo as *mut c_void,
        );
    }
    Ok(info)
}

fn print_gl(label: &str, g: &GlInfo) {
    println!(
        "  {label}: vendor={:?} renderer={:?} version={:?} glsl={:?}",
        g.vendor, g.renderer, g.version, g.glsl
    );
}

// ---------------------------------------------------------------------------
// Frames: deterministic RGBA test images (row 0 is the top row)
// ---------------------------------------------------------------------------

fn hash(x: u32, y: u32, s: u32) -> u32 {
    let mut h =
        x.wrapping_mul(0x9E37_79B1) ^ y.wrapping_mul(0x85EB_CA77) ^ s.wrapping_mul(0xC2B2_AE3D);
    h ^= h >> 15;
    h = h.wrapping_mul(0x2C1B_3C6D);
    h ^= h >> 12;
    h
}

/// A gradient with per-pixel noise (opaque): the luma spans the range, so levels and keys have work to do.
fn make_image(seed: u32) -> Vec<u8> {
    let mut v = vec![0u8; W * H * 4];
    for y in 0..H {
        for x in 0..W {
            let n = hash(x as u32, y as u32, seed);
            let i = (y * W + x) * 4;
            let r = ((x * 255) / (W - 1) + (n & 0x3f) as usize).min(255);
            let g = ((y * 255) / (H - 1) + ((n >> 8) & 0x3f) as usize).min(255);
            let b = (((x + y) * 255) / (W + H - 2) + ((n >> 16) & 0x7f) as usize).min(255);
            v[i] = r as u8;
            v[i + 1] = g as u8;
            v[i + 2] = b as u8;
            v[i + 3] = 255;
        }
    }
    v
}

fn caps_for(format: &str, fps: i32) -> gst::Caps {
    gst::Caps::builder("video/x-raw")
        .field("format", format)
        .field("width", W as i32)
        .field("height", H as i32)
        .field("framerate", gst::Fraction::new(fps, 1))
        .build()
}

fn make_el(factory: &str, name: &str) -> Result<gst::Element> {
    Ok(gst::ElementFactory::make(factory).name(name).build()?)
}

fn appsrc(name: &str) -> Result<gst_app::AppSrc> {
    let el = gst::ElementFactory::make("appsrc")
        .name(name)
        .property("caps", caps_for("RGBA", FPS))
        .property("format", gst::Format::Time)
        .property("is-live", false)
        .build()?;
    el.dynamic_cast::<gst_app::AppSrc>()
        .map_err(|_| anyhow!("appsrc cast failed"))
}

/// Push `n` copies of one frame at 50 fps, then EOS. Blocks when the appsrc queue is full.
fn push_frames(src: &gst_app::AppSrc, img: &[u8], n: u64) -> Result<()> {
    for i in 0..n {
        let mut buf = gst::Buffer::from_mut_slice(img.to_vec());
        {
            let b = buf
                .get_mut()
                .ok_or_else(|| anyhow!("buffer not writable"))?;
            b.set_pts(gst::ClockTime::from_nseconds(i * FRAME_NS));
            b.set_duration(gst::ClockTime::from_nseconds(FRAME_NS));
        }
        src.push_buffer(buf)
            .map_err(|e| anyhow!("appsrc push: {e:?}"))?;
    }
    src.end_of_stream()
        .map_err(|e| anyhow!("appsrc eos: {e:?}"))?;
    Ok(())
}

/// Feed from a thread with a bounded queue (for long runs).
fn feed_bounded(
    src: &gst_app::AppSrc,
    img: Arc<Vec<u8>>,
    n: u64,
) -> std::thread::JoinHandle<Result<()>> {
    let src = src.clone();
    src.set_property("block", true);
    src.set_property("max-bytes", 2 * FRAME_BYTES);
    std::thread::spawn(move || push_frames(&src, &img, n))
}

/// Tightly packed bytes of a sample (strides removed). `channels` is 4 for RGBA.
fn rgba_of(sample: &gst::Sample) -> Result<Vec<u8>> {
    let caps = sample
        .caps()
        .ok_or_else(|| anyhow!("sample without caps"))?;
    let info = gst_video::VideoInfo::from_caps(caps)?;
    let buf = sample
        .buffer()
        .ok_or_else(|| anyhow!("sample without buffer"))?;
    let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(buf, &info)?;
    let stride = frame.plane_stride()[0] as usize;
    let data = frame.plane_data(0)?;
    let mut out = Vec::with_capacity(W * H * 4);
    for row in 0..H {
        out.extend_from_slice(&data[row * stride..row * stride + W * 4]);
    }
    Ok(out)
}

fn appsink() -> Result<gst_app::AppSink> {
    let el = gst::ElementFactory::make("appsink")
        .property("sync", false)
        .property("drop", false)
        .property("max-buffers", 4u32)
        .build()?;
    el.dynamic_cast::<gst_app::AppSink>()
        .map_err(|_| anyhow!("appsink cast failed"))
}

/// Errors and warnings the pipeline posted (GL shader compile errors arrive this way).
fn bus_problems(pipeline: &gst::Pipeline) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(bus) = pipeline.bus() {
        while let Some(msg) = bus.timed_pop_filtered(
            gst::ClockTime::ZERO,
            &[gst::MessageType::Error, gst::MessageType::Warning],
        ) {
            match msg.view() {
                gst::MessageView::Error(e) => out.push(format!(
                    "ERROR from {:?}: {} ({})",
                    msg.src().map(|s| s.name()),
                    e.error(),
                    e.debug().unwrap_or_default()
                )),
                gst::MessageView::Warning(w) => out.push(format!(
                    "WARNING from {:?}: {} ({})",
                    msg.src().map(|s| s.name()),
                    w.error(),
                    w.debug().unwrap_or_default()
                )),
                _ => {}
            }
        }
    }
    out
}

/// Play until the sink reports EOS; `on` sees every sample. Returns the sample count.
fn run_to_eos(
    pipeline: &gst::Pipeline,
    sink: &gst_app::AppSink,
    mut on: impl FnMut(&gst::Sample) -> Result<()>,
) -> Result<u64> {
    pipeline
        .set_state(gst::State::Playing)
        .map_err(|e| anyhow!("set_state(Playing): {e:?}"))?;
    let mut n = 0u64;
    let result = (|| -> Result<()> {
        loop {
            match sink.try_pull_sample(gst::ClockTime::from_seconds(10)) {
                Some(s) => {
                    on(&s)?;
                    n += 1;
                }
                None => {
                    if sink.is_eos() {
                        return Ok(());
                    }
                    bail!("no sample for 10 s and no EOS");
                }
            }
        }
    })();
    let problems = bus_problems(pipeline);
    pipeline.set_state(gst::State::Null).ok();
    for p in &problems {
        println!("  bus: {p}");
    }
    result?;
    Ok(n)
}

// ---------------------------------------------------------------------------
// Shaders (GLSL 150 core: the element's default vertex shader is ES and does not link with desktop code)
// ---------------------------------------------------------------------------

const VERT: &str = "#version 150\n\
in vec4 a_position;\n\
in vec2 a_texcoord;\n\
out vec2 v_texcoord;\n\
void main () {\n\
  gl_Position = a_position;\n\
  v_texcoord = a_texcoord;\n\
}\n";

const FRAG_GAIN: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float gain;\n\
out vec4 frag_color;\n\
void main () {\n\
  vec4 c = texture (tex, v_texcoord);\n\
  frag_color = vec4 (c.rgb * gain, c.a);\n\
}\n";

/// Workload B layer pass: crop (fractions of the source), levels, luma key. Mirrored by `cpu_levels_key`.
const FRAG_CROP_LEVELS_KEY: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float crop_x0; uniform float crop_y0; uniform float crop_x1; uniform float crop_y1;\n\
uniform float bright; uniform float contrast; uniform float sat; uniform float gam;\n\
uniform float in_min; uniform float in_max; uniform float out_min; uniform float out_max;\n\
uniform float key_sim; uniform float key_smooth; uniform float key_clip; uniform float key_gain; uniform float key_invert;\n\
out vec4 frag_color;\n\
float lum (vec3 c) { return dot (c, vec3 (0.2126, 0.7152, 0.0722)); }\n\
void main () {\n\
  vec2 uv = vec2 (crop_x0 + v_texcoord.x * (crop_x1 - crop_x0), crop_y0 + v_texcoord.y * (crop_y1 - crop_y0));\n\
  vec3 c = texture (tex, uv).rgb;\n\
  vec3 t = clamp ((c - in_min) / (in_max - in_min), 0.0, 1.0);\n\
  t = pow (t, vec3 (1.0 / gam));\n\
  t = out_min + t * (out_max - out_min);\n\
  t = (t - 0.5) * contrast + 0.5 + bright;\n\
  float y = lum (t);\n\
  t = clamp (vec3 (y) + (t - vec3 (y)) * sat, 0.0, 1.0);\n\
  float s = clamp ((lum (t) - key_sim) / max (key_smooth, 1e-4), 0.0, 1.0);\n\
  float a = s * s * (3.0 - 2.0 * s);\n\
  a = mix (a, 1.0 - a, key_invert);\n\
  a = clamp ((a - key_clip) / max (1.0 - key_clip, 1e-4), 0.0, 1.0);\n\
  a = clamp (a * key_gain, 0.0, 1.0);\n\
  frag_color = vec4 (t, a);\n\
}\n";

/// Workload B wipe-like mask: writes a horizontal soft-edged mask into alpha, colour unchanged.
const FRAG_WIPE: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float wipe_p; uniform float wipe_soft;\n\
out vec4 frag_color;\n\
void main () {\n\
  vec4 c = texture (tex, v_texcoord);\n\
  float s = clamp ((v_texcoord.x - (wipe_p - wipe_soft)) / max (2.0 * wipe_soft, 1e-4), 0.0, 1.0);\n\
  frag_color = vec4 (c.rgb, s * s * (3.0 - 2.0 * s));\n\
}\n";

/// Workload C premultiplied layer: colour * opacity, alpha = opacity (the pad alpha stays 1).
const FRAG_PREMULT: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float opacity;\n\
out vec4 frag_color;\n\
void main () {\n\
  vec4 c = texture (tex, v_texcoord);\n\
  frag_color = vec4 (c.rgb * opacity, opacity * c.a);\n\
}\n";

/// Workload D crop in a shader: the crop box (source px) lands at the output's top-left, 1:1, alpha 0 outside.
const FRAG_CROP: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float crop_x; uniform float crop_y; uniform float crop_w; uniform float crop_h;\n\
out vec4 frag_color;\n\
void main () {\n\
  vec2 size = vec2 (1920.0, 1080.0);\n\
  vec2 p = v_texcoord * size;\n\
  vec2 s = p + vec2 (crop_x, crop_y);\n\
  bool inside = p.x < crop_w && p.y < crop_h;\n\
  vec4 c = texture (tex, s / size);\n\
  frag_color = inside ? c : vec4 (0.0);\n\
}\n";

/// Workload D rotation in a shader: clockwise on screen by theta (cos, sin uniforms), about the frame centre.
const FRAG_ROT: &str = "#version 150\n\
in vec2 v_texcoord;\n\
uniform sampler2D tex;\n\
uniform float rot_c; uniform float rot_s;\n\
out vec4 frag_color;\n\
void main () {\n\
  vec2 size = vec2 (1920.0, 1080.0);\n\
  vec2 p = v_texcoord * size;\n\
  vec2 d = p - 0.5 * size;\n\
  vec2 s = 0.5 * size + vec2 (rot_c * d.x + rot_s * d.y, -rot_s * d.x + rot_c * d.y);\n\
  bool inside = s.x >= 0.0 && s.x < size.x && s.y >= 0.0 && s.y < size.y;\n\
  vec4 c = texture (tex, s / size);\n\
  frag_color = inside ? c : vec4 (0.0);\n\
}\n";

/// A `glshader` with the core vertex shader, a fragment source and uniforms.
fn shader(name: &str, frag: &str, uniforms: gst::Structure) -> Result<gst::Element> {
    let el = make_el("glshader", name)?;
    el.set_property("vertex", VERT);
    el.set_property("fragment", frag);
    el.set_property("uniforms", uniforms);
    Ok(el)
}

fn uniforms(name: &str) -> gst::structure::Builder {
    gst::Structure::builder(name)
}

// ---------------------------------------------------------------------------
// CPU references (f32, then rounded to 8 bits as the GPU stores them)
// ---------------------------------------------------------------------------

fn lum(c: [f32; 3]) -> f32 {
    c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722
}

fn clamp01(x: f32) -> f32 {
    x.clamp(0.0, 1.0)
}

/// GLSL smoothstep(e0, e1, x).
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = clamp01((x - e0) / (e1 - e0));
    t * t * (3.0 - 2.0 * t)
}

#[derive(Clone, Copy)]
pub struct LevelsKey {
    pub crop: [f32; 4], // x0, y0, x1, y1 as fractions of the source
    pub bright: f32,
    pub contrast: f32,
    pub sat: f32,
    pub gam: f32,
    pub in_min: f32,
    pub in_max: f32,
    pub out_min: f32,
    pub out_max: f32,
    pub key_sim: f32,
    pub key_smooth: f32,
    pub key_clip: f32,
    pub key_gain: f32,
    pub key_invert: f32,
}

impl LevelsKey {
    fn uniforms(&self) -> gst::Structure {
        uniforms("levels-key")
            .field("crop_x0", self.crop[0])
            .field("crop_y0", self.crop[1])
            .field("crop_x1", self.crop[2])
            .field("crop_y1", self.crop[3])
            .field("bright", self.bright)
            .field("contrast", self.contrast)
            .field("sat", self.sat)
            .field("gam", self.gam)
            .field("in_min", self.in_min)
            .field("in_max", self.in_max)
            .field("out_min", self.out_min)
            .field("out_max", self.out_max)
            .field("key_sim", self.key_sim)
            .field("key_smooth", self.key_smooth)
            .field("key_clip", self.key_clip)
            .field("key_gain", self.key_gain)
            .field("key_invert", self.key_invert)
            .build()
    }
}

/// Bilinear sample with texel centres at (i + 0.5) and clamp-to-edge, as GL_LINEAR does. `x`, `y` are in texels.
fn sample_bilinear(img: &[u8], x: f32, y: f32) -> [f32; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let x0 = fx.floor();
    let y0 = fy.floor();
    let tx = fx - x0;
    let ty = fy - y0;
    let px = |xi: f32, yi: f32| -> [f32; 4] {
        let xc = (xi.max(0.0) as usize).min(W - 1);
        let yc = (yi.max(0.0) as usize).min(H - 1);
        let i = (yc * W + xc) * 4;
        [
            img[i] as f32 / 255.0,
            img[i + 1] as f32 / 255.0,
            img[i + 2] as f32 / 255.0,
            img[i + 3] as f32 / 255.0,
        ]
    };
    let (a, b) = (px(x0, y0), px(x0 + 1.0, y0));
    let (c, d) = (px(x0, y0 + 1.0), px(x0 + 1.0, y0 + 1.0));
    let mut out = [0f32; 4];
    for k in 0..4 {
        let top = a[k] + (b[k] - a[k]) * tx;
        let bot = c[k] + (d[k] - c[k]) * tx;
        out[k] = top + (bot - top) * ty;
    }
    out
}

fn to8(v: f32) -> u8 {
    (clamp01(v) * 255.0 + 0.5).floor() as u8
}

/// Workload B: crop (bilinear), levels, luma key. Returns the RGBA the pass should write.
fn cpu_levels_key(img: &[u8], p: &LevelsKey) -> Vec<u8> {
    let mut out = vec![0u8; W * H * 4];
    for y in 0..H {
        for x in 0..W {
            // Continuous texel coordinates of this output pixel centre, inside the crop box.
            let u = p.crop[0] + ((x as f32 + 0.5) / W as f32) * (p.crop[2] - p.crop[0]);
            let v = p.crop[1] + ((y as f32 + 0.5) / H as f32) * (p.crop[3] - p.crop[1]);
            let c = sample_bilinear(img, u * W as f32, v * H as f32);
            let mut t = [0f32; 3];
            for k in 0..3 {
                let s = clamp01((c[k] - p.in_min) / (p.in_max - p.in_min));
                let s = s.powf(1.0 / p.gam);
                let s = p.out_min + s * (p.out_max - p.out_min);
                t[k] = (s - 0.5) * p.contrast + 0.5 + p.bright;
            }
            let yl = lum(t);
            for k in 0..3 {
                t[k] = clamp01(yl + (t[k] - yl) * p.sat);
            }
            let s = clamp01((lum(t) - p.key_sim) / p.key_smooth.max(1e-4));
            let mut a = s * s * (3.0 - 2.0 * s);
            a = a + (1.0 - 2.0 * a) * p.key_invert; // mix(a, 1 - a, invert)
            a = clamp01((a - p.key_clip) / (1.0 - p.key_clip).max(1e-4));
            a = clamp01(a * p.key_gain);
            let i = (y * W + x) * 4;
            out[i] = to8(t[0]);
            out[i + 1] = to8(t[1]);
            out[i + 2] = to8(t[2]);
            out[i + 3] = to8(a);
        }
    }
    out
}

/// Workload B wipe: colour unchanged, alpha = smoothstep(p - soft, p + soft, x / W).
fn cpu_wipe(img: &[u8], p: f32, soft: f32) -> Vec<u8> {
    let mut out = vec![0u8; W * H * 4];
    for y in 0..H {
        for x in 0..W {
            let i = (y * W + x) * 4;
            let u = (x as f32 + 0.5) / W as f32;
            let m = smoothstep(p - soft, p + soft, u);
            out[i] = img[i];
            out[i + 1] = img[i + 1];
            out[i + 2] = img[i + 2];
            out[i + 3] = to8(m);
        }
    }
    out
}

/// Error statistics between a produced and a reference RGBA frame over the given channels.
#[derive(Default, Clone, Copy)]
struct Err8 {
    max: i32,
    mean: f64,
    over_tol: u64,
    n: u64,
}

fn compare(
    out: &[u8],
    reference: &[u8],
    channels: &[usize],
    region: impl Fn(usize, usize) -> bool,
) -> Err8 {
    let mut e = Err8::default();
    let mut sum = 0f64;
    for y in 0..H {
        for x in 0..W {
            if !region(x, y) {
                continue;
            }
            let i = (y * W + x) * 4;
            for &c in channels {
                let d = (out[i + c] as i32 - reference[i + c] as i32).abs();
                e.max = e.max.max(d);
                sum += d as f64;
                if d > TOL {
                    e.over_tol += 1;
                }
                e.n += 1;
            }
        }
    }
    e.mean = if e.n > 0 { sum / e.n as f64 } else { 0.0 };
    e
}

fn fmt_err(e: &Err8) -> String {
    format!(
        "max {:>3}/255, mean {:.4}/255, values beyond ±2: {} of {}",
        e.max, e.mean, e.over_tol, e.n
    )
}

// ---------------------------------------------------------------------------
// Mixer plumbing
// ---------------------------------------------------------------------------

struct Mix {
    pipeline: gst::Pipeline,
    mixer: gst::Element,
    sink: gst_app::AppSink,
}

/// `glvideomixer ! capsfilter(<out_format> 1920x1080@50) ! appsink`, with the given background.
fn new_mix(background: &str, out_format: &str) -> Result<Mix> {
    let pipeline = gst::Pipeline::new();
    let mixer = make_el("glvideomixer", "mixer")?;
    mixer.set_property_from_str("background", background);
    let cf = make_el("capsfilter", "out-caps")?;
    cf.set_property("caps", caps_for(out_format, FPS));
    let sink = appsink()?;
    let sink_el: gst::Element = sink.clone().upcast();
    pipeline.add_many([&mixer, &cf, &sink_el])?;
    gst::Element::link_many([&mixer, &cf, &sink_el])?;
    Ok(Mix {
        pipeline,
        mixer,
        sink,
    })
}

/// Request a sink pad and link the last element of a layer chain to it, placed in output pixels.
fn link_layer(
    mix: &Mix,
    last: &gst::Element,
    zorder: u32,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<gst::Pad> {
    let pad = mix
        .mixer
        .request_pad_simple("sink_%u")
        .ok_or_else(|| anyhow!("no sink_%u pad"))?;
    pad.set_property("zorder", zorder);
    pad.set_property("xpos", x);
    pad.set_property("ypos", y);
    pad.set_property("width", w);
    pad.set_property("height", h);
    pad.set_property("alpha", 1.0f64);
    last.static_pad("src")
        .ok_or_else(|| anyhow!("no src pad on {}", last.name()))?
        .link(&pad)
        .map_err(|e| anyhow!("link to mixer: {e:?}"))?;
    Ok(pad)
}

/// A layer chain `appsrc ! [elements] `, added to the pipeline. Returns the source and the last element.
fn layer_chain(
    mix: &Mix,
    name: &str,
    middle: Vec<gst::Element>,
) -> Result<(gst_app::AppSrc, gst::Element)> {
    let src = appsrc(name)?;
    let src_el: gst::Element = src.clone().upcast();
    let mut chain = vec![src_el.clone()];
    chain.extend(middle);
    mix.pipeline.add_many(chain.iter())?;
    gst::Element::link_many(chain.iter())?;
    let last = chain.last().unwrap().clone();
    Ok((src, last))
}

/// Process one image through a single chain `appsrc ! middle… ! appsink` (no mixer). Returns the frames.
fn run_single(img: &[u8], middle: Vec<gst::Element>, frames: u64) -> Result<Vec<Vec<u8>>> {
    let pipeline = gst::Pipeline::new();
    let sink = appsink()?;
    sink.set_property("caps", caps_for("RGBA", FPS));
    let src = appsrc("single-src")?;
    let mut chain: Vec<gst::Element> = vec![src.clone().upcast()];
    chain.extend(middle);
    chain.push(sink.clone().upcast());
    pipeline.add_many(chain.iter())?;
    gst::Element::link_many(chain.iter())?;
    push_frames(&src, img, frames)?;
    let mut out = Vec::new();
    run_to_eos(&pipeline, &sink, |s| {
        out.push(rgba_of(s)?);
        Ok(())
    })?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

fn run_probe() -> Result<()> {
    println!("GStreamer {}", gst::version_string());
    let img = make_image(1);
    let sh = shader(
        "probe-shader",
        FRAG_GAIN,
        uniforms("u").field("gain", 0.5f32).build(),
    )?;
    let pl = gst::Pipeline::new();
    let src = appsrc("probe-src")?;
    let sink = appsink()?;
    sink.set_property("caps", caps_for("RGBA", FPS));
    let chain: Vec<gst::Element> = vec![
        src.clone().upcast(),
        make_el("glupload", "probe-up")?,
        sh.clone(),
        make_el("gldownload", "probe-dl")?,
        sink.clone().upcast(),
    ];
    pl.add_many(chain.iter())?;
    gst::Element::link_many(chain.iter())?;
    push_frames(&src, &img, 1)?;
    let mut out: Option<Vec<u8>> = None;
    let mut g: Option<GlInfo> = None;
    run_to_eos(&pl, &sink, |s| {
        if out.is_none() {
            g = Some(gl_info(&sh)?);
            out = Some(rgba_of(s)?);
        }
        Ok(())
    })?;
    if let Some(g) = &g {
        print_gl("glshader context", g);
    }
    let out = out.ok_or_else(|| anyhow!("no output"))?;
    let (mut same, mut flipped, mut n, mut max_err) = (0u64, 0u64, 0u64, 0i32);
    for y in (0..H).step_by(7) {
        for x in (0..W).step_by(7) {
            for c in 0..3 {
                let i = (y * W + x) * 4 + c;
                let j = ((H - 1 - y) * W + x) * 4 + c;
                let exp = (img[i] as f32 * 0.5).round() as i32;
                let got = out[i] as i32;
                max_err = max_err.max((got - exp).abs());
                if (got - exp).abs() <= TOL {
                    same += 1;
                }
                if (out[j] as i32 - exp).abs() <= TOL {
                    flipped += 1;
                }
                n += 1;
            }
        }
    }
    println!(
        "probe: gain=0.5 pass, upright matches {same}/{n} (max err {max_err}/255), vertically flipped matches {flipped}/{n}"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Formats the mixer's sink pads accept from system memory
// ---------------------------------------------------------------------------

fn run_formats() -> Result<()> {
    println!("== formats: glvideomixer sink pads, system memory ==");
    let m = make_el("glvideomixer", "fmt-mixer")?;
    let tmpl = m
        .pad_template("sink_%u")
        .ok_or_else(|| anyhow!("no sink_%u template"))?;
    let caps = tmpl.caps();
    let mut template_formats: Vec<String> = Vec::new();
    for (s, features) in caps.iter_with_features() {
        let sys = !features.contains("memory:GLMemory")
            && !features.contains("memory:DMABuf")
            && s.name() == "video/x-raw";
        if !sys {
            continue;
        }
        if let Ok(f) = s.get::<String>("format") {
            template_formats.push(f);
        } else if let Ok(list) = s.get::<gst::List>("format") {
            for v in list.iter() {
                if let Ok(f) = v.get::<String>() {
                    template_formats.push(f);
                }
            }
        }
    }
    template_formats.sort();
    template_formats.dedup();
    println!(
        "template (system memory, {} formats): {}",
        template_formats.len(),
        template_formats.join(" ")
    );
    // Negotiate each format for real: one frame through appsrc -> glvideomixer -> appsink.
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    for f in &template_formats {
        if gst_video::VideoFormat::from_string(f) == gst_video::VideoFormat::Unknown {
            rejected.push(format!("{f}(unknown)"));
            continue;
        }
        let info = match gst_video::VideoInfo::builder(
            gst_video::VideoFormat::from_string(f),
            W as u32,
            H as u32,
        )
        .fps(gst::Fraction::new(FPS, 1))
        .build()
        {
            Ok(i) => i,
            Err(_) => {
                rejected.push(format!("{f}(no info)"));
                continue;
            }
        };
        let pipeline = gst::Pipeline::new();
        let mix_m = make_el("glvideomixer", "fm")?;
        let cf = make_el("capsfilter", "fc")?;
        cf.set_property("caps", caps_for("RGBA", FPS));
        let sink = appsink()?;
        let sink_el: gst::Element = sink.clone().upcast();
        let src = gst::ElementFactory::make("appsrc")
            .name("fsrc")
            .property("caps", info.to_caps().map_err(|e| anyhow!("{e}"))?)
            .property("format", gst::Format::Time)
            .property("is-live", false)
            .build()?
            .dynamic_cast::<gst_app::AppSrc>()
            .map_err(|_| anyhow!("cast"))?;
        let src_el: gst::Element = src.clone().upcast();
        pipeline.add_many([&src_el, &mix_m, &cf, &sink_el])?;
        gst::Element::link_many([&src_el, &mix_m])?;
        gst::Element::link_many([&mix_m, &cf, &sink_el])?;
        let buf = gst::Buffer::from_mut_slice(vec![0u8; info.size()]);
        let mut buf = buf;
        buf.get_mut().unwrap().set_pts(gst::ClockTime::ZERO);
        src.push_buffer(buf).map_err(|e| anyhow!("{e:?}"))?;
        src.end_of_stream().map_err(|e| anyhow!("{e:?}"))?;
        let res = pipeline.set_state(gst::State::Playing);
        let mut got = 0;
        let mut ok = res.is_ok();
        if ok {
            while let Some(_s) = sink.try_pull_sample(gst::ClockTime::from_seconds(5)) {
                got += 1;
            }
        }
        let problems = bus_problems(&pipeline);
        pipeline.set_state(gst::State::Null).ok();
        if !problems.is_empty() || got == 0 {
            ok = false;
        }
        if ok {
            accepted.push(f.clone());
        } else {
            rejected.push(f.clone());
        }
    }
    println!(
        "accepted by the bin from system memory ({}): {}",
        accepted.len(),
        accepted.join(" ")
    );
    println!("rejected ({}): {}", rejected.len(), rejected.join(" "));
    let layer_caps = ["RGBA", "BGRA", "NV12", "I420"];
    let verdict: Vec<String> = layer_caps
        .iter()
        .map(|f| {
            format!(
                "{f}={}",
                if accepted.iter().any(|a| a == f) {
                    "yes"
                } else {
                    "no"
                }
            )
        })
        .collect();
    println!("LAYER_CAPS (graphs.js) formats: {}", verdict.join(" "));
    Ok(())
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn stat_line(name: &str, mut v: Vec<f64>) -> String {
    if v.is_empty() {
        return format!("{name}: no samples");
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    format!(
        "{name}: mean {:.2}, p50 {:.2}, p95 {:.2}, max {:.2} ms ({} samples)",
        mean,
        pct(&v, 0.5),
        pct(&v, 0.95),
        v[v.len() - 1],
        v.len()
    )
}

fn verdict(ok: bool) -> &'static str {
    if ok { "PASS" } else { "FAIL" }
}

// ---------------------------------------------------------------------------
// Workload A: eight live inputs decoded from files, on the pipeline clock
// ---------------------------------------------------------------------------

fn workload_a(decoder: &str, out_format: &str, seconds: u64, latency_ms: u64) -> Result<bool> {
    println!(
        "== A: 8 live 1920x1080@50 inputs decoded by {decoder} from files, glvideomixer -> capsfilter {out_format} 1920x1080@50, {seconds} s on the clock"
    );
    let mix = new_mix("checker", out_format)?;
    // Live mode (the paced inputs make the aggregator live): the `latency` property is its slack for late inputs.
    mix.mixer.set_property("latency", latency_ms * 1_000_000);
    println!("  mixer latency property: {latency_ms} ms");
    let inputs: Arc<Mutex<Vec<Vec<u64>>>> = Arc::new(Mutex::new(vec![Vec::new(); 8]));
    let only: Option<usize> = std::env::var("S1_ONLY").ok().and_then(|v| v.parse().ok());
    for i in 0..8usize {
        if only.is_some_and(|o| o != i) {
            continue;
        }
        let filesrc = make_el("filesrc", &format!("file{i}"))?;
        filesrc.set_property("location", format!("{SRC_DIR}/src{i}.mp4"));
        let demux = make_el("qtdemux", &format!("demux{i}"))?;
        let parser = make_el("h264parse", &format!("parse{i}"))?;
        let dec = make_el(decoder, &format!("dec{i}"))?;
        let pace = make_el("identity", &format!("pace{i}"))?;
        pace.set_property("sync", true);
        mix.pipeline
            .add_many([&filesrc, &demux, &parser, &dec, &pace])?;
        filesrc.link(&demux)?;
        parser.link(&dec)?;
        dec.link(&pace)?;
        let p = parser.clone();
        demux.connect_pad_added(move |_, pad| {
            if pad.name().starts_with("video") {
                if let Some(sp) = p.static_pad("sink") {
                    if !sp.is_linked() {
                        let _ = pad.link(&sp);
                    }
                }
            }
        });
        link_layer(&mix, &pace, i as u32, 0, 0, W as i32, H as i32)?;
        let store = inputs.clone();
        pace.static_pad("src")
            .ok_or_else(|| anyhow!("no pace src"))?
            .add_probe(gst::PadProbeType::BUFFER, move |_pad, info| {
                if let Some(buf) = info.buffer() {
                    if let Some(pts) = buf.pts() {
                        store.lock().unwrap()[i].push(pts.nseconds());
                    }
                }
                gst::PadProbeReturn::Ok
            });
    }
    let cpu0 = cpu_seconds();
    let t0 = Instant::now();
    mix.pipeline
        .set_state(gst::State::Playing)
        .map_err(|e| anyhow!("set_state: {e:?}"))?;
    let mut out_pts: Vec<u64> = Vec::new();
    let mut lat_ms: Vec<(f64, f64)> = Vec::new(); // (wall seconds since start, latency)
    let mut qos = 0u64;
    let mut gl: Option<GlInfo> = None;
    let mut out_caps = String::new();
    let mut errors = Vec::new();
    // Run until the first frame at or after PTS `seconds` has arrived, so every frame of the window is in hand.
    let limit = seconds * 1_000_000_000;
    let mut reached_end = false;
    let mut last_frame = Instant::now();
    while !reached_end && t0.elapsed() < Duration::from_secs(seconds + 3) {
        match mix.sink.try_pull_sample(gst::ClockTime::from_mseconds(100)) {
            Some(s) => {
                last_frame = Instant::now();
                if gl.is_none() {
                    gl = Some(gl_info(&mix.mixer)?);
                    out_caps = s.caps().map(|c| c.to_string()).unwrap_or_default();
                }
                if let Some(buf) = s.buffer() {
                    if let Some(pts) = buf.pts() {
                        if pts.nseconds() >= limit {
                            reached_end = true;
                        }
                        if out_pts.len() < 6 && std::env::var("S1_HASH").is_ok() {
                            let m = buf.map_readable()?;
                            let h = m.as_slice().iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
                                (h ^ *b as u64).wrapping_mul(0x100_0000_01b3)
                            });
                            println!(
                                "  hash out[{}] pts {:.0} ms fnv {h:016x}",
                                out_pts.len(),
                                pts.nseconds() as f64 / 1e6
                            );
                        }
                        out_pts.push(pts.nseconds());
                        if let Some(now) = mix.pipeline.current_running_time() {
                            let lat = (now.nseconds() as f64 - pts.nseconds() as f64) / 1e6;
                            lat_ms.push((t0.elapsed().as_secs_f64(), lat));
                        }
                    }
                }
            }
            None => {
                if mix.sink.is_eos() || last_frame.elapsed() > Duration::from_secs(3) {
                    break;
                }
            }
        }
        if let Some(bus) = mix.pipeline.bus() {
            while let Some(m) = bus.pop_filtered(&[gst::MessageType::Qos]) {
                let _ = m;
                qos += 1;
            }
            for e in bus_problems(&mix.pipeline) {
                errors.push(e);
            }
        }
    }
    let wall = t0.elapsed().as_secs_f64();
    let cpu = cpu_seconds() - cpu0;
    let running = mix
        .pipeline
        .current_running_time()
        .map(|t| t.nseconds())
        .unwrap_or(0);
    mix.pipeline.set_state(gst::State::Null).ok();
    for e in &errors {
        println!("  bus: {e}");
    }

    // Analysis: frames with PTS in [0, seconds) on the output timeline, and every input's timeline.
    let frames: Vec<u64> = out_pts.iter().copied().filter(|&p| p < limit).collect();
    let expected = seconds * FPS as u64;
    let (gaps_missing, max_gap) = slot_gaps(&frames);
    let inputs = inputs.lock().unwrap().clone();
    let mut per_input = Vec::new();
    let mut inputs_ok = true;
    for (i, v) in inputs.iter().enumerate() {
        let in_window: Vec<u64> = v.iter().copied().filter(|&p| p < limit).collect();
        let (missing, _) = slot_gaps(&in_window);
        if in_window.len() as u64 != expected || missing != 0 {
            inputs_ok = false;
        }
        per_input.push(format!("in{i}={}/{}", in_window.len(), missing));
    }
    let fps_wall = frames.len() as f64 / seconds as f64;
    let within = (frames.len() as i64 - expected as i64).abs() as f64 / expected as f64 <= 0.005;
    let lat: Vec<f64> = lat_ms.iter().map(|x| x.1).collect();
    let early: Vec<f64> = lat_ms.iter().filter(|x| x.0 < 5.0).map(|x| x.1).collect();
    let late: Vec<f64> = lat_ms
        .iter()
        .filter(|x| x.0 >= seconds as f64 - 5.0)
        .map(|x| x.1)
        .collect();
    println!(
        "  wall {:.2} s, pipeline running time {:.2} s",
        wall,
        running as f64 / 1e9
    );
    println!(
        "  output frames with PTS < {seconds} s: {} (expected {expected}; 50 fps within 0.5% = {}..{}); wall-clock rate {:.3} fps",
        frames.len(),
        expected * 995 / 1000,
        expected * 1005 / 1000,
        fps_wall
    );
    println!(
        "  output timeline: missing 20 ms slots {gaps_missing}, max PTS gap {max_gap} frame(s), first PTS {:?}, last PTS {:?}",
        frames.first(),
        frames.last()
    );
    println!(
        "  inputs (frames/missing slots, PTS < {seconds} s): {}",
        per_input.join(" ")
    );
    println!("  QoS messages on the bus: {qos}");
    println!(
        "  CPU: {:.2} s user+sys over {:.2} s wall = {:.0}% of one core ({:.1} cores)",
        cpu,
        wall,
        100.0 * cpu / wall,
        cpu / wall
    );
    println!(
        "  {}",
        stat_line("latency (running time at arrival - PTS)", lat)
    );
    println!("  {}", stat_line("  first 5 s", early));
    println!("  {}", stat_line("  last 5 s", late));
    println!(
        "  first output PTS (ms): {:?}",
        frames
            .iter()
            .take(6)
            .map(|p| *p as f64 / 1e6)
            .collect::<Vec<_>>()
    );
    for (i, v) in inputs.iter().enumerate().take(2) {
        println!(
            "  in{i} first PTS (ms): {:?}, last (ms): {:?}",
            v.iter()
                .take(4)
                .map(|p| *p as f64 / 1e6)
                .collect::<Vec<_>>(),
            v.last().map(|p| *p as f64 / 1e6)
        );
    }
    println!("  output caps: {out_caps}");
    if let Some(g) = &gl {
        print_gl("mixer context (A6)", g);
    }
    let ok = within && gaps_missing == 0 && inputs_ok;
    println!(
        "  CRITERION 1 (every frame arrives, 50 fps within 0.5%, no drops): {}",
        verdict(ok)
    );
    Ok(ok)
}

/// Missing 20 ms slots between the first and last PTS of a sorted timeline, and the largest step in frames.
fn slot_gaps(pts: &[u64]) -> (u64, u64) {
    let mut missing = 0u64;
    let mut max_gap = 0u64;
    for w in pts.windows(2) {
        let d = w[1].saturating_sub(w[0]);
        let steps = (d + FRAME_NS / 2) / FRAME_NS;
        max_gap = max_gap.max(steps);
        if steps > 1 {
            missing += steps - 1;
        }
    }
    (missing, max_gap)
}

// ---------------------------------------------------------------------------
// Workload B: crop + levels + luma key (four layers) and a wipe mask (fifth layer)
// ---------------------------------------------------------------------------

fn layer_params() -> [LevelsKey; 4] {
    [
        LevelsKey {
            crop: [0.0, 0.0, 1.0, 1.0],
            bright: 0.05,
            contrast: 1.1,
            sat: 0.9,
            gam: 1.2,
            in_min: 0.05,
            in_max: 0.95,
            out_min: 0.0,
            out_max: 1.0,
            key_sim: 0.2,
            key_smooth: 0.15,
            key_clip: 0.0,
            key_gain: 1.0,
            key_invert: 0.0,
        },
        LevelsKey {
            crop: [0.1, 0.05, 0.9, 0.95],
            bright: -0.1,
            contrast: 0.8,
            sat: 1.3,
            gam: 0.8,
            in_min: 0.0,
            in_max: 1.0,
            out_min: 0.1,
            out_max: 0.9,
            key_sim: 0.5,
            key_smooth: 0.1,
            key_clip: 0.1,
            key_gain: 1.2,
            key_invert: 1.0,
        },
        LevelsKey {
            crop: [0.0, 0.0, 0.5, 1.0],
            bright: 0.0,
            contrast: 1.0,
            sat: 1.0,
            gam: 1.0,
            in_min: 0.2,
            in_max: 0.8,
            out_min: 0.0,
            out_max: 1.0,
            key_sim: 0.3,
            key_smooth: 0.2,
            key_clip: 0.0,
            key_gain: 0.8,
            key_invert: 0.0,
        },
        LevelsKey {
            crop: [0.25, 0.25, 0.75, 0.75],
            bright: 0.0,
            contrast: 1.5,
            sat: 0.5,
            gam: 2.0,
            in_min: 0.1,
            in_max: 0.9,
            out_min: 0.0,
            out_max: 1.0,
            key_sim: 0.1,
            key_smooth: 0.05,
            key_clip: 0.2,
            key_gain: 1.5,
            key_invert: 0.0,
        },
    ]
}

const WIPE_P: f32 = 0.4;
const WIPE_SOFT: f32 = 0.1;

fn wipe_shader(name: &str) -> Result<gst::Element> {
    shader(
        name,
        FRAG_WIPE,
        uniforms("wipe")
            .field("wipe_p", WIPE_P)
            .field("wipe_soft", WIPE_SOFT)
            .build(),
    )
}

fn workload_b() -> Result<bool> {
    println!(
        "== B: crop + levels + luma key (layers 0-3), wipe mask (layer 4); each pass vs CPU, then mixed"
    );
    let params = layer_params();
    let imgs: Vec<Vec<u8>> = (0..5).map(|i| make_image(100 + i as u32)).collect();
    let mut refs: Vec<Vec<u8>> = Vec::new();
    let mut pass_ok = true;
    // B1: every pass alone, glupload -> glshader -> gldownload, against the CPU reference of the same input.
    for i in 0..4 {
        let sh = shader(
            &format!("pass{i}"),
            FRAG_CROP_LEVELS_KEY,
            params[i].uniforms(),
        )?;
        let out = run_single(
            &imgs[i],
            vec![
                make_el("glupload", &format!("up{i}"))?,
                sh,
                make_el("gldownload", &format!("dl{i}"))?,
            ],
            1,
        )?;
        let reference = cpu_levels_key(&imgs[i], &params[i]);
        let e = compare(&out[0], &reference, &[0, 1, 2, 3], |_, _| true);
        let ok = e.max <= TOL;
        pass_ok &= ok;
        println!(
            "  B1 layer {i} crop+levels+luma key: {} | {}",
            fmt_err(&e),
            verdict(ok)
        );
        refs.push(reference);
    }
    let sh = wipe_shader("wipe-pass")?;
    let out = run_single(
        &imgs[4],
        vec![
            make_el("glupload", "upw")?,
            sh,
            make_el("gldownload", "dlw")?,
        ],
        1,
    )?;
    let reference = cpu_wipe(&imgs[4], WIPE_P, WIPE_SOFT);
    let e = compare(&out[0], &reference, &[0, 1, 2, 3], |_, _| true);
    let ok = e.max <= TOL;
    pass_ok &= ok;
    println!(
        "  B1 layer 4 wipe mask (p={WIPE_P}, soft={WIPE_SOFT}): {} | {}",
        fmt_err(&e),
        verdict(ok)
    );
    refs.push(reference);

    // B2: the five passes in the mixer, normal blend in zorder 0..4 over black, against the CPU composite.
    let mix = new_mix("black", "RGBA")?;
    for i in 0..5usize {
        let sh = if i < 4 {
            shader(
                &format!("mpass{i}"),
                FRAG_CROP_LEVELS_KEY,
                params[i].uniforms(),
            )?
        } else {
            wipe_shader("mwipe")?
        };
        let (src, last) = layer_chain(
            &mix,
            &format!("blayer{i}"),
            vec![make_el("glupload", &format!("bup{i}"))?, sh],
        )?;
        push_frames(&src, &imgs[i], 2)?;
        link_layer(&mix, &last, i as u32, 0, 0, W as i32, H as i32)?;
    }
    let mut got: Option<Vec<u8>> = None;
    run_to_eos(&mix.pipeline, &mix.sink, |s| {
        if got.is_none() {
            got = Some(rgba_of(s)?);
        }
        Ok(())
    })?;
    let got = got.ok_or_else(|| anyhow!("no mixed output"))?;
    let mut comp = vec![0u8; W * H * 4];
    for i in 0..W * H {
        let p = i * 4;
        let mut d = [0u8; 3];
        for (k, dk) in d.iter_mut().enumerate() {
            *dk = 0;
            let _ = k;
        }
        for r in &refs {
            let a = r[p + 3] as f32 / 255.0;
            for k in 0..3 {
                let dv = d[k] as f32 / 255.0;
                let sv = r[p + k] as f32 / 255.0;
                d[k] = to8(a * sv + (1.0 - a) * dv);
            }
        }
        comp[p] = d[0];
        comp[p + 1] = d[1];
        comp[p + 2] = d[2];
        comp[p + 3] = 255;
    }
    let e = compare(&got, &comp, &[0, 1, 2], |_, _| true);
    let ok = e.max <= TOL;
    pass_ok &= ok;
    println!(
        "  B2 mixed five layers vs CPU composite: {} | {}",
        fmt_err(&e),
        verdict(ok)
    );
    println!(
        "  CRITERION 2 (each shader pass within ±2/255 of its CPU reference): {}",
        verdict(pass_ok)
    );
    Ok(pass_ok)
}

// ---------------------------------------------------------------------------
// Workload C: blend pairs, native (pad blend properties) and premultiplied (glshader + factor pairs)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum BlendMode {
    Normal,
    Add,
    Multiply,
    Screen,
}

impl BlendMode {
    const ALL: [BlendMode; 4] = [
        BlendMode::Normal,
        BlendMode::Add,
        BlendMode::Multiply,
        BlendMode::Screen,
    ];
    fn name(self) -> &'static str {
        match self {
            BlendMode::Normal => "normal",
            BlendMode::Add => "add",
            BlendMode::Multiply => "multiply",
            BlendMode::Screen => "screen",
        }
    }
    /// §2.4 native pair: (blend-function-src-rgb, blend-function-dst-rgb). Alpha factors stay at the defaults.
    fn native(self) -> (&'static str, &'static str) {
        match self {
            BlendMode::Normal => ("src-alpha", "one-minus-src-alpha"),
            BlendMode::Add => ("src-alpha", "one"),
            BlendMode::Multiply => ("dst-color", "one-minus-src-alpha"),
            BlendMode::Screen => ("src-alpha", "one-minus-src-color"),
        }
    }
    /// Premultiplied pair: the layer's colour already carries the opacity (colour * a), so the source factor is one.
    fn premult(self) -> (&'static str, &'static str) {
        match self {
            BlendMode::Normal => ("one", "one-minus-src-alpha"),
            BlendMode::Add => ("one", "one"),
            BlendMode::Multiply => ("dst-color", "one-minus-src-alpha"),
            BlendMode::Screen => ("one", "one-minus-src-color"),
        }
    }
    /// The reference formulas of §2.4 (per channel, 0..1): d = destination, s = source, a = opacity.
    fn reference(self, d: f32, s: f32, a: f32) -> f32 {
        match self {
            BlendMode::Normal => (1.0 - a) * d + a * s,
            BlendMode::Add => (d + a * s).min(1.0),
            BlendMode::Multiply => (1.0 - a) * d + a * (s * d),
            BlendMode::Screen => (1.0 - a) * d + a * (s + d - s * d),
        }
    }
}

/// Reference frame for a two-layer blend, quantized to 8 bits like the GPU's output.
fn blend_ref(mode: BlendMode, dst: &[u8], src: &[u8], a: f32) -> Vec<u8> {
    let mut out = vec![255u8; W * H * 4];
    for i in 0..W * H {
        let p = i * 4;
        for k in 0..3 {
            let d = dst[p + k] as f32 / 255.0;
            let s = src[p + k] as f32 / 255.0;
            out[p + k] = to8(mode.reference(d, s, a));
        }
    }
    out
}

struct BlendRun {
    err: Err8,
    factors: String,
}

fn run_blend(
    mode: BlendMode,
    opacity: f32,
    premult: bool,
    dst: &[u8],
    src: &[u8],
) -> Result<BlendRun> {
    let mix = new_mix("black", "RGBA")?;
    let (dst_src, dst_last) = layer_chain(&mix, "bdst", vec![])?;
    push_frames(&dst_src, dst, 1)?;
    link_layer(&mix, &dst_last, 0, 0, 0, W as i32, H as i32)?;
    let middle = if premult {
        vec![
            make_el("glupload", "bsup")?,
            shader(
                "premult",
                FRAG_PREMULT,
                uniforms("premult").field("opacity", opacity).build(),
            )?,
        ]
    } else {
        vec![]
    };
    let (src_src, src_last) = layer_chain(&mix, "bsrc", middle)?;
    push_frames(&src_src, src, 1)?;
    let pad = link_layer(&mix, &src_last, 1, 0, 0, W as i32, H as i32)?;
    let (sr, dr) = if premult {
        mode.premult()
    } else {
        mode.native()
    };
    pad.set_property("alpha", if premult { 1.0f64 } else { opacity as f64 });
    pad.set_property_from_str("blend-function-src-rgb", sr);
    pad.set_property_from_str("blend-function-dst-rgb", dr);
    let mut got: Option<Vec<u8>> = None;
    run_to_eos(&mix.pipeline, &mix.sink, |s| {
        if got.is_none() {
            got = Some(rgba_of(s)?);
        }
        Ok(())
    })?;
    let got = got.ok_or_else(|| anyhow!("no blend output"))?;
    let reference = blend_ref(mode, dst, src, opacity);
    let err = compare(&got, &reference, &[0, 1, 2], |_, _| true);
    Ok(BlendRun {
        err,
        factors: format!("src={sr} dst={dr}"),
    })
}

fn workload_c() -> Result<bool> {
    println!(
        "== C: blend pairs over an opaque destination; native pad blend and premultiplied glshader pass"
    );
    let dst = make_image(21);
    let src = make_image(22);
    let mut ok_all = true;
    let mut crit2 = true;
    for opacity in [1.0f32, 0.5] {
        for mode in BlendMode::ALL {
            let native = run_blend(mode, opacity, false, &dst, &src)?;
            let tol_ok = native.err.max <= TOL;
            let required = match (mode, opacity) {
                (BlendMode::Normal, _) | (BlendMode::Add, _) => true,
                (_, o) => o == 1.0,
            };
            if required {
                ok_all &= tol_ok;
            }
            println!(
                "  {:<8} opacity {:>3.0}% native [{}]: {} | {}{}",
                mode.name(),
                opacity * 100.0,
                native.factors,
                fmt_err(&native.err),
                if required {
                    verdict(tol_ok)
                } else {
                    "measured (not required below 100%)"
                },
                ""
            );
            if opacity < 1.0 {
                let pm = run_blend(mode, opacity, true, &dst, &src)?;
                let pm_ok = pm.err.max <= TOL;
                crit2 &= pm_ok;
                println!(
                    "  {:<8} opacity {:>3.0}% premultiplied [{}]: {} | {}",
                    mode.name(),
                    opacity * 100.0,
                    pm.factors,
                    fmt_err(&pm.err),
                    verdict(pm_ok)
                );
            }
        }
    }
    println!(
        "  CRITERION 3 (normal/add at 100% and 50%; multiply/screen at 100%): {}",
        verdict(ok_all)
    );
    println!("  premultiplied passes below 100%: {}", verdict(crit2));
    Ok(ok_all && crit2)
}

// ---------------------------------------------------------------------------
// Workload D: crop (pad properties vs shader) and rotation (gltransformation vs shader)
// ---------------------------------------------------------------------------

const CROP_L: i32 = 100;
const CROP_R: i32 = 50;
const CROP_T: i32 = 30;
const CROP_B: i32 = 50;
const CROP_X: i32 = 50;
const CROP_Y: i32 = 40;
const THETA_DEG: f32 = 25.0;

fn cpu_crop_ref(img: &[u8]) -> Vec<u8> {
    let (cw, ch) = (W as i32 - CROP_L - CROP_R, H as i32 - CROP_T - CROP_B);
    let mut out = vec![0u8; W * H * 4];
    for y in 0..H as i32 {
        for x in 0..W as i32 {
            let o = (y as usize * W + x as usize) * 4;
            out[o + 3] = 255;
            let (lx, ly) = (x - CROP_X, y - CROP_Y);
            if lx >= 0 && lx < cw && ly >= 0 && ly < ch {
                let sx = (lx + CROP_L) as usize;
                let sy = (ly + CROP_T) as usize;
                let i = (sy * W + sx) * 4;
                out[o..o + 3].copy_from_slice(&img[i..i + 3]);
            }
        }
    }
    out
}

/// Clockwise on screen by `theta` (y down), about the frame centre; bilinear; transparent outside.
fn cpu_rot_ref(img: &[u8], theta: f32) -> Vec<u8> {
    let (c, s) = (theta.cos(), theta.sin());
    let (cx, cy) = (W as f32 * 0.5, H as f32 * 0.5);
    let mut out = vec![0u8; W * H * 4];
    for y in 0..H {
        for x in 0..W {
            let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
            let qx = cx + c * dx + s * dy;
            let qy = cy - s * dx + c * dy;
            let inside = qx >= 0.0 && qx < W as f32 && qy >= 0.0 && qy < H as f32;
            if inside {
                let v = sample_bilinear(img, qx, qy);
                let o = (y * W + x) * 4;
                for k in 0..4 {
                    out[o + k] = to8(v[k]);
                }
            }
        }
    }
    out
}

/// Build one variant into a fresh mixer, return the input appsrc. Output is the 1920x1080 canvas.
type Variant = fn(&Mix) -> Result<gst_app::AppSrc>;

fn variant_crop_pad(mix: &Mix) -> Result<gst_app::AppSrc> {
    let (src, last) = layer_chain(mix, "dcrop-pad", vec![])?;
    let pad = link_layer(
        mix,
        &last,
        0,
        CROP_X,
        CROP_Y,
        W as i32 - CROP_L - CROP_R,
        H as i32 - CROP_T - CROP_B,
    )?;
    pad.set_property("crop-left", CROP_L);
    pad.set_property("crop-right", CROP_R);
    pad.set_property("crop-top", CROP_T);
    pad.set_property("crop-bottom", CROP_B);
    Ok(src)
}

fn variant_crop_shader(mix: &Mix) -> Result<gst_app::AppSrc> {
    let sh = shader(
        "dcrop-sh",
        FRAG_CROP,
        uniforms("crop")
            .field("crop_x", CROP_L as f32)
            .field("crop_y", CROP_T as f32)
            .field("crop_w", (W as i32 - CROP_L - CROP_R) as f32)
            .field("crop_h", (H as i32 - CROP_T - CROP_B) as f32)
            .build(),
    )?;
    let (src, last) = layer_chain(
        mix,
        "dcrop-sh-src",
        vec![make_el("glupload", "dcrop-up")?, sh],
    )?;
    link_layer(mix, &last, 0, CROP_X, CROP_Y, W as i32, H as i32)?;
    Ok(src)
}

/// gltransformation with rotation-z = `deg` (its positive direction is counter-clockwise on screen).
fn rot_gl(mix: &Mix, name: &str, deg: f32) -> Result<gst_app::AppSrc> {
    let t = make_el("gltransformation", &format!("{name}-t"))?;
    t.set_property("rotation-z", deg);
    t.set_property("ortho", true);
    let (src, last) = layer_chain(
        mix,
        &format!("{name}-src"),
        vec![make_el("glupload", &format!("{name}-up"))?, t],
    )?;
    link_layer(mix, &last, 0, 0, 0, W as i32, H as i32)?;
    Ok(src)
}

/// Clockwise by THETA_DEG on screen: rotation-z = -THETA_DEG.
fn variant_rot_gl_cw(mix: &Mix) -> Result<gst_app::AppSrc> {
    rot_gl(mix, "drot-cw", -THETA_DEG)
}

/// Counter-clockwise by THETA_DEG on screen: rotation-z = +THETA_DEG (the sign check).
fn variant_rot_gl_ccw(mix: &Mix) -> Result<gst_app::AppSrc> {
    rot_gl(mix, "drot-ccw", THETA_DEG)
}

fn variant_rot_shader(mix: &Mix) -> Result<gst_app::AppSrc> {
    let th = THETA_DEG.to_radians();
    let sh = shader(
        "drot-sh",
        FRAG_ROT,
        uniforms("rot")
            .field("rot_c", th.cos())
            .field("rot_s", th.sin())
            .build(),
    )?;
    let (src, last) = layer_chain(
        mix,
        "drot-sh-src",
        vec![make_el("glupload", "drot-sup")?, sh],
    )?;
    link_layer(mix, &last, 0, 0, 0, W as i32, H as i32)?;
    Ok(src)
}

fn build_mix_variant(build: Variant, img: &[u8], frames: u64) -> Result<(Mix, Vec<u8>)> {
    let mix = new_mix("black", "RGBA")?;
    let src = build(&mix)?;
    push_frames(&src, img, frames)?;
    let mut got: Option<Vec<u8>> = None;
    run_to_eos(&mix.pipeline, &mix.sink, |s| {
        if got.is_none() {
            got = Some(rgba_of(s)?);
        }
        Ok(())
    })?;
    Ok((mix, got.ok_or_else(|| anyhow!("no output"))?))
}

/// Run `frames` frames through a variant from a feeder thread; return (wall s, cpu s, frames out).
fn timed_variant(build: Variant, img: Arc<Vec<u8>>, frames: u64) -> Result<(f64, f64, u64)> {
    let mix = new_mix("black", "RGBA")?;
    let src = build(&mix)?;
    let feeder = feed_bounded(&src, img, frames);
    let cpu0 = cpu_seconds();
    let t0 = Instant::now();
    let n = run_to_eos(&mix.pipeline, &mix.sink, |_| Ok(()))?;
    let wall = t0.elapsed().as_secs_f64();
    let cpu = cpu_seconds() - cpu0;
    feeder.join().map_err(|_| anyhow!("feeder panicked"))??;
    Ok((wall, cpu, n))
}

fn compare_rgb(name: &str, got: &[u8], reference: &[u8]) -> (Err8, Err8, bool) {
    let all = compare(got, reference, &[0, 1, 2], |_, _| true);
    // Interior: pixels at least 2 px from every edge of the output, where bilinear edge clamping does not apply.
    let interior = compare(got, reference, &[0, 1, 2], |x, y| {
        x >= 2 && y >= 2 && x + 2 < W && y + 2 < H
    });
    let _ = name;
    let ok = all.max <= TOL;
    (all, interior, ok)
}

fn workload_d() -> Result<bool> {
    println!(
        "== D: crop by pad properties vs in a shader; rotation by gltransformation vs in a shader"
    );
    let img = make_image(31);
    let img_arc = Arc::new(img.clone());

    // Crop, one frame each, against the exact integer crop of the source.
    let crop_ref = cpu_crop_ref(&img);
    let (mix_a, out_a) = build_mix_variant(variant_crop_pad, &img, 1)?;
    drop(mix_a);
    let (all_a, _, _) = compare_rgb("crop pad", &out_a, &crop_ref);
    let ok_a = all_a.max <= TOL;
    println!(
        "  D crop, pad crop-left/right/top/bottom: {} | {}",
        fmt_err(&all_a),
        verdict(ok_a)
    );
    let (mix_b, out_b) = build_mix_variant(variant_crop_shader, &img, 1)?;
    drop(mix_b);
    let (all_b, _, _) = compare_rgb("crop shader", &out_b, &crop_ref);
    let ok_b = all_b.max <= TOL;
    println!(
        "  D crop, same box in a glshader pass: {} | {}",
        fmt_err(&all_b),
        verdict(ok_b)
    );
    let crop_ok = ok_a && ok_b;

    // Rotation, one frame each. The reference is clockwise by THETA_DEG on screen (A4), about the frame centre.
    let rot_cw = cpu_rot_ref(&img, THETA_DEG.to_radians());
    let rot_ccw = cpu_rot_ref(&img, -THETA_DEG.to_radians());
    let (mix_c, out_c) = build_mix_variant(variant_rot_shader, &img, 1)?;
    drop(mix_c);
    let (all_c, int_c, _) = compare_rgb("rot shader", &out_c, &rot_cw);
    let ok_c = all_c.max <= TOL;
    println!(
        "  D rotation {THETA_DEG} deg clockwise, glshader pass: {} | interior {}",
        fmt_err(&all_c),
        fmt_err(&int_c)
    );
    println!("    -> {}", verdict(ok_c));
    let (mix_d, out_d) = build_mix_variant(variant_rot_gl_cw, &img, 1)?;
    drop(mix_d);
    let (all_d, int_d, _) = compare_rgb("rot gl cw", &out_d, &rot_cw);
    let ok_d = all_d.max <= TOL;
    println!(
        "  D rotation {THETA_DEG} deg clockwise, gltransformation rotation-z=-{THETA_DEG} ortho=true: {} | interior {}",
        fmt_err(&all_d),
        fmt_err(&int_d)
    );
    println!("    -> {}", verdict(ok_d));
    let (mix_e, out_e) = build_mix_variant(variant_rot_gl_ccw, &img, 1)?;
    drop(mix_e);
    let (all_e_cw, _, _) = compare_rgb("rot gl ccw vs cw", &out_e, &rot_cw);
    let (all_e_ccw, _, _) = compare_rgb("rot gl ccw vs ccw", &out_e, &rot_ccw);
    println!(
        "  sign check: gltransformation rotation-z=+{THETA_DEG}: vs clockwise {} | vs counter-clockwise {}",
        fmt_err(&all_e_cw),
        fmt_err(&all_e_ccw)
    );

    // Cost: the same frames through each variant, two runs each, from a feeder thread.
    let frames = 300u64;
    println!("  cost over {frames} frames, two runs each (wall s, CPU s, CPU ms per frame):");
    let mut costs: Vec<(&str, f64)> = Vec::new();
    for (name, v) in [
        ("crop, pad properties", variant_crop_pad as Variant),
        ("crop, glshader", variant_crop_shader as Variant),
        ("rotation, gltransformation", variant_rot_gl_cw as Variant),
        ("rotation, glshader", variant_rot_shader as Variant),
    ] {
        let mut runs = Vec::new();
        for _ in 0..2 {
            let (wall, cpu, n) = timed_variant(v, img_arc.clone(), frames)?;
            runs.push((wall, cpu, n));
        }
        let best = runs.iter().map(|r| r.1).fold(f64::MAX, f64::min);
        println!(
            "    {name:<28} run1 wall {:.2} s cpu {:.2} s | run2 wall {:.2} s cpu {:.2} s | best {:.2} ms/frame CPU, {} frames out",
            runs[0].0,
            runs[0].1,
            runs[1].0,
            runs[1].1,
            1000.0 * best / frames as f64,
            runs[0].2
        );
        costs.push((name, best));
    }
    let cheaper_crop = if costs[0].1 <= costs[1].1 {
        "pad properties"
    } else {
        "glshader"
    };
    let cheaper_rot = if costs[2].1 <= costs[3].1 {
        "gltransformation"
    } else {
        "glshader"
    };
    println!(
        "  crop: correct = {}; cheaper = {cheaper_crop} (CPU)",
        if ok_a && ok_b {
            "both within ±2/255"
        } else {
            "not both"
        }
    );
    println!(
        "  rotation: correct = {}; cheaper = {cheaper_rot} (CPU)",
        match (ok_c, ok_d) {
            (true, true) => "both within ±2/255",
            (true, false) => "glshader only",
            (false, true) => "gltransformation only",
            (false, false) => "neither within ±2/255",
        }
    );
    println!(
        "  CRITERION 4 (record; crop within ±2/255 in both forms): {}",
        verdict(crop_ok)
    );
    Ok(crop_ok)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

fn main() -> Result<()> {
    gst::init()?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = args.first().cloned().unwrap_or_else(|| "all".into());
    match mode.as_str() {
        "probe" => run_probe(),
        "formats" => run_formats(),
        "a" => {
            let decoder = args.get(1).cloned().unwrap_or_else(|| "avdec_h264".into());
            let fmt = args.get(2).cloned().unwrap_or_else(|| "RGBA".into());
            let secs: u64 = args.get(3).map(|s| s.parse()).transpose()?.unwrap_or(60);
            let lat: u64 = args.get(4).map(|s| s.parse()).transpose()?.unwrap_or(0);
            workload_a(&decoder, &fmt, secs, lat).map(|_| ())
        }
        "b" => workload_b().map(|_| ()),
        "c" => workload_c().map(|_| ()),
        "d" => workload_d().map(|_| ()),
        "all" => {
            run_probe()?;
            run_formats()?;
            workload_a("avdec_h264", "RGBA", 60, 0)?;
            workload_b()?;
            workload_c()?;
            workload_d()?;
            Ok(())
        }
        other => bail!("unknown mode {other}"),
    }
}
