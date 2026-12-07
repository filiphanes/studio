//! mDNS: <name>.local for the web UI (_http._tcp) and the Zenoh router (_zenoh._tcp), so devices and other hubs
//! can find the studio without configuration. (Zenoh's own multicast scouting finds the router too.)
use crate::config::Config;
use crate::{info, warn};
use std::collections::HashMap;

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

pub fn start(cfg: &Config) -> Option<mdns_sd::ServiceDaemon> {
    if !cfg.mdns {
        return None;
    }
    let ips = lan_addresses();
    if ips.is_empty() {
        info!("mDNS: no LAN address, {}.local is not advertised", cfg.mdns_name);
        return None;
    }
    let daemon = match mdns_sd::ServiceDaemon::new() {
        Ok(d) => d,
        Err(e) => {
            warn!("mDNS: {e}");
            return None;
        }
    };
    let host = hostname();
    let host_name = format!("{}.local.", cfg.mdns_name);
    let addrs: Vec<std::net::IpAddr> = ips.iter().filter_map(|s| s.parse().ok()).collect();
    let reg = |instance: String, service: &str, port: u16, txt: HashMap<String, String>| {
        match mdns_sd::ServiceInfo::new(service, &instance, &host_name, &addrs[..], port, txt) {
            Ok(info) => {
                if let Err(e) = daemon.register(info) {
                    warn!("mDNS: {e}");
                }
            }
            Err(e) => warn!("mDNS: {e}"),
        }
    };
    reg(format!("Studio Hub {host}"), "_http._tcp.local.", cfg.port, HashMap::from([("path".into(), "/".into())]));
    reg(format!("Studio Hub Zenoh {host}"), "_zenoh._tcp.local.", cfg.zenoh_port, HashMap::from([("kv".into(), cfg.kv_prefix.clone())]));
    Some(daemon)
}

pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes at most buf.len() bytes into buf.
        if unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) } == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            return String::from_utf8_lossy(&buf[..end]).trim_end_matches(".local").to_string();
        }
    }
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "hub".into())
}
