//! mDNS: <name>.local for the web UI (_http._tcp), so people reach the hub without an IP. Zenoh clients find
//! the router with Zenoh's own multicast scouting, so no second discovery record is advertised.
use crate::config::Config;
use crate::{info, warn};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

/// How long an election must have stood before the name follows it.
const SETTLE: Duration = Duration::from_secs(2);

pub fn lan_addresses() -> Vec<String> {
    let mut out: Vec<String> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.ip() {
            std::net::IpAddr::V4(v4) if !v4.is_link_local() => Some(v4.to_string()),
            _ => None,
        })
        .collect();
    out.dedup();
    out
}

/// The advertised name, while this hub is the one that has it.
pub struct Name {
    daemon: Arc<Mutex<Option<mdns_sd::ServiceDaemon>>>,
    task: tokio::task::JoinHandle<()>,
}

/// Advertises the name for as long as this hub leads (`leads`, the show clock's election; None: always). All hubs of a show
/// have one name, `studio.local`, and a name belongs to one machine: the leading one, so an address with that name
/// opens a hub that runs, also after the first one is gone. None: nothing to advertise.
pub fn start(cfg: Arc<Config>, leads: Option<watch::Receiver<bool>>) -> Option<Name> {
    if !cfg.mdns {
        return None;
    }
    if lan_addresses().is_empty() {
        info!("mDNS: no LAN address, {}.local is not advertised", cfg.mdns_name);
        return None;
    }
    let daemon = Arc::new(Mutex::new(None));
    let held = daemon.clone();
    let task = tokio::spawn(async move {
        let Some(mut leads) = leads else {
            *held.lock().unwrap() = advertise(&cfg);
            return std::future::pending().await;
        };
        loop {
            // A hub that starts leads until it has found the others: the name waits for the election to settle.
            let settled = tokio::time::timeout(SETTLE, leads.changed()).await;
            match settled {
                Ok(Ok(())) => continue,
                Ok(Err(_)) => return,
                Err(_) => {}
            }
            {
                let lead = *leads.borrow_and_update();
                let mut held = held.lock().unwrap();
                if lead && held.is_none() {
                    *held = advertise(&cfg);
                } else if !lead && let Some(daemon) = held.take() {
                    // A daemon of its own for every time it leads: one that lost a name to another hub would keep the
                    // name it took instead (studio-2.local).
                    let _ = daemon.shutdown();
                }
            }
            if leads.changed().await.is_err() {
                return;
            }
        }
    });
    Some(Name { daemon, task })
}

impl Name {
    pub fn stop(&self) {
        self.task.abort();
        if let Some(daemon) = self.daemon.lock().unwrap().take() {
            let _ = daemon.shutdown();
        }
    }
}

fn advertise(cfg: &Config) -> Option<mdns_sd::ServiceDaemon> {
    let addrs: Vec<std::net::IpAddr> = lan_addresses().iter().filter_map(|s| s.parse().ok()).collect();
    let made = mdns_sd::ServiceDaemon::new().and_then(|daemon| {
        let instance = format!("Studio Hub {}", cfg.name);
        let txt = HashMap::from([("path".to_string(), "/".to_string())]);
        daemon.register(mdns_sd::ServiceInfo::new("_http._tcp.local.", &instance, &format!("{}.local.", cfg.mdns_name), &addrs[..], cfg.port, txt)?)?;
        Ok(daemon)
    });
    match made {
        Ok(daemon) => {
            info!("mDNS: {}.local is this hub", cfg.mdns_name);
            Some(daemon)
        }
        Err(e) => {
            warn!("mDNS: {e}");
            None
        }
    }
}
