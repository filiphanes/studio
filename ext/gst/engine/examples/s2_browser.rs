//! S2 spike (PLAYOUT §3): browser sources through `gstcefsrc` on macOS — throwaway example.
//!
//! Renders a page through `cefsrc` + `cefdemux` at 1920x1080 @ max 50 fps and pulls raw BGRA frames
//! through an appsink, for two checks:
//!
//!   `capture <url> <frames> <out.raw>`  pull N frames, write them raw (BGRA, w*h*4 per frame),
//!                                       print caps, fps from buffer PTS, sampled pixels (alpha!),
//!                                       the animated box bounding box and frame-to-frame diffs
//!   `fps <url> <seconds>`               pull for N seconds and print achieved fps + pixel samples
//!
//! Host requirements learned the hard way (see ext/gst/README.md §S2):
//!   - on macOS the host must run from inside an app bundle (gst-host.app/Contents/MacOS/gst-host):
//!     CEF asserts "Contents/MacOS" in the executable path and wants the framework next to it;
//!   - the main thread must keep a run loop running: gstcefsrc schedules CefDoMessageLoopWork on
//!     the main CFRunLoop (gstcefsrc.cc OnScheduleMessagePumpWork → CFRunLoopGetMain). A GLib main
//!     loop does that (its Darwin poll runs the CFRunLoop — the same reason gst-launch-1.0 works),
//!     so the pulling happens on a worker thread and the main thread runs the loop.

use std::env;
use std::error::Error;
use std::thread;
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;

const WIDTH: i32 = 1920;
const HEIGHT: i32 = 1080;

fn pipeline(url: &str) -> Result<gst::Pipeline, Box<dyn Error>> {
    let desc = format!(
        "cefsrc url={url} max-video-framerate=50/1 ! cefdemux name=d \
         d.video ! video/x-raw,format=BGRA,width={WIDTH},height={HEIGHT} ! \
         queue max-size-buffers=2 leaky=downstream ! appsink name=sink emit-signals=false sync=false"
    );
    let el = gst::parse::launch(&desc)?;
    Ok(el
        .downcast::<gst::Pipeline>()
        .map_err(|_| "not a pipeline")?)
}

fn pump_bus(el: &gst::Element) -> bool {
    if let Some(bus) = el.bus() {
        while let Some(msg) = bus.timed_pop_filtered(
            gst::ClockTime::ZERO,
            &[gst::MessageType::Error, gst::MessageType::Eos],
        ) {
            if let gst::MessageView::Error(e) = msg.view() {
                eprintln!(
                    "BUS error from {:?}: {}",
                    e.src().map(|s| s.path_string()),
                    e.error()
                );
                return false;
            }
            if let gst::MessageView::Eos(_) = msg.view() {
                eprintln!("BUS eos");
                return false;
            }
        }
    }
    true
}

fn px(mem: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
    let o = (y * w + x) * 4;
    [mem[o], mem[o + 1], mem[o + 2], mem[o + 3]]
}

/// The worker: pulls frames until the target is met, reports, writes the dump.
fn pull(
    el: &gst::Pipeline,
    sink: &gst_app::AppSink,
    want_frames: u32,
    want_secs: f64,
    out_path: Option<String>,
) -> Result<(), Box<dyn Error>> {
    let fsz_expect = WIDTH as usize * HEIGHT as usize * 4;
    let mut fsz = 0usize;
    let mut frames: Vec<u8> = Vec::new();
    let mut pts: Vec<u64> = Vec::new(); // ns
    let mut caps_line = String::new();
    let deadline_first = Instant::now() + Duration::from_secs(60);
    let started = Instant::now();

    loop {
        if !pump_bus(el.upcast_ref()) {
            break;
        }
        let elapsed = started.elapsed().as_secs_f64();
        if (want_frames != u32::MAX && frames.len() as u32 / fsz.max(1) as u32 >= want_frames)
            || (want_secs > 0.0 && elapsed > want_secs)
        {
            break;
        }
        let Some(sample) = sink.try_pull_sample(gst::ClockTime::from_mseconds(100)) else {
            if pts.is_empty() && Instant::now() > deadline_first {
                eprintln!("no frame within 60 s, giving up");
                break;
            }
            continue;
        };
        if caps_line.is_empty() {
            caps_line = sample.caps().map(|c| c.to_string()).unwrap_or_default();
            println!("caps: {caps_line}");
        }
        if let Some(buf) = sample.buffer() {
            if let Some(t) = buf.pts() {
                pts.push(t.nseconds());
            }
            if let Ok(mem) = buf.map_readable() {
                let s = mem.as_slice();
                if fsz == 0 {
                    fsz = s.len();
                    println!("buffer bytes: {fsz} (expected {WIDTH}x{HEIGHT}x4 = {fsz_expect})");
                }
                if s.len() == fsz {
                    frames.extend_from_slice(s);
                } else {
                    eprintln!("skipping buffer of {} bytes (expected {fsz})", s.len());
                }
            }
        }
    }

    let n = frames.len().checked_div(fsz).unwrap_or(0);
    println!(
        "frames captured: {n} in {:.2}s",
        started.elapsed().as_secs_f64()
    );
    if pts.len() >= 2 {
        let dt = (pts[pts.len() - 1] - pts[0]) as f64 / 1e9;
        println!(
            "fps from PTS: {:.2} ({} buffers over {:.3}s)",
            (pts.len() - 1) as f64 / dt,
            pts.len(),
            dt
        );
    }
    for f in 0..n {
        let m = &frames[f * fsz..(f + 1) * fsz];
        let t = pts.get(f).map(|t| *t as f64 / 1e9).unwrap_or(f64::NAN);
        let mut line = format!("frame {f} pts={t:.3}");
        for (name, x, y) in [
            ("corner(10,10)", 10usize, 10usize),
            ("corner(1890,1050)", 1890, 1050),
            ("half(960,600)", 960, 600),
            ("logbox(740,160)", 740, 160),
        ] {
            let [b, g, r, a] = px(m, WIDTH as usize, x, y);
            line.push_str(&format!(" | {name}: B={b} G={g} R={r} A={a}"));
        }
        // animated red box bbox
        let (mut x0, mut x1, mut y0, mut y1, mut cnt) =
            (WIDTH as usize, 0usize, HEIGHT as usize, 0usize, 0usize);
        for y in (0..HEIGHT as usize).step_by(4) {
            for x in (0..WIDTH as usize).step_by(4) {
                let [b, g, r, a] = px(m, WIDTH as usize, x, y);
                if a > 200 && r > 120 && g < 100 && b < 100 {
                    cnt += 1;
                    x0 = x0.min(x);
                    x1 = x1.max(x);
                    y0 = y0.min(y);
                    y1 = y1.max(y);
                }
            }
        }
        line.push_str(&format!(" | redbox x={x0}..{x1} y={y0}..{y1} px={cnt}"));
        if f > 0 {
            let p = &frames[(f - 1) * fsz..f * fsz];
            let diff = (0..fsz)
                .step_by(4)
                .filter(|&o| {
                    m[o] != p[o]
                        || m[o + 1] != p[o + 1]
                        || m[o + 2] != p[o + 2]
                        || m[o + 3] != p[o + 3]
                })
                .count();
            line.push_str(&format!(" | diff={diff}px"));
        }
        println!("{line}");
    }
    if let Some(path) = out_path {
        std::fs::write(&path, &frames[..n * fsz])?;
        println!("wrote {path}");
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().collect();
    let (mode, url) = (
        args.get(1).map(String::as_str),
        args.get(2).map(String::as_str),
    );
    let url = url.unwrap_or("about:blank");

    gst::init()?;
    let el = pipeline(url)?;
    let sink = el
        .by_name("sink")
        .ok_or("no appsink")?
        .downcast::<gst_app::AppSink>()
        .map_err(|_| "appsink downcast failed")?;

    // NULL→READY on the main thread: on macOS gstcefsrc initializes CEF inline when called from it.
    el.set_state(gst::State::Playing)?;

    let (want_frames, want_secs, out_path) = match mode {
        Some("capture") => (
            args.get(3).and_then(|s| s.parse().ok()).unwrap_or(250u32),
            0.0,
            args.get(4).cloned(),
        ),
        Some("fps") => (
            u32::MAX,
            args.get(3).and_then(|s| s.parse().ok()).unwrap_or(20.0),
            None,
        ),
        _ => {
            eprintln!(
                "usage: {} capture <url> <frames> <out.raw> | fps <url> <seconds>",
                args[0]
            );
            std::process::exit(2);
        }
    };

    let main_loop = gst::glib::MainLoop::new(None, false);
    let ml = main_loop.clone();
    let worker = thread::spawn(move || {
        let r = pull(&el, &sink, want_frames, want_secs, out_path).map_err(|e| e.to_string());
        let _ = el.set_state(gst::State::Null);
        ml.quit();
        r
    });
    main_loop.run(); // the main thread pumps the CFRunLoop (and so CefDoMessageLoopWork)
    let r = worker.join().map_err(|_| "worker panicked")?;
    r.map_err(|e| e.into())
}
