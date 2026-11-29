//! S5 spike — A/B preload + manual mix (PLAYOUT §3 S5).
//!
//! Foreground clip A plays through its own pipeline into `intersink s5a`. Clip B is preloaded in
//! its own pipeline, PAUSED on its first frame (prerolled; `gst-plugin-inter` forwards the preroll
//! sample to consumers). The channel pipeline (`intersrc` x2 -> `queue` -> `compositor` ->
//! `appsink`) crossfades with the compositor's B pad `alpha` driven 0->1 by a 60 Hz property loop;
//! when the mix reaches 1, A is released (its pipeline goes to NULL).
//!
//! Both clips are generated raw RGBA files whose frame k is a solid colour that identifies k
//! exactly (`a_color`/`b_color`), so every pure buffer at the compositor's pads decodes to its
//! frame index and every captured output frame decodes to its blend alpha and its (A frame, B
//! frame) pair. That makes the pass criterion ("B starts from frame 0 at the moment of the take,
//! with no black frame") objectively checkable, not a subjective impression.
//!
//! The colour code: A frame k is (255, 97k mod 256, 64), B frame j is (131j mod 256, 255, 128).
//! 97 and 131 are coprime with 256, so the first 256 indices are distinct. The blue channel
//! carries the blend alpha only (out_b = 64 + 64 alpha), which anchors alpha exactly; given alpha,
//! the red channel carries j and the green channel carries k. The decoder reports the distance to
//! the second-nearest candidate (`gap`) so every frame's identification is accompanied by its own
//! error bar (a "?" marks a frame where the 8-bit rounding cannot tell two candidates apart).
//!
//! The three clocking modes compare how B's clip timeline is placed at the take. PLAYOUT §2.3
//! mandates the system monotonic clock, one shared base time and `start-time = NONE` for all
//! pipelines, while Transport says a clip with `startedAt` = now, `position` = 0 must show its
//! frame 0 at "now". The modes:
//!
//! - `shared`: shared base time only; B goes to PLAYING at the take with its 0-based timestamps.
//! - `rebase`: at the take, B's pipeline base time is set to the take (B's frame 0 renders at it).
//! - `offset`: at the take, a pad offset equal to the take's running time is set on B's last src
//!   pad (`gst_pad_set_offset`, "only reliable on source pads"), so B's buffers carry running time
//!   `take + position` on the shared timeline.
//!
//! Evidence per run (printed; CSV + BMP frames in the output directory): every buffer the
//! compositor's A/B sink pads receive (PTS, arrival wall time, decoded frame), every output frame
//! pulled from the appsink at render time (decoded alpha, k, j, residual), every alpha write of
//! the 60 Hz loop and the moment A was released.
//!
//! Usage: `cargo run --example s5_ab_mix -- <out_dir> <shared|rebase|rebase-keep|offset>`

use anyhow::{Context, Result};
use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const W: usize = 320;
const H: usize = 180;
const FPS: u64 = 25;
const CLIP_FRAMES: usize = 200;
const PRELOAD_MS: u64 = 2_000;
const TAKE_MS: u64 = 3_500;
const RAMP_MS: u64 = 1_000;
const RAMP_HZ: u64 = 60;
const END_AFTER_TAKE_MS: u64 = 2_500;

#[derive(Clone, Copy, Debug)]
enum Mode {
    Shared,
    Rebase,
    /// Diagnostic: `rebase`, but A is released at the end instead of at mix = 1 (does the freeze
    /// correlate with the release or with the timestamp skew alone?).
    RebaseKeep,
    Offset,
}

impl Mode {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "shared" => Some(Self::Shared),
            "rebase" => Some(Self::Rebase),
            "rebase-keep" => Some(Self::RebaseKeep),
            "offset" => Some(Self::Offset),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Rebase => "rebase",
            Self::RebaseKeep => "rebase-keep",
            Self::Offset => "offset",
        }
    }

    fn release_at_mix(self) -> bool {
        !matches!(self, Self::RebaseKeep)
    }
}

/// A frame k: (255, 97k mod 256, 64); B frame j: (131j mod 256, 255, 128). See the module docs.
fn a_color(k: usize) -> [u8; 3] {
    [255, ((97 * k) % 256) as u8, 64]
}

fn b_color(j: usize) -> [u8; 3] {
    [((131 * j) % 256) as u8, 255, 128]
}

fn a_g(k: usize) -> f64 {
    ((97 * k) % 256) as f64
}

fn b_r(j: usize) -> f64 {
    ((131 * j) % 256) as f64
}

fn write_clip(path: &Path, color: impl Fn(usize) -> [u8; 3]) -> Result<()> {
    let mut file =
        std::fs::File::create(path).with_context(|| format!("cannot create {}", path.display()))?;
    let mut frame = vec![0u8; W * H * 4];
    for k in 0..CLIP_FRAMES {
        let c = color(k);
        for px in frame.as_chunks_mut::<4>().0 {
            px[0] = c[0];
            px[1] = c[1];
            px[2] = c[2];
            px[3] = 255;
        }
        file.write_all(&frame)?;
    }
    file.flush()?;
    Ok(())
}

fn now_ns() -> u64 {
    gst::SystemClock::obtain().time().nseconds()
}

fn sleep_until_ns(target: u64) {
    loop {
        let now = now_ns();
        if now >= target {
            return;
        }
        std::thread::sleep(Duration::from_nanos((target - now).min(2_000_000)));
    }
}

fn ms(ns: u64) -> f64 {
    ns as f64 / 1e6
}

/// Mean colour of an RGBA frame (the frames are solid, so the mean is the exact blend colour
/// up to the compositor's 8-bit rounding).
fn mean_rgba(data: &[u8]) -> (f64, f64, f64) {
    let mut sr = 0u64;
    let mut sg = 0u64;
    let mut sb = 0u64;
    let mut n = 0u64;
    for px in data.as_chunks::<4>().0 {
        sr += px[0] as u64;
        sg += px[1] as u64;
        sb += px[2] as u64;
        n += 1;
    }
    (
        sr as f64 / n as f64,
        sg as f64 / n as f64,
        sb as f64 / n as f64,
    )
}

/// Nearest frame index whose coded colour value matches `target` (pure buffers), exact by
/// construction.
fn index_of(value: f64, mult: usize) -> usize {
    let target = value.round() as i64;
    (0..CLIP_FRAMES)
        .min_by_key(|k| (((mult * k) % 256) as i64 - target).abs())
        .unwrap_or(0)
}

/// Nearest coded index for a mixed frame, with the distance to the match and to the second-nearest
/// candidate. `gap` is the error bar of the identification: below ~2 the 8-bit rounding cannot
/// separate the candidates (`dist <= 0.5` is an exact decode, as for pure frames).
fn decode_index(target: f64, mult: usize) -> (usize, f64, f64) {
    let mut best = (f64::INFINITY, 0usize);
    let mut second = f64::INFINITY;
    for k in 0..CLIP_FRAMES {
        let d = (((mult * k) % 256) as f64 - target).abs();
        if d < best.0 {
            second = best.0;
            best = (d, k);
        } else {
            second = second.min(d);
        }
    }
    (best.1, best.0, second - best.0)
}

/// Decode a mixed output frame: alpha from the blue channel, then k (green) and j (red).
struct Decode {
    alpha: f64,
    k: usize,
    k_exact: bool,
    k_gap: f64,
    j: usize,
    j_exact: bool,
    j_gap: f64,
    resid: f64,
}

fn decode_frame(r: f64, g: f64, b: f64) -> Decode {
    let alpha = ((b - 64.0) / 64.0).clamp(0.0, 1.0);
    let (k, k_dist, k_gap) = if alpha < 0.985 {
        decode_index((g - alpha * 255.0) / (1.0 - alpha), 97)
    } else {
        (0, f64::INFINITY, f64::INFINITY)
    };
    let (j, j_dist, j_gap) = if alpha > 0.015 {
        decode_index((r - (1.0 - alpha) * 255.0) / alpha, 131)
    } else {
        (0, f64::INFINITY, f64::INFINITY)
    };
    let pr = (1.0 - alpha) * 255.0 + alpha * b_r(j);
    let pg = (1.0 - alpha) * a_g(k) + alpha * 255.0;
    let resid = ((r - pr).powi(2) + (g - pg).powi(2) + (b - (64.0 + 64.0 * alpha)).powi(2)).sqrt();
    Decode {
        alpha,
        k,
        k_exact: k_dist <= 0.5,
        k_gap,
        j,
        j_exact: j_dist <= 0.5,
        j_gap,
        resid,
    }
}

fn mark(index: usize, exact: bool, gap: f64, valid: bool) -> String {
    if !valid {
        return "n/a".to_string();
    }
    format!("{index}{}", if exact || gap >= 2.0 { "" } else { "?" })
}

struct FrameRec {
    wall_ns: u64,
    pts_ns: Option<u64>,
    r: f64,
    g: f64,
    b: f64,
    data: Vec<u8>,
}

struct PadRec {
    wall_ns: u64,
    pts_ns: Option<u64>,
    which: char,
    index: usize,
    r: f64,
    g: f64,
    b: f64,
}

struct WriteRec {
    wall_ns: u64,
    value: f64,
}

/// A BUFFER probe that decodes each pure buffer at a compositor sink pad to its frame index.
fn add_decode_probe(pad: &gst::Pad, which: char, recs: Arc<Mutex<Vec<PadRec>>>) {
    pad.add_probe(gst::PadProbeType::BUFFER, move |_pad, info| {
        if let Some(buf) = info.buffer()
            && let Ok(map) = buf.map_readable()
        {
            let (r, g, b) = mean_rgba(&map);
            let index = match which {
                'b' => index_of(r, 131),
                _ => index_of(g, 97),
            };
            recs.lock().unwrap().push(PadRec {
                wall_ns: now_ns(),
                pts_ns: buf.pts().map(|t| t.nseconds()),
                which,
                index,
                r,
                g,
                b,
            });
        }
        gst::PadProbeReturn::Ok
    });
}

/// The 60 Hz property loop: compositor B pad `alpha` 0 -> 1 over RAMP_MS, then release A (unless
/// the diagnostic mode keeps it to the end).
fn alpha_loop(
    pad: gst::Pad,
    pipe_a: gst::Pipeline,
    take_ns: u64,
    release_at_mix: bool,
    writes: Arc<Mutex<Vec<WriteRec>>>,
    released: Arc<Mutex<Option<u64>>>,
) {
    for i in 0..=RAMP_HZ {
        let target = take_ns + (i * RAMP_MS * 1_000_000) / RAMP_HZ;
        sleep_until_ns(target);
        let value = i as f64 / RAMP_HZ as f64;
        pad.set_property("alpha", value);
        writes.lock().unwrap().push(WriteRec {
            wall_ns: now_ns(),
            value,
        });
    }
    if release_at_mix {
        if let Err(err) = pipe_a.set_state(gst::State::Null) {
            eprintln!("s5: releasing A failed: {err}");
        }
        *released.lock().unwrap() = Some(now_ns());
    }
}

/// 24-bit BMP (lossless, openable everywhere) from an RGBA frame.
fn write_bmp(path: &Path, rgba: &[u8]) -> Result<()> {
    let row = W * 3;
    let pad = (4 - row % 4) % 4;
    let data_size = ((row + pad) * H) as u32;
    let mut out = std::fs::File::create(path)?;
    out.write_all(b"BM")?;
    out.write_all(&(54u32 + data_size).to_le_bytes())?;
    out.write_all(&[0u8; 4])?;
    out.write_all(&54u32.to_le_bytes())?;
    out.write_all(&40u32.to_le_bytes())?;
    out.write_all(&(W as i32).to_le_bytes())?;
    out.write_all(&(H as i32).to_le_bytes())?;
    out.write_all(&1u16.to_le_bytes())?;
    out.write_all(&24u16.to_le_bytes())?;
    out.write_all(&[0u8; 24])?;
    for y in (0..H).rev() {
        for x in 0..W {
            let px = &rgba[(y * W + x) * 4..(y * W + x) * 4 + 3];
            out.write_all(&[px[2], px[1], px[0]])?;
        }
        out.write_all(&vec![0u8; pad])?;
    }
    Ok(())
}

fn pts_str(pts_ns: Option<u64>) -> String {
    pts_ns
        .map(|p| format!("{:.1}", ms(p)))
        .unwrap_or_else(|| "n/a".to_string())
}

#[allow(clippy::too_many_arguments)]
fn report(
    out_dir: &Path,
    mode: Mode,
    take_ns: u64,
    released: Option<u64>,
    frames: &[FrameRec],
    pads: &[PadRec],
    writes: &[WriteRec],
    segments: &[(u64, String)],
) -> Result<()> {
    println!();
    println!(
        "=== S5 A/B preload + manual mix: mode={} ===",
        mode.as_str()
    );
    println!(
        "clip {}x{} @{} fps, {} frames; preload at +{} ms, take at +{} ms, ramp {} ms at {} Hz, \
         capture ends take+{} ms (times rel. the take, pts = buffer running time)",
        W, H, FPS, CLIP_FRAMES, PRELOAD_MS, TAKE_MS, RAMP_MS, RAMP_HZ, END_AFTER_TAKE_MS
    );
    println!(
        "captured output frames: {}; buffers at compositor pads: {}; alpha writes: {}",
        frames.len(),
        pads.len(),
        writes.len()
    );
    if !segments.is_empty() {
        println!("segment events on the B pad:");
        for (wall, text) in segments {
            println!("  {:+.1} ms: {text}", ms(*wall) - ms(take_ns));
        }
    }

    // CSV evidence.
    let mut f = std::fs::File::create(out_dir.join("frames.csv"))?;
    writeln!(
        f,
        "idx,wall_ms_rel_take,pts_ms,r,g,b,alpha,k,k_gap,j,j_gap,resid"
    )?;
    let mut decs: Vec<(u64, Option<u64>, f64, f64, f64, Decode)> = Vec::new();
    for (idx, frame) in frames.iter().enumerate() {
        let d = decode_frame(frame.r, frame.g, frame.b);
        writeln!(
            f,
            "{},{:.3},{},{:.2},{:.2},{:.2},{:.4},{},{:.2},{},{:.2},{:.3}",
            idx,
            ms(frame.wall_ns) - ms(take_ns),
            pts_str(frame.pts_ns),
            frame.r,
            frame.g,
            frame.b,
            d.alpha,
            d.k,
            d.k_gap,
            d.j,
            d.j_gap,
            d.resid
        )?;
        decs.push((frame.wall_ns, frame.pts_ns, frame.r, frame.g, frame.b, d));
    }
    let mut f = std::fs::File::create(out_dir.join("pads.csv"))?;
    writeln!(f, "which,wall_ms_rel_take,pts_ms,index,r,g,b")?;
    for p in pads {
        writeln!(
            f,
            "{},{:.3},{},{},{:.2},{:.2},{:.2}",
            p.which,
            ms(p.wall_ns) - ms(take_ns),
            pts_str(p.pts_ns),
            p.index,
            p.r,
            p.g,
            p.b
        )?;
    }
    let mut f = std::fs::File::create(out_dir.join("writes.csv"))?;
    writeln!(f, "wall_ms_rel_take,value")?;
    for w in writes {
        writeln!(f, "{:.3},{:.4}", ms(w.wall_ns) - ms(take_ns), w.value)?;
    }

    // BMP evidence frames around the take.
    let mut saved = 0usize;
    for (idx, frame) in frames.iter().enumerate() {
        let rel = ms(frame.wall_ns) as i64 - ms(take_ns) as i64;
        if (-600..=1800).contains(&rel) {
            write_bmp(
                &out_dir.join(format!("frame_{idx:03}_rel{rel}ms.bmp")),
                &frame.data,
            )?;
            saved += 1;
        }
    }
    println!(
        "wrote frames.csv, pads.csv, writes.csv and {saved} BMP frames to {}",
        out_dir.display()
    );

    // The B buffers at the compositor pad around the take (what the mixer received).
    let b_recs: Vec<&PadRec> = pads.iter().filter(|p| p.which == 'b').collect();
    println!();
    println!("-- B buffers at the compositor sink pad (probe; exact frame decode) --");
    for p in b_recs
        .iter()
        .filter(|p| ms(p.wall_ns) - ms(take_ns) > -2100.0 && ms(p.wall_ns) - ms(take_ns) < 700.0)
    {
        println!(
            "  wall {:+8.1} ms  pts {:>7} ms  B frame {}",
            ms(p.wall_ns) - ms(take_ns),
            pts_str(p.pts_ns),
            p.index
        );
    }
    let after_tail: Vec<&&PadRec> = b_recs
        .iter()
        .filter(|p| ms(p.wall_ns) - ms(take_ns) >= 700.0)
        .collect();
    if let Some(p) = after_tail.last() {
        println!(
            "  ({} further B buffers; last one: wall {:+.1} ms, B frame {})",
            after_tail.len(),
            ms(p.wall_ns) - ms(take_ns),
            p.index
        );
    }

    // The output frames around the take.
    println!();
    println!("-- compositor output frames around the take --");
    println!("   wall(ms)     pts(ms)     mean RGB          alpha   A k      B j    resid");
    for (wall, pts, r, g, b, d) in &decs {
        let rel = ms(*wall) - ms(take_ns);
        if (-400.0..=1500.0).contains(&rel) {
            println!(
                "  {:+9.1}  {:>9}   {:5.1} {:5.1} {:5.1}   {:.4}  {:>4}  {:>6}   {:.2}{}",
                rel,
                pts_str(*pts),
                r,
                g,
                b,
                d.alpha,
                mark(d.k, d.k_exact, d.k_gap, d.alpha < 0.985),
                mark(d.j, d.j_exact, d.j_gap, d.alpha > 0.015),
                d.resid,
                if d.resid > 3.0 {
                    "  <-- inconsistent"
                } else {
                    ""
                }
            );
        }
    }

    // ---------------- criteria ----------------
    println!();
    println!("-- pass criteria --");

    // (a) no black frame at the take.
    let mut black = 0usize;
    let mut min_lum = f64::INFINITY;
    for (wall, _, r, g, b, _) in &decs {
        let rel = ms(*wall) - ms(take_ns);
        if (-1000.0..=2000.0).contains(&rel) {
            let lum = r.max(*g).max(*b);
            min_lum = min_lum.min(lum);
            if lum < 16.0 {
                black += 1;
            }
        }
    }
    let pass_a = black == 0;
    println!(
        "(a) no black frame at the take: [{} .. {:+} ms] min of max(mean RGB) = {:.1}, black frames = {} -> {}",
        -1000,
        2000,
        min_lum,
        black,
        if pass_a { "PASS" } else { "FAIL" }
    );

    // (b) B starts from frame 0 at the moment of the take.
    let after: Vec<&&PadRec> = b_recs
        .iter()
        .filter(|p| ms(p.wall_ns) - ms(take_ns) > -1.0)
        .collect();
    let last_before = b_recs
        .iter()
        .rev()
        .find(|p| ms(p.wall_ns) - ms(take_ns) <= -1.0);
    let mut seq_ok = true;
    let mut expect = None;
    for p in after.iter().take(20) {
        if let Some(e) = expect
            && p.index != e
        {
            seq_ok = false;
        }
        expect = Some(p.index + 1);
    }
    let spacings: Vec<f64> = after
        .windows(2)
        .take(10)
        .map(|w| ms(w[1].wall_ns) - ms(w[0].wall_ns))
        .collect();
    let mean_spacing = if spacings.is_empty() {
        f64::NAN
    } else {
        spacings.iter().sum::<f64>() / spacings.len() as f64
    };
    println!(
        "(b) B buffers at the mixer (probe): last before the take = frame {}, first 10 after = {:?}",
        last_before
            .map(|p| p.index.to_string())
            .unwrap_or_else(|| "none".to_string()),
        after.iter().take(10).map(|p| p.index).collect::<Vec<_>>()
    );
    println!(
        "    consecutive +1 after the take: {}, mean buffer spacing {:.1} ms (clip frame = {:.1} ms)",
        if seq_ok { "yes" } else { "NO" },
        mean_spacing,
        1000.0 / FPS as f64
    );
    // Output frames in the take window: must be consistent with B frame 0 on the pad (the probe
    // proves the pad held frame 0 there; note j=1 would differ by only alpha x 131 <= 2.2 in this
    // window, below the ~3 discrimination band, so the exact proof is the pad probe above).
    let mut window_worst = 0.0f64;
    for (wall, _, r, _g, _b, d) in &decs {
        let rel = ms(*wall) - ms(take_ns);
        if (-1.0..=80.0).contains(&rel) {
            window_worst = window_worst.max((r - (1.0 - d.alpha) * 255.0).abs());
        }
    }
    let window_ok = window_worst <= 3.0;
    println!(
        "    output frames in [take, +80 ms] (the pad holds frame 0 there): worst |mean R - (1-alpha)255| = {:.1} -> consistent with B frame 0: {}",
        window_worst,
        if window_ok { "yes" } else { "NO" }
    );
    // Tail after the mix completes: pure B decodes exactly; j must advance +1 per frame from the take.
    let mut frozen = false;
    let mut tail_dev: Option<(f64, usize)> = None;
    let mut prev_j: Option<usize> = None;
    let mut tail_count = 0usize;
    let tail_start_ns = take_ns + (RAMP_MS + 80) * 1_000_000;
    for (wall, _, _, _, _, d) in &decs {
        let rel = ms(*wall) - ms(take_ns);
        if *wall <= tail_start_ns || d.alpha < 0.98 {
            continue;
        }
        tail_count += 1;
        if let Some(p) = prev_j
            && d.j == p
        {
            frozen = true;
        }
        prev_j = Some(d.j);
        // Content time is ~30 ms before render (measured from the alpha writes vs decoded alpha).
        let expected = (rel - 30.0) / (1000.0 / FPS as f64);
        let dev = (d.j as f64 - expected).abs();
        if tail_dev.is_none_or(|(v, _)| dev > v) {
            tail_dev = Some((dev, d.j));
        }
    }
    let tail_ok = !frozen && tail_dev.is_some_and(|(dev, _)| dev <= 3.0);
    if let Some((dev, j)) = tail_dev {
        println!(
            "    tail after the mix ({} frames, exact decode): advances +1 per frame: {}, max |j - (content-take)/40 ms| = {:.1} (j = {}) -> continuous from frame 0 at the take: {}",
            tail_count,
            if frozen { "NO (frozen)" } else { "yes" },
            dev,
            j,
            if tail_ok { "yes" } else { "NO" }
        );
    }
    let probe_ok = last_before.is_some_and(|p| p.index == 0)
        && !after.is_empty()
        && seq_ok
        && (30.0..=50.0).contains(&mean_spacing);
    let pass_b = probe_ok && window_ok && tail_ok;
    println!(
        "(b) B starts from frame 0 at the take (preload frame 0 held at the take, then 1,2,3... at the clip rate, output consistent): -> {}",
        if pass_b { "PASS" } else { "FAIL" }
    );

    // (c) the crossfade follows the 60 Hz alpha ramp.
    let n = writes.len();
    let spacings: Vec<f64> = writes
        .windows(2)
        .map(|w| ms(w[1].wall_ns) - ms(w[0].wall_ns))
        .collect();
    let mean_write_gap = if spacings.is_empty() {
        f64::NAN
    } else {
        spacings.iter().sum::<f64>() / spacings.len() as f64
    };
    let mut sx = 0.0;
    let mut sy = 0.0;
    let mut sxx = 0.0;
    let mut sxy = 0.0;
    let mut cnt = 0.0;
    let mut max_dev = 0.0f64;
    for (wall, _, _, _, _, d) in &decs {
        let rel = ms(*wall) - ms(take_ns);
        if (0.0..=RAMP_MS as f64).contains(&rel) {
            let expected = (rel / RAMP_MS as f64).clamp(0.0, 1.0);
            max_dev = max_dev.max((d.alpha - expected).abs());
            sx += rel / 1000.0;
            sy += d.alpha;
            sxx += (rel / 1000.0) * (rel / 1000.0);
            sxy += (rel / 1000.0) * d.alpha;
            cnt += 1.0;
        }
    }
    let slope = if cnt > 1.0 {
        (cnt * sxy - sx * sy) / (cnt * sxx - sx * sx)
    } else {
        f64::NAN
    };
    println!(
        "(c) 60 Hz alpha ramp: {} writes ({}..{:.3}), mean write gap {:.2} ms; decoded alpha slope {:.3} /s over the ramp, max |decoded - ideal| {:.3}",
        n,
        writes
            .first()
            .map(|w| format!("{:+.1}", ms(w.wall_ns) - ms(take_ns)))
            .unwrap_or_else(|| "n/a".to_string()),
        writes.last().map(|w| w.value).unwrap_or(f64::NAN),
        mean_write_gap,
        slope,
        max_dev
    );
    // After the mix reaches 1 (and one frame of aggregation latency), output must be pure B.
    let mut after_release_ok = true;
    if let Some(release) = released {
        for (wall, _, _, _, _, d) in &decs {
            if ms(*wall) - ms(release) > 80.0 && (d.alpha < 0.98 || d.resid > 3.0) {
                after_release_ok = false;
            }
        }
        println!(
            "    mix reached 1 at {:+.1} ms; A released at {:+.1} ms; frames after release+80 ms are pure B (alpha 1, resid < 3): {}",
            writes
                .last()
                .map(|w| ms(w.wall_ns) - ms(take_ns))
                .unwrap_or(f64::NAN),
            ms(release) - ms(take_ns),
            if after_release_ok { "yes" } else { "NO" }
        );
    }
    let pass_c =
        n as u64 == RAMP_HZ + 1 && (slope - 1.0).abs() < 0.15 && max_dev < 0.10 && after_release_ok;
    println!(
        "(c) crossfade follows the 60 Hz ramp and finishes on pure B with A released: -> {}",
        if pass_c { "PASS" } else { "FAIL" }
    );

    println!();
    println!(
        "RESULT mode={} : (a) {} (b) {} (c) {}",
        mode.as_str(),
        if pass_a { "PASS" } else { "FAIL" },
        if pass_b { "PASS" } else { "FAIL" },
        if pass_c { "PASS" } else { "FAIL" }
    );
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let out_dir = PathBuf::from(
        args.get(1)
            .context("usage: s5_ab_mix <out_dir> <shared|rebase|rebase-keep|offset>")?,
    );
    let mode = Mode::parse(args.get(2).map(String::as_str).unwrap_or(""))
        .context("usage: s5_ab_mix <out_dir> <shared|rebase|rebase-keep|offset>")?;
    std::fs::create_dir_all(&out_dir)?;

    gst::init().context("gst init")?;
    gstrsinter::plugin_register_static().context("cannot register the rsinter plugin")?;
    println!(
        "s5_ab_mix: GStreamer {}.{}.{}.{}, mode {}",
        gst::version().0,
        gst::version().1,
        gst::version().2,
        gst::version().3,
        mode.as_str()
    );

    // Generated clip files: every frame identifiable (see a_color/b_color).
    let clip_a = out_dir.join("clip_a.rgba");
    let clip_b = out_dir.join("clip_b.rgba");
    write_clip(&clip_a, a_color)?;
    write_clip(&clip_b, b_color)?;
    println!("s5: wrote {} and {}", clip_a.display(), clip_b.display());

    // A and B: one pipeline per clip, ending in its own intersink (PLAYOUT §2.2 "ly=" producer).
    let desc_a = format!(
        "filesrc location=\"{}\" ! rawvideoparse format=rgba width={W} height={H} framerate={FPS}/1 \
         ! videoconvert ! capsfilter name=cf_a caps=\"video/x-raw,format=RGBA,width={W},height={H},framerate={FPS}/1\" \
         ! intersink name=is_a producer-name=s5a",
        clip_a.display()
    );
    let desc_b = format!(
        "filesrc location=\"{}\" ! rawvideoparse format=rgba width={W} height={H} framerate={FPS}/1 \
         ! videoconvert ! capsfilter name=cf_b caps=\"video/x-raw,format=RGBA,width={W},height={H},framerate={FPS}/1\" \
         ! intersink name=is_b producer-name=s5b",
        clip_b.display()
    );
    let pipe_a: gst::Pipeline = gst::parse::launch(&desc_a)
        .context("pipeline A")?
        .downcast()
        .map_err(|_| anyhow::anyhow!("pipeline A did not parse to a pipeline"))?;
    let pipe_b: gst::Pipeline = gst::parse::launch(&desc_b)
        .context("pipeline B")?
        .downcast()
        .map_err(|_| anyhow::anyhow!("pipeline B did not parse to a pipeline"))?;

    // The channel: intersrc per clip -> queue -> compositor -> appsink (standing in for the
    // layermixer and the channel's intersink; PLAYOUT §2.5 channelGraph).
    let desc_m = format!(
        "compositor name=mix background=black force-live=true ! videoconvert \
         ! video/x-raw,format=RGBA,width={W},height={H},framerate={FPS}/1 \
         ! appsink name=cap sync=true emit-signals=false max-buffers=0 drop=false \
         intersrc name=src_a producer-name=s5a ! queue name=qa ! mix.sink_0 \
         intersrc name=src_b producer-name=s5b ! queue name=qb ! mix.sink_1"
    );
    let pipe_m: gst::Pipeline = gst::parse::launch(&desc_m)
        .context("mixer pipeline")?
        .downcast()
        .map_err(|_| anyhow::anyhow!("mixer did not parse to a pipeline"))?;
    let appsink = pipe_m
        .by_name("cap")
        .and_then(|e| e.downcast::<gst_app::AppSink>().ok())
        .context("appsink cap")?;

    // Compositor pads: A underneath at full alpha, B on top at alpha 0 (the mix ramps it to 1).
    let mix = pipe_m.by_name("mix").context("compositor")?;
    let pad_a = mix.static_pad("sink_0").context("compositor sink_0")?;
    let pad_b = mix.static_pad("sink_1").context("compositor sink_1")?;
    pad_b.set_property("alpha", 0.0f64);
    pad_b.set_property("zorder", 1u32);
    let cf_b_src = pipe_b
        .by_name("cf_b")
        .and_then(|e| e.static_pad("src"))
        .context("cf_b src pad")?;

    // One shared clock, one shared base time, start-time NONE (PLAYOUT §2.3).
    let clock = gst::SystemClock::obtain();
    let base_ns = clock.time().nseconds();
    for p in [&pipe_a, &pipe_b, &pipe_m] {
        p.set_clock(Some(&clock))?;
        p.set_start_time(gst::ClockTime::NONE);
        p.set_base_time(gst::ClockTime::from_nseconds(base_ns));
    }

    // Measurement plumbing.
    let pads: Arc<Mutex<Vec<PadRec>>> = Arc::new(Mutex::new(Vec::new()));
    add_decode_probe(&pad_a, 'a', pads.clone());
    add_decode_probe(&pad_b, 'b', pads.clone());
    let segments: Arc<Mutex<Vec<(u64, String)>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let segments = segments.clone();
        pad_b.add_probe(gst::PadProbeType::EVENT_DOWNSTREAM, move |_pad, info| {
            if let Some(ev) = info.event()
                && let gst::EventView::Segment(seg) = ev.view()
            {
                segments
                    .lock()
                    .unwrap()
                    .push((now_ns(), format!("{:?}", seg.segment())));
            }
            gst::PadProbeReturn::Ok
        });
    }
    let frames: Arc<Mutex<Vec<FrameRec>>> = Arc::new(Mutex::new(Vec::new()));
    let writes: Arc<Mutex<Vec<WriteRec>>> = Arc::new(Mutex::new(Vec::new()));
    let released: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
    let done = Arc::new(AtomicBool::new(false));
    let mut threads = Vec::new();
    {
        let appsink = appsink.clone();
        let frames = frames.clone();
        let done = done.clone();
        threads.push(std::thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                if let Some(sample) = appsink.try_pull_sample(gst::ClockTime::from_mseconds(200))
                    && let Some(buf) = sample.buffer()
                    && let Ok(map) = buf.map_readable()
                {
                    let (r, g, b) = mean_rgba(&map);
                    frames.lock().unwrap().push(FrameRec {
                        wall_ns: now_ns(),
                        pts_ns: buf.pts().map(|t| t.nseconds()),
                        r,
                        g,
                        b,
                        data: map.to_vec(),
                    });
                }
            }
        }));
    }

    // Run the timeline: A plays as the foreground, B is preloaded paused on its first frame, then
    // the manual mix ramps B in at 60 Hz and A is released when the mix reaches 1.
    pipe_m.set_state(gst::State::Playing)?;
    pipe_a.set_state(gst::State::Playing)?;
    sleep_until_ns(base_ns + PRELOAD_MS * 1_000_000);
    pipe_b.set_state(gst::State::Paused)?;
    // Wait for B's preroll (position must sit on frame 0).
    let deadline = now_ns() + 3_000_000_000;
    loop {
        let (_, _cur, pending) = pipe_b.state(gst::ClockTime::from_mseconds(100));
        if pending == gst::State::VoidPending || now_ns() > deadline {
            break;
        }
    }
    println!(
        "s5: B preloaded at {:+.1} ms (rel. base): state {:?}, position {:?}",
        ms(now_ns()) - ms(base_ns),
        pipe_b.current_state(),
        pipe_b.query_position::<gst::ClockTime>()
    );

    sleep_until_ns(base_ns + TAKE_MS * 1_000_000);
    let take_ns = now_ns();
    match mode {
        Mode::Shared => {}
        Mode::Rebase | Mode::RebaseKeep => {
            pipe_b.set_base_time(gst::ClockTime::from_nseconds(take_ns))
        }
        Mode::Offset => {
            cf_b_src.set_offset(take_ns as i64 - base_ns as i64);
        }
    }
    pipe_b.set_state(gst::State::Playing)?;
    println!(
        "s5: TAKE at {:+.1} ms (rel. base); mode {} applied to B, B set to PLAYING",
        ms(take_ns) - ms(base_ns),
        mode.as_str()
    );
    {
        let pad_b = pad_b.clone();
        let pipe_a = pipe_a.clone();
        let writes = writes.clone();
        let released = released.clone();
        let release_at_mix = mode.release_at_mix();
        threads.push(std::thread::spawn(move || {
            alpha_loop(pad_b, pipe_a, take_ns, release_at_mix, writes, released);
        }));
    }

    sleep_until_ns(take_ns + END_AFTER_TAKE_MS * 1_000_000);
    done.store(true, Ordering::Relaxed);
    for t in threads {
        let _ = t.join();
    }
    if !mode.release_at_mix() {
        // Diagnostic: release A only now, and record it as the release moment.
        let _ = pipe_a.set_state(gst::State::Null);
        *released.lock().unwrap() = Some(now_ns());
    }
    for p in [&pipe_a, &pipe_b, &pipe_m] {
        let _ = p.set_state(gst::State::Null);
    }

    let frames = std::mem::take(&mut *frames.lock().unwrap());
    let pads = std::mem::take(&mut *pads.lock().unwrap());
    let writes = std::mem::take(&mut *writes.lock().unwrap());
    let segments = std::mem::take(&mut *segments.lock().unwrap());
    let released = *released.lock().unwrap();
    report(
        &out_dir, mode, take_ns, released, &frames, &pads, &writes, &segments,
    )
}
