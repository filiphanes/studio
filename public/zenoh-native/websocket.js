/**
 * The native Zenoh session over WebSocket: the router's own `ws/` listener (zenoh-link-ws), which carries one native
 * batch per binary message. Nothing translates the protocol, and a page needs no secure context. Browsers and Node
 * (its global WebSocket) alike.
 */
import { NativeSession, STREAM_BATCH } from './session.js';

/**
 * A hidden tab's timers can be throttled to one wake-up a minute, which would delay keep-alives; a long lease keeps
 * the session through that. A closed tab ends its socket, and the router drops the session with the link.
 */
const LEASE_MS = 180_000;
const CONNECT_MS = 5_000;

/** Opens a Zenoh session at `url` (ws://host:port). Same API as zenoh-ts' Session, plus onClose(fn). */
export function openWebSocket(url, { leaseMs = LEASE_MS, namespace = null } = {}) {
  // zenoh-link-ws reads one batch per message (its MTU is 64 KiB), and the link is reliable: no resent handshake,
  // and repeated keys get numeric aliases as on TCP.
  return NativeSession.connect((session) => webSocketLink(session, url), { label: url, streamed: false, reliable: true, batchMax: STREAM_BATCH, leaseMs, namespace });
}

function webSocketLink(session, url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => fail(new Error('timed out')), CONNECT_MS);
    const fail = (err) => {
      clearTimeout(timer);
      ws.onopen = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* never opened */
      }
      reject(new Error(`WebSocket to ${url} failed: ${err?.message ?? 'no connection'}`));
    };
    ws.onerror = () => fail();
    ws.onclose = () => fail();
    ws.onopen = () => {
      clearTimeout(timer);
      ws.onmessage = (e) => session._onDatagram(new Uint8Array(e.data));
      ws.onerror = null;
      ws.onclose = (e) => session._lost(`WebSocket closed${e?.code ? ` (${e.code})` : ''}`);
      resolve({
        // send() takes its own copy of the bytes, so the buffer is free again at once.
        write(bytes, done) {
          if (ws.readyState === 1) ws.send(bytes);
          done?.();
        },
        queued: () => ws.bufferedAmount,
        close() {
          ws.onclose = null;
          ws.close();
        },
      });
    };
  });
}
