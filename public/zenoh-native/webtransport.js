/**
 * The native Zenoh session in a browser, over WebTransport: one bidirectional stream carries the same u16le-framed
 * batches as a TCP link, and the hub pipes it byte for byte into the router's TCP listener (core/src/webtransport.rs).
 * The router sees an ordinary native client; nothing translates the protocol on the way.
 *
 * WebTransport needs a secure context (an https:// page, or http://localhost). The hub's certificate is self-signed
 * and trusted by its hash, from /api/info (zenoh.webtransport.certificateHash).
 */
import { NativeSession } from './session.js';

/**
 * A hidden tab's timers can be throttled to one wake-up a minute, which would delay keep-alives; a long lease keeps
 * the session through that. A dead tab is noticed sooner by QUIC: the hub ends the pipe on the connection's idle
 * timeout, and the router drops the session as its TCP link closes.
 */
const LEASE_MS = 180_000;
const CONNECT_MS = 5_000;

const fromHex = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/** Whether this page can open WebTransport sessions at all (the API exists only in secure contexts). */
export const webTransportAvailable = () => typeof globalThis.WebTransport === 'function';

/**
 * Opens a Zenoh session over WebTransport at `url` (https://host:port/zenoh), trusting a self-signed certificate
 * by its SHA-256 (`certificateHashes`: hex strings). Same API as zenoh-ts' Session, plus onClose(fn).
 */
export function openWebTransport(url, { certificateHashes = [], leaseMs = LEASE_MS, namespace = null } = {}) {
  return NativeSession.connect((session) => webTransportLink(session, url, certificateHashes), { label: url, streamed: true, leaseMs, namespace });
}

async function webTransportLink(session, url, certificateHashes) {
  const options = certificateHashes.length ? { serverCertificateHashes: certificateHashes.map((h) => ({ algorithm: 'sha-256', value: fromHex(h) })) } : {};
  const wt = new WebTransport(url, options);
  // Both reject when the connection fails: handled below, these keep a failure from surfacing as unhandled.
  wt.ready.catch(() => {});
  wt.closed.catch(() => {});
  let timer;
  try {
    await Promise.race([wt.ready, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), CONNECT_MS)))]);
  } catch (err) {
    wt.close();
    throw new Error(`WebTransport to ${url} failed: ${err?.message ?? err}`);
  } finally {
    clearTimeout(timer);
  }
  wt.closed.then(
    () => session._lost('WebTransport session closed'),
    (err) => session._lost(`WebTransport session lost: ${err?.message ?? err}`),
  );
  const stream = await wt.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  readLoop(session, stream.readable.getReader());

  // Bytes handed to the stream but not yet taken by it: the drop congestion control's measure of a slow link.
  let queued = 0;
  const lost = (err) => session._lost(`WebTransport write failed: ${err?.message ?? err}`);
  return {
    write(bytes, done) {
      const n = bytes.length;
      queued += n;
      // The stream copies the bytes when it takes them: until then `bytes` must stay as it is (done() recycles it).
      writer.write(bytes).then(
        () => {
          queued -= n;
          done?.();
        },
        (err) => {
          queued -= n;
          done?.();
          lost(err);
        },
      );
    },
    queued: () => queued,
    close() {
      // Let the Close message out first: closing the writer ends the stream after what is queued.
      writer.close().catch(() => {}).finally(() => wt.close());
    },
  };
}

async function readLoop(session, reader) {
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > 0) session._onStream(value);
      if (session.isClosed) break;
    }
    session._lost('WebTransport stream closed');
  } catch (err) {
    session._lost(`WebTransport stream lost: ${err?.message ?? err}`);
  } finally {
    reader.releaseLock();
  }
}
