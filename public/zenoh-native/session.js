/**
 * A Zenoh client session in plain JavaScript, with zenoh-ts' session API: the native protocol (codec.js). Many
 * messages go out in one frame and one write; a received batch is decoded in place.
 *
 * The session is the protocol; a link carries its bytes. Node opens it over the router's TCP listener
 * (sdk/node/zenoh.js); browsers over the router's WebSocket listener (websocket.js). A link is reliable and
 * ordered, is { write(bytes, done?), queued(), close() }, and feeds the session with _onStream(chunk) (a byte stream:
 * batches carry a u16le length, as on TCP) or _onDatagram(bytes) (one batch per message: WebSocket), and _lost(reason).
 */
import { CongestionControl, Encoding, SampleKind, Timestamp, ZenohId } from './types.js';
import { alloc, concat, copy, copyOf, defer, EMPTY, setU16le, utf8, utf8Read } from './bytes.js';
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
  writeKeyExpr,
  writeOpenSyn,
  writePushFast,
  writeRequestFast,
  writeResponseFast,
  writeResponseFinal,
  writeUndeclare,
  zLen,
} from './codec.js';
import { intersects } from '../keyexpr.js';
import { KeyMatcher } from './matcher.js';

const LEASE_MS = 10_000;
const HANDSHAKE_MS = 5_000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
/** zenoh-link-tcp's MTU (TCP_DEFAULT_MTU): the router drops a link whose batch is longer. */
export const STREAM_BATCH = 65_328;
/** Room for a batch's Frame/Fragment header (id byte + a 28-bit SN). */
const FRAME_OVERHEAD = 1 + 4;
/** Flush early once this much is waiting (a tight publishing loop). */
const FLUSH_BYTES = 256 * 1024;
/** Target pooled TX slab capacity (holds FLUSH_BYTES plus one full batch without reallocating). */
const DEFAULT_TX_BUF_SIZE = FLUSH_BYTES + 65_536;
const MAX_POOLED_BUF_SIZE = 1024 * 1024;
const MAX_TX_POOL = 6;
/** Small flushes copy via Node's 8 KB slab allocator; larger flushes rotate slabs zero-copy. */
const ZERO_COPY_THRESHOLD = 4096;
/** A put with drop congestion control is dropped while this much waits to be written (Zenoh's drop semantics). */
const CONGESTED_BYTES = 4 * 1024 * 1024;
/** Maximum hot outgoing keys aliased via D_KEYEXPR over TCP. */
const MAX_OUT_KEYS = 2048;
const MAX_SEEN_KEYS = 4096;
/** Negotiated SN bitmasks indexed by resolution bits 1:0 (8-bit, 16-bit, 32-bit, 64-bit clamped to 32-bit). */
const SN_MASKS = [0x7f, 0x3fff, 0x0fffffff, 0xffffffff];

const SYNC_KEY = '@studio-sync';
const SYNC_FALLBACK_MS = 250;

const EMPTY_BUF = EMPTY;
const EMPTY_ARR = Object.freeze([]);
const EMPTY_OPTS = Object.freeze({});
const RESOLVED = Promise.resolve();
const TIMEOUT_BYTES = utf8('Timeout');
const KEEP_ALIVE_STREAM = copyOf([0x01, 0x00, T.KEEP_ALIVE]);
const KEEP_ALIVE_DATAGRAM = copyOf([T.KEEP_ALIVE]);

// ── Values handed to handlers (zenoh-ts compatible) ───────────────────────────────────────────────────────────────

const encodingCache = new Map();
function encodingOf(id, schema) {
  if (schema !== undefined) return new Encoding(id, schema);
  let e = encodingCache.get(id);
  if (!e) encodingCache.set(id, (e = new Encoding(id)));
  return e;
}

const strEncodingCache = new Map();
function resolveEncoding(enc) {
  if (enc instanceof Encoding) return enc;
  if (typeof enc === 'string') {
    let e = strEncodingCache.get(enc);
    if (!e) {
      e = Encoding.from(enc);
      if (strEncodingCache.size < 256) strEncodingCache.set(enc, e);
    }
    return e;
  }
  return Encoding.from(enc);
}

/** The encoding and timestamp fields a put or reply carries on the wire. */
function wireOptions(opts) {
  let encId = 0;
  let encSchema;
  if (opts.encoding != null) {
    const e = resolveEncoding(opts.encoding);
    encId = e.id;
    encSchema = e.schema;
  }
  let ntp64;
  let tsId;
  if (opts.timestamp) {
    ntp64 = opts.timestamp.getNtp64();
    tsId = opts.timestamp.getId().toLeBytes();
  }
  return { encId, encSchema, ntp64, tsId };
}

class Bytes {
  constructor(bytes) {
    this._b = bytes;
  }
  toBytes() {
    return this._b;
  }
  toString() {
    const b = this._b;
    return utf8Read(b, 0, b.length);
  }
  len() {
    return this._b.length;
  }
}

const EMPTY_BYTES = new Bytes(EMPTY_BUF);

function timestampOf(view) {
  const { ntp64, id } = readTimestamp(view);
  return new Timestamp(new ZenohId(id), ntp64);
}

export class Sample {
  constructor(key, body) {
    this._key = key;
    this._body = body; // { kind, payload, encId, encSchema, ts, timestamp }
    this._payload = null;
  }
  keyexpr() {
    return this._key;
  }
  payload() {
    let p = this._payload;
    if (p === null) {
      const raw = this._body.payload;
      this._payload = p = raw.length === 0 ? EMPTY_BYTES : new Bytes(raw);
    }
    return p;
  }
  kind() {
    return this._body.kind === 1 ? SampleKind.DELETE : SampleKind.PUT;
  }
  encoding() {
    return encodingOf(this._body.encId, this._body.encSchema);
  }
  timestamp() {
    const b = this._body;
    if (b.ts !== null) {
      b.timestamp = timestampOf(b.ts);
      b.ts = null;
    }
    return b.timestamp ?? undefined;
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
    this._bytes = null;
  }
  payload() {
    return (this._bytes ??= this._payload.length === 0 ? EMPTY_BYTES : new Bytes(this._payload));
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
    this._parameters = msg.parameters ?? '';
    this._payload = msg.payload;
    this._encId = msg.encId;
    this._encSchema = msg.encSchema;
    this._timeoutMs = msg.timeoutMs;
    this._bytes = null;
    this._done = done;
    this._finalized = false;
  }
  keyExpr() {
    return this._key;
  }
  selector() {
    return this._parameters ? `${this._key}?${this._parameters}` : this._key;
  }
  parameters() {
    return this._parameters;
  }
  payload() {
    if (!this._payload) return undefined;
    return (this._bytes ??= this._payload.length === 0 ? EMPTY_BYTES : new Bytes(this._payload));
  }
  encoding() {
    return this._payload ? encodingOf(this._encId, this._encSchema) : undefined;
  }
  /** How long the asker waits for the answer, in ms from when it asked, or null when it does not say. Not in zenoh-ts. */
  timeout() {
    return this._timeoutMs ?? null;
  }
  reply(key, payload, opts = EMPTY_OPTS) {
    if (this._finalized) return Promise.reject(new Error('query already finalized'));
    const { encId, encSchema, ntp64, tsId } = wireOptions(opts);
    this._done.reply(typeof key === 'string' ? key : String(key), false, toBytes(payload), encId, encSchema, ntp64, tsId);
    return RESOLVED;
  }
  replyErr(payload, opts = EMPTY_OPTS) {
    if (this._finalized) return Promise.reject(new Error('query already finalized'));
    const { encId, encSchema } = wireOptions(opts);
    this._done.reply(this._key, true, toBytes(payload), encId, encSchema, undefined, undefined);
    return RESOLVED;
  }
  finalize() {
    if (!this._finalized) {
      this._finalized = true;
      this._done.finalize();
    }
    return RESOLVED;
  }
}

// ── Argument helpers ──────────────────────────────────────────────────────────────────────────────────────────────

function toBytes(v) {
  if (v == null) return EMPTY_BUF;
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string') return v.length === 0 ? EMPTY_BUF : utf8(v);
  if (typeof v.toBytes === 'function') return v.toBytes();
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return utf8(String(v));
}

function toWirePayload(v) {
  if (v == null) return EMPTY_BUF;
  if (typeof v === 'string' || v instanceof Uint8Array) return v;
  if (typeof v.toBytes === 'function') return v.toBytes();
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return String(v);
}

/** A timeout option: milliseconds, or the fallback when absent. */
const toMs = (d, fallback) => (typeof d === 'number' ? d : fallback);

function randomZid() {
  const id = new Uint8Array(16);
  crypto.getRandomValues(id);
  id[15] |= 1; // all 16 bytes significant
  return id;
}

// ── Session ───────────────────────────────────────────────────────────────────────────────────────────────────────

export class NativeSession {
  /**
   * Opens a session with a router over a link: `openLink(session)` → Promise<link> connects it (see the top).
   *   label     the router's address, for messages
   *   streamed  a byte stream (TCP: batches carry a u16le length) rather than one batch per message (WebSocket)
   *   batchMax  the largest batch the link takes (default: zenoh-link-tcp's)
   *   leaseMs   how long the router waits for this client before it drops the session
   *   namespace the session namespace (Zenoh's "namespace" setting): every key expression goes out
   *             prefixed with it and comes in stripped, so the code above this layer never sees it
   */
  static async connect(openLink, { label = 'router', streamed = true, batchMax = STREAM_BATCH, leaseMs = LEASE_MS, namespace = null } = EMPTY_OPTS) {
    const s = new NativeSession(label, streamed, batchMax, leaseMs, namespace);
    await s._open(openLink);
    return s;
  }

  constructor(label, streamed, batchMax, leaseMs, namespace = null) {
    this._label = label;
    this._ns = namespace ? String(namespace) : null;
    this._streamed = streamed;
    this._link = null;
    this._leaseMs = leaseMs;
    this._zid = randomZid();
    this._closed = false;
    this._closing = false;
    this._closeFns = new Set();
    // tx
    this._w = new Writer(1 << 16, DEFAULT_TX_BUF_SIZE);
    this._txPool = [];
    this._batchMax = batchMax;
    this._overhead = FRAME_OVERHEAD + (this._streamed ? 2 : 0);
    this._batchStart = -1;
    this._frameData = 0;
    this._datagrams = [];
    this._sn = 0;
    this._snMask = SN_MASK;
    this._flushScheduled = false;
    this._flushBound = () => this._flush();
    this._lastTx = 0;
    // rx
    this._lastRx = Date.now();
    this._rxChunks = [];
    this._rxBytes = 0;
    this._frag = [null, null];
    this._handshake = null;
    this._rxMsg = {
      type: 0,
      rid: 0,
      interestId: null,
      id: 0,
      mode: 0,
      options: 0,
      hasWe: false,
      target: 0,
      timeoutMs: null,
      consolidation: 0,
      parameters: '',
      payload: null,
      encId: 0,
      encSchema: undefined,
      err: false,
      we: { scope: 0, suffix: '', sender: false },
      body: null,
      decl: null,
    };
    // entities & keyexpr mappings
    this._eid = 1;
    this._rid = 0;
    this._iid = 1;
    this._subs = new KeyMatcher();
    this._queryables = new KeyMatcher();
    this._tokens = new Map();
    this._liveSubs = new KeyMatcher();
    this._remoteTokens = new Map();
    this._gets = new Map();
    this._echoes = [];
    this._waiters = [];
    this._syncs = new Map();
    this._syncTimer = null;
    this._onSyncTimerBound = () => this._onSyncTimer();
    this._getsDue = Infinity; // when their timer fires
    this._getsTimer = null;
    this._onGetsDueBound = () => this._onGetsDue();
    this._liveGets = new Map();
    this._keyexprs = new Map(); // router's declared ExprIds → key
    this._localKeyexprs = new Map(); // our declared ExprIds → key
    this._outKeys = new Map(); // key → our declared ExprId
    this._seenKeys = new Set(); // 1st-hit filter before declaring D_KEYEXPR on TCP
    this._nextOutKid = 1;
    this._liveliness = null;
  }

  // ── link and handshake ──

  async _open(openLink) {
    this._link = await openLink(this);
    try {
      await this._establish();
    } catch (err) {
      this._teardown();
      throw err;
    }
    const minLease = Math.min(this._leaseMs, this._routerLeaseMs ?? this._leaseMs);
    const tick = Math.max(50, Math.floor(minLease / 4));
    this._tickMs = tick;
    this._lastTick = Date.now();
    this._keepAlive = setInterval(() => this._onTick(), tick);
    this._keepAlive.unref?.();
  }

  /** InitSyn → InitAck → OpenSyn → OpenAck, within HANDSHAKE_MS (the link is reliable: nothing is resent). */
  async _establish() {
    const deadline = Date.now() + HANDSHAKE_MS;
    const exchange = async (write, expect) => {
      const reply = new Promise((resolve, reject) => (this._handshake = { expect, resolve, reject }));
      this._sendControl(write);
      let timer;
      const res = await Promise.race([reply, new Promise((r) => (timer = setTimeout(() => r(null), Math.max(0, deadline - Date.now()))))]);
      clearTimeout(timer);
      if (!res) throw new Error(`no answer from the Zenoh router at ${this._label}`);
      return res;
    };
    const ack = await exchange((w) => writeInitSyn(w, { zid: this._zid, batchSize: this._batchMax }), T.INIT);
    this._routerZid = new ZenohId(padId(ack.zid));
    this._batchMax = Math.min(this._batchMax, ack.batchSize);
    this._snMask = SN_MASKS[ack.resolution & 0b11];
    this._sn = Math.floor(Math.random() * this._snMask);
    const open = await exchange((w) => writeOpenSyn(w, { leaseMs: this._leaseMs, initialSn: this._sn, cookie: ack.cookie }), T.OPEN);
    this._routerLeaseMs = open.leaseMs;
    this._handshake = null;
    this._lastRx = Date.now();
  }

  /** One transport message alone in a batch (handshake, close), sent at once. */
  _sendControl(write) {
    const w = new Writer(256);
    if (this._streamed) w.u16le(0);
    write(w);
    if (this._streamed) setU16le(w.buf, 0, w.pos - 2);
    this._lastTx = Date.now();
    this._writeRaw(w.buf.subarray(0, w.pos));
  }

  _writeRaw(buf) {
    if (this._closed && this._handshake === null && !this._closing) return;
    this._link.write(buf);
  }

  _recycleTx(buf) {
    if (buf.length <= MAX_POOLED_BUF_SIZE && this._txPool.length < MAX_TX_POOL) {
      this._txPool.push(buf);
    }
  }

  /** Whether the link is behind: what waits in its write queue plus what this session has not flushed yet. */
  _congested() {
    return this._link.queued() + this._w.pos > CONGESTED_BYTES;
  }

  _onTick() {
    const now = Date.now();
    const late = now - this._lastTick > this._tickMs * 3;
    this._lastTick = now;
    // A late tick means this process was not running (the machine slept, the event loop was blocked, the clock jumped):
    // what the router sent meanwhile may still wait unread in the socket, so give it a fresh lease and ping it now.
    if (late) {
      this._lastRx = now;
      this._lastTx = 0;
    }
    if (now - this._lastRx > (this._routerLeaseMs ?? this._leaseMs)) return this._lost('the router stopped answering');
    if (now - this._lastTx >= this._leaseMs / 4) {
      if (this._w.pos > 0) this._flush();
      else {
        this._lastTx = now;
        this._writeRaw(this._streamed ? KEEP_ALIVE_STREAM : KEEP_ALIVE_DATAGRAM);
      }
    }
  }

  // ── tx: outgoing keyexpr aliasing & batching ──

  /** A key expression as it goes on the wire: prefixed with the session namespace. */
  _wireKey(key) {
    return this._ns ? `${this._ns}/${key}` : key;
  }

  /** A wire key expression as this session sees it: the session namespace stripped (unchanged if absent). */
  _localKey(key) {
    if (!this._ns) return key;
    if (key === this._ns) return '';
    const head = `${this._ns}/`;
    return key.startsWith(head) ? key.slice(head.length) : key;
  }

  /** Promotes repeated keys (>= 4 chars) to compact D_KEYEXPR numeric aliases. */
  _resolveOutKey(key, scheduleFlush = true) {
    if (key.length < 4) return 0;
    const existing = this._outKeys.get(key);
    if (existing !== undefined) return existing;
    if (this._nextOutKid > MAX_OUT_KEYS) return 0;
    if (this._seenKeys.has(key)) {
      this._seenKeys.delete(key);
      const kid = this._nextOutKid++;
      this._outKeys.set(key, kid);
      this._localKeyexprs.set(kid, key);
      const mark = this._preWrite();
      writeKeyExpr(this._w, kid, key);
      this._postWrite(mark, scheduleFlush);
      return kid;
    }
    if (this._seenKeys.size < MAX_SEEN_KEYS) this._seenKeys.add(key);
    return 0;
  }

  _preWrite() {
    if (this._batchStart < 0) this._beginBatch();
    return this._w.pos;
  }

  _postWrite(mark, scheduleFlush = true) {
    const w = this._w;
    const msgEnd = w.pos;
    if (msgEnd - this._batchStart > this._batchMax) {
      const msgLen = msgEnd - mark;
      if (msgLen + this._overhead <= this._batchMax) {
        // Fits in a fresh batch: shift right in-place by the exact new frame header size (zero allocations).
        const hdrLen = (this._streamed ? 2 : 0) + 1 + zLen(this._sn);
        w.ensure(hdrLen);
        w.pos = mark;
        this._endBatch();
        w.buf.copyWithin(mark + hdrLen, mark, msgEnd);
        this._beginBatch();
        w.pos = mark + hdrLen + msgLen;
      } else {
        // Larger than a batch: copy once and split into consecutive T.FRAGMENT batches.
        const msg = alloc(msgLen);
        copy(w.buf, msg, 0, mark, msgEnd);
        w.pos = mark;
        if (mark !== this._frameData) this._endBatch();
        else this._cancelBatch();
        this._fragment(msg);
      }
    }
    if (scheduleFlush) {
      if (w.pos >= FLUSH_BYTES) this._flush();
      else if (!this._flushScheduled) {
        this._flushScheduled = true;
        defer(this._flushBound);
      }
    }
  }

  _send(encode) {
    if (this._closed) return false;
    const mark = this._preWrite();
    encode(this._w);
    this._postWrite(mark, true);
    return true;
  }

  _beginBatch() {
    const w = this._w;
    this._batchStart = w.pos;
    if (this._streamed) w.u16le(0);
    writeFrameHeader(w, this._sn, true);
    this._sn = (this._sn + 1) & this._snMask;
    this._frameData = w.pos;
  }

  _cancelBatch() {
    if (this._batchStart < 0) return;
    this._w.pos = this._batchStart;
    this._batchStart = -1;
    this._sn = (this._sn - 1) & this._snMask;
  }

  _endBatch() {
    if (this._batchStart < 0) return;
    const w = this._w;
    if (w.pos === this._frameData) return this._cancelBatch();
    if (this._streamed) setU16le(w.buf, this._batchStart, w.pos - this._batchStart - 2);
    else this._datagrams.push(this._batchStart, w.pos);
    this._batchStart = -1;
  }

  /** A message larger than a batch: Fragment messages with consecutive SNs, each alone in its batch. */
  _fragment(msg) {
    const w = this._w;
    const room = this._batchMax - this._overhead;
    const chunks = Math.ceil(msg.length / room) || 1;
    w.ensure(msg.length + chunks * this._overhead);
    for (let off = 0; off < msg.length; off += room) {
      const end = Math.min(msg.length, off + room);
      const start = w.pos;
      if (this._streamed) w.u16le(0);
      writeFragmentHeader(w, this._sn, end < msg.length, true);
      this._sn = (this._sn + 1) & this._snMask;
      w.raw(msg.subarray(off, end));
      if (this._streamed) setU16le(w.buf, start, w.pos - start - 2);
      else this._datagrams.push(start, w.pos);
    }
  }

  /** Sends what waits now, instead of at the end of this turn: for a caller that knows its batch is complete. */
  flush() {
    if (this._w.pos > 0) this._flush();
  }

  _flush() {
    this._flushScheduled = false;
    if (!this._closed && (this._echoes.length > 0 || this._waiters.length > 0)) this._sync();
    this._endBatch();
    const w = this._w;
    const total = w.pos;
    if (total === 0 || this._closed) {
      w.pos = 0;
      this._datagrams.length = 0;
      return;
    }
    this._lastTx = Date.now();
    const buf = w.buf;

    const link = this._link;
    if (this._streamed) {
      w.pos = 0;
      if (total <= ZERO_COPY_THRESHOLD) {
        const out = alloc(total);
        copy(buf, out, 0, 0, total);
        link.write(out);
      } else {
        w.buf = this._txPool.pop() ?? alloc(DEFAULT_TX_BUF_SIZE);
        link.write(buf.subarray(0, total), () => this._recycleTx(buf));
      }
      return;
    }

    const d = this._datagrams;
    const count = d.length;
    w.pos = 0;
    if (total <= ZERO_COPY_THRESHOLD) {
      for (let i = 0; i < count; i += 2) {
        const start = d[i];
        const len = d[i + 1] - start;
        const out = alloc(len);
        copy(buf, out, 0, start, start + len);
        link.write(out);
      }
      d.length = 0;
    } else {
      w.buf = this._txPool.pop() ?? alloc(DEFAULT_TX_BUF_SIZE);
      let pending = count >>> 1;
      const onSent = () => {
        if (--pending === 0) this._recycleTx(buf);
      };
      for (let i = 0; i < count; i += 2) link.write(buf.subarray(d[i], d[i + 1]), onSent);
      d.length = 0;
    }
  }

  /**
   * Appends a get on SYNC_KEY directly to the active batch before _endBatch; its final reply releases queued own
   * samples and declaration waiters once the router has processed everything sent ahead of it.
   */
  _sync() {
    const samples = this._echoes.length > 0 ? this._echoes : EMPTY_ARR;
    const waiters = this._waiters.length > 0 ? this._waiters : EMPTY_ARR;
    if (samples.length > 0) this._echoes = [];
    if (waiters.length > 0) this._waiters = [];
    const rid = this._rid;
    this._rid = (this._rid + 1) >>> 0;
    this._syncs.set(rid, { samples, waiters, deadline: Date.now() + SYNC_FALLBACK_MS });
    this._ensureSyncTimer();
    const wireKey = this._wireKey(SYNC_KEY);
    const kid = this._resolveOutKey(wireKey, false);
    const mark = this._preWrite();
    writeRequestFast(this._w, rid, kid, wireKey, 0, SYNC_FALLBACK_MS, 0, '', null, 0, undefined);
    this._postWrite(mark, false);
  }

  _ensureSyncTimer() {
    if (this._syncTimer !== null) return;
    this._syncTimer = setTimeout(this._onSyncTimerBound, SYNC_FALLBACK_MS);
    this._syncTimer.unref?.();
  }

  _onSyncTimer() {
    this._syncTimer = null;
    if (this._closed || this._syncs.size === 0) return;
    const now = Date.now();
    let nextDelay = SYNC_FALLBACK_MS;
    for (const [rid, s] of this._syncs) {
      const rem = s.deadline - now;
      if (rem <= 0) this._releaseSync(rid);
      else {
        nextDelay = Math.max(10, rem);
        break;
      }
    }
    if (this._syncs.size > 0 && this._syncTimer === null) {
      this._syncTimer = setTimeout(this._onSyncTimerBound, nextDelay);
      this._syncTimer.unref?.();
    }
  }

  _releaseSync(rid) {
    const s = this._syncs.get(rid);
    if (!s) return;
    this._syncs.delete(rid);
    // An earlier sync whose reply was lost goes first: samples keep their order.
    if (this._syncs.size > 0) {
      for (const [id, older] of this._syncs) {
        if (((rid - id) >>> 0) > 0x7fffffff) break;
        this._syncs.delete(id);
        for (let i = 0; i < older.samples.length; i++) this._dispatchSample(older.samples[i]);
        for (let i = 0; i < older.waiters.length; i++) older.waiters[i]();
      }
    }
    for (let i = 0; i < s.samples.length; i++) this._dispatchSample(s.samples[i]);
    for (let i = 0; i < s.waiters.length; i++) s.waiters[i]();
  }

  /** Resolves once the router has handled what was sent so far (declarations are acknowledged). */
  _routed() {
    if (this._closed) return RESOLVED;
    return new Promise((resolve) => {
      this._waiters.push(resolve);
      if (!this._flushScheduled) {
        this._flushScheduled = true;
        defer(this._flushBound);
      }
    });
  }

  // ── rx ──

  /** A datagram link: one batch per datagram. */
  _onDatagram(msg) {
    this._lastRx = Date.now();
    this._onBatch(msg, 0, msg.length);
  }

  /** A stream link (TCP): batches are prefixed with u16le length and reassembled in O(1) per segment without quadratic copies. */
  _onStream(chunk) {
    const end = chunk.length;
    if (end === 0) return;
    this._lastRx = Date.now();
    let pos = 0;

    if (this._rxBytes > 0) {
      if (this._rxBytes === 1) {
        const len = this._rxChunks[0][0] | (chunk[0] << 8);
        const need = 2 + len;
        if (1 + end < need) {
          this._rxChunks.push(chunk);
          this._rxBytes += end;
          return;
        }
        const take = need - 1;
        const batch = len > 0 ? alloc(len) : EMPTY_BUF;
        if (len > 0) copy(chunk, batch, 0, 1, take);
        this._rxChunks.length = 0;
        this._rxBytes = 0;
        this._onBatch(batch, 0, len);
        if (this._closed) return;
        pos = take;
      } else {
        const c0 = this._rxChunks[0];
        const len = c0.length >= 2 ? c0[0] | (c0[1] << 8) : c0[0] | (this._rxChunks[1][0] << 8);
        const need = 2 + len;
        if (this._rxBytes + end < need) {
          this._rxChunks.push(chunk);
          this._rxBytes += end;
          return;
        }
        const take = need - this._rxBytes;
        const full = alloc(need);
        let off = 0;
        for (let i = 0; i < this._rxChunks.length; i++) {
          const c = this._rxChunks[i];
          copy(c, full, off, 0, c.length);
          off += c.length;
        }
        if (take > 0) copy(chunk, full, off, 0, take);
        this._rxChunks.length = 0;
        this._rxBytes = 0;
        this._onBatch(full, 2, need);
        if (this._closed) return;
        pos = take;
      }
    }

    while (end - pos >= 2) {
      const len = chunk[pos] | (chunk[pos + 1] << 8);
      if (end - pos - 2 < len) break;
      this._onBatch(chunk, pos + 2, pos + 2 + len);
      if (this._closed) return;
      pos += 2 + len;
    }
    if (pos < end) {
      this._rxChunks.push(pos === 0 ? chunk : chunk.subarray(pos));
      this._rxBytes = end - pos;
    }
  }

  _onBatch(buf, start, end) {
    const r = new Reader(buf, start, end);
    const rxMsg = this._rxMsg;
    try {
      while (r.pos < r.end) {
        const h = r.u8();
        const id = h & 0x1f;
        if (id === T.FRAME) {
          r.z();
          if (h & 0x80) skipExtsSafe(r);
          while (r.pos < r.end && (r.buf[r.pos] & 0x1f) >= 0x19) this._onNetwork(readNetwork(r, rxMsg));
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
        } else return;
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
        else if (enc === 0x40) r.skip(r.z());
      }
    }
    const ch = h & 0x20 ? 1 : 0;
    const part = r.rest(); // view into immutable chunk/datagram buffer (copied once on final concat)
    let f = this._frag[ch];
    if (first || !f || f.next !== sn) f = this._frag[ch] = { next: sn, parts: [], size: 0 };
    f.parts.push(part);
    f.size += part.length;
    f.next = (sn + 1) & this._snMask;
    if (h & 0x40) return;
    this._frag[ch] = null;
    const whole = f.parts.length === 1 ? f.parts[0] : concat(f.parts, f.size);
    const fr = new Reader(whole);
    const rxMsg = this._rxMsg;
    while (fr.pos < fr.end) this._onNetwork(readNetwork(fr, rxMsg));
  }

  _key(we) {
    if (!we.scope) return we.suffix;
    const table = we.sender ? this._keyexprs : this._localKeyexprs;
    const base = table.get(we.scope);
    if (base === undefined) throw new DecodeError(`unknown key expression id ${we.scope}`);
    return we.suffix ? base + we.suffix : base;
  }

  _onNetwork(m) {
    switch (m.type) {
      case N.PUSH: {
        const key = this._localKey(this._key(m.we));
        const subs = this._subs.matching(key);
        if (subs.length === 0) return;
        const sample = new Sample(key, m.body);
        for (let i = 0; i < subs.length; i++) {
          try {
            subs[i].handler(sample);
          } catch (err) {
            console.error(`[zenoh] subscriber "${subs[i].key}" threw`, err);
          }
        }
        return;
      }
      case N.REQUEST: {
        const key = this._localKey(this._key(m.we));
        const queryMsg = {
          parameters: m.parameters,
          payload: m.payload,
          encId: m.encId,
          encSchema: m.encSchema,
          timeoutMs: m.timeoutMs,
        };
        return this._dispatchQuery(m.rid, key, queryMsg, false);
      }
      case N.RESPONSE: {
        const g = this._gets.get(m.rid);
        if (!g) return;
        const b = m.body;
        g.onReply?.(new Reply(m.err ? new ReplyError(b.payload, b.encId, b.encSchema) : new Sample(this._localKey(this._key(m.we)), b)));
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
      case N.INTEREST: {
        if (m.mode === INTEREST.CURRENT || m.mode === INTEREST.CURRENT_FUTURE) {
          const iid = m.id;
          const mark = this._preWrite();
          writeDeclareFinal(this._w, iid);
          this._postWrite(mark, true);
        }
        return;
      }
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
        const key = this._localKey(this._key(d.we));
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
        // The key the undeclaration names, when it names one: token ids are the declaring sessions' own, so two
        // sessions that declared alike (two instances of one backend) send the same id for different tokens.
        const named = d.we?.suffix || d.we?.scope ? this._localKey(this._key(d.we)) : undefined;
        const key = named ?? this._remoteTokens.get(d.id);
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
    const subs = this._subs.matching(sample._key);
    for (let i = 0; i < subs.length; i++) {
      try {
        subs[i].handler(sample);
      } catch (err) {
        console.error(`[zenoh] subscriber "${subs[i].key}" threw`, err);
      }
    }
  }

  _dispatchToken(key, kind) {
    const subs = this._liveSubs.matching(key);
    if (subs.length === 0) return;
    const sample = tokenSample(key, kind);
    for (let i = 0; i < subs.length; i++) subs[i].handler(sample);
  }

  /**
   * A query from the router (`local` false) or from this session's own get: every matching queryable answers;
   * the request is final once all of them finalized.
   */
  _dispatchQuery(rid, key, msg, local) {
    const matched = this._queryables.matching(key);
    const reply = local
      ? (rkey, err, payload, encId, encSchema, ntp64, tsId) => {
          const g = this._gets.get(rid);
          if (!g) return;
          g.onReply?.(
            new Reply(
              err ? new ReplyError(payload, encId, encSchema) : new Sample(rkey, localBody(false, payload, encId, encSchema, ntp64, tsId)),
            ),
          );
        }
      : (rkey, err, payload, encId, encSchema, ntp64, tsId) => {
          if (this._closed) return;
          const wkey = this._wireKey(rkey);
          const kid = this._resolveOutKey(wkey, true);
          const mark = this._preWrite();
          writeResponseFast(this._w, rid, kid, wkey, err, payload, encId, encSchema, ntp64, tsId);
          this._postWrite(mark, true);
        };
    const final = local
      ? () => {
          const g = this._gets.get(rid);
          if (!g) return;
          g.local = false;
          if (!g.remote) this._finishGet(rid, false);
        }
      : () => {
          if (this._closed) return;
          const mark = this._preWrite();
          writeResponseFinal(this._w, rid);
          this._postWrite(mark, true);
        };

    if (matched.length === 0) return final();
    const targets = matched.length === 1 ? [matched[0]] : matched.slice();
    let left = targets.length;
    let guard = null;
    const done = {
      reply: (rkey, err, payload, encId, encSchema, ntp64, tsId) => {
        if (left > 0) reply(rkey, err, payload, encId, encSchema, ntp64, tsId);
      },
      finalize: () => {
        if (left <= 0) return;
        if (--left === 0) {
          if (guard !== null) clearTimeout(guard);
          final();
        }
      },
    };
    for (let i = 0; i < targets.length; i++) {
      const q = targets[i];
      try {
        q.handler(new Query(this, rid, key, msg, done));
      } catch (err) {
        console.error(`[zenoh] queryable "${q.key}" threw`, err);
        done.finalize();
      }
    }
    // Skip guard timer allocation completely when queryable handlers finalize synchronously.
    if (left > 0) {
      guard = setTimeout(() => {
        if (left <= 0) return;
        left = 0;
        final();
      }, (msg.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS) + 1000);
      guard.unref?.();
    }
  }

  // ── API: pub/sub ──

  put(key, payload, opts = EMPTY_OPTS) {
    if (this._closed) return Promise.reject(new Error('session closed'));
    const block = opts.congestionControl === 1; // CongestionControl.BLOCK
    if (!block && this._congested()) return RESOLVED;

    const k = typeof key === 'string' ? key : String(key);
    const { encId, encSchema, ntp64, tsId } = wireOptions(opts);
    const qos = qosValue(opts.priority ?? 5, block, !!opts.express);

    // Locality.REMOTE: every subscriber but this session's own.
    const echo = opts.allowedDestination !== 1 && this._subs.size > 0 && this._subs.anyMatching(k);
    const wirePayload = echo ? toBytes(payload) : toWirePayload(payload);
    if (echo) this._echoes.push(new Sample(k, localBody(false, wirePayload, encId, encSchema, ntp64, tsId)));

    const wkey = this._wireKey(k);
    const kid = this._resolveOutKey(wkey, true);
    const mark = this._preWrite();
    writePushFast(this._w, kid, wkey, false, wirePayload, encId, encSchema, ntp64, tsId, qos);
    this._postWrite(mark, true);
    return RESOLVED;
  }

  delete(key, opts = EMPTY_OPTS) {
    if (this._closed) return Promise.reject(new Error('session closed'));
    const block = opts.congestionControl === 1;
    if (!block && this._congested()) return RESOLVED;

    const k = typeof key === 'string' ? key : String(key);
    let ntp64;
    let tsId;
    if (opts.timestamp) {
      ntp64 = opts.timestamp.getNtp64();
      tsId = opts.timestamp.getId().toLeBytes();
    }
    const qos = qosValue(opts.priority ?? 5, block, !!opts.express);

    if (this._subs.size > 0 && this._subs.anyMatching(k)) {
      this._echoes.push(new Sample(k, localBody(true, EMPTY_BUF, 0, undefined, ntp64, tsId)));
    }
    const wkey = this._wireKey(k);
    const kid = this._resolveOutKey(wkey, true);
    const mark = this._preWrite();
    writePushFast(this._w, kid, wkey, true, EMPTY_BUF, 0, undefined, ntp64, tsId, qos);
    this._postWrite(mark, true);
    return RESOLVED;
  }

  async declareSubscriber(key, opts = EMPTY_OPTS) {
    if (this._closed) throw new Error('session closed');
    const k = typeof key === 'string' ? key : String(key);
    const handler = typeof opts === 'function' ? opts : opts.handler;
    const id = this._eid++;
    this._subs.set(id, { key: k, handler });
    this._send((w) => writeDeclare(w, D.SUBSCRIBER, id, this._wireKey(k)));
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

  async declareQueryable(key, opts = EMPTY_OPTS) {
    if (this._closed) throw new Error('session closed');
    const k = typeof key === 'string' ? key : String(key);
    const handler = typeof opts === 'function' ? opts : opts.handler;
    const complete = !!opts.complete;
    const id = this._eid++;
    this._queryables.set(id, { key: k, handler });
    this._send((w) => writeDeclare(w, D.QUERYABLE, id, this._wireKey(k), { complete }));
    await this._routed();
    return {
      undeclare: async () => {
        if (!this._queryables.delete(id) || this._closed) return;
        this._send((w) => writeUndeclare(w, D.U_QUERYABLE, id));
        await this._routed();
      },
    };
  }

  get(key, opts = EMPTY_OPTS) {
    if (this._closed) return Promise.reject(new Error('session closed'));
    const k = typeof key === 'string' ? key : String(key);
    const [onReply, onDone] = Array.isArray(opts.handler) ? opts.handler : [opts.handler, null];
    const timeoutMs = toMs(opts.timeout, DEFAULT_QUERY_TIMEOUT_MS);
    const rid = this._rid;
    this._rid = (this._rid + 1) >>> 0;
    const local = this._queryables.anyMatching(k);
    const deadline = performance.now() + timeoutMs;
    this._gets.set(rid, { onReply, onDone, local, remote: true, deadline });
    if (deadline < this._getsDue) this._armGets(deadline);

    const payload = opts.payload != null ? toBytes(opts.payload) : null;
    let encId = 0;
    let encSchema;
    if (payload && opts.encoding != null) {
      const e = resolveEncoding(opts.encoding);
      encId = e.id;
      encSchema = e.schema;
    }
    const parameters = opts.parameters ?? '';
    // Replies travel with their query's congestion control. With DROP the router leaves replies out of a big answer when
    // the link is behind, and may then go on dropping every later one; with BLOCK a link that stays behind is closed.
    const block = (opts.congestionControl ?? CongestionControl.DEFAULT_REQUEST) === CongestionControl.BLOCK;
    const qos = qosValue(opts.priority ?? 5, block, !!opts.express);
    const wkey = this._wireKey(k);
    const kid = this._resolveOutKey(wkey, true);
    const mark = this._preWrite();
    writeRequestFast(this._w, rid, kid, wkey, opts.target ?? 0, timeoutMs, opts.consolidation ?? 0, parameters, payload, encId, encSchema, qos);
    this._postWrite(mark, true);

    if (local) {
      const msg = { parameters, payload, encId, encSchema, timeoutMs };
      queueMicrotask(() => this._dispatchQuery(rid, k, msg, true));
    }
    return RESOLVED;
  }

  /** One timer for every get, at the earliest deadline: a timer for each would cost more than its request. */
  _armGets(deadline) {
    clearTimeout(this._getsTimer);
    this._getsDue = deadline;
    this._getsTimer = setTimeout(this._onGetsDueBound, Math.max(0, Math.ceil(deadline - performance.now())));
  }

  _onGetsDue() {
    this._getsDue = Infinity;
    const now = performance.now();
    let next = Infinity;
    for (const [rid, g] of this._gets) {
      if (g.deadline <= now) this._finishGet(rid, true);
      else if (g.deadline < next) next = g.deadline;
    }
    if (next < this._getsDue) this._armGets(next);
  }

  _finishGet(rid, timedOut) {
    const g = this._gets.get(rid);
    if (!g) return;
    this._gets.delete(rid);
    if (timedOut) g.onReply?.(new Reply(new ReplyError(TIMEOUT_BYTES, 1)));
    g.onDone?.();
  }

  // ── API: liveliness ──

  liveliness() {
    return (this._liveliness ??= {
      declareToken: async (key) => {
        if (this._closed) throw new Error('session closed');
        const k = typeof key === 'string' ? key : String(key);
        const id = this._eid++;
        this._tokens.set(id, k);
        this._send((w) => writeDeclare(w, D.TOKEN, id, this._wireKey(k)));
        queueMicrotask(() => this._dispatchToken(k, 0));
        await this._routed();
        return {
          undeclare: async () => {
            if (!this._tokens.delete(id)) return;
            if (!this._closed) this._send((w) => writeUndeclare(w, D.U_TOKEN, id));
            queueMicrotask(() => this._dispatchToken(k, 1));
            await this._routed();
          },
        };
      },
      declareSubscriber: async (key, opts = EMPTY_OPTS) => {
        if (this._closed) throw new Error('session closed');
        const k = typeof key === 'string' ? key : String(key);
        const handler = typeof opts === 'function' ? opts : opts.handler;
        const id = this._iid++;
        this._liveSubs.set(id, { key: k, handler });
        const mode = opts.history ? INTEREST.CURRENT_FUTURE : INTEREST.FUTURE;
        this._send((w) => writeInterest(w, id, mode, INTEREST.T, this._wireKey(k)));
        if (opts.history) {
          for (const tk of this._tokens.values()) {
            if (intersects(k, tk)) queueMicrotask(() => handler(tokenSample(tk, 0)));
          }
        }
        await this._routed();
        return {
          undeclare: async () => {
            if (!this._liveSubs.delete(id) || this._closed) return;
            this._send((w) => writeInterest(w, id, INTEREST.FINAL));
          },
        };
      },
      get: async (key, opts = EMPTY_OPTS) => {
        if (this._closed) throw new Error('session closed');
        const k = typeof key === 'string' ? key : String(key);
        const [onReply, onDone] = Array.isArray(opts.handler) ? opts.handler : [opts.handler, null];
        const id = this._iid++;
        const g = { onReply, onDone, timer: null };
        g.timer = setTimeout(() => this._finishLiveGet(id), toMs(opts.timeout, DEFAULT_QUERY_TIMEOUT_MS));
        this._liveGets.set(id, g);
        for (const tk of this._tokens.values()) {
          if (intersects(k, tk)) onReply?.(new Reply(tokenSample(tk, 0)));
        }
        this._send((w) => writeInterest(w, id, INTEREST.CURRENT, INTEREST.T, this._wireKey(k)));
      },
    });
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
    this._handshake?.reject(new Error(`no Zenoh session with ${this._label}: ${reason}`));
    this._teardown();
    clearTimeout(this._getsTimer);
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
    if (this._syncTimer !== null) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
    for (const s of this._syncs.values()) {
      for (let i = 0; i < s.waiters.length; i++) s.waiters[i]();
    }
    this._syncs.clear();
    for (let i = 0; i < this._waiters.length; i++) this._waiters[i]();
    this._waiters = [];
    this._echoes = [];
    this._rxChunks.length = 0;
    this._rxBytes = 0;
    this._txPool.length = 0;
    const link = this._link;
    if (!link) return;
    try {
      link.close();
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
    else if (enc === 0x40) r.skip(r.z());
  }
}

/** Monomorphic 6-field body matching readDataBody's exact V8 hidden class. */
function localBody(del, payload, encId, encSchema, ntp64, tsId) {
  return {
    kind: del ? 1 : 0,
    payload: payload ?? EMPTY_BUF,
    encId: encId ?? 0,
    encSchema,
    ts: null,
    timestamp: ntp64 != null ? new Timestamp(new ZenohId(padId(tsId)), ntp64) : null,
  };
}

function padId(le) {
  if (le.length === 16) return le;
  const id = new Uint8Array(16);
  id.set(le.subarray(0, 16));
  return id;
}

function tokenSample(key, kind) {
  return new Sample(key, { kind, payload: EMPTY_BUF, encId: 0, encSchema: undefined, ts: null, timestamp: null });
}