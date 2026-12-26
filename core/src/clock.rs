//! The show clock (docs/MESH.md "Clock"): one agent's wall clock is everyone's. Each hub holds the liveliness token
//! `clock/<rank>/<zid>` (`--rank`, default 100); the lowest rank wins, ties broken by zid, and only the winner
//! serves `clock/time`:
//!
//!   clock/time → { "t": <ms since 1970, a float with µs precision>, "by": "<the master's zid>" }
//!
//! Clients sample it NTP-style (public/bus-client.js, the gst and dmx engines) and start their estimate afresh when
//! `by` changes. When the master goes, its token goes with it and the next rank takes over within the liveliness
//! lease; with system clocks synced (chrony, PTP), that is a step of milliseconds.
//!
//! Every agent, a remote one too, follows the master the same way (`follow`): what it stamps (event times, the mtime
//! of a file it writes) is `show_ms`.
use crate::{info, warn};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use zenoh::sample::SampleKind;

pub const DEFAULT_RANK: u32 = 100;

/// The master's clock minus this machine's, in µs, as `follow` last estimated it.
static OFFSET_US: AtomicI64 = AtomicI64::new(0);

/// The show clock now, in ms since 1970: this machine's clock corrected by the last estimate of the master's.
pub fn show_ms() -> f64 {
    crate::events::now_ms() + OFFSET_US.load(Ordering::Relaxed) as f64 / 1000.0
}

/// `show_ms` as a time.
pub fn show_time() -> std::time::SystemTime {
    std::time::UNIX_EPOCH + Duration::from_secs_f64(show_ms().max(0.0) / 1000.0)
}

/// How often `follow` samples the master.
const FOLLOW_EVERY: Duration = Duration::from_secs(10);

/// Keep `show_ms` on the master's clock: every FOLLOW_EVERY the best (shortest round trip) of three NTP-style samples
/// of `clock/time`. With no master answering the last estimate stands.
pub fn follow(session: zenoh::Session) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let mut best: Option<(f64, f64)> = None;
            for _ in 0..3 {
                if let Some(s) = sample(&session).await
                    && best.is_none_or(|b| s.0 < b.0)
                {
                    best = Some(s);
                }
            }
            if let Some((_, offset)) = best {
                OFFSET_US.store((offset * 1000.0).round() as i64, Ordering::Relaxed);
            }
            tokio::time::sleep(FOLLOW_EVERY).await;
        }
    })
}

/// One sample of `clock/time`: (round trip, master minus this clock), both in ms.
async fn sample(session: &zenoh::Session) -> Option<(f64, f64)> {
    let asked = crate::events::now_ms();
    let replies = session.get("clock/time").timeout(Duration::from_secs(1)).await.ok()?;
    let reply = replies.recv_async().await.ok()?.into_result().ok()?;
    let back = crate::events::now_ms();
    let t = serde_json::from_slice::<Value>(&reply.payload().to_bytes()).ok()?["t"].as_f64().filter(|t| *t > 0.0)?;
    let rtt = back - asked;
    Some((rtt, t + rtt / 2.0 - back))
}

/// The master among `(rank, zid)` tokens: the lowest rank, then the lowest zid.
pub fn master(tokens: &BTreeSet<(u32, String)>) -> Option<&(u32, String)> {
    tokens.iter().next()
}

/// A token key's rank and zid (`clock/<rank>/<zid>`).
pub fn parse(key: &str) -> Option<(u32, String)> {
    let mut parts = key.split('/');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("clock"), Some(rank), Some(zid), None) => Some((rank.parse().ok()?, zid.to_string())),
        _ => None,
    }
}

pub struct Clock {
    _token: zenoh::liveliness::LivelinessToken,
    _sub: Box<dyn std::any::Any + Send>,
    _worker: tokio::task::JoinHandle<()>,
    /// Whether this hub is the master.
    pub leads: tokio::sync::watch::Receiver<bool>,
}

pub async fn start(session: zenoh::Session, rank: u32) -> Result<Clock> {
    let zid = session.zid().to_string();
    let me = (rank, zid.clone());
    let token = session.liveliness().declare_token(format!("clock/{rank}/{zid}")).await.map_err(|e| anyhow!("{e}"))?;
    let tokens = Arc::new(Mutex::new(BTreeSet::from([me.clone()])));
    let (tx, mut rx) = tokio::sync::watch::channel(());
    let (leading, leads_rx) = tokio::sync::watch::channel(true);
    let t = tokens.clone();
    let sub = session
        .liveliness()
        .declare_subscriber("clock/*/*")
        .history(true)
        .callback(move |s| {
            let Some(tok) = parse(s.key_expr().as_str()) else { return };
            let mut set = t.lock().unwrap();
            if s.kind() == SampleKind::Put { set.insert(tok) } else { set.remove(&tok) };
            let _ = tx.send(());
        })
        .await
        .map_err(|e| anyhow!("{e}"))?;
    let worker = tokio::spawn(async move {
        let mut serving: Option<zenoh::query::Queryable<()>> = None;
        loop {
            let leads = master(&tokens.lock().unwrap()) == Some(&me);
            leading.send_if_modified(|l| std::mem::replace(l, leads) != leads);
            if leads && serving.is_none() {
                let by = zid.clone();
                match session
                    .declare_queryable("clock/time")
                    .callback(move |q| {
                        // Show time, not this machine's: an agent that becomes master keeps the clock where the
                        // last master left it (its offset stays the estimate of that master's).
                        let body = json!({ "t": show_ms(), "by": by }).to_string();
                        tokio::spawn(async move {
                            let _ = q.reply("clock/time", body).encoding(zenoh::bytes::Encoding::APPLICATION_JSON).await;
                        });
                    })
                    .await
                {
                    Ok(q) => {
                        info!("this hub is the show clock (rank {rank})");
                        serving = Some(q);
                    }
                    Err(e) => warn!("could not serve clock/time: {e}"),
                }
            } else if !leads && serving.is_some() {
                info!("another hub is the show clock now");
                serving = None;
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    });
    Ok(Clock { _token: token, _sub: Box::new(sub), _worker: worker, leads: leads_rx })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lowest_rank_wins_then_the_lowest_zid() {
        let mut set = BTreeSet::new();
        set.insert(parse("clock/100/bb").unwrap());
        set.insert(parse("clock/100/aa").unwrap());
        set.insert(parse("clock/50/zz").unwrap());
        assert_eq!(master(&set), Some(&(50, "zz".to_string())));
        set.remove(&(50, "zz".to_string()));
        assert_eq!(master(&set), Some(&(100, "aa".to_string())));
        assert_eq!(parse("clock/x/aa"), None);
        assert_eq!(parse("clock/1/aa/b"), None);
    }
}
