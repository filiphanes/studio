//! S3 spike — live element add/remove (PLAYOUT.md §3 S3).
//!
//! A playing `compositor` (standing in for `layermixer`) with 3 live inputs. A fourth branch
//! (`videotestsrc ! queue` → a `sink_%u` request pad) is added and removed 100 times. (The branch
//! carries one extra capsfilter — `videotestsrc ! capsfilter ! queue` — because `videotestsrc`
//! has no `caps` property and the branch must be pinned to 1280x720@50 to know the output frame
//! period; the add/remove mechanics are those of the spec.)
//!
//! - **addition:** the elements are created, added, linked to a fresh request pad, and brought up
//!   with `sync_state_with_parent`;
//! - **removal:** a blocking pad probe (`BLOCK_DOWNSTREAM` on the queue's src pad) unlinks and
//!   releases the request pad while the branch is blocked; the branch is then set to NULL and
//!   removed from the pipeline on the caller's thread (never from the streaming thread).
//!
//! Pass (§3 S3): output PTS shows no gap over 1 frame at the output rate, no ERROR on the
//! pipeline bus, and no growth in RSS or thread count over the 100 cycles.
//!
//! Run: `cargo run --example s3_add_remove` in `ext/gst/engine`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow};
use gst::prelude::*;
use gstreamer as gst;

const WIDTH: i32 = 1280;
const HEIGHT: i32 = 720;
const FPS: i32 = 50;
const CYCLES: u32 = 100;
const BRANCH_ON: Duration = Duration::from_millis(120);
const BRANCH_OFF: Duration = Duration::from_millis(80);
/// One output frame period in ns.
const PERIOD: u64 = 1_000_000_000 / FPS as u64;

type PtsLog = Arc<Mutex<Vec<u64>>>;
type EventLog = Arc<Mutex<Vec<(EventKind, u64)>>>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum EventKind {
    Add,
    Remove,
}

impl EventKind {
    fn label(self) -> &'static str {
        match self {
            EventKind::Add => "add",
            EventKind::Remove => "remove",
        }
    }
}

/// A fourth branch: `videotestsrc ! capsfilter ! queue` linked to a compositor request pad. (The
/// spec's `videotestsrc ! queue` grew one capsfilter: `videotestsrc` has no `caps` property, so a
/// capsfilter is the only way to pin the branch to 1280x720@50 — the shape of the exercise is
/// unchanged.)
struct Branch {
    src: gst::Element,
    filter: gst::Element,
    queue: gst::Element,
    sink_pad: gst::Pad,
}

fn make_src(name: &str, pattern: &str) -> Result<gst::Element> {
    Ok(gst::ElementFactory::make("videotestsrc")
        .name(name)
        .property("is-live", true)
        // `pattern` is a GEnum: set it by nick (§2.3's "enum by nick or number").
        .property_from_str("pattern", pattern)
        .build()?)
}

/// Create `videotestsrc ! capsfilter ! queue`, add them to the pipeline, link to a new `sink_%u`
/// request pad and bring the branch up with `sync_state_with_parent`.
fn add_branch(
    pipeline: &gst::Pipeline,
    compositor: &gst::Element,
    name: &str,
    pattern: &str,
    caps: &gst::Caps,
) -> Result<Branch> {
    let src = make_src(name, pattern)?;
    let filter = gst::ElementFactory::make("capsfilter")
        .name(format!("{name}_cap").as_str())
        .property("caps", caps)
        .build()?;
    let queue = gst::ElementFactory::make("queue")
        .name(format!("{name}_q").as_str())
        .build()?;
    pipeline.add(&src)?;
    pipeline.add(&filter)?;
    pipeline.add(&queue)?;
    src.link(&filter)?;
    filter.link(&queue)?;
    let sink_pad = compositor
        .request_pad_simple("sink_%u")
        .ok_or_else(|| anyhow!("compositor refused a sink_%u request pad"))?;
    queue
        .static_pad("src")
        .ok_or_else(|| anyhow!("queue without a src pad"))?
        .link(&sink_pad)?;
    queue.sync_state_with_parent()?;
    filter.sync_state_with_parent()?;
    src.sync_state_with_parent()?;
    Ok(Branch {
        src,
        filter,
        queue,
        sink_pad,
    })
}

/// Remove a branch: block its upstream src pad with a probe, unlink and release the request pad
/// while blocked (the blocked buffer is dropped, so nothing is pushed into an unlinked pad), then
/// set the branch to NULL and remove it from the pipeline on this thread.
fn remove_branch(
    pipeline: &gst::Pipeline,
    compositor: &gst::Element,
    branch: &Branch,
) -> Result<()> {
    let (tx, rx) = mpsc::channel();
    let sink_pad = branch.sink_pad.clone();
    let comp = compositor.clone();
    let handled = AtomicBool::new(false);
    let _probe = branch
        .queue
        .static_pad("src")
        .ok_or_else(|| anyhow!("queue without a src pad"))?
        .add_probe(gst::PadProbeType::BLOCK_DOWNSTREAM, move |pad, _info| {
            if !handled.swap(true, Ordering::SeqCst) {
                let _ = pad.unlink(&sink_pad);
                comp.release_request_pad(&sink_pad);
            }
            let _ = tx.send(());
            // Keep the probe in place (and the pad blocked) until the branch is torn down, so no
            // buffer is ever pushed into the released pad.
            gst::PadProbeReturn::Drop
        });
    // The probe has fired: the branch is unlinked and the request pad released.
    rx.recv_timeout(Duration::from_secs(2))?;
    // Teardown off the streaming thread (set_state joins the branch's task threads), upstream
    // first so nothing is pushed into a NULL queue.
    branch.src.set_state(gst::State::Null)?;
    branch.filter.set_state(gst::State::Null)?;
    branch.queue.set_state(gst::State::Null)?;
    pipeline.remove(&branch.src)?;
    pipeline.remove(&branch.filter)?;
    pipeline.remove(&branch.queue)?;
    Ok(())
}

/// Current pipeline running time in ns (clock time − base time).
fn running_time_ns(pipeline: &gst::Pipeline) -> u64 {
    let clock = pipeline.clock().expect("PLAYING pipeline has a clock");
    clock
        .time()
        .nseconds()
        .saturating_sub(pipeline.base_time().map(|t| t.nseconds()).unwrap_or(0))
}

fn rss_kb() -> Result<u64> {
    let pid = std::process::id().to_string();
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", pid.as_str()])
        .output()?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().parse()?)
}

fn thread_count() -> Result<usize> {
    let pid = std::process::id().to_string();
    let out = std::process::Command::new("sh")
        .arg("-c")
        .arg(format!("ps -M {pid} | wc -l"))
        .output()?;
    let lines: usize = String::from_utf8_lossy(&out.stdout).trim().parse()?;
    // ps prints one header line, then one line per thread.
    Ok(lines.saturating_sub(1))
}

fn take_sample(samples: &mut Vec<(&'static str, u64, usize)>, label: &'static str) -> Result<()> {
    samples.push((label, rss_kb()?, thread_count()?));
    Ok(())
}

fn message_text(msg: &gst::Message) -> String {
    let src = msg
        .src()
        .map(|o| o.name().to_string())
        .unwrap_or_else(|| "<none>".to_string());
    match msg.view() {
        gst::MessageView::Error(e) => format!(
            "ERROR from {src}: {} (debug: {:?})",
            e.error(),
            e.debug().map(|d| d.to_string())
        ),
        gst::MessageView::Warning(w) => format!(
            "WARNING from {src}: {} (debug: {:?})",
            w.error(),
            w.debug().map(|d| d.to_string())
        ),
        other => format!("{other:?}"),
    }
}

fn nearest_event(events: &[(EventKind, u64)], t: u64) -> String {
    match events.iter().min_by_key(|(_, at)| at.abs_diff(t)) {
        Some((kind, at)) => format!(
            "{} at {} ms ({} ms away)",
            kind.label(),
            at / 1_000_000,
            at.abs_diff(t) / 1_000_000
        ),
        None => "<none>".to_string(),
    }
}

fn main() -> Result<()> {
    gst::init()?;
    println!("=== S3 spike: live element add/remove (PLAYOUT §3 S3) ===");
    println!("gstreamer: {}", gst::version_string());
    println!(
        "graph: 3x (videotestsrc is-live {WIDTH}x{HEIGHT}@{FPS} ! capsfilter ! queue) -> compositor name=mix \
         sink_%u; 4th branch added+removed {CYCLES}x"
    );

    let pipeline = gst::Pipeline::default();
    let compositor = gst::ElementFactory::make("compositor")
        .name("mix")
        .build()?;
    // The spike reads PTS from a pad probe and never pulls from the appsink. Without a consumer
    // the appsink queues every frame (max-buffers = 0 is unlimited), which would swamp the memory
    // measurement with one copy of every output frame; keep only the newest.
    let sink = gst::ElementFactory::make("appsink")
        .name("out")
        .property("max-buffers", 1u32)
        .property("drop", true)
        .build()?;
    // Diagnostic (S3_OUT_FORMAT=I420): constrain the output format. Unconstrained negotiation
    // picked A444_16LE (8 bytes/pixel); if a memory step scales with the frame size, it is
    // buffer-pool memory and not a leak.
    if let Some(fmt) = std::env::var_os("S3_OUT_FORMAT") {
        let out_caps = gst::Caps::builder("video/x-raw")
            .field("format", fmt.to_string_lossy().as_ref())
            .build();
        sink.set_property("caps", &out_caps);
    }
    pipeline.add(&compositor)?;
    pipeline.add(&sink)?;
    compositor.link(&sink)?;

    let pts: PtsLog = Arc::new(Mutex::new(Vec::new()));
    {
        let log = pts.clone();
        let sink_pad = sink
            .static_pad("sink")
            .ok_or_else(|| anyhow!("appsink without a sink pad"))?;
        sink_pad.add_probe(gst::PadProbeType::BUFFER, move |_pad, info| {
            if let Some(t) = info.buffer().and_then(|b| b.pts()) {
                log.lock().unwrap().push(t.nseconds());
            }
            gst::PadProbeReturn::Ok
        });
    }

    // Collect every ERROR/WARNING the pipeline posts.
    let bus_log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let stop_bus = Arc::new(AtomicBool::new(false));
    let bus = pipeline
        .bus()
        .ok_or_else(|| anyhow!("pipeline without a bus"))?;
    let bus_thread = thread::spawn({
        let log = bus_log.clone();
        let stop = stop_bus.clone();
        let types = [gst::MessageType::Error, gst::MessageType::Warning];
        move || {
            loop {
                match bus.pop_filtered(&types) {
                    Some(msg) => log.lock().unwrap().push(message_text(&msg)),
                    None => {
                        if stop.load(Ordering::SeqCst) {
                            break;
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                }
            }
            while let Some(msg) = bus.pop_filtered(&types) {
                log.lock().unwrap().push(message_text(&msg));
            }
        }
    });

    let events: EventLog = Arc::new(Mutex::new(Vec::new()));
    let caps = gst::Caps::builder("video/x-raw")
        .field("width", WIDTH)
        .field("height", HEIGHT)
        .field("framerate", gst::Fraction::new(FPS, 1))
        .build();

    let base_branches: Vec<Branch> = vec![
        add_branch(&pipeline, &compositor, "c0", "smpte", &caps)?,
        add_branch(&pipeline, &compositor, "c1", "ball", &caps)?,
        add_branch(&pipeline, &compositor, "c2", "snow", &caps)?,
    ];
    println!("base branches: {}", base_branches.len());

    pipeline.set_state(gst::State::Playing)?;
    thread::sleep(Duration::from_millis(500)); // warm up to steady state

    // Captured during the run: after NULL the pad has no current caps any more.
    let negotiated = sink
        .static_pad("sink")
        .and_then(|p| p.current_caps())
        .map(|c| c.to_string());

    let mut samples: Vec<(&'static str, u64, usize)> = Vec::new();
    take_sample(&mut samples, "0 (before)")?;

    // Control mode (S3_NOOP=1): identical timing, but no element is added or removed — it
    // separates pipeline warm-up drift from anything the add/remove cycles cause.
    let noop = std::env::var_os("S3_NOOP").is_some();
    let started = Instant::now();
    for i in 1..=CYCLES {
        if noop {
            thread::sleep(BRANCH_ON);
        } else {
            events
                .lock()
                .unwrap()
                .push((EventKind::Add, running_time_ns(&pipeline)));
            let branch = add_branch(&pipeline, &compositor, "c3", "circular", &caps)?;
            thread::sleep(BRANCH_ON);
            events
                .lock()
                .unwrap()
                .push((EventKind::Remove, running_time_ns(&pipeline)));
            remove_branch(&pipeline, &compositor, &branch)?;
        }
        // Sampled right after the teardown, in the same state as sample 0 (branch absent).
        match i {
            1 => take_sample(&mut samples, "1")?,
            2 => take_sample(&mut samples, "2")?,
            5 => take_sample(&mut samples, "5")?,
            10 => take_sample(&mut samples, "10")?,
            25 => take_sample(&mut samples, "25")?,
            50 => take_sample(&mut samples, "50")?,
            75 => take_sample(&mut samples, "75")?,
            100 => take_sample(&mut samples, "100")?,
            _ => {}
        }
        thread::sleep(BRANCH_OFF);
    }
    println!(
        "{}{} in {:.1} s ({:?} on / {:?} off per cycle)",
        if noop { "control: no add/remove, " } else { "" },
        if noop {
            format!("{CYCLES} idle cycles")
        } else {
            format!("{CYCLES} add/remove cycles")
        },
        started.elapsed().as_secs_f32(),
        BRANCH_ON,
        BRANCH_OFF
    );

    thread::sleep(Duration::from_millis(300)); // tail of output frames
    stop_bus.store(true, Ordering::SeqCst);
    pipeline.set_state(gst::State::Null)?;
    bus_thread.join().expect("bus thread");
    take_sample(&mut samples, "final (NULL)")?;
    println!("final state: {:?}", pipeline.current_state());

    // ---- report ----------------------------------------------------------
    println!("\n--- output timestamps (appsink pad probe) ---");
    let list = pts.lock().unwrap();
    println!("output buffers: {}", list.len());
    if let Some(caps) = &negotiated {
        println!("negotiated caps: {caps}");
    }
    let deltas: Vec<(u64, u64)> = list.windows(2).map(|w| (w[1] - w[0], w[1])).collect();
    let events = events.lock().unwrap();
    if deltas.is_empty() {
        println!("no deltas: FAIL (no output)");
    } else {
        let min = deltas.iter().map(|(d, _)| *d).min().unwrap();
        let max = deltas.iter().map(|(d, _)| *d).max().unwrap();
        let mean = deltas.iter().map(|(d, _)| *d).sum::<u64>() / deltas.len() as u64;
        println!(
            "frame period at {FPS} fps: {:.3} ms; delta min {:.3} / mean {:.3} / max {:.3} ms",
            PERIOD as f64 / 1e6,
            min as f64 / 1e6,
            mean as f64 / 1e6,
            max as f64 / 1e6
        );
        let over_half = |limit: u64| deltas.iter().filter(|(d, _)| *d > limit).count();
        println!(
            "deltas > 1.5 periods: {}   > 2 periods (= a gap over 1 frame): {}   > 3 periods: {}",
            over_half(PERIOD + PERIOD / 2),
            over_half(2 * PERIOD),
            over_half(3 * PERIOD)
        );
        let mut big: Vec<&(u64, u64)> = deltas
            .iter()
            .filter(|(d, _)| *d > PERIOD + PERIOD / 2)
            .collect();
        big.sort_by_key(|(d, _)| std::cmp::Reverse(*d));
        for (d, at) in big.iter().take(10) {
            println!(
                "  gap {:.3} ms ({:.2} frames) at pts {} ms — nearest event: {}",
                *d as f64 / 1e6,
                *d as f64 / PERIOD as f64,
                at / 1_000_000,
                nearest_event(&events, *at)
            );
        }
        if big.is_empty() {
            println!("  no delta over 1.5 periods");
        }
    }

    println!("\n--- pipeline bus (ERROR/WARNING) ---");
    let bus_log = bus_log.lock().unwrap();
    if bus_log.is_empty() {
        println!("none");
    } else {
        for line in bus_log.iter() {
            println!("  {line}");
        }
    }

    println!("\n--- memory and threads (RSS = ps -o rss= in KB, threads = ps -M | wc -l − 1) ---");
    for (label, rss, threads) in samples.iter() {
        println!("  cycle {label:>12}: RSS {rss:>8} KB   threads {threads}");
    }
    let sample = |label: &str| -> (u64, usize) {
        samples
            .iter()
            .find(|(l, ..)| *l == label)
            .map(|s| (s.1, s.2))
            .unwrap_or((0, 0))
    };
    let (rss0, th0) = sample("0 (before)");
    let (rss25, th25) = sample("25");
    let (rss50, th50) = sample("50");
    let (rss100, th100) = sample("100");
    let growth = |from: u64, to: u64| {
        (
            to as i64 - from as i64,
            (to as f64 - from as f64) / from as f64 * 100.0,
        )
    };
    let (d050, p050) = growth(rss0, rss50);
    let (d0100, p0100) = growth(rss0, rss100);
    let (d25100, p25100) = growth(rss25, rss100);
    println!(
        "  growth 0→50:   RSS {d050:+} KB ({p050:+.2}%)   threads {:+}",
        th50 as i64 - th0 as i64
    );
    println!(
        "  growth 0→100:  RSS {d0100:+} KB ({p0100:+.2}%)   threads {:+}",
        th100 as i64 - th0 as i64
    );
    println!(
        "  growth 25→100: RSS {d25100:+} KB ({p25100:+.2}%)   threads {:+}   ({:.1} KB/cycle over 75 cycles)",
        th100 as i64 - th25 as i64,
        d25100 as f64 / 75.0
    );

    // ---- verdict ---------------------------------------------------------
    let gaps_over_1_frame = deltas.iter().filter(|(d, _)| *d > 2 * PERIOD).count();
    let errors = bus_log.iter().filter(|l| l.starts_with("ERROR")).count();
    let warnings = bus_log.iter().filter(|l| l.starts_with("WARNING")).count();
    let in_run: Vec<&(&'static str, u64, usize)> = samples
        .iter()
        .filter(|(l, ..)| !l.starts_with("final"))
        .collect();
    let max_rss = in_run.iter().map(|s| s.1).max().unwrap_or(rss0);
    let max_threads = in_run.iter().map(|s| s.2).max().unwrap_or(th0);
    let thread_growth = max_threads as i64 - th0 as i64;
    let rss_growth_pct = (max_rss as f64 - rss0 as f64) / rss0 as f64 * 100.0;
    let leak_kb_per_cycle = d25100 as f64 / 75.0;
    println!("\n--- verdict (both readings of 'no growth', with the measured numbers) ---");
    println!(
        "  PTS continuity: {gaps_over_1_frame} deltas over 1 frame (max {:.3} ms) -> {}",
        deltas.iter().map(|(d, _)| *d).max().unwrap_or(0) as f64 / 1e6,
        if gaps_over_1_frame == 0 {
            "PASS"
        } else {
            "FAIL"
        }
    );
    println!(
        "  no error message: {errors} errors, {warnings} warnings -> {}",
        if errors == 0 { "PASS" } else { "FAIL" }
    );
    println!(
        "  no growth, strict (0→100): RSS {rss_growth_pct:+.2}%, threads {thread_growth:+} -> {}",
        if rss_growth_pct <= 5.0 && thread_growth == 0 {
            "PASS"
        } else {
            "FAIL"
        }
    );
    println!(
        "  no growth, per-cycle (25→100): {leak_kb_per_cycle:+.1} KB/cycle, threads {:+} -> {}",
        th100 as i64 - th25 as i64,
        if leak_kb_per_cycle.abs() <= 4.0 && th100 == th25 {
            "PASS"
        } else {
            "FAIL"
        }
    );
    Ok(())
}
