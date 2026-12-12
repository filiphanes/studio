/**
 * The native Zenoh session for Node: public/zenoh-native/session.js (the protocol, shared with browsers) over the
 * router's TCP or WebSocket listener.
 */
import net from 'node:net';
import { NativeSession as Session, STREAM_BATCH } from '../../../public/zenoh-native/session.js';
import { openWebSocket } from '../../../public/zenoh-native/websocket.js';

function parseLocator(locator) {
  const m = /^(tcp|ws)\/(\[[^\]]+\]|[^:]+):(\d+)$/.exec(String(locator).trim());
  if (!m) throw new Error(`unsupported locator "${locator}" (tcp/<host>:<port> or ws/<host>:<port>)`);
  return { proto: m[1], host: m[2].replace(/^\[|\]$/g, ''), port: Number(m[3]) };
}

/** A TCP link: batches with a u16le length on one stream. */
function tcpLink(host, port) {
  return (session) =>
    new Promise((resolve, reject) => {
      const sock = net.connect({ host, port, noDelay: true });
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.off('error', reject);
        sock.on('data', (chunk) => session._onStream(chunk));
        sock.on('error', (err) => session._lost(`connection error: ${err.message}`));
        sock.on('close', () => session._lost('connection closed'));
        resolve({
          write: (bytes, done) => sock.write(bytes, done),
          queued: () => sock.writableLength,
          close: () => sock.end(),
        });
      });
    });
}

export class NativeSession {
  /** Connects and opens a session with the router at `locator` (tcp/host:port or ws/host:port). */
  static open(locator, { leaseMs, namespace } = {}) {
    const { proto, host, port } = parseLocator(locator);
    if (proto === 'ws') return openWebSocket(`ws://${host.includes(':') ? `[${host}]` : host}:${port}`, { leaseMs, namespace });
    return Session.connect(tcpLink(host, port), { label: `tcp/${host}:${port}`, streamed: true, batchMax: STREAM_BATCH, leaseMs, namespace });
  }
}
