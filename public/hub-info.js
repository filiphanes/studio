/**
 * Hub discovery: GET /api/info tells a client where the hub's Zenoh WebSocket (the remote_api plugin) listens,
 * the KV prefix, and the hub's clock (for a shared wall clock). Everything else is on Zenoh.
 */

/** → { info, offset } (offset: hub clock − local clock, ms), or null when the hub is unreachable. */
export async function fetchHubInfo(hub, { timeout = 3000 } = {}) {
  try {
    const t0 = performance.now();
    const res = await fetch(new URL('/api/info', hub), { signal: AbortSignal.timeout(timeout), cache: 'no-store' });
    const info = await res.json();
    const rtt = performance.now() - t0;
    return { info, offset: info?.time ? info.time + rtt / 2 - Date.now() : 0 };
  } catch {
    return null;
  }
}

/** A Zenoh WebSocket locator (ws/host:port) → the URL zenoh-ts and WebSocket accept (ws://host:port). */
export function normalizeLocator(url) {
  const m = /^(wss?)\/(.+)$/.exec(url);
  return m ? `${m[1]}://${m[2]}` : url;
}

/**
 * The Zenoh WebSocket URL for a hub: its WebSocket port directly, or /zenoh on the page's own host for HTTPS pages
 * (a TLS reverse proxy forwards that path to the WebSocket port).
 */
export function zenohUrl(hub, info) {
  const u = new URL(hub);
  const port = info?.zenoh?.websocketPort;
  return port && u.protocol === 'http:' ? `ws://${u.hostname}:${port}` : `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/zenoh`;
}

/**
 * The hub's WebTransport endpoint (native Zenoh, piped into the router), when the hub offers one and this page can
 * use it (WebTransport exists only in secure contexts: https:// pages and http://localhost) →
 * { url: https://host:port/zenoh, certificateHashes: [hex] }, else null.
 */
export function webTransportOf(hub, info) {
  const wt = info?.zenoh?.webtransport;
  if (!wt?.port || typeof globalThis.WebTransport !== 'function') return null;
  const u = new URL(hub);
  return { url: `https://${u.hostname}:${wt.port}${wt.path ?? '/zenoh'}`, certificateHashes: wt.certificateHash ? [wt.certificateHash] : [] };
}
