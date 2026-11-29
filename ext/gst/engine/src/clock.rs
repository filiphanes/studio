//! The hub clock (PLAYOUT §2.3). The hub answers `hub.time` with its wall clock in ms. This module
//! samples it NTP-style, keeps the offset from this process's monotonic clock, and maps hub
//! milliseconds onto pipeline running time. The rule is the one in `public/bus-client.js`: the reply
//! is taken to be at the middle of the round trip, and the lowest round trip of the last `WINDOW`
//! samples wins.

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
#[allow(dead_code)] // used by the tween and transport code from T13 on
pub fn hub_ms_to_running_time(hub_ms: f64, offset_ms: f64, base_time_ns: u64) -> i64 {
    let local_ns = ((hub_ms - offset_ms) * 1e6).round() as i64;
    local_ns - base_time_ns as i64
}

/// Samples the hub clock for the life of the engine: a burst at start, then one sample every
/// `PERIOD`. Each sample that is the best of the window is published on `out`.
pub async fn run(client: async_nats::Client, out: watch::Sender<Option<ClockSample>>) {
    let mut window = ClockWindow::default();
    for _ in 0..BURST {
        sample(&client, &mut window, &out).await;
        tokio::time::sleep(BURST_GAP).await;
    }
    loop {
        tokio::time::sleep(PERIOD).await;
        sample(&client, &mut window, &out).await;
    }
}

async fn sample(
    client: &async_nats::Client,
    window: &mut ClockWindow,
    out: &watch::Sender<Option<ClockSample>>,
) {
    let sent_ms = local_ms();
    let reply = tokio::time::timeout(REQUEST_TIMEOUT, client.request("hub.time", "".into())).await;
    let received_ms = local_ms();
    let hub_ms = match reply {
        Ok(Ok(message)) => serde_json::from_slice::<f64>(&message.payload).ok(),
        Ok(Err(err)) => {
            tracing::debug!(%err, "hub.time failed");
            None
        }
        Err(_) => {
            tracing::debug!("hub.time timed out");
            None
        }
    };
    let Some(hub_ms) = hub_ms else { return };
    window.push(sample_from(sent_ms, received_ms, hub_ms));
    if let Some(best) = window.best() {
        out.send_replace(Some(best));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hub_is_at_the_middle_of_the_round_trip() {
        // Sent at 100 ms, received at 110 ms; the hub answered 1000 ms, which is taken to be at 105 ms.
        let s = sample_from(100.0, 110.0, 1000.0);
        assert_eq!(s.rtt_ms, 10.0);
        assert_eq!(s.offset_ms, 895.0);
        assert_eq!(105.0 + s.offset_ms, 1000.0);
        // On receipt the hub has moved on by half the round trip.
        assert_eq!(110.0 + s.offset_ms, 1005.0);
    }

    #[test]
    fn the_best_sample_is_the_lowest_round_trip_of_the_window() {
        let mut window = ClockWindow::default();
        for (rtt_ms, offset_ms) in [(20.0, 1.0), (10.0, 2.0), (30.0, 3.0)] {
            window.push(ClockSample { offset_ms, rtt_ms });
        }
        assert_eq!(
            window.best(),
            Some(ClockSample {
                offset_ms: 2.0,
                rtt_ms: 10.0
            })
        );
        // The best sample leaves the window once WINDOW newer ones have arrived.
        for i in 0..WINDOW {
            window.push(ClockSample {
                offset_ms: 100.0 + i as f64,
                rtt_ms: 50.0,
            });
        }
        assert_eq!(window.best().map(|s| s.rtt_ms), Some(50.0));
        // On a tie the older sample is kept.
        assert_eq!(window.best().map(|s| s.offset_ms), Some(100.0));
    }

    #[test]
    fn hub_time_maps_to_running_time_through_the_offset_and_the_base_time() {
        let s = sample_from(100.0, 110.0, 1000.0);
        // Hub 1005 is local 110 ms. With the base time at local 10 ms, the running time is 100 ms.
        assert_eq!(
            hub_ms_to_running_time(1005.0, s.offset_ms, 10_000_000),
            100_000_000
        );
        // Hub 1000 is local 105 ms. With the base time at local 200 ms, it lies before the base time.
        assert_eq!(
            hub_ms_to_running_time(1000.0, s.offset_ms, 200_000_000),
            -95_000_000
        );
    }
}
