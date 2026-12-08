/**
 * Byte helpers for the native Zenoh client, in Node and in browsers: Node's Buffer where there is one (its UTF-8
 * and copy paths are the fastest there), plain Uint8Array with TextEncoder/TextDecoder elsewhere. Every buffer this
 * module allocates is a Buffer in Node, so the Buffer branches below see Buffers.
 */

const NodeBuffer = globalThis.Buffer;
const encoder = new TextEncoder();
// ignoreBOM: a leading U+FEFF stays in the string, as Buffer#toString keeps it.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** An uninitialized byte buffer of n bytes. */
export const alloc = NodeBuffer ? (n) => NodeBuffer.allocUnsafe(n) : (n) => new Uint8Array(n);

export const EMPTY = NodeBuffer ? NodeBuffer.alloc(0) : new Uint8Array(0);

/** A string's UTF-8 bytes (a new buffer). */
export const utf8 = NodeBuffer ? (s) => NodeBuffer.from(s, 'utf8') : (s) => encoder.encode(s);

/** The length of a string in UTF-8. */
export const utf8Length = NodeBuffer ? (s) => NodeBuffer.byteLength(s, 'utf8') : utf8LengthOf;

/** Writes `s` as UTF-8 into buf at pos, at most `max` bytes → the bytes written. */
export const utf8Write = NodeBuffer
  ? (buf, s, pos, max) => buf.write(s, pos, max, 'utf8')
  : (buf, s, pos, max) => encoder.encodeInto(s, buf.subarray(pos, pos + max)).written;

/** The UTF-8 text of buf[start, end). */
export function utf8Read(buf, start, end) {
  return buf.utf8Slice ? buf.utf8Slice(start, end) : decoder.decode(buf.subarray(start, end));
}

/** Copies src[start, end) into dst at pos. */
export function copy(src, dst, pos, start, end) {
  if (src.copy) src.copy(dst, pos, start, end);
  else dst.set(start === 0 && end === src.length ? src : src.subarray(start, end), pos);
}

/** A copy of bytes that no longer shares the received buffer. */
export function copyOf(bytes) {
  const out = alloc(bytes.length);
  out.set(bytes);
  return out;
}

/** parts joined into one buffer of `size` bytes. */
export function concat(parts, size) {
  if (NodeBuffer) return NodeBuffer.concat(parts, size);
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** u16 little-endian at pos. */
export function setU16le(buf, pos, v) {
  buf[pos] = v & 0xff;
  buf[pos + 1] = v >>> 8;
}

function utf8LengthOf(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3; // a BMP character, or a lone surrogate (encoded as U+FFFD, 3 bytes)
  }
  return n;
}

/**
 * Runs fn after the current task, once pending I/O had its turn: setImmediate in Node, a MessageChannel task in
 * browsers (setTimeout(0) would be clamped to 4 ms after a few nestings, and a microtask would run before the
 * caller's synchronous publishing loop is done, splitting its batch).
 */
export const defer = typeof globalThis.setImmediate === 'function' ? (fn) => globalThis.setImmediate(fn) : channelTask();

function channelTask() {
  let queue = [];
  const ch = new MessageChannel();
  ch.port1.onmessage = () => {
    const run = queue;
    queue = [];
    for (let i = 0; i < run.length; i++) run[i]();
  };
  return (fn) => {
    if (queue.push(fn) === 1) ch.port2.postMessage(0);
  };
}
