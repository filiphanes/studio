//! WebTransport for browsers: the native Zenoh protocol over HTTP/3, next to the remote API's WebSocket.
//!
//! A browser opens a WebTransport session on this UDP port (path /zenoh) and one bidirectional stream per Zenoh
//! session. The hub pipes that stream byte for byte into the router's own TCP listener. A WebTransport stream is a
//! reliable, ordered byte stream like TCP, and the browser client (public/zenoh-native) frames its batches the way
//! zenoh-link-tcp does (a u16le length before each batch), so the router sees an ordinary native client: nothing is
//! decoded or re-encoded here, and the remote API's JSON/per-message translation is skipped entirely.
//!
//! TLS: browsers accept a self-signed certificate through `serverCertificateHashes` when it is ECDSA and valid for
//! at most 14 days. The hub makes one at startup and replaces it every few days (open sessions keep theirs);
//! /api/info hands out the current hash, and a client fetches /api/info before each connection.
//!
//! The lifetime of a link: the browser's QUIC stack keeps the connection alive (the hub sends QUIC keep-alives,
//! which a hidden tab's throttled timers do not delay), and a dead browser is noticed by the QUIC idle timeout;
//! either way the pipe ends, the hub closes the TCP connection and the router drops the session at once.
use crate::config::Config;
use crate::{info, warn};
use anyhow::{Context, Result, anyhow};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use wtransport::endpoint::{IncomingSession, endpoint_side::Server};
use wtransport::tls::Sha256DigestFmt;
use wtransport::tls::self_signed::time::{Duration as Days, OffsetDateTime};
use wtransport::{Endpoint, Identity, ServerConfig};

/// The request path a WebTransport session opens.
pub const PATH: &str = "/zenoh";
/// Certificate lifetime: browsers refuse a hashed certificate valid longer than 14 days. Starts an hour back, so a
/// browser whose clock is a little behind the hub's still accepts it.
const CERT_DAYS: i64 = 13;
/// A new certificate this often (well before the old one expires; open sessions keep the one they started with).
const RENEW_EVERY: Duration = Duration::from_secs(5 * 24 * 3600);
const KEEP_ALIVE: Duration = Duration::from_secs(4);
const IDLE_TIMEOUT: Duration = Duration::from_secs(20);
/// The copy buffer per direction: one full Zenoh batch (64 KiB) moves in one read and one write.
const PIPE_BUF: usize = 64 * 1024;

/// The running listener: its port and the hash of the certificate it presents now.
pub struct WebTransport {
    pub port: u16,
    hash: Arc<RwLock<String>>,
    task: tokio::task::JoinHandle<()>,
}

impl WebTransport {
    /// The SHA-256 of the current certificate (hex), for `serverCertificateHashes`.
    pub fn certificate_hash(&self) -> String {
        self.hash.read().map(|h| h.clone()).unwrap_or_default()
    }
}

impl Drop for WebTransport {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Names a certificate covers. Browsers check only the hash, but a name list keeps it a plain server certificate.
fn subject_names(cfg: &Config) -> Vec<String> {
    let mut names = vec!["localhost".to_string(), "127.0.0.1".to_string(), "::1".to_string(), format!("{}.local", cfg.mdns_name)];
    for a in crate::mdns::lan_addresses() {
        if !names.contains(&a) {
            names.push(a);
        }
    }
    names
}

fn identity(names: &[String]) -> Result<Identity> {
    let start = OffsetDateTime::now_utc() - Days::hours(1);
    Identity::self_signed_builder()
        .subject_alt_names(names)
        .not_before(start)
        .not_after(start + Days::days(CERT_DAYS))
        .build()
        .map_err(|e| anyhow!("WebTransport certificate: {e}"))
}

fn hash_of(id: &Identity) -> String {
    id.certificate_chain().as_slice().first().map(|c| c.hash().fmt(Sha256DigestFmt::DottedHex).replace(':', "")).unwrap_or_default()
}

fn server_config(socket: std::net::UdpSocket, id: Identity) -> Result<ServerConfig> {
    Ok(ServerConfig::builder()
        .with_bind_socket(socket)
        .with_identity(id)
        .keep_alive_interval(Some(KEEP_ALIVE))
        .max_idle_timeout(Some(IDLE_TIMEOUT))
        .map_err(|_| anyhow!("WebTransport idle timeout"))?
        .build())
}

/// Where the pipe connects: the router's TCP listener, on loopback when it listens on every address.
pub fn router_addr(host: &str, port: u16) -> SocketAddr {
    let ip = match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        Ok(IpAddr::V6(ip)) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        Ok(ip) => ip,
        Err(_) => IpAddr::V4(Ipv4Addr::LOCALHOST),
    };
    SocketAddr::new(ip, port)
}

/// Starts the listener on `socket` (bound by the hub, so a port conflict is reported with the others).
pub fn start(cfg: &Config, socket: std::net::UdpSocket) -> Result<WebTransport> {
    let port = socket.local_addr()?.port();
    let names = subject_names(cfg);
    let id = identity(&names)?;
    let hash = Arc::new(RwLock::new(hash_of(&id)));
    let renew_socket = socket.try_clone().context("WebTransport socket")?;
    let endpoint = Endpoint::server(server_config(socket, id)?).context("WebTransport listener")?;
    let target = router_addr(&cfg.zenoh_host, cfg.zenoh_port);
    let task = tokio::spawn({
        let hash = hash.clone();
        async move {
            let endpoint = Arc::new(endpoint);
            tokio::spawn(renew(endpoint.clone(), renew_socket, names, hash));
            loop {
                let incoming = endpoint.accept().await;
                tokio::spawn(async move {
                    if let Err(e) = serve(incoming, target).await {
                        tracing::debug!("webtransport session: {e}");
                    }
                });
            }
        }
    });
    Ok(WebTransport { port, hash, task })
}

/// Replaces the certificate every RENEW_EVERY; new connections get the new one, open ones keep theirs.
async fn renew(endpoint: Arc<Endpoint<Server>>, socket: std::net::UdpSocket, names: Vec<String>, hash: Arc<RwLock<String>>) {
    loop {
        tokio::time::sleep(RENEW_EVERY).await;
        let next = identity(&names).and_then(|id| {
            let h = hash_of(&id);
            // reload_config ignores the bind settings without `rebind`; the socket only completes the builder.
            let config = server_config(socket.try_clone()?, id)?;
            endpoint.reload_config(config, false)?;
            Ok(h)
        });
        match next {
            Ok(h) => {
                info!("WebTransport certificate renewed (sha-256 {h})");
                if let Ok(mut cur) = hash.write() {
                    *cur = h;
                }
            }
            Err(e) => warn!("WebTransport certificate renewal failed: {e}"),
        }
    }
}

/// One WebTransport session: each bidirectional stream the browser opens is one Zenoh link.
async fn serve(incoming: IncomingSession, target: SocketAddr) -> Result<()> {
    let request = incoming.await?;
    if request.path().split('?').next() != Some(PATH) {
        request.not_found().await;
        return Ok(());
    }
    let connection = request.accept().await?;
    loop {
        let stream = connection.accept_bi().await?; // ends when the session closes
        tokio::spawn(async move {
            if let Err(e) = pipe(wtransport::stream::BiStream::join(stream), target).await {
                tracing::debug!("webtransport stream: {e}");
            }
        });
    }
}

/// Bytes both ways until either side closes; closing one side closes the other (the router drops the session).
async fn pipe(mut stream: wtransport::stream::BiStream, target: SocketAddr) -> Result<()> {
    let mut tcp = tokio::net::TcpStream::connect(target).await.with_context(|| format!("router at {target}"))?;
    tcp.set_nodelay(true)?;
    tokio::io::copy_bidirectional_with_sizes(&mut stream, &mut tcp, PIPE_BUF, PIPE_BUF).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipes_to_loopback_when_the_router_listens_everywhere() {
        assert_eq!(router_addr("0.0.0.0", 7447), "127.0.0.1:7447".parse().unwrap());
        assert_eq!(router_addr("::", 7447), "[::1]:7447".parse().unwrap());
        assert_eq!(router_addr("[::]", 7447), "[::1]:7447".parse().unwrap());
        assert_eq!(router_addr("10.0.0.5", 7447), "10.0.0.5:7447".parse().unwrap());
    }

    #[test]
    fn certificate_fits_the_browser_rules() {
        let id = identity(&["localhost".into()]).unwrap();
        let h = hash_of(&id);
        assert_eq!(h.len(), 64);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(CERT_DAYS <= 14);
    }
}
