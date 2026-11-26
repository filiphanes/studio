/**
 * Bus payloads and KV values are JSON. One exception keeps binary streams cheap: a Uint8Array is sent as raw bytes
 * marked `Content-Type: application/octet-stream` (a DMX universe, a meter frame). The standard header also marks
 * text:
 *
 *   (no header) / application/json (or …+json)   JSON
 *   application/octet-stream                     raw bytes (Uint8Array)
 *   text/*                                       a string (UTF-8)
 *
 * No value is an empty payload (null). A headerless payload that is not valid JSON came from a foreign client and
 * is read leniently as UTF-8 text, then as raw bytes, so `nats pub hub.ext.restart lyrics` arrives as "lyrics".
 */
const BYTES_TYPE = 'application/octet-stream';
const td = new TextDecoder();
const tdStrict = new TextDecoder('utf-8', { fatal: true });
const EMPTY = new Uint8Array(0);

const isBytes = (data) => data instanceof Uint8Array;

/** A value → { data, type }: JSON text, or raw bytes with their Content-Type (null/undefined → empty payload). */
export function encodePayload(data) {
  if (data === undefined || data === null) return { data: EMPTY, type: null };
  if (isBytes(data)) return { data, type: BYTES_TYPE };
  if (ArrayBuffer.isView(data)) return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), type: BYTES_TYPE };
  return { data: JSON.stringify(data), type: null };
}

/** KV values are JSON records. */
export const encodeJSON = (data) => JSON.stringify(data === undefined ? null : data);

function lenient(bytes) {
  let text;
  try {
    text = tdStrict.decode(bytes);
  } catch {
    return bytes; // not UTF-8: raw bytes (the payload is a view, never reused; see `decode`)
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Payload bytes → a value. `contentType` is the message's Content-Type header (or null).
 *
 * Raw bytes are returned as a view of the payload rather than a copy: nats.js hands out a fresh frame
 * per WebSocket message (a message's payload is a `subarray` of it) and never writes into it again, so
 * the view is stable for as long as anyone holds it — and a meter/DMX frame is no longer copied per
 * delivery. Treat it as read-only, like every other decoded value.
 *
 * @param {Uint8Array} bytes  @param {string|null|undefined} contentType
 */
export function decode(bytes, contentType) {
  if (!bytes?.length) return null;
  if (contentType != null) {
    const semi = contentType.indexOf(';');
    const type = (semi < 0 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
    if (type === BYTES_TYPE) return bytes;
    if (type.startsWith('text/')) return td.decode(bytes);
  }
  return lenient(bytes);
}

/** A KV value (JSON); a non-JSON value written by another client is returned as text. */
export const decodeJSON = (bytes) => decode(bytes, null);

/** The Content-Type of a nats.js message (or null). No headers → undefined, without a header lookup. */
const contentTypeOf = (msg) => msg?.headers?.get('Content-Type') || null;

// One decoded value per delivered message: every subscription it matches (a wildcard and a narrower
// pattern, two panels' patterns) gets the same value instead of decoding and parsing the payload again.
// nats.js gives each subscription its own view of the payload, so identity cannot be matched; the memo
// is the last message decoded per subject, recognised by exact bytes (and content type), which is how a
// duplicate delivery is recognised. Two publishers sending identical bytes to one subject share the
// decoded value too — values are read-only everywhere, as KV cache values already are. Only the last
// message per subject is kept, and only up to RECENT_MAX_BYTES (a big record is not worth retaining).
const recent = new Map(); // subject → { type, bytes, value }
const RECENT_MAX = 64;
const RECENT_MAX_BYTES = 8192; // bigger payloads (a whole song, a search result) are not retained

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Decode a nats.js message (once per message, however many subscriptions it reaches). */
export function decodeMsg(msg) {
  const bytes = msg.data;
  if (!bytes?.length) return null;
  const type = contentTypeOf(msg);
  if (bytes.length > RECENT_MAX_BYTES) return decode(bytes, type);
  const subject = msg.subject;
  const seen = recent.get(subject);
  if (seen && seen.type === type && sameBytes(seen.bytes, bytes)) return seen.value;
  const value = decode(bytes, type);
  if (seen) recent.delete(subject);
  else if (recent.size >= RECENT_MAX) recent.delete(recent.keys().next().value); // least recently decoded
  recent.set(subject, { type, bytes, value });
  return value;
}
