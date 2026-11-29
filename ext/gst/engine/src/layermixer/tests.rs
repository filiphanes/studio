//! GPU and element tests of `layermixer` (T17 acceptance).
//!
//! **Reference frames.** `tests/ref/*.png` (in the engine folder) are the outputs of `ref_scenes()`,
//! generated once on hardware (Metal, Apple M5 Pro) by the ignored test `generate_refs`:
//!
//! ```text
//! LAYERMIXER_WRITE_REFS=1 cargo test layermixer::tests::generate_refs -- --ignored --nocapture
//! ```
//!
//! Change a scene → regenerate, and review the PNGs before committing them. `refs_match_on_hardware`
//! checks the `auto` adapter against them and `refs_match_on_software` the software adapter (WARP,
//! lavapipe, llvmpipe), both within ±2/255 per channel. A machine without a software adapter (macOS)
//! skips the software check with a message; set `LAYERMIXER_REQUIRE_SOFTWARE=1` (CI) to make a missing
//! software adapter fail instead. Likewise `LAYERMIXER_REQUIRE_GPU=1` fails the GPU tests on a machine
//! without any adapter. PNGs are read and written with GStreamer's `pngdec` / `pngenc` (plugins-good),
//! so the tests need no extra crate.

use std::sync::Once;

use glib::subclass::prelude::ObjectSubclassIsExt;
use gst::prelude::*;
use gst_video::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

use super::gpu;
use super::math::AdapterKind;

const W: u32 = 320;
const H: u32 = 180;
/// The tolerance between adapters (§3 T17): ±2/255 per channel.
const TOLERANCE: u8 = 2;

fn init() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        gst::init().expect("gst init");
        super::register().expect("register layermixer");
    });
}

fn require(var: &str) -> bool {
    std::env::var(var).is_ok_and(|v| v == "1")
}

/// Whether `selection` resolves to an adapter here; prints why a test is skipped when not.
fn adapter_or_skip(selection: &str, test: &str) -> bool {
    match gpu::resolve(selection) {
        Ok(desc) => selection != "software" || desc.kind == AdapterKind::Cpu,
        Err(err) => {
            let var = if selection == "software" {
                "LAYERMIXER_REQUIRE_SOFTWARE"
            } else {
                "LAYERMIXER_REQUIRE_GPU"
            };
            assert!(!require(var), "{test}: {var}=1 but {err}");
            eprintln!("SKIPPED {test}: adapter {selection:?} unavailable here ({err})");
            false
        }
    }
}

// ── test sources ──────────────────────────────────────────────────────────────────────────

/// A test card (opaque RGBA): white top-left, a red→blue ramp top-right, a green ramp bottom-left, a
/// checkerboard bottom-right, inside a 4 px magenta border.
fn card(w: u32, h: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        for x in 0..w {
            let (fx, fy) = (
                f64::from(x) / f64::from(w - 1),
                f64::from(y) / f64::from(h - 1),
            );
            let px: [u8; 4] = if x < 4 || y < 4 || x >= w - 4 || y >= h - 4 {
                [255, 0, 255, 255]
            } else if x < w / 2 && y < h / 2 {
                [255, 255, 255, 255]
            } else if y < h / 2 {
                let t = (fx - 0.5) * 2.0;
                [(255.0 * (1.0 - t)) as u8, 64, (255.0 * t) as u8, 255]
            } else if x < w / 2 {
                [0, (255.0 * (fy - 0.5) * 2.0) as u8, 40, 255]
            } else if ((x / 10) + (y / 10)) % 2 == 0 {
                [255, 200, 0, 255]
            } else {
                [0, 40, 80, 255]
            };
            out.extend_from_slice(&px);
        }
    }
    out
}

/// A smooth second source (opaque RGBA): red across, green down, blue the complement.
fn smooth(w: u32, h: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity((w * h * 4) as usize);
    for y in 0..h {
        for x in 0..w {
            let r = (255 * x / (w - 1)) as u8;
            let g = (255 * y / (h - 1)) as u8;
            let b = 255 - ((u32::from(r) + u32::from(g)) / 2) as u8;
            out.extend_from_slice(&[r, g, b, 255]);
        }
    }
    out
}

/// The test card with its left half at alpha 128.
fn card_half_alpha(w: u32, h: u32) -> Vec<u8> {
    let mut out = card(w, h);
    for (i, px) in out.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        if (i as u32 % w) < w / 2 {
            px[3] = 128;
        }
    }
    out
}

// ── scenes ────────────────────────────────────────────────────────────────────────────────

#[derive(Clone)]
enum Prop {
    D(f64),
    U(u32),
    E(&'static str),
}

#[derive(Clone)]
struct Input {
    pixels: Vec<u8>,
    /// The format the pad receives (`videoconvert` converts the RGBA pixels when it is not RGBA).
    format: &'static str,
    props: Vec<(&'static str, Prop)>,
}

fn input(pixels: Vec<u8>, props: Vec<(&'static str, Prop)>) -> Input {
    Input {
        pixels,
        format: "RGBA",
        props,
    }
}

#[derive(Clone)]
struct TweenCall {
    pad: usize,
    property: &'static str,
    to: f64,
    start_ms: u64,
    duration_ms: u64,
    easing: &'static str,
}

#[derive(Clone)]
struct Scene {
    name: &'static str,
    fps: i32,
    frames: u32,
    background: Option<u32>,
    inputs: Vec<Input>,
    tweens: Vec<TweenCall>,
    /// The output frames the scene keeps (indices; frame k has running time k / fps).
    pick: Vec<u32>,
    /// The mixer outputs NV12; the frames are its planes, tightly packed (Y, then UV).
    via_nv12: bool,
}

fn scene(name: &'static str, inputs: Vec<Input>) -> Scene {
    Scene {
        name,
        fps: 10,
        frames: 2,
        background: None,
        inputs,
        tweens: Vec::new(),
        pick: vec![0],
        via_nv12: false,
    }
}

fn centred_box(size: f64) -> Vec<(&'static str, Prop)> {
    vec![
        ("x", Prop::D(0.5)),
        ("y", Prop::D(0.5)),
        ("width", Prop::D(size)),
        ("height", Prop::D(size)),
        ("anchor-x", Prop::D(0.5)),
        ("anchor-y", Prop::D(0.5)),
    ]
}

fn with(
    mut props: Vec<(&'static str, Prop)>,
    more: &[(&'static str, Prop)],
) -> Vec<(&'static str, Prop)> {
    props.extend_from_slice(more);
    props
}

const DIP_COLOR: u32 = 0x3050_C0FF;

/// The tween scene: opacity 0 → 1 with easeOutCubic from 100 ms for 500 ms, at 20 fps; frames 4, 7
/// and 10 are running times 200, 350 and 500 ms = t 0.2, 0.5 and 0.8 of the tween.
const TWEEN_EASING: &str = "easeOutCubic";
const TWEEN_FRAMES: [(u32, f64); 3] = [(4, 0.2), (7, 0.5), (10, 0.8)];

fn tween_scene() -> Scene {
    Scene {
        fps: 20,
        frames: 12,
        tweens: vec![TweenCall {
            pad: 0,
            property: "opacity",
            to: 1.0,
            start_ms: 100,
            duration_ms: 500,
            easing: TWEEN_EASING,
        }],
        pick: TWEEN_FRAMES.iter().map(|(frame, _)| *frame).collect(),
        ..scene(
            "tween",
            vec![input(card(W, H), vec![("opacity", Prop::D(0.0))])],
        )
    }
}

fn transition_scene(name: &'static str, style: &'static str, position: f64) -> Scene {
    let a = input(
        card(W, H),
        vec![
            ("layer", Prop::U(1)),
            ("side", Prop::E("a")),
            ("transition-style", Prop::E(style)),
            ("transition-position", Prop::D(position)),
            ("transition-color", Prop::U(DIP_COLOR)),
        ],
    );
    let b = input(
        smooth(W, H),
        with(
            centred_box(0.8),
            &[("layer", Prop::U(1)), ("side", Prop::E("b"))],
        ),
    );
    scene(name, vec![a, b])
}

fn blend_scene(name: &'static str, blend: &'static str) -> Scene {
    scene(
        name,
        vec![
            input(smooth(W, H), vec![("layer", Prop::U(0))]),
            input(
                card(W, H),
                with(
                    centred_box(0.6),
                    &[("layer", Prop::U(1)), ("blend", Prop::E(blend))],
                ),
            ),
        ],
    )
}

/// The reference scenes of §3 T17: name → frames (a scene with several picked frames writes
/// `<name>-<i>.png`).
fn ref_scenes() -> Vec<Scene> {
    vec![
        scene("box", vec![input(card(W, H), centred_box(0.5))]),
        scene(
            "rotate45",
            vec![input(
                card(W, H),
                with(centred_box(0.5), &[("rotation", Prop::D(45.0))]),
            )],
        ),
        scene(
            "crop",
            vec![input(
                card(W, H),
                vec![
                    ("x", Prop::D(0.1)),
                    ("y", Prop::D(0.1)),
                    ("width", Prop::D(0.8)),
                    ("height", Prop::D(0.8)),
                    ("crop-left", Prop::D(0.1)),
                    ("crop-top", Prop::D(0.2)),
                    ("crop-right", Prop::D(0.25)),
                    ("crop-bottom", Prop::D(0.05)),
                ],
            )],
        ),
        blend_scene("blend-normal", "normal"),
        blend_scene("blend-add", "add"),
        blend_scene("blend-multiply", "multiply"),
        blend_scene("blend-screen", "screen"),
        transition_scene("mix-0.5", "mix", 0.5),
        transition_scene("dip-0.25", "dip", 0.25),
        transition_scene("dip-0.75", "dip", 0.75),
        tween_scene(),
    ]
}

fn ref_name(scene: &Scene, i: usize) -> String {
    if scene.pick.len() == 1 {
        scene.name.to_string()
    } else {
        format!("{}-{}", scene.name, i)
    }
}

fn ref_path(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/ref")
        .join(format!("{name}.png"))
}

// ── running a scene ───────────────────────────────────────────────────────────────────────

fn rgba_caps(fps: i32) -> gst::Caps {
    gst::Caps::builder("video/x-raw")
        .field("format", "RGBA")
        .field("width", W as i32)
        .field("height", H as i32)
        .field("framerate", gst::Fraction::new(fps, 1))
        .build()
}

fn bus_error(pipeline: &gst::Pipeline) -> Option<String> {
    let bus = pipeline.bus()?;
    while let Some(msg) = bus.pop_filtered(&[gst::MessageType::Error]) {
        if let gst::MessageView::Error(e) = msg.view() {
            return Some(format!("{} ({})", e.error(), e.debug().unwrap_or_default()));
        }
    }
    None
}

/// Tightly packed RGBA bytes of a sample.
fn sample_rgba(sample: &gst::Sample) -> Vec<u8> {
    let info = gst_video::VideoInfo::from_caps(sample.caps().unwrap()).unwrap();
    let buffer = sample.buffer().unwrap();
    let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(buffer, &info).unwrap();
    let stride = frame.plane_stride()[0] as usize;
    let data = frame.plane_data(0).unwrap();
    let row = info.width() as usize * 4;
    (0..info.height() as usize)
        .flat_map(|y| data[y * stride..y * stride + row].iter().copied())
        .collect()
}

/// Runs a scene through `appsrc… → layermixer → capsfilter → appsink` and returns the picked
/// frames as tightly packed bytes (RGBA, or NV12 planes). An error (from the element or the pipeline) is the message text.
fn run(scene: &Scene, adapter: &str) -> Result<Vec<Vec<u8>>, String> {
    init();
    let pipeline = gst::Pipeline::default();
    let mixer = gst::ElementFactory::make("layermixer")
        .property("adapter", adapter)
        .build()
        .map_err(|e| e.to_string())?;
    if let Some(bg) = scene.background {
        mixer.set_property("background", bg);
    }
    pipeline.add(&mixer).unwrap();
    let frame_ns = 1_000_000_000u64 / scene.fps as u64;
    let mut pads = Vec::new();
    for inp in &scene.inputs {
        let src = gst_app::AppSrc::builder()
            .caps(&rgba_caps(scene.fps))
            .format(gst::Format::Time)
            .build();
        pipeline.add(&src).unwrap();
        let mut last: gst::Element = src.clone().upcast();
        if inp.format != "RGBA" {
            let convert = gst::ElementFactory::make("videoconvert").build().unwrap();
            let filter = gst::ElementFactory::make("capsfilter")
                .property(
                    "caps",
                    gst::Caps::builder("video/x-raw")
                        .field("format", inp.format)
                        .build(),
                )
                .build()
                .unwrap();
            pipeline.add_many([&convert, &filter]).unwrap();
            gst::Element::link_many([&last, &convert, &filter]).unwrap();
            last = filter;
        }
        let pad = mixer.request_pad_simple("sink_%u").unwrap();
        for (name, value) in &inp.props {
            match value {
                Prop::D(v) => pad.set_property(name, *v),
                Prop::U(v) => pad.set_property(name, *v),
                Prop::E(v) => pad.set_property_from_str(name, v),
            }
        }
        last.static_pad("src").unwrap().link(&pad).unwrap();
        for i in 0..u64::from(scene.frames) {
            let mut buffer = gst::Buffer::from_slice(inp.pixels.clone());
            {
                let b = buffer.get_mut().unwrap();
                b.set_pts(gst::ClockTime::from_nseconds(i * frame_ns));
                b.set_duration(gst::ClockTime::from_nseconds(frame_ns));
            }
            src.push_buffer(buffer).map_err(|e| e.to_string())?;
        }
        src.end_of_stream().map_err(|e| e.to_string())?;
        pads.push(pad);
    }
    for tw in &scene.tweens {
        let ok = mixer.emit_by_name::<bool>(
            "tween",
            &[
                &pads[tw.pad].name().to_string(),
                &tw.property,
                &tw.to,
                &(tw.start_ms * 1_000_000),
                &(tw.duration_ms * 1_000_000),
                &tw.easing,
            ],
        );
        assert!(ok, "tween accepted");
    }
    let out_caps = if scene.via_nv12 {
        gst::Caps::builder("video/x-raw")
            .field("format", "NV12")
            .field("width", W as i32)
            .field("height", H as i32)
            .field("framerate", gst::Fraction::new(scene.fps, 1))
            .build()
    } else {
        rgba_caps(scene.fps)
    };
    let filter = gst::ElementFactory::make("capsfilter")
        .property("caps", &out_caps)
        .build()
        .unwrap();
    let sink = gst_app::AppSink::builder().sync(false).build();
    pipeline.add_many([&filter, sink.upcast_ref()]).unwrap();
    mixer.link(&filter).unwrap();
    filter.link(&sink).unwrap();

    let result = (|| {
        if pipeline.set_state(gst::State::Playing).is_err() {
            return Err(bus_error(&pipeline).unwrap_or_else(|| "state change failed".into()));
        }
        let mut frames = Vec::new();
        for _ in 0..scene.frames {
            match sink.try_pull_sample(gst::ClockTime::from_seconds(10)) {
                Some(sample) => frames.push(sample_bytes(&sample)),
                None => break,
            }
        }
        if let Some(err) = bus_error(&pipeline) {
            return Err(err);
        }
        scene
            .pick
            .iter()
            .map(|&k| {
                frames
                    .get(k as usize)
                    .cloned()
                    .ok_or_else(|| format!("{}: only {} frames", scene.name, frames.len()))
            })
            .collect()
    })();
    let _ = pipeline.set_state(gst::State::Null);
    result
}

/// Tightly packed planes of an RGBA or NV12 sample.
fn sample_bytes(sample: &gst::Sample) -> Vec<u8> {
    let info = gst_video::VideoInfo::from_caps(sample.caps().unwrap()).unwrap();
    if info.format() == gst_video::VideoFormat::Rgba {
        return sample_rgba(sample);
    }
    assert_eq!(info.format(), gst_video::VideoFormat::Nv12);
    let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(sample.buffer().unwrap(), &info)
        .unwrap();
    let (w, h) = (info.width() as usize, info.height() as usize);
    let mut out = Vec::new();
    for (plane, row, rows) in [(0u32, w, h), (1, w.div_ceil(2) * 2, h.div_ceil(2))] {
        let stride = frame.plane_stride()[plane as usize] as usize;
        let data = frame.plane_data(plane).unwrap();
        for y in 0..rows {
            out.extend_from_slice(&data[y * stride..y * stride + row]);
        }
    }
    out
}

// ── PNG through GStreamer ─────────────────────────────────────────────────────────────────

fn write_png(path: &std::path::Path, rgba: &[u8]) {
    init();
    let pipeline = gst::Pipeline::default();
    let src = gst_app::AppSrc::builder()
        .caps(&rgba_caps(1))
        .format(gst::Format::Time)
        .build();
    let enc = gst::ElementFactory::make("pngenc").build().unwrap();
    let sink = gst::ElementFactory::make("filesink")
        .property("location", path.to_str().unwrap())
        .build()
        .unwrap();
    pipeline.add_many([src.upcast_ref(), &enc, &sink]).unwrap();
    gst::Element::link_many([src.upcast_ref(), &enc, &sink]).unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    src.push_buffer(gst::Buffer::from_slice(rgba.to_vec()))
        .unwrap();
    src.end_of_stream().unwrap();
    let bus = pipeline.bus().unwrap();
    let msg = bus
        .timed_pop_filtered(
            gst::ClockTime::from_seconds(10),
            &[gst::MessageType::Eos, gst::MessageType::Error],
        )
        .expect("png written");
    assert!(matches!(msg.view(), gst::MessageView::Eos(_)), "{msg:?}");
    pipeline.set_state(gst::State::Null).unwrap();
}

fn read_png(path: &std::path::Path) -> Vec<u8> {
    init();
    let pipeline = gst::parse::launch(&format!(
        "filesrc location=\"{}\" ! pngdec ! videoconvert ! video/x-raw,format=RGBA ! appsink name=sink sync=false",
        path.display()
    ))
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let sink = pipeline
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    let sample = sink
        .try_pull_sample(gst::ClockTime::from_seconds(10))
        .unwrap_or_else(|| panic!("cannot read {}", path.display()));
    let rgba = sample_rgba(&sample);
    pipeline.set_state(gst::State::Null).unwrap();
    rgba
}

/// The largest channel difference and the number of channels over the tolerance.
fn diff(a: &[u8], b: &[u8]) -> (u8, usize) {
    assert_eq!(a.len(), b.len());
    let mut max = 0u8;
    let mut over = 0usize;
    for (x, y) in a.iter().zip(b) {
        let d = x.abs_diff(*y);
        max = max.max(d);
        if d > TOLERANCE {
            over += 1;
        }
    }
    (max, over)
}

fn px(frame: &[u8], x: u32, y: u32) -> [u8; 4] {
    let o = ((y * W + x) * 4) as usize;
    frame[o..o + 4].try_into().unwrap()
}

fn check_refs(adapter: &str) {
    let mut failures = Vec::new();
    for scene in ref_scenes() {
        let frames = run(&scene, adapter).unwrap_or_else(|e| panic!("{}: {e}", scene.name));
        for (i, frame) in frames.iter().enumerate() {
            let name = ref_name(&scene, i);
            let reference = read_png(&ref_path(&name));
            let (max, over) = diff(frame, &reference);
            eprintln!("{adapter}: {name}: max diff {max}/255, {over} channels over ±{TOLERANCE}");
            if over > 0 {
                failures.push(format!("{name}: max {max}, {over} channels over"));
            }
        }
    }
    assert!(failures.is_empty(), "{adapter}: {failures:?}");
}

// ── the reference tests ───────────────────────────────────────────────────────────────────

/// Writes `tests/ref/*.png` from `ref_scenes()` on the `auto` adapter. Run on hardware only.
#[test]
#[ignore = "writes the reference PNGs; run with LAYERMIXER_WRITE_REFS=1"]
fn generate_refs() {
    if !require("LAYERMIXER_WRITE_REFS") {
        eprintln!("set LAYERMIXER_WRITE_REFS=1 to write tests/ref/*.png");
        return;
    }
    let info = gpu::resolve("auto").expect("an adapter");
    assert!(
        info.kind != AdapterKind::Cpu,
        "the references are generated on hardware, not on {info:?}"
    );
    std::fs::create_dir_all(ref_path("x").parent().unwrap()).unwrap();
    for scene in ref_scenes() {
        let frames = run(&scene, "auto").unwrap();
        for (i, frame) in frames.iter().enumerate() {
            let path = ref_path(&ref_name(&scene, i));
            write_png(&path, frame);
            assert_eq!(&read_png(&path), frame, "PNG round trip");
            eprintln!("wrote {} on {:?}", path.display(), info.name);
        }
    }
}

#[test]
fn refs_match_on_hardware() {
    if adapter_or_skip("auto", "refs_match_on_hardware") {
        check_refs("auto");
    }
}

#[test]
fn refs_match_on_software() {
    let available = gpu::resolve("software").is_ok_and(|d| d.kind == AdapterKind::Cpu);
    if !available {
        assert!(
            !require("LAYERMIXER_REQUIRE_SOFTWARE"),
            "LAYERMIXER_REQUIRE_SOFTWARE=1 but there is no software adapter"
        );
        eprintln!(
            "SKIPPED refs_match_on_software: no software adapter (WARP/lavapipe/llvmpipe) here"
        );
        return;
    }
    check_refs("software");
}

/// The tween frames follow `test/vectors/easing.json`: a white source pixel over black is
/// 255 × ease(t) at t = 0.2, 0.5 and 0.8.
#[test]
fn the_tween_follows_the_easing_vectors() {
    if !adapter_or_skip("auto", "the_tween_follows_the_easing_vectors") {
        return;
    }
    let vectors: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../test/vectors/easing.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let ts = vectors["ts"].as_array().unwrap();
    let values = vectors["values"][TWEEN_EASING].as_array().unwrap();
    let frames = run(&tween_scene(), "auto").unwrap();
    for ((_, t), frame) in TWEEN_FRAMES.iter().zip(&frames) {
        let index = ts
            .iter()
            .position(|v| (v.as_f64().unwrap() - t).abs() < 1e-12)
            .unwrap();
        let eased = values[index].as_f64().unwrap();
        let expected = 255.0 * eased;
        let got = px(frame, 40, 40);
        for c in &got[..3] {
            assert!(
                (f64::from(*c) - expected).abs() <= 1.0,
                "t={t}: pixel {got:?}, expected {expected:.2} ({TWEEN_EASING} = {eased})"
            );
        }
        assert_eq!(got[3], 255);
        eprintln!("t={t}: white pixel {} = 255 × {eased:.6}", got[0]);
    }
}

// ── behaviour checks without references ─────────────────────────────────────────────────────

#[test]
fn bgra_and_yuv_inputs_match_their_rgba_source() {
    if !adapter_or_skip("auto", "bgra_and_yuv_inputs_match_their_rgba_source") {
        return;
    }
    let pixels = smooth(W, H);
    let rgba = run(&scene("rgba", vec![input(pixels.clone(), vec![])]), "auto").unwrap();
    assert_eq!(
        rgba[0], pixels,
        "an RGBA source at full frame is copied exactly"
    );
    let bgra = Input {
        format: "BGRA",
        ..input(pixels.clone(), vec![])
    };
    let out = run(&scene("bgra", vec![bgra]), "auto").unwrap();
    assert_eq!(out[0], pixels, "BGRA is the same picture");
    // NV12/I420 frames made by videoconvert from the RGBA source and decoded by the shader come back
    // within the 8-bit 4:2:0 quantization: a wrong matrix or range would be off by 10+ levels on the
    // saturated corners. (videoconvert's own round trip of the same frames is worse, up to 7/255: its
    // fast 8-bit paths are no precision reference.)
    for format in ["NV12", "I420"] {
        let inp = Input {
            format,
            ..input(pixels.clone(), vec![])
        };
        let out = run(&scene("yuv", vec![inp]), "auto").unwrap();
        let diffs: Vec<u8> = out[0]
            .iter()
            .zip(&pixels)
            .map(|(a, b)| a.abs_diff(*b))
            .collect();
        let max = *diffs.iter().max().unwrap();
        let mean = diffs.iter().map(|d| f64::from(*d)).sum::<f64>() / diffs.len() as f64;
        eprintln!("{format} input: max diff {max}/255, mean {mean:.3}/255 from the RGBA source");
        assert!(max <= 4 && mean <= 0.75, "{format}: max {max}, mean {mean}");
    }
}

/// The NV12 output against a CPU (f64) encode of the RGBA output of the same scene, with the
/// colorimetry the caps get (no colorimetry field: GStreamer's default for 320x180 NV12): Y per
/// pixel, UV from each 2x2 block's mean.
#[test]
fn nv12_output_matches_rgba_output() {
    if !adapter_or_skip("auto", "nv12_output_matches_rgba_output") {
        return;
    }
    init();
    let base = scene("nv12", vec![input(smooth(W, H), vec![])]);
    let rgba = run(&base, "auto").unwrap();
    let nv12 = run(
        &Scene {
            via_nv12: true,
            ..base
        },
        "auto",
    )
    .unwrap();
    let info = gst_video::VideoInfo::builder(gst_video::VideoFormat::Nv12, W, H)
        .build()
        .unwrap();
    let (kr, kb, full) = super::matrix_of(&info.colorimetry());
    eprintln!(
        "NV12 output colorimetry: {} (Kr {kr}, Kb {kb}, full range {full})",
        info.colorimetry()
    );
    let m = super::math::rgb_to_yuv(kr, kb, full);
    let encode = |row: usize, rgb: [f64; 3]| {
        let v = m[row][0] * rgb[0] + m[row][1] * rgb[1] + m[row][2] * rgb[2] + m[row][3];
        v * 255.0
    };
    let rgb_at = |x: u32, y: u32| {
        let p = px(&rgba[0], x.min(W - 1), y.min(H - 1));
        [0, 1, 2].map(|c| f64::from(p[c]) / 255.0)
    };
    let mut max = 0.0f64;
    for y in 0..H {
        for x in 0..W {
            let got = f64::from(nv12[0][(y * W + x) as usize]);
            max = max.max((got - encode(0, rgb_at(x, y))).abs());
        }
    }
    let uv = &nv12[0][(W * H) as usize..];
    for y in 0..H / 2 {
        for x in 0..W / 2 {
            let mut mean = [0.0; 3];
            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let c = rgb_at(2 * x + dx, 2 * y + dy);
                for k in 0..3 {
                    mean[k] += c[k] / 4.0;
                }
            }
            for (k, row) in [(0usize, 1usize), (1, 2)] {
                let got = f64::from(uv[((y * W / 2 + x) * 2) as usize + k]);
                max = max.max((got - encode(row, mean)).abs());
            }
        }
    }
    eprintln!("NV12 output: max |byte - exact| {max:.3} against the RGBA output");
    // The output is the same render as the RGBA output (16-bit float accumulation) and both were
    // rounded to 8 bits, so a byte may differ from the exact encode of the rounded RGBA by one step.
    assert!(max <= 1.0, "max {max}");
}

#[test]
fn key_mode_alpha_uses_the_source_alpha_and_none_ignores_it() {
    if !adapter_or_skip(
        "auto",
        "key_mode_alpha_uses_the_source_alpha_and_none_ignores_it",
    ) {
        return;
    }
    let white_bg = |mode: &'static str| Scene {
        background: Some(0xFFFF_FFFF),
        ..scene(
            "key",
            vec![input(
                card_half_alpha(W, H),
                vec![("key-mode", Prop::E(mode))],
            )],
        )
    };
    // (40, 120) is in the green ramp of the left (alpha 128) half; (200, 30) in the opaque right half.
    let alpha = run(&white_bg("alpha"), "auto").unwrap();
    let none = run(&white_bg("none"), "auto").unwrap();
    let source = px(&card(W, H), 40, 120);
    let keyed = px(&alpha[0], 40, 120);
    let a = 128.0 / 255.0;
    for c in 0..3 {
        let expected = f64::from(source[c]) * a + 255.0 * (1.0 - a);
        assert!((f64::from(keyed[c]) - expected).abs() <= 1.0, "{keyed:?}");
    }
    assert_eq!(px(&none[0], 40, 120), source);
    assert_eq!(px(&alpha[0], 200, 30), px(&card(W, H), 200, 30));
}

#[test]
fn cut_shows_a_until_1_and_b_needs_an_a_pad() {
    if !adapter_or_skip("auto", "cut_shows_a_until_1_and_b_needs_an_a_pad") {
        return;
    }
    let card_px = px(&card(W, H), 20, 20);
    let at =
        |position: f64| run(&transition_scene("cut", "cut", position), "auto").unwrap()[0].clone();
    assert_eq!(
        px(&at(0.99), 20, 20),
        card_px,
        "a until the position reaches 1"
    );
    let b_only = at(1.0);
    assert_eq!(
        px(&b_only, 20, 20),
        [0, 0, 0, 255],
        "b's box leaves the corner black"
    );
    assert_ne!(px(&b_only, 160, 90), px(&card(W, H), 160, 90));
    // A layer with only a b pad has no transition: nothing is shown.
    let lone_b = run(
        &scene(
            "lone-b",
            vec![input(smooth(W, H), vec![("side", Prop::E("b"))])],
        ),
        "auto",
    )
    .unwrap();
    assert!(
        lone_b[0]
            .as_chunks::<4>()
            .0
            .iter()
            .all(|p| *p == [0, 0, 0, 255])
    );
}

#[test]
fn dip_at_half_is_the_colour_alone() {
    if !adapter_or_skip("auto", "dip_at_half_is_the_colour_alone") {
        return;
    }
    let out = run(&transition_scene("dip", "dip", 0.5), "auto").unwrap();
    let [r, g, b, _] = super::math::rgba(DIP_COLOR).map(|v| (v * 255.0).round() as u8);
    for (x, y) in [(5, 5), (160, 90), (300, 170)] {
        assert_eq!(px(&out[0], x, y), [r, g, b, 255]);
    }
}

#[test]
fn background_fills_where_no_layer_draws() {
    if !adapter_or_skip("auto", "background_fills_where_no_layer_draws") {
        return;
    }
    let out = run(
        &Scene {
            background: Some(0x3366_99FF),
            ..scene(
                "background",
                vec![input(card(W, H), vec![("opacity", Prop::D(0.0))])],
            )
        },
        "auto",
    )
    .unwrap();
    assert!(
        out[0]
            .as_chunks::<4>()
            .0
            .iter()
            .all(|p| *p == [0x33, 0x66, 0x99, 0xFF])
    );
}

#[test]
fn software_fails_with_a_clear_error_when_there_is_none() {
    init();
    if gpu::resolve("software").is_ok_and(|d| d.kind == AdapterKind::Cpu) {
        eprintln!("SKIPPED: this machine has a software adapter");
        return;
    }
    let err = run(
        &scene("software", vec![input(card(W, H), vec![])]),
        "software",
    )
    .unwrap_err();
    eprintln!("adapter=software: {err}");
    assert!(err.contains("no software adapter"), "{err}");
}

#[test]
fn adapter_info_reports_the_adapter() {
    init();
    let mixer = gst::ElementFactory::make("layermixer").build().unwrap();
    let info: String = mixer.property("adapter-info");
    eprintln!("adapter-info (auto): {info}");
    let json: serde_json::Value = serde_json::from_str(&info).unwrap();
    match gpu::resolve("auto") {
        Ok(desc) => {
            assert_eq!(json["adapter"], desc.name.as_str());
            assert_eq!(json["software"], desc.kind == AdapterKind::Cpu);
            if cfg!(target_os = "macos") {
                assert_eq!(json["backend"], "metal");
            }
        }
        Err(_) => assert!(json.is_null()),
    }
    mixer.set_property("adapter", "no such adapter");
    let none: String = mixer.property("adapter-info");
    assert_eq!(none, "null");
}

#[test]
fn the_tween_signal_checks_pad_and_property() {
    init();
    let mixer = gst::ElementFactory::make("layermixer").build().unwrap();
    let pad = mixer.request_pad_simple("sink_%u").unwrap();
    let name = pad.name().to_string();
    let tween = |pad: &str, property: &str| {
        mixer.emit_by_name::<bool>(
            "tween",
            &[&pad, &property, &1.0f64, &0u64, &1_000_000u64, &"linear"],
        )
    };
    assert!(tween(&name, "x"));
    assert!(tween(&name, "transition-position"));
    assert!(!tween("sink_99", "x"), "unknown pad");
    assert!(!tween(&name, "layer"), "not a double");
    assert!(!tween(&name, "blend"), "not a double");
    // An unknown easing is accepted (and runs linear).
    assert!(mixer.emit_by_name::<bool>(
        "tween",
        &[&name, &"opacity", &0.5f64, &0u64, &10u64, &"bogus"]
    ));
    // The pad properties of §2.4 phase 2 exist with their defaults.
    assert_eq!(pad.property::<f64>("width"), 1.0);
    assert_eq!(pad.property::<f64>("opacity"), 1.0);
    assert_eq!(pad.property::<u32>("transition-color"), 0x0000_00ff);
    pad.set_property_from_str("blend", "screen");
    pad.set_property_from_str("side", "b");
    pad.set_property_from_str("transition-style", "dip");
    pad.set_property_from_str("key-mode", "none");
    assert_eq!(
        pad.property_value("blend")
            .get::<super::math::Blend>()
            .unwrap(),
        super::math::Blend::Screen
    );
    assert_eq!(mixer.property::<u32>("background"), 0x0000_00ff);
    assert_eq!(mixer.property::<String>("adapter"), "auto");
}

#[test]
fn a_direct_write_cancels_a_tween() {
    init();
    let mixer = gst::ElementFactory::make("layermixer")
        .build()
        .unwrap()
        .downcast::<super::LayerMixer>()
        .unwrap();
    let pad = mixer.request_pad_simple("sink_%u").unwrap();
    let name = pad.name().to_string();
    assert!(mixer.emit_by_name::<bool>(
        "tween",
        &[&name, &"x", &1.0f64, &0u64, &1_000u64, &"linear"]
    ));
    assert_eq!(mixer.imp().tweens.lock().unwrap().len(), 1);
    pad.set_property("y", 0.5f64);
    assert_eq!(
        mixer.imp().tweens.lock().unwrap().len(),
        1,
        "other property"
    );
    pad.set_property("x", 0.25f64);
    assert!(mixer.imp().tweens.lock().unwrap().is_empty());
}

#[test]
fn probe_reports_layermixer_once_registered() {
    init();
    let statics = crate::probe::EngineStatic::detect(None);
    assert_eq!(statics.elements.get("layermixer"), Some(&true));
}

/// A live pipeline (`videotestsrc is-live`, the clock running): a tween placed after the current
/// running time animates each output frame by that frame's own running time.
#[test]
fn a_live_tween_follows_each_frames_running_time() {
    if !adapter_or_skip("auto", "a_live_tween_follows_each_frames_running_time") {
        return;
    }
    init();
    let pipeline = gst::parse::launch(
        "videotestsrc is-live=true pattern=white ! video/x-raw,format=RGBA,width=320,height=180,framerate=25/1 ! \
         layermixer name=mix ! video/x-raw,format=RGBA,width=320,height=180,framerate=25/1 ! \
         appsink name=sink sync=false",
    )
    .unwrap()
    .downcast::<gst::Pipeline>()
    .unwrap();
    let mixer = pipeline.by_name("mix").unwrap();
    let pad = mixer.static_pad("sink_0").unwrap();
    pad.set_property("opacity", 0.0f64);
    let sink = pipeline
        .by_name("sink")
        .unwrap()
        .downcast::<gst_app::AppSink>()
        .unwrap();
    pipeline.set_state(gst::State::Playing).unwrap();
    sink.try_pull_sample(gst::ClockTime::from_seconds(5))
        .expect("a first live frame");
    let now = pipeline.current_running_time().unwrap().nseconds();
    let (start, duration) = (now + 100_000_000, 300_000_000u64);
    assert!(mixer.emit_by_name::<bool>(
        "tween",
        &[
            &"sink_0",
            &"opacity",
            &1.0f64,
            &start,
            &duration,
            &"easeInOutSine"
        ]
    ));
    let mut checked = 0;
    let mut animated = 0;
    while checked < 15 {
        let sample = sink
            .try_pull_sample(gst::ClockTime::from_seconds(5))
            .expect("live frames");
        let segment = sample
            .segment()
            .unwrap()
            .downcast_ref::<gst::ClockTime>()
            .unwrap()
            .clone();
        let rt = segment
            .to_running_time(sample.buffer().unwrap().pts().unwrap())
            .unwrap()
            .nseconds();
        let t = (rt.saturating_sub(start)) as f64 / duration as f64;
        let expected = if rt < start {
            0.0
        } else {
            crate::easing::ease("easeInOutSine", t)
        };
        let got = px(&sample_rgba(&sample), 160, 90)[0];
        assert!(
            (f64::from(got) - 255.0 * expected).abs() <= 1.0,
            "rt {rt}: pixel {got}, expected {:.2}",
            255.0 * expected
        );
        if expected > 0.0 && expected < 1.0 {
            animated += 1;
        }
        checked += 1;
    }
    assert!(animated >= 3, "{animated} frames inside the tween");
    assert!(bus_error(&pipeline).is_none());
    pipeline.set_state(gst::State::Null).unwrap();
}
