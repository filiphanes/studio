/**
 * zip.js — the ZIP central-directory reader behind the GDTF import.
 *
 * Port of ext/dmx/engine/src/server/zipread.{c,h}: find the End Of Central
 * Directory (scanning back over at most 64 KB), walk the central directory,
 * match the entry name byte for byte, then read its local header. Stored
 * (method 0) and deflated (method 8) entries only. Deflate uses node:zlib in
 * place of the vendored puff.c, with puff's limits kept: output longer than
 * the declared uncompressed size fails, and so does a stream that ends early.
 * CRCs are not checked. Returns null where the C returns -1.
 */
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX_EOCD_SCAN = 66000;
const EOCD_SIZE = 22;

/** A Buffer view of a Buffer or Uint8Array (no copy). */
export function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('expected a Buffer or Uint8Array');
}

function findEocd(buf) {
  const len = buf.length;
  const maxScan = len > MAX_EOCD_SCAN ? MAX_EOCD_SCAN : len;
  for (let k = 0; k + EOCD_SIZE <= maxScan; k++) {
    const p = len - EOCD_SIZE - k;
    if (buf.readUInt32LE(p) === SIG_EOCD) return p;
  }
  return -1;
}

/** The fields of one central-directory header at `p` (bounds already checked). */
function readCentral(buf, p) {
  const nlen = buf.readUInt16LE(p + 28);
  const elen = buf.readUInt16LE(p + 30);
  const clen = buf.readUInt16LE(p + 32);
  const nameStart = p + 46;
  const nameEnd = nameStart + nlen;
  return {
    method: buf.readUInt16LE(p + 10),
    csize: buf.readUInt32LE(p + 20),
    usize: buf.readUInt32LE(p + 24),
    lho: buf.readUInt32LE(p + 42),
    /* a name running past the buffer cannot match, as no real entry has one */
    name: nameEnd <= buf.length ? buf.toString('latin1', nameStart, nameEnd) : null,
    next: nameEnd + elen + clen,
  };
}

/** zlib inflate with puff's contract: fail when the output would exceed the
    declared size, or the stream is truncated or corrupt. */
function inflateEntry(src, usize) {
  try {
    const out = zlib.inflateRawSync(src, { maxOutputLength: usize + 1 });
    return out.length <= usize ? out : null;
  } catch {
    return null;
  }
}

/** The data of a central entry, from its local header. */
function readLocal(buf, entry) {
  const len = buf.length;
  const lho = entry.lho;
  if (lho + 30 > len || buf.readUInt32LE(lho) !== SIG_LOCAL) return null;
  const doff = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  if (doff + entry.csize > len) return null;
  const src = buf.subarray(doff, doff + entry.csize);
  if (entry.method === 0) return src;
  if (entry.method !== 8) return null;
  return inflateEntry(src, entry.usize);
}

/**
 * The bytes of entry `name` (a byte string, "/"-separated, case-sensitive) in
 * the ZIP `bytes`, or null when it is missing or cannot be read.
 */
export function readZipEntry(bytes, name) {
  const buf = toBuffer(bytes);
  if (buf.length < EOCD_SIZE) return null;
  const eocd = findEocd(buf);
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff >= buf.length) return null;
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) return null;
    const entry = readCentral(buf, p);
    p = entry.next;
    if (entry.name === name) return readLocal(buf, entry);
  }
  return null;
}
