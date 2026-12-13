//! The show clock (docs/MESH.md "Clock"): one agent's wall clock is everyone's. Each hub holds the liveliness token
//! `clock/<rank>/<zid>` (`--rank`, default 100); the lowest rank wins, ties broken by zid, and only the winner
//! serves `clock/time`:
//!
//!   clock/time → { "t": <ms since 1970, a float with µs precision>, "by": "<the master's zid>" }
//!
//! Clients sample it NTP-style (public/bus-client.js, the gst and dmx engines) and start their estimate afresh when
//! `by` changes. When the master goes, its token goes with it and the next rank takes over within the liveliness
//! lease; with system clocks synced (chrony, PTP), that is a step of milliseconds.
use crate::{info, warn};
use anyhow::{Result, anyhow};
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use zenoh::sample::SampleKind;

pub const DEFAULT_RANK: u32 = 100;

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
}

pub async fn start(session: zenoh::Session, rank: u32) -> Result<Clock> {
    let zid = session.zid().to_string();
    let me = (rank, zid.clone());
    let token = session.liveliness().declare_token(format!("clock/{rank}/{zid}")).await.map_err(|e| anyhow!("{e}"))?;
    let tokens = Arc::new(Mutex::new(BTreeSet::from([me.clone()])));
    let (tx, mut rx) = tokio::sync::watch::channel(());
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
            if leads && serving.is_none() {
                let by = zid.clone();
                match session
                    .declare_queryable("clock/time")
                    .callback(move |q| {
                        let body = json!({ "t": crate::events::now_ms(), "by": by }).to_string();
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
    Ok(Clock { _token: token, _sub: Box::new(sub), _worker: worker })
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
