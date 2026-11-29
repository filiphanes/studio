//! S2 spike (PLAYOUT §3): 20 start/stop cycles of a browser source in one process — leak check.
//!
//! Each cycle builds `cefsrc ! cefdemux ! appsink`, runs it to the first frame, plays it for a few
//! seconds, sets it to NULL and drops it, then reports the process RSS (own + CEF subprocesses).
//! A leak shows up as RSS after cycle 20 far above cycle 1. Run from inside gst-host.app on macOS
//! (the host must live in an app bundle; the main thread runs the GLib main loop because gstcefsrc
//! schedules the CEF message pump on the main CFRunLoop).
//!
//! Everything runs on the **main thread**: `CefInitialize` (inside the first `set_state(PLAYING)`)
//! must be called on it, so starting the pipeline from a worker thread hangs forever with no CEF
//! subprocess ever appearing. Waits pump the GLib main context instead of blocking it.
//!
//!   `s2_cycles <url> <cycles> <seconds-per-cycle>`

use std::env;
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};

use gst::prelude::*;
use gstreamer as gst;
use gstreamer_app as gst_app;

const WIDTH: i32 = 1920;
const HEIGHT: i32 = 1080;

fn rss_kb(pid: u32) -> u64 {
    let out = Command::new("ps")
        .args(["-o", "rss=", "-p", &pid.to_string()])
        .output()
        .expect("ps");
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .unwrap_or(0)
}

/// Sum of RSS (KB) over every process whose command line mentions the CEF helpers or the framework.
fn cef_rss_kb() -> u64 {
    let out = Command::new("ps")
        .args(["-axo", "rss=,command="])
        .output()
        .expect("ps");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.contains("gstcefsubprocess") || l.contains("Chromium Embedded Framework"))
        .filter_map(|l| l.split_whitespace().next()?.parse::<u64>().ok())
        .sum()
}

/// Runs every pending default-main-context iteration once: the GLib loop's Darwin poll drives the
/// main CFRunLoop, which is where gstcefsrc schedules CEF's message pump.
fn pump() {
    let ctx = gst::glib::MainContext::default();
    while ctx.pending() {
        ctx.iteration(false);
    }
}

fn cycles(url: &str, cycles: u32, secs: f64) -> Result<(), String> {
    let pid = std::process::id();
    println!("cycle | own_rss_kb | cef_children_rss_kb | first_frame_s | ok");
    for i in 0..cycles {
        let desc = format!(
            "cefsrc url={url} max-video-framerate=50/1 ! cefdemux name=d \
             d.video ! video/x-raw,format=BGRA,width={WIDTH},height={HEIGHT} ! \
             queue max-size-buffers=2 leaky=downstream ! appsink name=sink emit-signals=false sync=false"
        );
        let el = gst::parse::launch(&desc)
            .map_err(|e| e.to_string())?
            .downcast::<gst::Pipeline>()
            .map_err(|_| "not a pipeline".to_string())?;
        let sink = el
            .by_name("sink")
            .ok_or("no appsink")?
            .downcast::<gst_app::AppSink>()
            .map_err(|_| "downcast".to_string())?;
        let t0 = Instant::now();
        // The state change starts gstcefsrc: CefInitialize runs here, on the main thread (see the
        // module comment), and returns once the browser object exists.
        el.set_state(gst::State::Playing)
            .map_err(|e| format!("{e}"))?;
        pump();
        // Wait for the first frame (CEF cold start), then play for `secs`. Never block the main
        // thread on a sample: pump the main context between non-blocking pulls instead.
        let mut first: Option<f64> = None;
        let deadline = Instant::now() + Duration::from_secs(60);
        let mut frames = 0u32;
        loop {
            if sink.try_pull_sample(gst::ClockTime::ZERO).is_some() {
                if first.is_none() {
                    first = Some(t0.elapsed().as_secs_f64());
                }
                frames += 1;
            } else {
                pump();
                sleep(Duration::from_millis(2));
                if Instant::now() > deadline {
                    break;
                }
            }
            if first.is_some() && t0.elapsed().as_secs_f64() > secs.max(2.0) {
                break;
            }
        }
        let ok = first.is_some();
        el.set_state(gst::State::Null).map_err(|e| format!("{e}"))?;
        pump();
        drop(sink);
        drop(el);
        // Give the CEF child processes a moment to exit before the RSS sample.
        let until = Instant::now() + Duration::from_millis(500);
        while Instant::now() < until {
            pump();
            sleep(Duration::from_millis(10));
        }
        println!(
            "{i:5} | {:10} | {:20} | {:13} | {} frames={frames}",
            rss_kb(pid),
            cef_rss_kb(),
            first
                .map(|f| format!("{f:.2}"))
                .unwrap_or_else(|| "timeout".into()),
            ok
        );
    }
    sleep(Duration::from_secs(1));
    println!(
        "final: own_rss_kb={} cef_children_rss_kb={}",
        rss_kb(pid),
        cef_rss_kb()
    );
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().collect();
    let url = args
        .get(1)
        .map(String::as_str)
        .unwrap_or("about:blank")
        .to_string();
    let n: u32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(20);
    let secs: f64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(5.0);

    gst::init()?;
    cycles(&url, n, secs).map_err(|e| e.into())
}
