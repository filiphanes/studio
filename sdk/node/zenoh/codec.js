/**
 * The Zenoh 1.x wire codec (protocol version 0x09), as much of it as a client of a router needs: the transport
 * messages of a unicast session (Init, Open, Close, KeepAlive, Frame, Fragment), the network messages (Push,
 * Request, Response, ResponseFinal, Declare, Interest, OAM) and their bodies (Put, Del, Query, Reply, Err).
 * Ported from zenoh-codec / zenoh-protocol 1.10.2; the layouts below cite their diagrams.
 *
 * Integers are VLE (7 bits per byte, little end first, the 9th byte whole). Byte strings and strings carry their
 * length as a VLE. Extensions are TLV: a header byte |Z|ENC|M|ID| then nothing, a VLE or a length + bytes.
 *
 * Readers hand out views into the received buffer (no copy). Writers write into one growing buffer.
 */

export const VERSION = 0x09;

/** Transport message ids. */
export const T = { OAM: 0x00, INIT: 0x01, OPEN: 0x02, CLOSE: 0x03, KEEP_ALIVE: 0x04, FRAME: 0x05, FRAGMENT: 0x06, JOIN: 0x07 };
/** Network message ids. */
export const N = { OAM: 0x1f, DECLARE: 0x1e, PUSH: 0x1d, REQUEST: 0x1c, RESPONSE: 0x1b, RESPONSE_FINAL: 0x1a, INTEREST: 0x19 };
/** Zenoh message (body) ids. */
export const Z = { PUT: 0x01, DEL: 0x02, QUERY: 0x03, REPLY: 0x04, ERR: 0x05 };
/** Declaration ids. */
export const D = { KEYEXPR: 0x00, U_KEYEXPR: 0x01, SUBSCRIBER: 0x02, U_SUBSCRIBER: 0x03, QUERYABLE: 0x04, U_QUERYABLE: 0x05, TOKEN: 0x06, U_TOKEN: 0x07, FINAL: 0x1a };
/** Interest modes and options. */
export const INTEREST = { FINAL: 0, CURRENT: 1, FUTURE: 2, CURRENT_FUTURE: 3, K: 0x01, S: 0x02, Q: 0x04, T: 0x08, R: 0x10, N: 0x20, M: 0x40, A: 0x80 };

export const MID = 0x1f;
export const FLAG_Z = 0x80; // extensions follow (every message)
const F5 = 0x20; // flag bit 5 (A, R, N, T, I, C …: per message)
const F6 = 0x40; // flag bit 6 (S, M, E, P …: per message)

// Extension header: |Z|ENC(2)|M|ID(4)|
const EXT_ENC = 0x60;
const ENC_UNIT = 0x00;
const ENC_Z64 = 0x20;
const ENC_ZBUF = 0x40;
const EXT_MANDATORY = 0x10;

/** The 32-bit SN resolution (the default) masks frame sequence numbers to 28 bits. */
export const SN_MASK = 0x0fffffff;
const DEFAULT_RESOLUTION = 0x0a; // frame SN 32 bit | request id 32 bit << 2

export class DecodeError extends Error {}
const EOF = () => new DecodeError('truncated message');

// ── Writer ────────────────────────────────────────────────────────────────────────────────────────────────────────

export class Writer {
  constructor(size = 1 << 16) {
    this.buf = Buffer.allocUnsafe(size);
    this.pos = 0;
  }

  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    const b = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.pos + n));
    this.buf.copy(b, 0, 0, this.pos);
    this.buf = b;
  }

  u8(v) {
    this.ensure(1);
    this.buf[this.pos++] = v;
  }

  /** A VLE from a non-negative Number (up to 2^53). */
  z(v) {
    this.ensure(10);
    const b = this.buf;
    let p = this.pos;
    if (v < 0x80000000) {
      while (v > 0x7f) {
        b[p++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
    } else {
      while (v > 0x7f) {
        b[p++] = (v % 128) | 0x80;
        v = Math.floor(v / 128);
      }
    }
    b[p++] = v;
    this.pos = p;
  }

  /** A VLE from a BigInt (u64: the 9th byte carries 8 bits). */
  z64(v) {
    this.ensure(9);
    let i = 0;
    while (v > 0x7fn && i < 8) {
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
      i++;
    }
    this.buf[this.pos++] = Number(v & 0xffn);
  }

  raw(bytes) {
    const n = bytes.length;
    this.ensure(n);
    this.buf.set(bytes, this.pos);
    this.pos += n;
  }

  bytes(bytes) {
    this.z(bytes.length);
    if (bytes.length) this.raw(bytes);
  }

  str(s) {
    const n = Buffer.byteLength(s);
    this.z(n);
    this.ensure(n);
    this.pos += this.buf.write(s, this.pos, n, 'utf8');
  }

  u16le(v) {
    this.ensure(2);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = v >>> 8;
  }
}

// ── Reader ────────────────────────────────────────────────────────────────────────────────────────────────────────

export class Reader {
  constructor(buf, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  get remaining() {
    return this.end - this.pos;
  }

  u8() {
    if (this.pos >= this.end) throw EOF();
    return this.buf[this.pos++];
  }

  peek() {
    if (this.pos >= this.end) throw EOF();
    return this.buf[this.pos];
  }

  /** A VLE as a Number (exact below 2^53). */
  z() {
    let b = this.u8();
    if (b < 0x80) return b;
    let v = b & 0x7f;
    let mul = 128;
    for (let i = 1; i < 9; i++) {
      b = this.u8();
      if (i === 8) return v + b * mul;
      v += (b & 0x7f) * mul;
      if (b < 0x80) return v;
      mul *= 128;
    }
    return v;
  }

  /** A VLE as a BigInt (u64). */
  z64() {
    let v = 0n;
    let shift = 0n;
    for (let i = 0; i < 9; i++) {
      const b = this.u8();
      if (i === 8) return v | (BigInt(b) << shift);
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
      shift += 7n;
    }
    return v;
  }

  take(n) {
    if (n > this.end - this.pos) throw EOF();
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  bytes() {
    return this.take(this.z());
  }

  str() {
    const n = this.z();
    if (n > this.end - this.pos) throw EOF();
    const s = this.buf.toString('utf8', this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  rest() {
    return this.take(this.end - this.pos);
  }
}

// ── Extensions ────────────────────────────────────────────────────────────────────────────────────────────────────

export function extUnit(w, id, more, mandatory = false) {
  w.u8((id & 0x0f) | ENC_UNIT | (mandatory ? EXT_MANDATORY : 0) | (more ? FLAG_Z : 0));
}

export function extZ64(w, id, value, more, mandatory = false) {
  w.u8((id & 0x0f) | ENC_Z64 | (mandatory ? EXT_MANDATORY : 0) | (more ? FLAG_Z : 0));
  w.z(value);
}

export function extZbuf(w, id, bytes, more, mandatory = false) {
  w.u8((id & 0x0f) | ENC_ZBUF | (mandatory ? EXT_MANDATORY : 0) | (more ? FLAG_Z : 0));
  w.bytes(bytes);
}

/**
 * Reads the extensions that follow (call when the message's Z flag is set): `on(id, value)` per extension, value
 * a Number (Z64), a byte view (ZBuf) or null (Unit).
 */
export function readExts(r, on) {
  let more = true;
  while (more) {
    const h = r.u8();
    more = (h & FLAG_Z) !== 0;
    const enc = h & EXT_ENC;
    let value = null;
    if (enc === ENC_Z64) value = r.z();
    else if (enc === ENC_ZBUF) value = r.bytes();
    else if (enc !== ENC_UNIT) throw new DecodeError(`extension 0x${h.toString(16)}: reserved encoding`);
    on?.(h & 0x0f, value);
  }
}

export const skipExts = (r) => readExts(r, null);

// ── Core values ───────────────────────────────────────────────────────────────────────────────────────────────────

/** The number of significant bytes of a little-endian id (ZenohIdProto::size). */
export function idSize(le) {
  let n = le.length;
  while (n > 1 && le[n - 1] === 0) n--;
  return n;
}

/** Timestamp: VLE time (NTP64), then the id as a byte string. */
export function writeTimestamp(w, ntp64, idLe) {
  w.z64(ntp64);
  const n = idSize(idLe);
  w.z(n);
  w.raw(n === idLe.length ? idLe : idLe.subarray(0, n));
}

/** Encoding: VLE (id << 1 | S), then the schema as a byte string when S. */
export function writeEncoding(w, id, schema) {
  if (schema != null && schema !== '') {
    w.z((id << 1) | 1);
    const s = Buffer.from(schema, 'utf8');
    w.bytes(s);
  } else w.z(id << 1);
}

export function readEncoding(r) {
  const v = r.z();
  const id = Math.floor(v / 2);
  const schema = v & 1 ? r.bytes().toString('utf8') : undefined;
  return { id, schema };
}

/** Wire expression of an outgoing message: scope 0 and the full key as suffix (the N flag is set by the caller). */
function writeKey(w, key) {
  w.z(0);
  w.str(key);
}

/** QoS extension value: |0|r|F|E|D|prio| — priority 0–7, D: don't drop (Block), E: express. */
export function qosValue(priority = 5, block = false, express = false) {
  return (priority & 0x07) | (block ? 0x08 : 0) | (express ? 0x10 : 0);
}

// ── Transport messages ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * InitSyn |Z|S|A=0|INIT| version |zid_len-1|x|x|wai| zid [resolution batch_size_le16 if S] [exts].
 * A client (wai 0b10); S when the batch size is not 65535.
 */
export function writeInitSyn(w, { zid, batchSize = 0xffff }) {
  const s = batchSize !== 0xffff;
  w.u8(T.INIT | (s ? F6 : 0));
  w.u8(VERSION);
  const n = idSize(zid);
  w.u8(((n - 1) << 4) | 0b10);
  w.raw(zid.subarray(0, n));
  if (s) {
    w.u8(DEFAULT_RESOLUTION);
    w.u16le(batchSize);
  }
}

/** InitAck: as InitSyn with A=1, plus the cookie (a byte string) before the extensions. */
export function readInitAck(r, h) {
  if ((h & F5) === 0) throw new DecodeError('expected InitAck');
  const version = r.u8();
  const flags = r.u8();
  const whatami = flags & 0b11;
  const zid = r.take(1 + (flags >> 4));
  let resolution = DEFAULT_RESOLUTION;
  let batchSize = 0xffff;
  if (h & F6) {
    resolution = r.u8() & 0x3f;
    const b = r.take(2);
    batchSize = b[0] | (b[1] << 8);
  }
  const cookie = Buffer.from(r.bytes()); // copied: the batch buffer is reused
  let patch = 0;
  if (h & FLAG_Z) readExts(r, (id, v) => id === 0x7 && (patch = v));
  return { version, whatami, zid: Buffer.from(zid), resolution, batchSize, cookie, patch };
}

/** OpenSyn |Z|T|A=0|OPEN| lease (s if T, else ms) initial_sn cookie [exts]. */
export function writeOpenSyn(w, { leaseMs, initialSn, cookie }) {
  const secs = leaseMs % 1000 === 0;
  w.u8(T.OPEN | (secs ? F6 : 0));
  w.z(secs ? leaseMs / 1000 : leaseMs);
  w.z(initialSn);
  w.bytes(cookie);
}

export function readOpenAck(r, h) {
  if ((h & F5) === 0) throw new DecodeError('expected OpenAck');
  const lease = r.z();
  const initialSn = r.z();
  if (h & FLAG_Z) skipExts(r);
  return { leaseMs: h & F6 ? lease * 1000 : lease, initialSn };
}

/** Close |Z|X|S|CLOSE| reason — S: the whole session. */
export function writeClose(w, reason = 0) {
  w.u8(T.CLOSE | F5);
  w.u8(reason);
}

export const writeKeepAlive = (w) => w.u8(T.KEEP_ALIVE);

/** Frame |Z|X|R|FRAME| sn — network messages follow up to the end of the batch. */
export function writeFrameHeader(w, sn, reliable = true) {
  w.u8(T.FRAME | (reliable ? F5 : 0));
  w.z(sn);
}

/** Fragment |Z|M|R|FRAGMENT| sn — the bytes up to the end of the batch are a piece of one network message. */
export function writeFragmentHeader(w, sn, more, reliable = true) {
  w.u8(T.FRAGMENT | (reliable ? F5 : 0) | (more ? F6 : 0));
  w.z(sn);
}

export const isReliable = (h) => (h & F5) !== 0;
export const hasMore = (h) => (h & F6) !== 0;

// ── Network messages (outgoing) ───────────────────────────────────────────────────────────────────────────────────

/**
 * Push |Z|M|N|PUSH| key [QoS] then the body:
 *   Put |Z|E|T|PUT| [timestamp] [encoding] payload      Del |Z|X|T|DEL| [timestamp]
 */
export function writePush(w, key, { del = false, payload, encId = 0, encSchema, ntp64, tsId, qos = 5 }) {
  const hasQos = qos !== 5;
  w.u8(N.PUSH | F5 | (hasQos ? FLAG_Z : 0));
  writeKey(w, key);
  if (hasQos) extZ64(w, 0x1, qos, false);
  writeDataBody(w, { del, payload, encId, encSchema, ntp64, tsId });
}

function writeDataBody(w, { del, payload, encId = 0, encSchema, ntp64, tsId }) {
  const ts = ntp64 != null;
  if (del) {
    w.u8(Z.DEL | (ts ? F5 : 0));
    if (ts) writeTimestamp(w, ntp64, tsId);
    return;
  }
  const enc = encId !== 0 || (encSchema != null && encSchema !== '');
  w.u8(Z.PUT | (ts ? F5 : 0) | (enc ? F6 : 0));
  if (ts) writeTimestamp(w, ntp64, tsId);
  if (enc) writeEncoding(w, encId, encSchema);
  w.bytes(payload);
}

/**
 * Request |Z|M|N|REQUEST| request_id key [Target] [Timeout] then
 *   Query |Z|P|C|QUERY| [consolidation] [parameters] [body ext 0x03: encoding + payload]
 */
export function writeRequest(w, rid, key, { target = 0, timeoutMs, consolidation = 0, parameters = '', payload, encId = 0, encSchema }) {
  const exts = (target !== 0 ? 1 : 0) + (timeoutMs != null ? 1 : 0);
  w.u8(N.REQUEST | F5 | (exts ? FLAG_Z : 0));
  w.z(rid);
  writeKey(w, key);
  let left = exts;
  if (target !== 0) extZ64(w, 0x4, target, --left > 0, true);
  if (timeoutMs != null) extZ64(w, 0x6, timeoutMs, --left > 0);
  const hasBody = payload != null;
  w.u8(Z.QUERY | (consolidation !== 0 ? F5 : 0) | (parameters ? F6 : 0) | (hasBody ? FLAG_Z : 0));
  if (consolidation !== 0) w.z(consolidation);
  if (parameters) w.str(parameters);
  if (hasBody) {
    // ValueType extension: ZBuf header 0x03 whose length covers the encoding and the payload (no inner length).
    const encW = new Writer(16);
    writeEncoding(encW, encId, encSchema);
    w.u8(0x03 | ENC_ZBUF);
    w.z(encW.pos + payload.length);
    w.raw(encW.buf.subarray(0, encW.pos));
    w.raw(payload);
  }
}

/** Response |Z|M|N|RESPONSE| request_id key then Reply |Z|X|C|REPLY| + Put/Del, or Err |Z|E|X|ERR| [encoding] payload. */
export function writeResponse(w, rid, key, { err = false, payload, encId = 0, encSchema, ntp64, tsId }) {
  w.u8(N.RESPONSE | F5);
  w.z(rid);
  writeKey(w, key);
  if (err) {
    const enc = encId !== 0 || (encSchema != null && encSchema !== '');
    w.u8(Z.ERR | (enc ? F6 : 0));
    if (enc) writeEncoding(w, encId, encSchema);
    w.bytes(payload);
    return;
  }
  w.u8(Z.REPLY);
  writeDataBody(w, { del: false, payload, encId, encSchema, ntp64, tsId });
}

export function writeResponseFinal(w, rid) {
  w.u8(N.RESPONSE_FINAL);
  w.z(rid);
}

/** Declare |Z|X|I|DECLARE| [interest_id] then one declaration. */
function declareHeader(w, interestId) {
  w.u8(N.DECLARE | (interestId != null ? F5 : 0));
  if (interestId != null) w.z(interestId);
}

/** D_SUBSCRIBER / D_QUERYABLE / D_TOKEN |Z|M|N|D_x| id key [QueryableInfo for a complete queryable]. */
export function writeDeclare(w, kind, id, key, { complete = false, interestId } = {}) {
  declareHeader(w, interestId);
  const info = kind === D.QUERYABLE && complete;
  w.u8(kind | F5 | (info ? FLAG_Z : 0));
  w.z(id);
  writeKey(w, key);
  if (info) extZ64(w, 0x01, 0x01, false);
}

/** U_SUBSCRIBER / U_QUERYABLE / U_TOKEN |Z|X|X|U_x| id. */
export function writeUndeclare(w, kind, id) {
  declareHeader(w);
  w.u8(kind);
  w.z(id);
}

export function writeDeclareFinal(w, interestId) {
  declareHeader(w, interestId);
  w.u8(D.FINAL);
}

/** Interest |Z|Mod|INTEREST| id [options] [key if R] — Final carries only the id. */
export function writeInterest(w, id, mode, options, key) {
  w.u8(N.INTEREST | (mode << 5));
  w.z(id);
  if (mode === INTEREST.FINAL) return;
  const restricted = key != null;
  w.u8(options | (restricted ? INTEREST.R | INTEREST.N : 0));
  if (restricted) writeKey(w, key);
}

// ── Network messages (incoming) ───────────────────────────────────────────────────────────────────────────────────

/** Wire expression: scope, suffix when N, and whose mapping it is (M: the sender's). */
function readWireExpr(r, h) {
  const scope = r.z();
  const suffix = h & F5 ? r.str() : '';
  return { scope, suffix, sender: (h & F6) !== 0 };
}

/**
 * A Put/Del body (Push, or inside a Reply): { kind: 0 PUT | 1 DELETE, payload, encId, encSchema, ts } — `ts` is a
 * view over the encoded timestamp, decoded on demand (readTimestamp).
 */
function readDataBody(r) {
  const h = r.u8();
  const id = h & MID;
  let ts = null;
  if (id === Z.PUT) {
    if (h & F5) ts = takeTimestamp(r);
    let encId = 0;
    let encSchema;
    if (h & F6) ({ id: encId, schema: encSchema } = readEncoding(r));
    if (h & FLAG_Z) skipExts(r);
    const payload = r.bytes();
    return { kind: 0, payload, encId, encSchema, ts };
  }
  if (id === Z.DEL) {
    if (h & F5) ts = takeTimestamp(r);
    if (h & FLAG_Z) skipExts(r);
    return { kind: 1, payload: EMPTY, encId: 0, encSchema: undefined, ts };
  }
  throw new DecodeError(`unexpected data body 0x${h.toString(16)}`);
}

const EMPTY = Buffer.alloc(0);

/** The bytes of a timestamp (VLE time + id), kept as a view. */
function takeTimestamp(r) {
  const start = r.pos;
  while (r.u8() & 0x80 && r.pos - start < 9);
  const n = r.z();
  r.take(n);
  return r.buf.subarray(start, r.pos);
}

/** → { ntp64: BigInt, id: Uint8Array(16) } from takeTimestamp's view. */
export function readTimestamp(view) {
  const r = new Reader(view);
  const ntp64 = r.z64();
  const n = r.z();
  const id = new Uint8Array(16);
  id.set(r.take(Math.min(n, 16)));
  return { ntp64, id };
}

/**
 * Decodes the network message at the reader. Returns a plain object with `type` (an N id); unknown or unhandled
 * messages come back with only their type, consumed whole when their layout is known.
 */
export function readNetwork(r) {
  const h = r.u8();
  const type = h & MID;
  switch (type) {
    case N.PUSH: {
      const we = readWireExpr(r, h);
      if (h & FLAG_Z) skipExts(r);
      return { type, we, body: readDataBody(r) };
    }
    case N.REQUEST: {
      const rid = r.z();
      const we = readWireExpr(r, h);
      let target = 0;
      let timeoutMs = null;
      if (h & FLAG_Z)
        readExts(r, (id, v) => {
          if (id === 0x4) target = v;
          else if (id === 0x6) timeoutMs = v;
        });
      const qh = r.u8();
      if ((qh & MID) !== Z.QUERY) throw new DecodeError('request without a query');
      const consolidation = qh & F5 ? r.z() : 0;
      const parameters = qh & F6 ? r.str() : '';
      let payload = null;
      let encId = 0;
      let encSchema;
      if (qh & FLAG_Z)
        readExts(r, (id, v) => {
          if (id === 0x3 && v) {
            const vr = new Reader(v.buffer ? v : Buffer.from(v), 0, v.length);
            ({ id: encId, schema: encSchema } = readEncoding(vr));
            payload = vr.rest();
          }
        });
      return { type, rid, we, target, timeoutMs, consolidation, parameters, payload, encId, encSchema };
    }
    case N.RESPONSE: {
      const rid = r.z();
      const we = readWireExpr(r, h);
      if (h & FLAG_Z) skipExts(r);
      const bh = r.peek();
      if ((bh & MID) === Z.ERR) {
        r.u8();
        let encId = 0;
        let encSchema;
        if (bh & F6) ({ id: encId, schema: encSchema } = readEncoding(r));
        if (bh & FLAG_Z) skipExts(r);
        return { type, rid, we, err: true, body: { kind: 0, payload: r.bytes(), encId, encSchema, ts: null } };
      }
      if ((bh & MID) !== Z.REPLY) throw new DecodeError(`unexpected response body 0x${bh.toString(16)}`);
      r.u8();
      if (bh & F5) r.z(); // consolidation (deprecated)
      if (bh & FLAG_Z) skipExts(r);
      return { type, rid, we, err: false, body: readDataBody(r) };
    }
    case N.RESPONSE_FINAL: {
      const rid = r.z();
      if (h & FLAG_Z) skipExts(r);
      return { type, rid };
    }
    case N.DECLARE: {
      const interestId = h & F5 ? r.z() : null;
      if (h & FLAG_Z) skipExts(r);
      return { type, interestId, decl: readDeclaration(r) };
    }
    case N.INTEREST: {
      const id = r.z();
      const mode = (h >> 5) & 0b11;
      let options = 0;
      let we = null;
      if (mode !== INTEREST.FINAL) {
        options = r.u8();
        if (options & INTEREST.R) we = readWireExpr(r, (options & INTEREST.N ? F5 : 0) | (options & INTEREST.M ? F6 : 0));
      }
      if (h & FLAG_Z) skipExts(r);
      return { type, id, mode, options, we };
    }
    case N.OAM: {
      // |Z|ENC|OAM| id [exts] body(unit | z64 | zbuf)
      r.z();
      if (h & FLAG_Z) skipExts(r);
      const enc = h & EXT_ENC;
      if (enc === ENC_Z64) r.z();
      else if (enc === ENC_ZBUF) r.bytes();
      return { type };
    }
    default:
      throw new DecodeError(`unknown network message 0x${h.toString(16)}`);
  }
}

function readDeclaration(r) {
  const h = r.u8();
  const kind = h & MID;
  switch (kind) {
    case D.KEYEXPR: {
      const id = r.z();
      const we = readWireExpr(r, h & F5); // D_KEYEXPR has N but no M flag
      if (h & FLAG_Z) skipExts(r);
      return { kind, id, we };
    }
    case D.SUBSCRIBER:
    case D.QUERYABLE:
    case D.TOKEN: {
      const id = r.z();
      const we = readWireExpr(r, h);
      if (h & FLAG_Z) skipExts(r);
      return { kind, id, we };
    }
    case D.U_KEYEXPR: {
      const id = r.z();
      if (h & FLAG_Z) skipExts(r);
      return { kind, id };
    }
    case D.U_SUBSCRIBER:
    case D.U_QUERYABLE:
    case D.U_TOKEN: {
      const id = r.z();
      let we = null;
      if (h & FLAG_Z)
        readExts(r, (eid, v) => {
          // WireExprExt 0x0f: flags(N=1, M=2) scope [suffix = the rest]
          if (eid === 0x0f && v) {
            const er = new Reader(Buffer.isBuffer(v) ? v : Buffer.from(v));
            const flags = er.u8();
            const scope = er.z();
            const suffix = flags & 1 ? er.rest().toString('utf8') : '';
            we = { scope, suffix, sender: (flags & 2) !== 0 };
          }
        });
      return { kind, id, we };
    }
    case D.FINAL: {
      if (h & FLAG_Z) skipExts(r);
      return { kind };
    }
    default:
      throw new DecodeError(`unknown declaration 0x${h.toString(16)}`);
  }
}
