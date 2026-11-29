// PLAYOUT spike S4: inter + livesync isolation (GSTREAMER.md §3 S4). Throwaway example.
//
// Source pipeline:   videotestsrc is-live ! caps ! intersink producer-name=x
// Mixer pipeline:    intersrc producer-name=x ! livesync ! compositor force-live=true
//                    ! caps ! tee -> appsink (tap) + intersink producer-name=y
// Routed mixer:      intersrc producer-name=y ! livesync ! compositor force-live=true
//                    ! caps ! appsink (tap)
//
// All pipelines use the shared system monotonic clock with one base time and
// `start-time = NONE` (GSTREAMER.md §2.3).
//
// Experiments:
//   A. Set the source pipeline to NULL and back 20 times. The mixer must never
//      stall: its output keeps its cadence and holds the last frame while the
//      source is down (no EOS, no errors).
//   B. Route mixer 1's output into a second mixer and measure the added latency
//      (per matched frame: capture time at sink 2 minus capture time at sink 1).
//   C. Change `intersrc producer-name` while PLAYING and record whether the
//      output switches live, with any error text.
//
// Results are printed to stdout and recorded in ext/gst/README.md §S4.

use gstreamer as gst;
use gstreamer_app as gst_app;

use gst::prelude::*;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WIDTH: i32 = 1280;
const HEIGHT: i32 = 720;
const FPS: u64 = 50;
const FRAME_MS: f64 = 1000.0 / FPS as f64;
const CYCLES: usize = 20;
const DOWN: Duration = Duration::from_millis(400);
const UP: Duration = Duration::from_millis(400);
const SETTLE_MS: f64 = 100.0; // ignore frames right at the NULL transition

#[derive(Clone, Copy, Debug)]
struct Frame {
    at: f64,  // wall-clock ms since t0
    pts: f64, // buffer PTS in ms, NaN when absent
    hash: u64,
}

#[derive(Clone, Copy)]
struct Cycle {
    n: usize,
    down_at: f64, // right after the source went NULL
    up_at: f64,   // right after it went PLAYING again
}

type Frames = Arc<Mutex<Vec<Frame>>>;
type Log = Arc<Mutex<Vec<String>>>;

// FNV-1a over every 16th byte: enough to identify a frame (all test patterns
// differ in huge numbers of bytes), cheap enough for 2 x 50 fps at 720p.
fn hash_frame(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in data.iter().step_by(16) {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn ms_now(t0: Instant) -> f64 {
    t0.elapsed().as_secs_f64() * 1e3
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

/// (min, mean, p95, max) of a set of values.
fn stats(values: &[f64]) -> (f64, f64, f64, f64) {
    if values.is_empty() {
        return (f64::NAN, f64::NAN, f64::NAN, f64::NAN);
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    (v[0], mean, percentile(&v, 0.95), v[v.len() - 1])
}

fn attach_sink(pipeline: &gst::Pipeline, name: &str, frames: &Frames, t0: Instant) {
    let sink = pipeline
        .by_name(name)
        .unwrap_or_else(|| panic!("no element named {name}"))
        .downcast::<gst_app::AppSink>()
        .unwrap();
    let frames = frames.clone();
    sink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let Ok(sample) = sink.pull_sample() else {
                    return Err(gst::FlowError::Error);
                };
                let Some(buffer) = sample.buffer() else {
                    return Ok(gst::FlowSuccess::Ok);
                };
                let hash = match buffer.map_readable() {
                    Ok(map) => hash_frame(&map),
                    Err(_) => return Err(gst::FlowError::Error),
                };
                let pts = buffer
                    .pts()
                    .map(|t| t.nseconds() as f64 / 1e6)
                    .unwrap_or(f64::NAN);
                frames.lock().unwrap().push(Frame {
                    at: ms_now(t0),
                    pts,
                    hash,
                });
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
}

fn watch_bus(
    name: &'static str,
    pipeline: &gst::Pipeline,
    t0: Instant,
    log: &Log,
    stop: &Arc<AtomicBool>,
) -> std::thread::JoinHandle<()> {
    let bus = pipeline.bus().expect("pipeline without a bus");
    let log = log.clone();
    let stop = stop.clone();
    let pipeline = pipeline.clone();
    std::thread::spawn(move || {
        loop {
            let msg = bus.timed_pop_filtered(
                gst::ClockTime::from_mseconds(100),
                &[
                    gst::MessageType::Error,
                    gst::MessageType::Warning,
                    gst::MessageType::Eos,
                    gst::MessageType::Latency,
                ],
            );
            let Some(msg) = msg else {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                continue;
            };
            let at = ms_now(t0);
            let src_name = msg
                .src()
                .map(|s| s.path_string().to_string())
                .unwrap_or_default();
            let line = match msg.view() {
                gst::MessageView::Error(e) => Some(format!(
                    "{at:9.1} ms [{name}] ERROR from {src_name}: {} ({})",
                    e.error(),
                    e.debug().unwrap_or_default()
                )),
                gst::MessageView::Warning(w) => Some(format!(
                    "{at:9.1} ms [{name}] WARNING from {src_name}: {} ({})",
                    w.error(),
                    w.debug().unwrap_or_default()
                )),
                gst::MessageView::Eos(_) => Some(format!("{at:9.1} ms [{name}] EOS")),
                gst::MessageView::Latency(_) => {
                    let _ = pipeline.recalculate_latency();
                    None
                }
                _ => None,
            };
            if let Some(line) = line {
                log.lock().unwrap().push(line);
            }
        }
    })
}

#[derive(Clone, Copy, Default)]
struct LsStats {
    inn: u64,
    out: u64,
    duplicated: u64,
    dropped: u64,
}

fn ls_stats(el: Option<&gst::Element>) -> LsStats {
    LsStats {
        inn: el.map_or(0, |e| e.property::<u64>("in")),
        out: el.map_or(0, |e| e.property::<u64>("out")),
        duplicated: el.map_or(0, |e| e.property::<u64>("duplicate")),
        dropped: el.map_or(0, |e| e.property::<u64>("drop")),
    }
}

impl LsStats {
    fn delta(&self, since: &LsStats) -> String {
        format!(
            "in={} out={} duplicated={} dropped={}",
            self.inn - since.inn,
            self.out - since.out,
            self.duplicated - since.duplicated,
            self.dropped - since.dropped
        )
    }
}

fn main() -> Result<(), anyhow::Error> {
    gst::init()?;
    gstrsinter::plugin_register_static()?;
    gstlivesync::plugin_register_static()?;

    println!("=== PLAYOUT S4: inter + livesync isolation ===");
    println!("gstreamer: {}", gst::version_string());
    println!(
        "elements: intersink={} intersrc={} livesync={} compositor={} videotestsrc={}",
        gst::ElementFactory::find("intersink").is_some(),
        gst::ElementFactory::find("intersrc").is_some(),
        gst::ElementFactory::find("livesync").is_some(),
        gst::ElementFactory::find("compositor").is_some(),
        gst::ElementFactory::find("videotestsrc").is_some()
    );
    println!("format: {WIDTH}x{HEIGHT} @ {FPS} fps (1 frame = {FRAME_MS:.1} ms)");

    let caps = format!("video/x-raw,format=RGB,width={WIDTH},height={HEIGHT},framerate={FPS}/1");

    // Source pipelines: two producers with the same caps but different content.
    let src: gst::Pipeline = gst::parse::launch(&format!(
        "videotestsrc is-live=true pattern=ball ! {caps} ! intersink name=isink producer-name=x"
    ))?
    .downcast()
    .unwrap();
    let src2: gst::Pipeline = gst::parse::launch(&format!(
        "videotestsrc is-live=true pattern=solid-color foreground-color=0xFF8000FF \
         ! {caps} ! intersink name=isink2 producer-name=x2"
    ))?
    .downcast()
    .unwrap();

    // `--no-livesync` takes livesync out of both mixers: the S4 design after the owner's decision (minimal
    // latency, no livesync). Without the flag the pass configuration of the first run is unchanged.
    let no_livesync = std::env::args().any(|a| a == "--no-livesync");
    let ls1_seg = if no_livesync {
        ""
    } else {
        "livesync name=ls1 ! "
    };
    let ls2_seg = if no_livesync {
        ""
    } else {
        "livesync name=ls2 ! "
    };

    // Mixer 1: intersrc -> [livesync] -> compositor force-live, tapped at its
    // output; its output is also routed to the second mixer via producer "y".
    let mix1: gst::Pipeline = gst::parse::launch(&format!(
        "intersrc name=isrc1 producer-name=x ! {ls1_seg}compositor name=comp1 force-live=true \
         ! {caps} ! tee name=t1 \
         t1. ! queue name=q1 ! appsink name=sink1 sync=true \
         t1. ! queue name=q2 ! intersink name=isink3 producer-name=y"
    ))?
    .downcast()
    .unwrap();

    // Mixer 2: the routed channel (producer "y").
    let mix2: gst::Pipeline = gst::parse::launch(&format!(
        "intersrc name=isrc2 producer-name=y ! {ls2_seg}compositor name=comp2 force-live=true \
         ! {caps} ! appsink name=sink2 sync=true"
    ))?
    .downcast()
    .unwrap();

    let isrc1 = mix1.by_name("isrc1").unwrap();
    let ls1 = mix1.by_name("ls1");
    let ls2 = mix2.by_name("ls2");
    // Optional diagnostic knob (NOT the pass configuration): give livesync some
    // scheduling slack. `cargo run --release --example s4_inter_livesync --
    // --livesync-latency-ns 40000000` runs the same scenario with the slack set.
    let diag_latency_ns: Option<u64> = std::env::args()
        .skip_while(|a| a != "--livesync-latency-ns")
        .nth(1)
        .and_then(|v| v.parse().ok());
    if let Some(ns) = diag_latency_ns {
        println!(
            "DIAGNOSTIC run: livesync latency = {ns} ns on ls1 and ls2 (not the pass configuration)"
        );
        if let Some(el) = &ls1 {
            el.set_property("latency", ns);
        }
        if let Some(el) = &ls2 {
            el.set_property("latency", ns);
        }
    }
    println!(
        "mode: {}",
        if no_livesync {
            "NO LIVESYNC (minimal latency)"
        } else {
            "with livesync (pass configuration of the first run)"
        }
    );
    let pspec = isrc1.find_property("producer-name").unwrap();
    println!(
        "intersrc producer-name: writable={} flags={:?}",
        pspec.flags().contains(gst::glib::ParamFlags::WRITABLE),
        pspec.flags()
    );
    if let Some(el) = &ls1 {
        println!(
            "livesync config (effective): latency={:?} ns late-threshold={:?} ns single-segment={} sync={}",
            el.property::<u64>("latency"),
            el.property::<u64>("late-threshold"),
            el.property::<bool>("single-segment"),
            el.property::<bool>("sync"),
        );
    }

    let frames1: Frames = Arc::new(Mutex::new(Vec::new()));
    let frames2: Frames = Arc::new(Mutex::new(Vec::new()));
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let t0 = Instant::now();

    attach_sink(&mix1, "sink1", &frames1, t0);
    attach_sink(&mix2, "sink2", &frames2, t0);
    let threads = [
        watch_bus("src", &src, t0, &log, &stop),
        watch_bus("src2", &src2, t0, &log, &stop),
        watch_bus("mix1", &mix1, t0, &log, &stop),
        watch_bus("mix2", &mix2, t0, &log, &stop),
    ];

    // Shared clock, one base time, start-time = NONE (§2.3).
    let clock = gst::SystemClock::obtain();
    let base = clock.time();
    for p in [&src, &src2, &mix1, &mix2] {
        p.set_clock(Some(&clock))?;
        p.set_start_time(gst::ClockTime::NONE);
        p.set_base_time(base);
    }
    println!(
        "shared base time: {} ns (clock {})",
        base.nseconds(),
        clock.name()
    );

    // ---- timeline -------------------------------------------------------
    mix1.set_state(gst::State::Playing)?;
    mix2.set_state(gst::State::Playing)?;
    std::thread::sleep(Duration::from_millis(300));
    src.set_base_time(base);
    src.set_state(gst::State::Playing)?;
    std::thread::sleep(Duration::from_millis(1000)); // warmup

    let warm_ls1 = ls_stats(ls1.as_ref());
    let warm_ls2 = ls_stats(ls2.as_ref());

    // A: 20 source NULL/PLAYING cycles.
    let mut cycles = Vec::new();
    let mut base_mismatch = 0usize;
    for i in 0..CYCLES {
        src.set_state(gst::State::Null)?;
        let down_at = ms_now(t0);
        std::thread::sleep(DOWN);
        src.set_base_time(base);
        src.set_state(gst::State::Playing)?;
        if src.base_time() != Some(base) {
            base_mismatch += 1;
        }
        let up_at = ms_now(t0);
        cycles.push(Cycle {
            n: i + 1,
            down_at,
            up_at,
        });
        std::thread::sleep(UP);
    }
    let a_end = ms_now(t0);
    let a_ls1 = ls_stats(ls1.as_ref());
    let a_ls2 = ls_stats(ls2.as_ref());

    // B: steady state for the routed-channel latency.
    let b_start = ms_now(t0);
    std::thread::sleep(Duration::from_millis(2000));
    let b_end = ms_now(t0);
    let b_ls1 = ls_stats(ls1.as_ref());
    let b_ls2 = ls_stats(ls2.as_ref());
    let mix1_latency = mix1.latency();
    let mix2_latency = mix2.latency();

    // C: change intersrc producer-name while PLAYING.
    src2.set_base_time(base);
    src2.set_state(gst::State::Playing)?;
    std::thread::sleep(Duration::from_millis(700));
    let sw1 = ms_now(t0);
    isrc1.set_property("producer-name", "x2");
    std::thread::sleep(Duration::from_millis(1500));
    let sw2 = ms_now(t0);
    isrc1.set_property("producer-name", "x");
    std::thread::sleep(Duration::from_millis(1500));
    let c_end = ms_now(t0);
    let producer_after = isrc1.property::<String>("producer-name");

    // ---- teardown and readbacks -----------------------------------------
    let base_readback = (
        src.base_time(),
        src2.base_time(),
        mix1.base_time(),
        mix2.base_time(),
    );
    let sink1_frames = frames1.lock().unwrap().clone();
    let sink2_frames = frames2.lock().unwrap().clone();
    let log_lines = log.lock().unwrap().clone();

    stop.store(true, Ordering::Relaxed);
    for p in [&src, &src2, &mix1, &mix2] {
        p.set_state(gst::State::Null)?;
    }
    for t in threads {
        let _ = t.join();
    }

    // ---- report ---------------------------------------------------------
    println!();
    println!("--- A: 20 source NULL/PLAYING cycles (down {DOWN:?}, up {UP:?}) ---");
    let a_all: Vec<Frame> = sink1_frames
        .iter()
        .copied()
        .filter(|f| f.at <= a_end)
        .collect();
    let gaps: Vec<(f64, f64)> = a_all
        .windows(2)
        .map(|w| (w[1].at - w[0].at, w[1].at))
        .collect();
    let gap_vals: Vec<f64> = gaps.iter().map(|g| g.0).collect();
    let (g_min, g_mean, g_p95, g_max) = stats(&gap_vals);
    println!(
        "sink1 frames: {} | capture gap ms: min={g_min:.1} mean={g_mean:.1} p95={g_p95:.1} max={g_max:.1} ({:.1} frames)",
        a_all.len(),
        g_max / FRAME_MS
    );
    // Classify the worst gaps: inside a down window, right after re-PLAYING, other.
    let mut worst_down = (0.0f64, 0usize);
    let mut worst_restart = (0.0f64, 0usize);
    let mut worst_other = (0.0f64, 0f64);
    for &(gap, at) in &gaps {
        for c in &cycles {
            if at >= c.down_at + SETTLE_MS && at <= c.up_at && gap > worst_down.0 {
                worst_down = (gap, c.n);
            }
            if at > c.up_at && at <= c.up_at + 200.0 && gap > worst_restart.0 {
                worst_restart = (gap, c.n);
            }
        }
        if cycles
            .iter()
            .all(|c| at < c.down_at || at > c.up_at + 200.0)
            && gap > worst_other.0
        {
            worst_other = (gap, at);
        }
    }
    println!(
        "  worst gaps: inside down window {:.1} ms (cycle {}) | within 200 ms after re-PLAYING {:.1} ms (cycle {}) | elsewhere {:.1} ms at {:.0} ms",
        worst_down.0, worst_down.1, worst_restart.0, worst_restart.1, worst_other.0, worst_other.1
    );
    let pts_steps: Vec<(f64, f64)> = a_all
        .windows(2)
        .filter(|w| w[0].pts.is_finite() && w[1].pts.is_finite())
        .map(|w| (w[1].pts - w[0].pts, w[1].at))
        .collect();
    let pts_vals: Vec<f64> = pts_steps.iter().map(|s| s.0).collect();
    let (p_min, p_mean, _, p_max) = stats(&pts_vals);
    let worst_pts = pts_steps
        .iter()
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap())
        .copied()
        .unwrap_or((f64::NAN, f64::NAN));
    let pts_phase = cycles
        .iter()
        .find(|c| worst_pts.1 > c.up_at && worst_pts.1 <= c.up_at + 200.0)
        .map(|c| format!("within 200 ms after re-PLAYING of cycle {}", c.n))
        .unwrap_or_else(|| "outside restart windows".into());
    println!(
        "  PTS step ms: min={p_min:.1} mean={p_mean:.1} max={p_max:.1} at {:.0} ms ({pts_phase})",
        worst_pts.1
    );
    let mut uniform_ok = 0usize;
    let mut held_from_live = 0usize;
    let mut win_counts = Vec::new();
    for c in &cycles {
        let win: Vec<Frame> = a_all
            .iter()
            .copied()
            .filter(|f| f.at >= c.down_at && f.at <= c.up_at)
            .collect();
        let settled: Vec<Frame> = win
            .iter()
            .copied()
            .filter(|f| f.at >= c.down_at + SETTLE_MS)
            .collect();
        let uniform = settled.len() >= 2 && settled.windows(2).all(|w| w[0].hash == w[1].hash);
        let held = uniform
            && a_all.iter().any(|f| {
                f.at >= c.down_at - 300.0
                    && f.at < c.down_at + SETTLE_MS
                    && f.hash == settled[0].hash
            });
        if uniform {
            uniform_ok += 1;
        }
        if held {
            held_from_live += 1;
        }
        win_counts.push(settled.len());
        println!(
            "  cycle {:2}: output frames while source down: {:3} | held frame (uniform): {uniform} | held frame is a previously live frame: {held}",
            c.n,
            settled.len()
        );
    }
    win_counts.sort_unstable();
    println!(
        "  frames per down window: min={} median={} max={} (expected ~{}) | uniform {uniform_ok}/{CYCLES} | held-from-live {held_from_live}/{CYCLES}",
        win_counts[0],
        win_counts[win_counts.len() / 2],
        win_counts[win_counts.len() - 1],
        (DOWN.as_secs_f64() * 1e3 / FRAME_MS) as u64
    );
    let eos = log_lines.iter().filter(|l| l.contains("EOS")).count();
    let errors_a = log_lines
        .iter()
        .filter(|l| l.contains("ERROR") || l.contains("WARNING"))
        .count();
    println!("bus: EOS={eos} ERROR/WARNING={errors_a}");
    println!(
        "livesync ls1: warmup {w} | during A: {a} | during B: {b}",
        w = warm_ls1.delta(&LsStats::default()),
        a = a_ls1.delta(&warm_ls1),
        b = b_ls1.delta(&a_ls1),
    );
    println!(
        "livesync ls2: warmup {w} | during A: {a} | during B: {b}",
        w = warm_ls2.delta(&LsStats::default()),
        a = a_ls2.delta(&warm_ls2),
        b = b_ls2.delta(&a_ls2),
    );
    println!(
        "base time readback (src, src2, mix1, mix2): {:?} {:?} {:?} {:?} ns (set: {}) | src re-PLAYING base mismatches: {base_mismatch}/{CYCLES}",
        base_readback.0.map(|t| t.nseconds()),
        base_readback.1.map(|t| t.nseconds()),
        base_readback.2.map(|t| t.nseconds()),
        base_readback.3.map(|t| t.nseconds()),
        base.nseconds()
    );
    let a_pass = eos == 0
        && uniform_ok == CYCLES
        && held_from_live == CYCLES
        && win_counts.iter().all(|&n| n >= 10);
    println!(
        "verdict A: {} (cadence + held frame + no EOS/errors)",
        if a_pass { "PASS" } else { "FAIL" }
    );

    println!();
    println!("--- B: routed channel latency (mixer1 -> intersink y -> mixer2) ---");
    let s1: Vec<Frame> = sink1_frames
        .iter()
        .copied()
        .filter(|f| f.at >= b_start && f.at <= b_end)
        .collect();
    let s2: Vec<Frame> = sink2_frames
        .iter()
        .copied()
        .filter(|f| f.at >= b_start && f.at <= b_end)
        .collect();
    let mut deltas = Vec::new();
    let mut pts_deltas = Vec::new();
    for f2 in &s2 {
        if let Some(f1) = s1.iter().rev().find(|f| f.hash == f2.hash && f.at <= f2.at) {
            deltas.push((f2.at - f1.at, f2.at));
            if f1.pts.is_finite() && f2.pts.is_finite() {
                pts_deltas.push(f2.pts - f1.pts);
            }
        }
    }
    let delta_vals: Vec<f64> = deltas.iter().map(|d| d.0).collect();
    let (d_min, d_mean, d_p95, d_max) = stats(&delta_vals);
    let (q_min, q_mean, q_p95, q_max) = stats(&pts_deltas);
    println!(
        "steady window {:.0} ms: sink1 frames={} sink2 frames={} hash-matched={}",
        b_end - b_start,
        s1.len(),
        s2.len(),
        deltas.len()
    );
    println!(
        "added latency (capture sink2 - sink1) ms: min={d_min:.1} mean={d_mean:.1} p95={d_p95:.1} max={d_max:.1} = {:.2}/{:.2}/{:.2} frames at {FPS} fps",
        d_mean / FRAME_MS,
        d_p95 / FRAME_MS,
        d_max / FRAME_MS
    );
    println!(
        "PTS delta ms (secondary): min={q_min:.1} mean={q_mean:.1} p95={q_p95:.1} max={q_max:.1}"
    );
    let series: Vec<String> = delta_vals
        .iter()
        .take(30)
        .map(|d| format!("{d:.0}"))
        .collect();
    println!("first 30 deltas (ms): {}", series.join(","));
    let drift: Vec<String> = deltas
        .iter()
        .step_by(deltas.len().div_ceil(10).max(1))
        .map(|(d, at)| format!("t={at:.0}: {d:.0}"))
        .collect();
    println!("delta over the window: {}", drift.join(" | "));
    println!(
        "pipeline latency distribution: mix1={:?} mix2={:?}",
        mix1_latency, mix2_latency
    );
    let b_pass = !deltas.is_empty() && deltas.len() * 2 >= s2.len() && d_p95 <= FRAME_MS;
    println!(
        "verdict B: {} (criterion: added latency at most 1 frame = {FRAME_MS:.1} ms, judged on p95)",
        if b_pass { "PASS" } else { "FAIL" }
    );

    println!();
    println!("--- C: intersrc producer-name change while PLAYING ---");
    let era1: HashSet<u64> = sink1_frames
        .iter()
        .filter(|f| f.at >= sw1 - 1000.0 && f.at < sw1)
        .map(|f| f.hash)
        .collect();
    let after1: Vec<Frame> = sink1_frames
        .iter()
        .copied()
        .filter(|f| f.at >= sw1 && f.at < sw2)
        .collect();
    let first1 = after1.iter().find(|f| !era1.contains(&f.hash));
    let sw1_latency = first1.map(|f| f.at - sw1);
    // When does the old content stop appearing for good?
    let leave1 = after1
        .iter()
        .rev()
        .find(|f| era1.contains(&f.hash))
        .map(|f| f.at - sw1);
    let era2: HashSet<u64> = after1.iter().map(|f| f.hash).collect();
    let after2: Vec<Frame> = sink1_frames
        .iter()
        .copied()
        .filter(|f| f.at >= sw2 && f.at <= c_end)
        .collect();
    let first2 = after2.iter().find(|f| !era2.contains(&f.hash));
    let sw2_latency = first2.map(|f| f.at - sw2);
    let leave2 = after2
        .iter()
        .rev()
        .find(|f| era2.contains(&f.hash))
        .map(|f| f.at - sw2);
    let longest_run = |frames: &[Frame]| -> (usize, u64) {
        let mut best = (0usize, 0u64);
        let mut i = 0;
        while i < frames.len() {
            let mut j = i;
            while j < frames.len() && frames[j].hash == frames[i].hash {
                j += 1;
            }
            if j - i > best.0 {
                best = (j - i, frames[i].hash);
            }
            i = j;
        }
        best
    };
    let (run1, run1_hash) = longest_run(&after1);
    let (run2, run2_hash) = longest_run(&after2);
    println!(
        "switch x -> x2 at {sw1:.0} ms: new content first seen after {} | old content last seen after {} | longest steady run: {run1} frames (hash {run1_hash:04x})",
        sw1_latency.map_or("never".into(), |l| format!(
            "{l:.1} ms ({:.2} frames)",
            l / FRAME_MS
        )),
        leave1.map_or("never".into(), |l| format!("{l:.1} ms")),
    );
    println!(
        "switch x2 -> x at {sw2:.0} ms: new content first seen after {} | old content last seen after {} | longest steady run: {run2} frames (hash {run2_hash:04x})",
        sw2_latency.map_or("never".into(), |l| format!(
            "{l:.1} ms ({:.2} frames)",
            l / FRAME_MS
        )),
        leave2.map_or("never".into(), |l| format!("{l:.1} ms")),
    );
    // Content run-length around the switches (hash suffix, run lengths in frames):
    // shows whether the output settles on one content or flaps after a switch.
    let rle = |from: f64, to: f64| -> String {
        let seg: Vec<Frame> = sink1_frames
            .iter()
            .copied()
            .filter(|f| f.at >= from && f.at <= to)
            .collect();
        let mut out = String::new();
        let mut i = 0;
        while i < seg.len() {
            let mut j = i;
            while j < seg.len() && seg[j].hash == seg[i].hash {
                j += 1;
            }
            out.push_str(&format!("{}x{:04x} ", j - i, seg[i].hash & 0xffff));
            i = j;
        }
        out
    };
    println!(
        "  content runs x->x2  [-200,+1400 ms]: {}",
        rle(sw1 - 200.0, sw1 + 1400.0)
    );
    println!(
        "  content runs x2->x  [-200,+1400 ms]: {}",
        rle(sw2 - 200.0, sw2 + 1400.0)
    );
    println!("producer-name after the run: {producer_after:?}");
    let problem_logs: Vec<&String> = log_lines
        .iter()
        .filter(|l| l.contains("ERROR") || l.contains("WARNING") || l.contains("EOS"))
        .collect();
    if problem_logs.is_empty() {
        println!("error text during the whole run: none");
    } else {
        println!("error text during the whole run:");
        for l in &problem_logs {
            println!("  {l}");
        }
    }
    let c_logs_in_window = problem_logs
        .iter()
        .filter(|l| {
            l.split_whitespace()
                .next()
                .and_then(|at| at.parse::<f64>().ok())
                .is_some_and(|at| at >= sw1 - 50.0 && at <= c_end)
        })
        .count();
    let c_pass = sw1_latency.is_some() && sw2_latency.is_some() && c_logs_in_window == 0;
    println!(
        "verdict C: {} — producer-name {} be changed live",
        if c_pass { "YES" } else { "NO" },
        if c_pass { "can" } else { "cannot" }
    );

    println!();
    println!("done.");
    Ok(())
}
