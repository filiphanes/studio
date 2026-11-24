/**
 * Hub discovery: GET /api/info tells a client where the hub's NATS WebSocket listener is, which KV bucket to use,
 * and the hub's clock (for a shared wall clock). Everything else is on NATS.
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

/** The NATS WebSocket URL for a hub: its WebSocket port directly, or /nats on the HTTP port for HTTPS pages. */
export function natsUrl(hub, info) {
  const u = new URL(hub);
  const port = info?.nats?.websocketPort;
  return port && u.protocol === 'http:' ? `ws://${u.hostname}:${port}` : `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/nats`;
}
