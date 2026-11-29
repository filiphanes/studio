// ST07 measurement (STROM.md): 1080p50 with eight live layers through the channel mixer's post-mix
// master FX pass on the test GPU. Throwaway, like the S1 examples: it writes nothing.
//
//   cargo run --example st07_master_fx -- [seconds]
//
// Prints, for `none` and for `glitch` at the envelope's peak, the frames a fakesink receives, the
// expected count (fps × seconds), the worst PTS gap, and the wall time. A frame count short of the
// expectation is a drop.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;

const WIDTH: i32 = 1920;
const HEIGHT: i32 = 1080;
const FPS: i32 = 50;
const LAYERS: usize = 8;

fn main() -> anyhow::Result<()> {
    gst::init()?;
    let seconds: u64 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(10);
    for factory in ["glvideomixer", "glshader", "gldownload", "videoconvert"] {
        if gst::ElementFactory::find(factory).is_none() {
            anyhow::bail!("{factory} is not installed");
        }
    }
    for (mode, progress) in [("none", 0.0f32), ("glitch", 0.5f32)] {
        run(seconds, mode, progress)?;
    }
    Ok(())
}

fn run(seconds: u64, mode: &str, progress: f32) -> anyhow::Result<()> {
    let pipeline = gst::Pipeline::new();
    let mix = gst::ElementFactory::make("glvideomixer")
        .property("force-live", true)
        .build()?;
    mix.set_property_from_str("background", "transparent");
    let fx = gst::ElementFactory::make("glshader").build()?;
    fx.set_property("fragment", include_str!("../src/mixer/master_fx.glsl"));
    let mut uniforms = gst::Structure::new_empty("uniforms");
    uniforms.set("u_fx", if mode == "glitch" { 1i32 } else { 0i32 });
    uniforms.set("u_progress", progress);
    uniforms.set("u_start", 0.0f32);
    uniforms.set("u_duration", 0.0f32);
    uniforms.set("u_intensity", 1.0f32);
    uniforms.set("u_dir_x", 0.0f32);
    uniforms.set("u_dir_y", 0.0f32);
    fx.set_property("uniforms", uniforms);
    let down = gst::ElementFactory::make("gldownload").build()?;
    let caps = gst::ElementFactory::make("capsfilter")
        .property(
            "caps",
            gst::Caps::builder("video/x-raw")
                .field("format", "RGBA")
                .field("width", WIDTH)
                .field("height", HEIGHT)
                .field("framerate", gst::Fraction::new(FPS, 1))
                .build(),
        )
        .build()?;
    let sink = gst::ElementFactory::make("fakesink")
        .property("sync", true)
        .build()?;
    pipeline.add_many([&mix, &fx, &down, &caps, &sink])?;
    gst::Element::link_many([&mix, &fx, &down, &caps, &sink])?;

    let mut sources = Vec::new();
    for i in 0..LAYERS {
        let src = gst::ElementFactory::make("videotestsrc")
            .property("is-live", true)
            .build()?;
        src.set_property_from_str("pattern", if i % 2 == 0 { "checkers-8" } else { "smpte" });
        let conv = gst::ElementFactory::make("videoconvert").build()?;
        let q = gst::ElementFactory::make("queue").build()?;
        pipeline.add_many([&src, &conv, &q])?;
        gst::Element::link_many([&src, &conv, &q])?;
        let pad = mix.request_pad_simple("sink_%u").unwrap();
        q.static_pad("src").unwrap().link(&pad)?;
        let (x, y) = ((i % 4) as i32 * (WIDTH / 4), (i / 4) as i32 * (HEIGHT / 2));
        pad.set_property("xpos", x);
        pad.set_property("ypos", y);
        pad.set_property("width", WIDTH / 4);
        pad.set_property("height", HEIGHT / 2);
        pad.set_property("alpha", 1.0f64);
        sources.push(src);
    }

    let frames = Arc::new(AtomicU64::new(0));
    let last_pts = Arc::new(AtomicU64::new(u64::MAX));
    let worst_gap = Arc::new(AtomicU64::new(0));
    let counter = frames.clone();
    let last = last_pts.clone();
    let gap = worst_gap.clone();
    // Discard the first two seconds and the last second: the sink is not yet paced at the start and
    // the stop edge truncates the last buffers; neither is a drop.
    const WARMUP_NS: u64 = 2_000_000_000;
    let stop_ns = seconds.saturating_sub(1) * 1_000_000_000;
    sink.static_pad("sink")
        .unwrap()
        .add_probe(gst::PadProbeType::BUFFER, move |_, info| {
            if let Some(buffer) = info.buffer()
                && let Some(pts) = buffer.pts()
            {
                let ns = pts.nseconds();
                if ns < WARMUP_NS || ns >= stop_ns {
                    return gst::PadProbeReturn::Ok;
                }
                let previous = last.swap(ns, Ordering::Relaxed);
                if previous != u64::MAX {
                    gap.fetch_max(ns.saturating_sub(previous), Ordering::Relaxed);
                }
                counter.fetch_add(1, Ordering::Relaxed);
            }
            gst::PadProbeReturn::Ok
        });

    let started = Instant::now();
    pipeline.set_state(gst::State::Playing)?;
    std::thread::sleep(Duration::from_secs(seconds));
    pipeline.set_state(gst::State::Null)?;
    let wall = started.elapsed();
    let frames = frames.load(Ordering::Relaxed);
    let measured = seconds.saturating_sub(3) * FPS as u64;
    println!(
        "{mode:>7}: {frames} frames in the measured window (expected {measured}, {:.1} fps), wall {:.2}s, worst PTS gap {:.1} ms",
        frames as f64 / seconds.saturating_sub(3).max(1) as f64,
        wall.as_secs_f64(),
        worst_gap.load(Ordering::Relaxed) as f64 / 1e6
    );
    drop(sources);
    Ok(())
}
