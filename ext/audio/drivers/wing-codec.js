/**
 * The WING's native protocol as bytes, and nothing else: no sockets, no names, no state of the desk.
 * Source: "WING Remote Protocols" V3.0.5-1, chapter "WING Native / Binary interface" (pages 81-87).
 *
 * One TCP connection carries several channels. The byte 0xdf escapes a channel select (`df d0`…`df dd`), so a data
 * byte 0xdf that would read as one is followed by 0xde (`stuff`, and `createUnstuffer` for the way back, which keeps its
 * state between TCP segments). This uses two channels: the audio engine and the meters.
 *
 * Engine data is a stream of tokens: a node hash selects a parameter, a value token sets it (from us) or reports it
 * (from the desk), 0xdc asks for the value and 0xdd for the definitions of a node's children; the desk ends each
 * answer with 0xde. All numbers are big endian.
 */
export const ENGINE = 0xd1;
export const METERS = 0xd3;

const ESC = 0xdf;
const STUFF = 0xde;
const LAST_CHANNEL = 0xdd;

/** `data` as it is sent on `channel`: the channel select, then the data with its escape bytes stuffed. */
export function stuff(channel, data) {
  const out = [ESC, channel];
  let esc = false;
  for (const b of data) {
    if (esc && b >= 0xd0 && b <= STUFF) out.push(STUFF);
    out.push(b);
    esc = b === ESC;
  }
  if (esc) out.push(STUFF);
  return Buffer.from(out);
}

/** Returns feed(chunk) → [{ channel, data }], the received bytes per channel. Until a select arrives, the engine. */
export function createUnstuffer() {
  let channel = ENGINE;
  let esc = false;
  return (chunk) => {
    const runs = [];
    let data = [];
    const flush = () => {
      if (data.length) runs.push({ channel, data: Buffer.from(data) });
      data = [];
    };
    for (const b of chunk) {
      if (!esc) {
        if (b === ESC) esc = true;
        else data.push(b);
      } else if (b === ESC) data.push(ESC); // the first one was data; this one is pending
      else {
        esc = false;
        if (b === STUFF) data.push(ESC);
        else if (b >= 0xd0 && b <= LAST_CHANNEL) {
          flush();
          channel = b;
        } else data.push(ESC, b);
      }
    }
    flush();
    return runs;
  };
}

// ── requests ──

const u16 = (n) => [(n >>> 8) & 0xff, n & 0xff];
const u32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const node = (hash) => [0xd7, ...u32(hash)];

/** Asks for one parameter's value. */
export const readRequest = (hash) => [...node(hash), 0xdc];
/** Asks for every value there is, in one answer. The document only shows a parameter asked for its value. */
export const readAllRequest = () => [0xda, 0xdc];
/** Asks for the definitions of a node's children (a parameter answers its own); hash null is the root. */
export const defineRequest = (hash) => (hash === null ? [0xda, 0xdd] : [...node(hash), 0xdd]);
/** Sets a parameter, then asks for its value: what the desk made of it is the answer. */
export const writeRequest = (def, value) => [...node(def.hash), ...encodeValue(def.type, value), ...readRequest(def.hash)];

/** A value token. Integers and floats go as numbers, everything else (texts and the enums) as its text. */
export function encodeValue(type, value) {
  if (type === 'int') {
    if (value >= 0 && value <= 0x3f) return [value];
    return value >= -0x8000 && value <= 0x7fff ? [0xd3, ...u16(value)] : [0xd4, ...u32(value)];
  }
  if (typeof value === 'number') {
    const b = Buffer.alloc(5, 0xd5);
    b.writeFloatBE(value, 1);
    return [...b];
  }
  const text = Buffer.from(value, 'utf8');
  if (text.length > 256) throw new RangeError('text longer than 256 bytes');
  if (!text.length) return [0xd0];
  return text.length <= 64 ? [0x7f + text.length, ...text] : [0xd1, text.length - 1, ...text];
}

// ── the desk's stream ──

/** A 32-bit float as the desk's decimal steps mean it (0.1, not 0.10000000149). */
const float = (buf, at) => Number(buf.readFloatBE(at).toPrecision(6));

/**
 * The complete tokens at the start of `buf`: { tokens, used }. A token is { hash }, { value }, { def }, { end: true }, or
 * { moved: true } for any other navigation (this never asks by position, so what follows one belongs to no known node).
 * A definition carries its length, so one that makes no sense is passed over as { bad: message }.
 */
export function parseTokens(buf) {
  const tokens = [];
  let at = 0;
  const text = (from, len) => buf.toString('utf8', from, from + len);
  while (at < buf.length) {
    const b = buf[at];
    const left = buf.length - at - 1;
    let size = 0; // the bytes after the token byte
    let token = null;
    if (b <= 0x3f) token = { value: b };
    else if (b <= 0x7f) token = { moved: true };
    else if (b <= 0xbf) {
      size = b - 0x7f;
      if (left >= size) token = { value: text(at + 1, size) };
    } else if (b <= 0xcf) {
      size = b - 0xbf;
      token = { moved: true };
    } else if (b === 0xd0) token = { value: '' };
    else if (b === 0xd1) {
      size = left ? buf[at + 1] + 2 : 1;
      if (left >= size) token = { value: text(at + 2, size - 1) };
    } else if (b === 0xd2) {
      size = 2;
      token = { moved: true };
    } else if (b === 0xd3) {
      size = 2;
      if (left >= size) token = { value: buf.readInt16BE(at + 1) };
    } else if (b === 0xd4) {
      size = 4;
      if (left >= size) token = { value: buf.readInt32BE(at + 1) };
    } else if (b === 0xd5) {
      size = 4;
      if (left >= size) token = { value: float(buf, at + 1) };
    } else if (b === 0xd6) size = 4; // a raw 0..1 position: never asked for, and not the parameter's value
    else if (b === 0xd7) {
      size = 4;
      if (left >= size) token = { hash: buf.readUInt32BE(at + 1) };
    } else if (b === 0xd9) size = 1;
    else if (b === 0xda || b === 0xdb) token = { moved: true };
    else if (b === 0xde) token = { end: true };
    else if (b === 0xdf) {
      size = 2;
      if (left >= 2) {
        const short = buf.readUInt16BE(at + 1);
        const head = short ? 2 : 6;
        size = head + (short || (left >= 6 ? buf.readUInt32BE(at + 3) : 0));
        if (left >= size) token = definition(buf.subarray(at + 1 + head, at + 1 + size));
      }
    }
    if (left < size) break;
    if (token) tokens.push(token);
    at += 1 + size;
  }
  return { tokens, used: at };
}

function definition(buf) {
  try {
    return { def: parseDefinition(buf) };
  } catch (err) {
    return { bad: err.message };
  }
}

export const UNITS = [null, 'dB', '%', 'ms', 'Hz', 'm', 's', 'oct'];
const TYPES = ['node', 'lin', 'log', 'fader', 'int', 'enum', 'fenum', 'string'];

/**
 * One node definition: { parent, hash, index, name, title, type, unit, readOnly } and by type min, max, steps, maxLength or
 * items ([value, title]). An array's elements are named by their index. Throws a RangeError on a malformed one.
 */
export function parseDefinition(buf) {
  let at = 0;
  const take = (n) => (at += n) - n;
  const byte = () => buf.readUInt8(take(1));
  const word = () => buf.readUInt16BE(take(2));
  const long = () => buf.readInt32BE(take(4));
  const real = () => float(buf, take(4));
  const text = () => {
    const n = byte();
    if (at + n > buf.length) throw new RangeError('definition cut short');
    return buf.toString('utf8', at, (at += n));
  };
  const def = { parent: long() >>> 0, hash: long() >>> 0, index: word() };
  def.name = text() || String(def.index);
  def.title = text();
  const flags = word();
  def.type = TYPES[(flags >> 4) & 0xf] ?? 'unknown';
  def.unit = UNITS[flags & 0xf] ?? null;
  def.readOnly = (flags & 0x200) !== 0;
  if (def.type === 'lin' || def.type === 'log') Object.assign(def, { min: real(), max: real(), steps: long() });
  else if (def.type === 'fader') Object.assign(def, { min: -144, max: 10 });
  else if (def.type === 'int') Object.assign(def, { min: long(), max: long() });
  else if (def.type === 'enum') def.items = Array.from({ length: word() }, () => [text(), text()]);
  else if (def.type === 'fenum') def.items = Array.from({ length: word() }, () => [real(), text()]);
  else if (def.type === 'string') def.maxLength = word();
  return def;
}

// ── meters ──

/** Subscribes `udpPort` to the meters `spec` ([type token, count] in order) under `id`, for five seconds. */
export const meterRequest = (udpPort, id, spec) => [0xd3, ...u16(udpPort), 0xd4, ...u32(id), 0xdc, ...spec.flatMap(([type, count]) => [type, ...Array(count).keys()]), 0xde];
/** Another five seconds of the meters `id`. */
export const meterRenewal = (id) => [0xd4, ...u32(id)];
/** A meter datagram's words (signed, 1/256 dB, big endian) without the report id, or null when it is another report. */
export const meterPayload = (msg, id) => (msg.length > 4 && msg.readUInt32BE(0) === id ? msg.subarray(4) : null);

// ── discovery ──

/** `WING,<ip>,<name>,<model>,<serial>,<firmware>` as a record, or null for anything else. */
export function parseDiscovery(msg) {
  const [magic, address, name, model, serial, firmware] = msg.toString('utf8').split(',');
  return magic === 'WING' && address ? { address, name, model, serial, firmware: firmware?.trim() } : null;
}
