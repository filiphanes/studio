//! The show clock. The elected hub answers `clock/time` with `{ t, by }`: its wall clock in ms and its
//! zid (docs/MESH.md "Clock"). This module samples it NTP-style, keeps the offset from this process's monotonic clock, and maps hub
//! milliseconds onto pipeline running time. The rule is the one in `public/bus-client.js`: the reply
//! is taken to be at the middle of the round trip, and the lowest round trip of the last `WINDOW`
//! samples wins. A reply from another master (`by` changed) starts the window afresh.

use std::collections::VecDeque;
use std::time::Duration;

use gstreamer::prelude::*;
use tokio::sync::watch;

/// Samples kept for the lowest-round-trip choice (`CLOCK.window` in bus-client.js).
pub const WINDOW: usize = 8;
/// Samples taken at start, this far apart; after that one sample every `PERIOD`.
const BURST: usize = 4;
const BURST_GAP: Duration = Duration::from_millis(250);
const PERIOD: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);

/// The hub clock as this process sees it: `hub ≈ local + offset_ms`, with the round trip the offset
/// was measured over.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClockSample {
    pub offset_ms: f64,
    pub rtt_ms: f64,
}

/// One NTP-style sample from the local monotonic times before the request and on receipt, and the
/// hub's reply in ms. The reply is taken to be at the middle of the round trip.
pub fn sample_from(sent_ms: f64, received_ms: f64, hub_ms: f64) -> ClockSample {
    let rtt_ms = received_ms - sent_ms;
    ClockSample {
        offset_ms: hub_ms + rtt_ms / 2.0 - received_ms,
        rtt_ms,
    }
}

/// The last `WINDOW` samples.
#[derive(Debug, Default)]
pub struct ClockWindow {
    samples: VecDeque<ClockSample>,
}

impl ClockWindow {
    pub fn clear(&mut self) {
        self.samples.clear();
    }

    pub fn push(&mut self, sample: ClockSample) {
        if self.samples.len() == WINDOW {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }

    /// The sample with the lowest round trip. On a tie the older sample wins, as in bus-client.js.
    pub fn best(&self) -> Option<ClockSample> {
        self.samples
            .iter()
            .copied()
            .reduce(|best, s| if s.rtt_ms < best.rtt_ms { s } else { best })
    }
}

/// This process's monotonic clock in ms: the GStreamer system clock, which the pipelines run on too.
pub fn local_ms() -> f64 {
    gstreamer::SystemClock::obtain().time().nseconds() as f64 / 1e6
}

/// The running time (ns) of a hub instant. `base_time_ns` is the shared base time of the pipelines,
/// read on the same clock as `local_ms`. A result below zero is an instant before the base time.
#[allow(dead_code)] // used by the tween and transport code
pub fn hub_ms_to_running_time(hub_ms: f64, offset_ms: f64, base_time_ns: u64) -> i64 {
    let local_ns = ((hub_ms - offset_ms) * 1e6).round() as i64;
    local_ns - base_time_ns as i64
}

/// Samples the hub clock for the life of the engine: a burst at start, then one sample every
/// `PERIOD`. Each sample that is the best of the window is published on `out`.
pub async fn run(bus: crate::kv::Bus, out: watch::Sender<Option<ClockSample>>) {
    let mut window = ClockWindow::default();
    let mut master: Option<String> = None;
    let mut burst = BURST;
    loop {
        if sample(&bus, &mut window, &mut master, &out).await {
            burst = BURST; // a new master: a fresh burst
        }
        if burst > 1 {
            burst -= 1;
            tokio::time::sleep(BURST_GAP).await;
        } else {
            burst = 0;
            tokio::time::sleep(PERIOD).await;
        }
    }
}

/// A `clock/time` reply: the master's time in ms and its zid.
pub fn parse_reply(value: &serde_json::Value) -> Option<(f64, String)> {
    Some((value.get("t")?.as_f64()?, value.get("by")?.as_str()?.to_string()))
}

/// One sample; true when it came from a new master.
async fn sample(
    bus: &crate::kv::Bus,
    window: &mut ClockWindow,
    master: &mut Option<String>,
    out: &watch::Sender<Option<ClockSample>>,
) -> bool {
    let sent_ms = local_ms();
    let reply = tokio::time::timeout(REQUEST_TIMEOUT, bus.request_json("clock/time", REQUEST_TIMEOUT)).await;
    let received_ms = local_ms();
    let reply = match reply {
        Ok(Ok(value)) => parse_reply(&value),
        Ok(Err(err)) => {
            tracing::debug!(%err, "clock/time failed");
            None
        }
        Err(_) => {
            tracing::debug!("clock/time timed out");
            None
        }
    };
    let Some((hub_ms, by)) = reply else { return false };
    let changed = master.as_deref().is_some_and(|m| m != by);
    if changed {
        tracing::info!(%by, "the show clock moved to another hub: sampling afresh");
        window.clear();
    }
    *master = Some(by);
    window.push(sample_from(sent_ms, received_ms, hub_ms));
    if let Some(best) = window.best() {
        out.send_replace(Some(best));
    }
    changed
}

#[cfg(test)]
#[path = "tests/clock.rs"]
mod tests;
