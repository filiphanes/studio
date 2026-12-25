/**
 * Open Sound Control 1.0 (https://opensoundcontrol.stanford.edu/spec-1_0.html): messages and bundles to and from
 * bytes. Used by the OSC extension (ext/osc) and by the desks that speak OSC (ext/audio/drivers/osc.js). No sockets here.
 *
 *   encode(address, [[type, value], …]) → Buffer      type: one of i f s b h d T F N I
 *   decode(bytes) → { address, args } | null          one message
 *   decodePacket(bytes) → [{ address, args }] | null  a message, or every message of a bundle in order
 *
 * The four types every receiver has to know are i (int32), f (float32), s (text) and b (bytes). Read are also h (int64)
 * and d (float64) as numbers, T, F and N as true, false and null, I (a bang) as true, S and c as text, r (a color) as
 * a number, m (MIDI) as its bytes, t (a time tag) as Unix ms, and arrays. A message with any other type, or one that
 * ends too soon, is null: what follows an unknown argument cannot be read.
 *
 * A bundle's time tag is not returned: OSC has no way to agree on a clock, so its messages are for now.
 */
const pad = (n) => (n + 3) & ~3;

const text = (s) => {
  const bytes = Buffer.from(s);
  const out = Buffer.alloc(pad(bytes.length + 1));
  bytes.copy(out);
  return out;
};
const word = (size, write) => {
  const b = Buffer.alloc(size);
  write(b);
  return b;
};
const NOTHING = Buffer.alloc(0);
const WRITE = {
  i: (v) => word(4, (b) => b.writeInt32BE(v)),
  f: (v) => word(4, (b) => b.writeFloatBE(v)),
  s: (v) => text(v),
  b: (v) => Buffer.concat([word(4, (b) => b.writeInt32BE(v.length)), v, Buffer.alloc(pad(v.length) - v.length)]),
  h: (v) => word(8, (b) => b.writeBigInt64BE(BigInt(v))),
  d: (v) => word(8, (b) => b.writeDoubleBE(v)),
  T: () => NOTHING,
  F: () => NOTHING,
  N: () => NOTHING,
  I: () => NOTHING,
};

/** A message. Without arguments it is the bare address, which is how the X32 and its kind are asked for a value. */
export function encode(address, args = []) {
  if (!args.length) return text(address);
  const data = args.map(([type, value]) => {
    if (!Object.hasOwn(WRITE, type)) throw new TypeError(`no OSC type "${type}"`);
    return WRITE[type](value);
  });
  return Buffer.concat([text(address), text(`,${args.map(([type]) => type).join('')}`), ...data]);
}

/** Seconds from the epoch of a time tag (1900) to Unix's. */
const EPOCH = 2_208_988_800;

/** { address, args } of one message, or null for bytes that are none. */
export function decode(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const readText = () => {
    const end = buf.indexOf(0, at);
    if (end < 0) throw new RangeError('unterminated text');
    const s = buf.toString('utf8', at, end);
    at = pad(end + 1);
    return s;
  };
  const read = (size, fn) => {
    const v = fn(at);
    at += size;
    return v;
  };
  const READ = {
    i: () => read(4, (o) => buf.readInt32BE(o)),
    f: () => read(4, (o) => buf.readFloatBE(o)),
    s: readText,
    S: readText,
    b: () => {
      const size = read(4, (o) => buf.readInt32BE(o));
      if (size < 0 || at + size > buf.length) throw new RangeError('a blob that ends too soon');
      return read(pad(size), (o) => buf.subarray(o, o + size));
    },
    h: () => read(8, (o) => Number(buf.readBigInt64BE(o))),
    d: () => read(8, (o) => buf.readDoubleBE(o)),
    t: () => read(8, (o) => (buf.readUInt32BE(o) - EPOCH) * 1000 + (buf.readUInt32BE(o + 4) * 1000) / 2 ** 32),
    c: () => read(4, (o) => String.fromCodePoint(buf.readUInt32BE(o))),
    r: () => read(4, (o) => buf.readUInt32BE(o)),
    m: () => read(4, (o) => [buf[o], buf[o + 1], buf[o + 2], buf.readUInt8(o + 3)]),
    T: () => true,
    F: () => false,
    N: () => null,
    I: () => true,
  };
  try {
    const address = readText();
    if (!address) return null;
    const args = [];
    const open = [args]; // the arrays being read, the innermost last
    for (const type of at < buf.length && buf[at] === 0x2c ? readText().slice(1) : '') {
      if (type === '[') {
        const inner = [];
        open.at(-1).push(inner);
        open.push(inner);
      } else if (type === ']') {
        if (open.length === 1) return null;
        open.pop();
      } else if (Object.hasOwn(READ, type)) open.at(-1).push(READ[type]());
      else return null;
    }
    return open.length === 1 ? { address, args } : null;
  } catch {
    return null;
  }
}

const BUNDLE = Buffer.from('#bundle\0');
/** Bundles inside bundles: more than anyone sends, and few enough for a packet made to exhaust the stack. */
const MAX_DEPTH = 8;

/** The messages of a packet (a datagram) in order; null when it, or any part of a bundle, is not OSC. */
export function decodePacket(bytes, depth = 0) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 16 || !buf.subarray(0, 8).equals(BUNDLE)) {
    const message = decode(buf);
    return message && [message];
  }
  if (depth >= MAX_DEPTH) return null;
  const out = [];
  for (let at = 16; at < buf.length; ) {
    if (at + 4 > buf.length) return null;
    const size = buf.readInt32BE(at);
    if (size <= 0 || at + 4 + size > buf.length) return null;
    const inner = decodePacket(buf.subarray(at + 4, at + 4 + size), depth + 1);
    if (!inner) return null;
    out.push(...inner);
    at += 4 + size;
  }
  return out;
}
