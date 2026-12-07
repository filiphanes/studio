/**
 * A Zenoh client session for Node, in plain JavaScript over the router's TCP or UDP listener: the native protocol
 * (sdk/node/zenoh/codec.js), with none of the WebSocket remote API's per-message costs. Many messages go out in one
 * frame and one write; a received batch is decoded in place.
 *
 *   const s = await NativeSession.open('udp/127.0.0.1:7448')     or tcp/127.0.0.1:7447
 *   s.put(key, bytes, { encoding, timestamp, congestionControl, priority, express })
 *   s.delete(key, { timestamp })
 *   await s.declareSubscriber(key, { handler: (sample) => … })                → { undeclare() }
 *   await s.declareQueryable(key, { handler: (query) => …, complete })       → { undeclare() }
 *   s.get(key, { payload, encoding, target, consolidation, timeout, handler: [onReply, onDone] })
 *   s.liveliness().declareToken(key) / .declareSubscriber(key, { handler, history }) / .get(key, { handler, timeout })
 *   s.onClose(fn)   s.close()
 *
 * The objects handed to handlers answer the same calls as zenoh-ts's (Sample: keyexpr() payload().toBytes()
 * encoding() timestamp() kind(); Query: keyExpr() payload() encoding() parameters() reply() replyErr() finalize();
 * Reply: result()), so the studio's bus modules run on either. Replies are not consolidated locally (the studio asks
 * for ConsolidationMode.NONE everywhere).
 *
 * Like any Zenoh session it delivers its own puts, queries and liveliness tokens to its own matching subscribers,
 * queryables and liveliness subscribers (the router never sends a message back to where it came from). Its own puts
 * reach its subscribers in the order zenoh-ts gives them (its session lives in the router): behind what the router
 * had queued for this session, which a get on SYNC_KEY after them marks. A KV watch drops a sample older than the
 * one it holds, so delivering a backend's reaction before the client write it had not yet seen would lose that write.
 *
 * UDP: the router's UDP link has no retransmission, so a lost datagram loses its messages. On loopback that takes
 * a full socket buffer (the buffers are raised to a few MB); across a network prefer TCP.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { Encoding } from '../../../public/vendor/node_modules/@eclipse-zenoh/zenoh-ts/dist/encoding.js';
import { SampleKind } from '../../../public/vendor/node_modules/@eclipse-zenoh/zenoh-ts/dist/enums.js';
import { Timestamp } from '../../../public/vendor/node_modules/@eclipse-zenoh/zenoh-ts/dist/timestamp.js';
import { ZenohId } from '../../../public/vendor/node_modules/@eclipse-zenoh/zenoh-ts/dist/zid.js';
import { Duration } from '../../../public/vendor/node_modules/typed-duration/dist/index.js';
import {
  D,
  DecodeError,
  INTEREST,
  N,
  qosValue,
  readInitAck,
  readNetwork,
  readOpenAck,
  readTimestamp,
  Reader,
  SN_MASK,
  T,
  Writer,
  writeClose,
  writeDeclare,
  writeDeclareFinal,
  writeFragmentHeader,
  writeFrameHeader,
  writeInitSyn,
  writeInterest,
  writeKeepAlive,
  writeOpenSyn,
  writePush,
  writeRequest,
  writeResponse,
  writeResponseFinal,
  writeUndeclare,
} from './codec.js';
import { intersects } from '../../../public/keyexpr.js';
import { KeyMatcher } from './matcher.js';

const LEASE_MS = 10_000;
const HANDSHAKE_MS = 5_000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
/** Largest UDP datagram the platform takes by default (zenoh-link-udp uses the same limits). */
const UDP_BATCH = process.platform === 'darwin' ? 9_216 : 65_535 - 8 - 40;
/** zenoh-link-tcp's MTU (TCP_DEFAULT_MTU): the router drops a link whose batch is longer. */
const TCP_BATCH = 65_328;
/** Room for a batch's Frame/Fragment header (id byte + a 28-bit SN). */
const FRAME_OVERHEAD = 1 + 4;
/** Flush early once this much is waiting (a tight publishing loop). */
const FLUSH_BYTES = 256 * 1024;
const SOCKET_BUFFER = 4 * 1024 * 1024;
/** A put with drop congestion control is dropped while this much waits to be written (Zenoh's drop semantics). */
const CONGESTED_BYTES = 4 * 1024 * 1024;
/**
 * A key no queryable can serve (a verbatim chunk: no "*" or "**" matches it). A get on it is answered at once with
 * a final reply, behind everything the router had queued for this session: the moment our own puts are delivered
 * to our own subscribers (see _flush).
 */
const SYNC_KEY = '@studio-sync';
/** Our own puts reach our subscribers after this long even if the sync reply is lost (UDP). */
const SYNC_FALLBACK_MS = 250;

// ── Values handed to handlers (zenoh-ts compatible) ───────────────────────────────────────────────────────────────

const encodingCache = new Map();
function encodingOf(id, schema) {
  if (schema !== undefined) return new Encoding(id, schema);
  let e = encodingCache.get(id);
  if (!e) encodingCache.set(id, (e = new Encoding(id)));
  return e;
}

class Bytes {
  constructor(bytes) {
    this._b = bytes;
  }
  toBytes() {
    return this._b;
  }
  toString() {
    return Buffer.from(this._b.buffer, this._b.byteOffset, this._b.byteLength).toString('utf8');
  }
  len() {
    return this._b.length;
  }
}

function timestampOf(view) {
  const { ntp64, id } = readTimestamp(view);
  return new Timestamp(new ZenohId(id), ntp64);
}

export class Sample {
  constructor(key, body) {
    this._key = key;
    this._body = body; // { kind, payload, encId, encSchema, ts (view) | timestamp (Timestamp) }
  }
  keyexpr() {
    return this._key;
  }
  payload() {
    return new Bytes(this._body.payload);
  }
  kind() {
    return this._body.kind === 1 ? SampleKind.DELETE : SampleKind.PUT;
  }
  encoding() {
    return encodingOf(this._body.encId, this._body.encSchema);
  }
  timestamp() {
    const b = this._body;
    if (b.timestamp === undefined) b.timestamp = b.ts ? timestampOf(b.ts) : undefined;
    return b.timestamp;
  }
  attachment() {
    return undefined;
  }
}

export class ReplyError {
  constructor(payload, encId = 0, encSchema) {
    this._payload = payload;
    this._encId = encId;
    this._encSchema = encSchema;
  }
  payload() {
    return new Bytes(this._payload);
  }
  encoding() {
    return encodingOf(this._encId, this._encSchema);
  }
}

class Reply {
  constructor(result) {
    this._result = result;
  }
  result() {
    return this._result;
  }
}

class Query {
  constructor(session, rid, key, msg, done) {
    this._s = session;
    this._rid = rid;
    this._key = key;
    this._msg = msg;
    this._done = done;
    this._finalized = false;
  }
  keyExpr() {
    return this._key;
  }
  selector() {
    return this._msg.parameters ? `${this._key}?${this._msg.parameters}` : this._key;
  }
  parameters() {
    return this._msg.parameters ?? '';
  }
  payload() {
    return this._msg.payload ? new Bytes(this._msg.payload) : undefined;
  }
  encoding() {
    return this._msg.payload ? encodingOf(this._msg.encId, this._msg.encSchema) : undefined;
  }
  async reply(key, payload, opts = {}) {
    if (this._finalized) throw new Error('query already finalized');
    const [encId, encSchema] = encodingArgs(opts.encoding);
    const ts = timestampArgs(opts.timestamp);
    this._done.reply(String(key), { err: false, payload: toBytes(payload), encId, encSchema, ...ts });
  }
  async replyErr(payload, opts = {}) {
    if (this._finalized) throw new Error('query already finalized');
    const [encId, encSchema] = encodingArgs(opts.encoding);
    this._done.reply(this._key, { err: true, payload: toBytes(payload), encId, encSchema });
  }
  async finalize() {
    if (this._finalized) return;
    this._finalized = true;
    this._done.finalize();
  }
}

// ── Argument helpers ──────────────────────────────────────────────────────────────────────────────────────────────

const te = new TextEncoder();
function toBytes(v) {
  if (v == null) return Buffer.alloc(0);
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string') return te.encode(v);
  if (typeof v.toBytes === 'function') return v.toBytes();
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return te.encode(String(v));
}

function encodingArgs(enc) {
  if (enc == null) return [0, undefined];
  const e = Encoding.from(enc);
  return [e.id, e.schema];
}

function timestampArgs(ts) {
  if (!ts) return {};
  return { ntp64: ts.getNtp64(), tsId: ts.getId().toLeBytes() };
}

function toMs(d, fallback) {
  if (d == null) return fallback;
  if (typeof d === 'number') return d;
  return Duration.milliseconds.from(d);
}

function parseLocator(locator) {
  const m = /^(tcp|udp)\/(\[[^\]]+\]|[^:]+):(\d+)$/.exec(String(locator).trim());
  if (!m) throw new Error(`unsupported locator "${locator}" (tcp/<host>:<port> or udp/<host>:<port>)`);
  return { proto: m[1], host: m[2].replace(/^\[|\]$/g, ''), port: Number(m[3]) };
}

function randomZid() {
  const id = new Uint8Array(16);
  crypto.getRandomValues(id);
  id[15] |= 1; // all 16 bytes significant
  return id;
}

// ── Session ───────────────────────────────────────────────────────────────────────────────────────────────────────

export class NativeSession {
  /** Connects and opens a session with the router at `locator` (tcp/host:port or udp/host:port). */
  static async open(locator, { leaseMs = LEASE_MS } = {}) {
    const s = new NativeSession(parseLocator(locator), leaseMs);
    await s._open();
    return s;
  }

  constructor(loc, leaseMs) {
    this._loc = loc;
    this._streamed = loc.proto === 'tcp';
    this._leaseMs = leaseMs;
    this._zid = randomZid();
    this._closed = false;
    this._closeFns = new Set();
    // tx
    this._w = new Writer(1 << 17);
    this._batchMax = this._streamed ? TCP_BATCH : UDP_BATCH;
    /** A batch's bytes besides its messages: the TCP length prefix counts against the MTU too. */
    this._overhead = FRAME_OVERHEAD + (this._streamed ? 2 : 0);
    this._batchStart = -1; // where the open batch starts in _w (-1: none)
    this._frameData = 0; // where its first network message starts
    this._datagrams = []; // UDP: [start, end) of each finished batch in _w
    this._sn = 0;
    this._flushScheduled = false;
    this._lastTx = 0;
    // rx
    this._lastRx = Date.now();
    this._pending = null; // TCP: bytes of an incomplete batch
    this._frag = [null, null]; // per channel (0 best effort, 1 reliable): { sn, parts }
    this._handshake = null;
    // entities
    this._eid = 1;
    this._rid = 0;
    this._iid = 1;
    this._subs = new KeyMatcher(); // id → { key, handler }
    this._queryables = new KeyMatcher();
    this._tokens = new Map(); // our liveliness tokens: id → key
    this._liveSubs = new Map(); // interest id → { key, handler }
    this._remoteTokens = new Map(); // router's token id → key
    this._gets = new Map(); // request id → { onReply, onDone, timer, local, remote }
    this._echoes = []; // our own samples for our own subscribers, waiting for the next sync
    this._waiters = []; // declarations waiting for the next sync (resolved once the router has them)
    this._syncs = new Map(); // sync request id → { samples, waiters, timer }
    this._liveGets = new Map(); // interest id → { onReply, onDone, timer }
    this._keyexprs = new Map(); // the router's declared expression ids → key
  }

  // ── link and handshake ──

  async _open() {
    const { proto, host, port } = this._loc;
    if (proto === 'tcp') {
      await new Promise((resolve, reject) => {
        const sock = net.connect({ host, port, noDelay: true });
        const fail = (err) => reject(err);
        sock.once('error', fail);
        sock.once('connect', () => {
          sock.off('error', fail);
          resolve();
        });
        this._sock = sock;
      });
      this._sock.on('data', (chunk) => this._onStream(chunk));
      this._sock.on('error', (err) => this._lost(`connection error: ${err.message}`));
      this._sock.on('close', () => this._lost('connection closed'));
    } else {
      const sock = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', recvBufferSize: SOCKET_BUFFER, sendBufferSize: SOCKET_BUFFER });
      this._sock = sock;
      await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.connect(port, host, () => {
          sock.off('error', reject);
          resolve();
        });
      });
      for (const [set, size] of [
        ['setRecvBufferSize', SOCKET_BUFFER],
        ['setSendBufferSize', SOCKET_BUFFER],
      ]) {
        for (let n = size; n >= 256 * 1024; n >>= 1) {
          try {
            sock[set](n);
            break;
          } catch {
            /* the kernel's limit is lower: try half */
          }
        }
      }
      sock.on('message', (msg) => this._onBatch(msg, 0, msg.length));
      sock.on('error', (err) => this._lost(`connection error: ${err.message}`));
    }
    try {
      await this._establish();
    } catch (err) {
      this._teardown();
      throw err;
    }
    const tick = Math.max(250, Math.floor(this._leaseMs / 4));
    this._keepAlive = setInterval(() => this._onTick(), tick);
    this._keepAlive.unref?.();
  }

  /** InitSyn → InitAck → OpenSyn → OpenAck (resent on UDP, where a datagram can be lost). */
  async _establish() {
    const deadline = Date.now() + HANDSHAKE_MS;
    const exchange = async (write, expect) => {
      while (true) {
        const reply = new Promise((resolve, reject) => (this._handshake = { expect, resolve, reject }));
        this._sendControl(write);
        const wait = this._streamed ? deadline - Date.now() : Math.min(500, deadline - Date.now());
        let timer;
        const res = await Promise.race([reply, new Promise((r) => (timer = setTimeout(() => r(null), Math.max(0, wait))))]);
        clearTimeout(timer);
        if (res) return res;
        if (Date.now() >= deadline) throw new Error(`no answer from the Zenoh router at ${this._loc.proto}/${this._loc.host}:${this._loc.port}`);
      }
    };
    const ack = await exchange((w) => writeInitSyn(w, { zid: this._zid, batchSize: this._batchMax }), T.INIT);
    this._routerZid = new ZenohId(padId(ack.zid));
    this._batchMax = Math.min(this._batchMax, ack.batchSize);
    this._sn = Math.floor(Math.random() * SN_MASK);
    const open = await exchange((w) => writeOpenSyn(w, { leaseMs: this._leaseMs, initialSn: this._sn, cookie: ack.cookie }), T.OPEN);
    this._routerLeaseMs = open.leaseMs;
    this._handshake = null;
    this._lastRx = Date.now();
  }

  /** One transport message alone in a batch (handshake, keep-alive, close), sent at once. */
  _sendControl(write) {
    const w = new Writer(256);
    if (this._streamed) w.u16le(0);
    write(w);
    if (this._streamed) w.buf.writeUInt16LE(w.pos - 2, 0);
    this._write(w.buf.subarray(0, w.pos));
  }

  _write(buf) {
    if (this._closed && this._handshake === null && !this._closing) return;
    this._lastTx = Date.now();
    if (this._streamed) this._sock.write(buf);
    else this._sock.send(buf);
  }

  /** Whether the socket is behind: what waits in Node's write queue plus what this session has not flushed yet. */
  _congested() {
    const queued = this._streamed ? this._sock.writableLength : (this._sock.getSendQueueSize?.() ?? 0);
    return queued + this._w.pos > CONGESTED_BYTES;
  }

  _onTick() {
    const now = Date.now();
    if (now - this._lastRx > (this._routerLeaseMs ?? this._leaseMs)) return this._lost('the router stopped answering');
    if (now - this._lastTx >= this._leaseMs / 4) this._sendControl(writeKeepAlive);
  }

  // ── tx: batching ──

  /** Queues one network message (`encode(w)` writes it); everything queued in this turn goes out together. */
  _send(encode) {
    if (this._closed) return false;
    const w = this._w;
    if (this._batchStart < 0) this._beginBatch();
    const mark = w.pos;
    encode(w);
    if (w.pos - this._batchStart > this._batchMax) {
      const msg = Buffer.from(w.buf.subarray(mark, w.pos));
      w.pos = mark;
      if (mark !== this._frameData) {
        this._endBatch();
        this._beginBatch();
      }
      if (msg.length + this._overhead <= this._batchMax) w.raw(msg);
      else {
        this._cancelBatch();
        this._fragment(msg);
      }
    }
    if (w.pos >= FLUSH_BYTES) this._flush();
    else if (!this._flushScheduled) {
      this._flushScheduled = true;
      setImmediate(() => this._flush());
    }
    return true;
  }

  _beginBatch() {
    const w = this._w;
    this._batchStart = w.pos;
    if (this._streamed) w.u16le(0);
    writeFrameHeader(w, this._sn, true);
    this._sn = (this._sn + 1) & SN_MASK;
    this._frameData = w.pos;
  }

  _cancelBatch() {
    if (this._batchStart < 0) return;
    this._w.pos = this._batchStart;
    this._batchStart = -1;
    this._sn = (this._sn - 1) & SN_MASK;
  }

  _endBatch() {
    if (this._batchStart < 0) return;
    const w = this._w;
    if (w.pos === this._frameData) return this._cancelBatch(); // nothing in it
    if (this._streamed) w.buf.writeUInt16LE(w.pos - this._batchStart - 2, this._batchStart);
    else this._datagrams.push(this._batchStart, w.pos);
    this._batchStart = -1;
  }

  /** A message larger than a batch: Fragment messages with consecutive SNs, each alone in its batch. */
  _fragment(msg) {
    const w = this._w;
    const room = this._batchMax - this._overhead;
    for (let off = 0; off < msg.length; off += room) {
      const end = Math.min(msg.length, off + room);
      const start = w.pos;
      if (this._streamed) w.u16le(0);
      writeFragmentHeader(w, this._sn, end < msg.length, true);
      this._sn = (this._sn + 1) & SN_MASK;
      w.raw(msg.subarray(off, end));
      if (this._streamed) w.buf.writeUInt16LE(w.pos - start - 2, start);
      else this._datagrams.push(start, w.pos);
    }
  }

  _flush() {
    this._flushScheduled = false;
    if (this._echoes.length || this._waiters.length) this._sync();
    this._endBatch();
    const w = this._w;
    if (w.pos === 0 || this._closed) {
      w.pos = 0;
      this._datagrams.length = 0;
      return;
    }
    if (this._streamed) {
      this._write(Buffer.from(w.buf.subarray(0, w.pos)));
    } else {
      const d = this._datagrams;
      for (let i = 0; i < d.length; i += 2) this._write(Buffer.from(w.buf.subarray(d[i], d[i + 1])));
      d.length = 0;
    }
    w.pos = 0;
  }

  /**
   * A get on SYNC_KEY after the queued own samples and declarations; its final reply releases them (_releaseSync):
   * the router has handled everything sent before it.
   */
  _sync() {
    const samples = this._echoes;
    const waiters = this._waiters;
    this._echoes = [];
    this._waiters = [];
    const rid = this._rid;
    this._rid = (this._rid + 1) >>> 0;
    const timer = setTimeout(() => this._releaseSync(rid), SYNC_FALLBACK_MS);
    this._syncs.set(rid, { samples, waiters, timer });
    this._send((w) => writeRequest(w, rid, SYNC_KEY, { target: 0, timeoutMs: SYNC_FALLBACK_MS, consolidation: 0, parameters: '', payload: null }));
  }

  _releaseSync(rid) {
    const s = this._syncs.get(rid);
    if (!s) return;
    this._syncs.delete(rid);
    clearTimeout(s.timer);
    // An earlier sync whose reply was lost goes first: samples keep their order.
    for (const [id, older] of this._syncs) {
      if (((rid - id) >>> 0) > 0x7fffffff) break;
      this._syncs.delete(id);
      clearTimeout(older.timer);
      for (const sample of older.samples) this._dispatchSample(sample);
      for (const done of older.waiters) done();
    }
    for (const sample of s.samples) this._dispatchSample(sample);
    for (const done of s.waiters) done();
  }

  /** Resolves once the router has handled what was sent so far (like zenoh-ts, whose declarations are acknowledged). */
  _routed() {
    if (this._closed) return Promise.resolve();
    return new Promise((resolve) => {
      this._waiters.push(resolve);
      if (!this._flushScheduled) {
        this._flushScheduled = true;
        setImmediate(() => this._flush());
      }
    });
  }

  // ── rx ──

  /** TCP: batches are prefixed with their length (u16 little-endian) and may straddle chunks. */
  _onStream(chunk) {
    let buf = chunk;
    if (this._pending) {
      buf = Buffer.concat([this._pending, chunk]);
      this._pending = null;
    }
    let pos = 0;
    while (buf.length - pos >= 2) {
      const len = buf[pos] | (buf[pos + 1] << 8);
      if (buf.length - pos - 2 < len) break;
      this._onBatch(buf, pos + 2, pos + 2 + len);
      if (this._closed) return;
      pos += 2 + len;
    }
    if (pos < buf.length) this._pending = Buffer.from(buf.subarray(pos));
  }

  _onBatch(buf, start, end) {
    this._lastRx = Date.now();
    const r = new Reader(buf, start, end);
    try {
      while (r.pos < r.end) {
        const h = r.u8();
        const id = h & 0x1f;
        if (id === T.FRAME) {
          r.z(); // sn: the router's order is the arrival order here (gaps are lost datagrams)
          if (h & 0x80) skipExtsSafe(r);
          while (r.pos < r.end && (r.buf[r.pos] & 0x1f) >= 0x19) this._onNetwork(readNetwork(r));
        } else if (id === T.FRAGMENT) {
          this._onFragment(h, r);
        } else if (id === T.KEEP_ALIVE) {
          if (h & 0x80) skipExtsSafe(r);
        } else if (id === T.INIT || id === T.OPEN) {
          const hs = this._handshake;
          const msg = id === T.INIT ? readInitAck(r, h) : readOpenAck(r, h);
          if (hs && hs.expect === id) hs.resolve(msg);
        } else if (id === T.CLOSE) {
          const reason = r.u8();
          if (this._handshake) this._handshake.reject(new Error(`the Zenoh router refused the session (reason ${reason})`));
          return this._lost(`the router closed the session (reason ${reason})`);
        } else return; // OAM, Join or unknown: the rest of the batch cannot be delimited
      }
    } catch (err) {
      if (!(err instanceof DecodeError)) throw err;
      console.warn(`[zenoh] dropped a malformed batch: ${err.message}`);
    }
  }

  _onFragment(h, r) {
    const sn = r.z();
    let first = false;
    if (h & 0x80) {
      let more = true;
      while (more) {
        const eh = r.u8();
        more = (eh & 0x80) !== 0;
        if ((eh & 0x0f) === 0x2) first = true; // First marker (patch ≥ 1)
        const enc = eh & 0x60;
        if (enc === 0x20) r.z();
        else if (enc === 0x40) r.bytes();
      }
    }
    const ch = h & 0x20 ? 1 : 0;
    const part = Buffer.from(r.rest());
    let f = this._frag[ch];
    if (first || !f || f.next !== sn) f = this._frag[ch] = { next: sn, parts: [], size: 0 };
    f.parts.push(part);
    f.size += part.length;
    f.next = (sn + 1) & SN_MASK;
    if (h & 0x40) return; // more to come
    this._frag[ch] = null;
    const whole = f.parts.length === 1 ? f.parts[0] : Buffer.concat(f.parts, f.size);
    const fr = new Reader(whole);
    while (fr.pos < fr.end) this._onNetwork(readNetwork(fr));
  }

  _key(we) {
    if (!we.scope) return we.suffix;
    const base = this._keyexprs.get(we.scope);
    if (base === undefined) throw new DecodeError(`unknown key expression id ${we.scope}`);
    return base + we.suffix;
  }

  _onNetwork(m) {
    switch (m.type) {
      case N.PUSH:
        return this._dispatchSample(new Sample(this._key(m.we), m.body));
      case N.REQUEST:
        return this._dispatchQuery(m.rid, this._key(m.we), m, false);
      case N.RESPONSE: {
        const g = this._gets.get(m.rid);
        if (!g) return;
        const b = m.body;
        g.onReply?.(new Reply(m.err ? new ReplyError(b.payload, b.encId, b.encSchema) : new Sample(this._key(m.we), b)));
        return;
      }
      case N.RESPONSE_FINAL: {
        if (this._syncs.has(m.rid)) return this._releaseSync(m.rid);
        const g = this._gets.get(m.rid);
        if (g) {
          g.remote = false;
          if (!g.local) this._finishGet(m.rid, false);
        }
        return;
      }
      case N.DECLARE:
        return this._onDeclare(m.interestId, m.decl);
      case N.INTEREST:
        // The router asking for our declarations: they were all sent as they were made.
        if (m.mode === INTEREST.CURRENT || m.mode === INTEREST.CURRENT_FUTURE) this._send((w) => writeDeclareFinal(w, m.id));
        return;
      default:
    }
  }

  _onDeclare(interestId, d) {
    switch (d.kind) {
      case D.KEYEXPR:
        this._keyexprs.set(d.id, this._key(d.we));
        return;
      case D.U_KEYEXPR:
        this._keyexprs.delete(d.id);
        return;
      case D.TOKEN: {
        const key = this._key(d.we);
        this._remoteTokens.set(d.id, key);
        const g = interestId != null ? this._liveGets.get(interestId) : null;
        if (g) return g.onReply?.(new Reply(tokenSample(key, 0)));
        if (interestId != null) {
          const sub = this._liveSubs.get(interestId);
          if (sub) sub.handler(tokenSample(key, 0));
          return;
        }
        return this._dispatchToken(key, 0);
      }
      case D.U_TOKEN: {
        // The router's U_TOKEN names the token by id (its wire expression extension is empty).
        const key = this._remoteTokens.get(d.id) ?? (d.we?.suffix || d.we?.scope ? this._key(d.we) : undefined);
        this._remoteTokens.delete(d.id);
        if (key !== undefined) this._dispatchToken(key, 1);
        return;
      }
      case D.FINAL: {
        const g = interestId != null ? this._liveGets.get(interestId) : null;
        if (g) this._finishLiveGet(interestId);
        return;
      }
      default:
    }
  }

  // ── dispatch ──

  _dispatchSample(sample) {
    for (const s of this._subs.matching(sample._key)) {
      try {
        s.handler(sample);
      } catch (err) {
        console.error(`[zenoh] subscriber "${s.key}" threw`, err);
      }
    }
  }

  _dispatchToken(key, kind) {
    for (const sub of this._liveSubs.values()) if (intersects(sub.key, key)) sub.handler(tokenSample(key, kind));
  }

  /**
   * A query from the router (`local` false) or from this session's own get: every matching queryable answers;
   * the request is final once all of them finalized.
   */
  _dispatchQuery(rid, key, msg, local) {
    const targets = [...this._queryables.matching(key)];
    const reply = local
      ? (rkey, body) => {
          const g = this._gets.get(rid);
          if (!g) return;
          g.onReply?.(new Reply(body.err ? new ReplyError(body.payload, body.encId, body.encSchema) : new Sample(rkey, localBody(body))));
        }
      : (rkey, body) => this._send((w) => writeResponse(w, rid, rkey, body));
    const final = local
      ? () => {
          const g = this._gets.get(rid);
          if (!g) return;
          g.local = false;
          if (!g.remote) this._finishGet(rid, false);
        }
      : () => this._send((w) => writeResponseFinal(w, rid));
    if (!targets.length) return final();
    let left = targets.length;
    const guard = setTimeout(() => {
      // A handler that never finalizes must not leave the querier waiting past its timeout.
      left = 0;
      final();
    }, (msg.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS) + 1000);
    guard.unref?.();
    const done = {
      reply: (rkey, body) => left > 0 && reply(rkey, body),
      finalize: () => {
        if (left <= 0) return;
        if (--left === 0) {
          clearTimeout(guard);
          final();
        }
      },
    };
    for (const q of targets) {
      try {
        q.handler(new Query(this, rid, key, msg, done));
      } catch (err) {
        console.error(`[zenoh] queryable "${q.key}" threw`, err);
        done.finalize();
      }
    }
  }

  // ── API: pub/sub ──

  put(key, payload, opts = {}) {
    const [encId, encSchema] = encodingArgs(opts.encoding);
    const body = { del: false, payload: toBytes(payload), encId, encSchema, ...timestampArgs(opts.timestamp) };
    return this._publish(String(key), body, opts);
  }

  delete(key, opts = {}) {
    return this._publish(String(key), { del: true, ...timestampArgs(opts.timestamp) }, opts);
  }

  _publish(key, body, opts) {
    if (this._closed) return Promise.reject(new Error('session closed'));
    const block = opts.congestionControl === 1; // CongestionControl.BLOCK
    if (!block && this._congested()) return Promise.resolve(); // dropped, as a congested Zenoh link drops
    const qos = qosValue(opts.priority ?? 5, block, !!opts.express);
    // Our own subscribers get the sample when the router has answered the sync sent after it, i.e. after
    // whatever the router had queued for us meanwhile: the order a session in the router would see (zenoh-ts),
    // so a reaction to a client's write never overtakes the client's next write (a KV watch drops the older one).
    if (this._subs.size && this._subs.anyMatching(key)) this._echoes.push(new Sample(key, localBody(body)));
    this._send((w) => writePush(w, key, { ...body, qos }));
    return Promise.resolve();
  }

  async declareSubscriber(key, opts = {}) {
    if (this._closed) throw new Error('session closed');
    const handler = typeof opts === 'function' ? opts : opts.handler;
    const id = this._eid++;
    this._subs.set(id, { key: String(key), handler });
    this._send((w) => writeDeclare(w, D.SUBSCRIBER, id, String(key)));
    await this._routed();
    return {
      undeclare: async () => {
        if (!this._subs.delete(id) || this._closed) return;
        this._send((w) => writeUndeclare(w, D.U_SUBSCRIBER, id));
        await this._routed();
      },
    };
  }

  // ── API: queries ──

  async declareQueryable(key, opts = {}) {
    if (this._closed) throw new Error('session closed');
    const handler = typeof opts === 'function' ? opts : opts.handler;
    const id = this._eid++;
    this._queryables.set(id, { key: String(key), handler });
    this._send((w) => writeDeclare(w, D.QUERYABLE, id, String(key), { complete: !!opts.complete }));
    await this._routed();
    return {
      undeclare: async () => {
        if (!this._queryables.delete(id) || this._closed) return;
        this._send((w) => writeUndeclare(w, D.U_QUERYABLE, id));
        await this._routed();
      },
    };
  }

  async get(key, opts = {}) {
    if (this._closed) throw new Error('session closed');
    key = String(key);
    const [onReply, onDone] = Array.isArray(opts.handler) ? opts.handler : [opts.handler, null];
    const timeoutMs = toMs(opts.timeout, DEFAULT_QUERY_TIMEOUT_MS);
    const rid = this._rid;
    this._rid = (this._rid + 1) >>> 0;
    const local = this._queryables.anyMatching(key);
    const g = { onReply, onDone, local, remote: true, timer: null };
    g.timer = setTimeout(() => this._finishGet(rid, true), timeoutMs);
    this._gets.set(rid, g);
    const payload = opts.payload != null ? toBytes(opts.payload) : null;
    const [encId, encSchema] = payload ? encodingArgs(opts.encoding) : [0, undefined];
    const parameters = opts.parameters ?? '';
    this._send((w) => writeRequest(w, rid, key, { target: opts.target ?? 0, timeoutMs, consolidation: opts.consolidation ?? 0, parameters, payload, encId, encSchema }));
    if (local) {
      const msg = { parameters, payload, encId, encSchema, timeoutMs };
      queueMicrotask(() => this._dispatchQuery(rid, key, msg, true));
    }
  }

  _finishGet(rid, timedOut) {
    const g = this._gets.get(rid);
    if (!g) return;
    this._gets.delete(rid);
    clearTimeout(g.timer);
    if (timedOut) g.onReply?.(new Reply(new ReplyError(te.encode('Timeout'), 1)));
    g.onDone?.();
  }

  // ── API: liveliness ──

  liveliness() {
    return {
      declareToken: async (key) => {
        if (this._closed) throw new Error('session closed');
        key = String(key);
        const id = this._eid++;
        this._tokens.set(id, key);
        this._send((w) => writeDeclare(w, D.TOKEN, id, key));
        queueMicrotask(() => this._dispatchToken(key, 0));
        await this._routed();
        return {
          undeclare: async () => {
            if (!this._tokens.delete(id)) return;
            if (!this._closed) this._send((w) => writeUndeclare(w, D.U_TOKEN, id));
            queueMicrotask(() => this._dispatchToken(key, 1));
            await this._routed();
          },
        };
      },
      declareSubscriber: async (key, opts = {}) => {
        if (this._closed) throw new Error('session closed');
        key = String(key);
        const handler = typeof opts === 'function' ? opts : opts.handler;
        const id = this._iid++;
        this._liveSubs.set(id, { key, handler });
        this._send((w) => writeInterest(w, id, opts.history ? INTEREST.CURRENT_FUTURE : INTEREST.FUTURE, INTEREST.T, key));
        if (opts.history) for (const k of this._tokens.values()) if (intersects(key, k)) queueMicrotask(() => handler(tokenSample(k, 0)));
        await this._routed();
        return {
          undeclare: async () => {
            if (!this._liveSubs.delete(id) || this._closed) return;
            this._send((w) => writeInterest(w, id, INTEREST.FINAL));
          },
        };
      },
      get: async (key, opts = {}) => {
        if (this._closed) throw new Error('session closed');
        key = String(key);
        const [onReply, onDone] = Array.isArray(opts.handler) ? opts.handler : [opts.handler, null];
        const id = this._iid++;
        const g = { onReply, onDone, timer: null };
        g.timer = setTimeout(() => this._finishLiveGet(id), toMs(opts.timeout, DEFAULT_QUERY_TIMEOUT_MS));
        this._liveGets.set(id, g);
        for (const k of this._tokens.values()) if (intersects(key, k)) onReply?.(new Reply(tokenSample(k, 0)));
        this._send((w) => writeInterest(w, id, INTEREST.CURRENT, INTEREST.T, key));
      },
    };
  }

  _finishLiveGet(id) {
    const g = this._liveGets.get(id);
    if (!g) return;
    this._liveGets.delete(id);
    clearTimeout(g.timer);
    g.onDone?.();
  }

  // ── lifecycle ──

  info() {
    return { zid: () => new ZenohId(this._zid), routersZid: () => (this._routerZid ? [this._routerZid] : []) };
  }

  /** fn(reason) once the session ends (closed here, by the router, or the link was lost). */
  onClose(fn) {
    if (this._closed) queueMicrotask(() => fn(this._closeReason));
    else this._closeFns.add(fn);
    return () => this._closeFns.delete(fn);
  }

  get isClosed() {
    return this._closed;
  }

  async close() {
    if (this._closed) return;
    this._flush();
    this._closing = true;
    try {
      this._sendControl((w) => writeClose(w, 0));
    } catch {
      /* the link is already gone */
    }
    this._closing = false;
    this._lost('closed');
  }

  _lost(reason) {
    if (this._closed) return;
    this._closed = true;
    this._closeReason = reason;
    this._teardown();
    for (const g of this._gets.values()) clearTimeout(g.timer);
    for (const [rid] of this._gets) this._finishGet(rid, true);
    for (const [id] of this._liveGets) this._finishLiveGet(id);
    for (const fn of this._closeFns) {
      try {
        fn(reason);
      } catch (err) {
        console.error('[zenoh] close listener threw', err);
      }
    }
    this._closeFns.clear();
  }

  _teardown() {
    clearInterval(this._keepAlive);
    for (const s of this._syncs.values()) {
      clearTimeout(s.timer);
      for (const done of s.waiters) done();
    }
    this._syncs.clear();
    for (const done of this._waiters) done();
    this._waiters = [];
    this._echoes = [];
    const sock = this._sock;
    if (!sock) return;
    if (this._streamed) sock.end();
    else
      try {
        sock.close();
      } catch {
        /* closed already */
      }
  }
}

function skipExtsSafe(r) {
  let more = true;
  while (more) {
    const h = r.u8();
    more = (h & 0x80) !== 0;
    const enc = h & 0x60;
    if (enc === 0x20) r.z();
    else if (enc === 0x40) r.bytes();
  }
}

/** A body this session wrote, as the receiving side would see it. */
function localBody(b) {
  return {
    kind: b.del ? 1 : 0,
    payload: b.payload ?? Buffer.alloc(0),
    encId: b.encId ?? 0,
    encSchema: b.encSchema,
    ts: null,
    timestamp: b.ntp64 != null ? new Timestamp(new ZenohId(padId(b.tsId)), b.ntp64) : undefined,
  };
}

function padId(le) {
  if (le.length === 16) return le;
  const id = new Uint8Array(16);
  id.set(le.subarray(0, 16));
  return id;
}

function tokenSample(key, kind) {
  return new Sample(key, { kind, payload: Buffer.alloc(0), encId: 0, encSchema: undefined, ts: null, timestamp: undefined });
}
