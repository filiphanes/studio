/**
 * The native Zenoh session for Node: public/zenoh-native/session.js (the protocol, shared with browsers) over the
 * router's TCP, UDP or WebSocket listener.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { NativeSession as Session, STREAM_BATCH } from '../../../public/zenoh-native/session.js';
import { openWebSocket } from '../../../public/zenoh-native/websocket.js';

/** Largest UDP datagram the platform takes by default (zenoh-link-udp uses the same limits). */
const UDP_BATCH = process.platform === 'darwin' ? 9_216 : 65_535 - 8 - 40;
const SOCKET_BUFFER = 4 * 1024 * 1024;

function parseLocator(locator) {
  const m = /^(tcp|udp|ws)\/(\[[^\]]+\]|[^:]+):(\d+)$/.exec(String(locator).trim());
  if (!m) throw new Error(`unsupported locator "${locator}" (tcp/<host>:<port>, udp/<host>:<port> or ws/<host>:<port>)`);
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

/** A UDP link: one batch per datagram. */
function udpLink(host, port) {
  return async (session) => {
    const sock = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', recvBufferSize: SOCKET_BUFFER, sendBufferSize: SOCKET_BUFFER });
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.connect(port, host, () => {
        sock.off('error', reject);
        resolve();
      });
    });
    for (const set of ['setRecvBufferSize', 'setSendBufferSize']) {
      for (let n = SOCKET_BUFFER; n >= 256 * 1024; n >>= 1) {
        try {
          sock[set](n);
          break;
        } catch {
          /* the kernel's limit is lower: try half */
        }
      }
    }
    sock.on('message', (msg) => session._onDatagram(msg));
    sock.on('error', (err) => session._lost(`connection error: ${err.message}`));
    const onSent = (done) => (err) => {
      if (err) session._lost(`connection error: ${err.message}`);
      done?.();
    };
    return {
      write: (bytes, done) => sock.send(bytes, done ? onSent(done) : undefined),
      queued: () => sock.getSendQueueSize?.() ?? 0,
      close: () => sock.close(),
    };
  };
}

export class NativeSession {
  /** Connects and opens a session with the router at `locator` (tcp/host:port, udp/host:port or ws/host:port). */
  static open(locator, { leaseMs, namespace } = {}) {
    const { proto, host, port } = parseLocator(locator);
    if (proto === 'ws') return openWebSocket(`ws://${host.includes(':') ? `[${host}]` : host}:${port}`, { leaseMs, namespace });
    const tcp = proto === 'tcp';
    return Session.connect(tcp ? tcpLink(host, port) : udpLink(host, port), {
      label: `${proto}/${host}:${port}`,
      streamed: tcp,
      batchMax: tcp ? STREAM_BATCH : UDP_BATCH,
      leaseMs,
      namespace,
    });
  }
}
