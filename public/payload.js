/**
 * Bus payloads and KV values are JSON. Zenoh's per-sample encoding marks the exceptions, so binary streams stay
 * cheap: a Uint8Array is sent as raw bytes with `application/octet-stream` (an audio meter frame).
 *
 *   application/json (or …+json, text/json)       JSON          what every studio client writes
 *   application/octet-stream                      raw bytes (Uint8Array)
 *   text/* , zenoh/string                         a string (UTF-8)
 *   zenoh/bytes (the default of any Zenoh client) read leniently: JSON, else UTF-8 text, else raw bytes
 *
 * No value is an empty payload (null). The lenient reading means `z_put -k event/x/y -p hello` or
 * `curl -X PUT -d lyrics …/hub/ext/restart` arrives as the string it looks like.
 */
import { Encoding } from './vendor/node_modules/@eclipse-zenoh/zenoh-ts/dist/index.js';

const td = new TextDecoder();
const tdStrict = new TextDecoder('utf-8', { fatal: true });
const te = new TextEncoder();
const EMPTY = new Uint8Array(0);

export const JSON_ENCODING = Encoding.APPLICATION_JSON;
export const BYTES_ENCODING = Encoding.APPLICATION_OCTET_STREAM;

/** A value → { data: Uint8Array, encoding }: JSON, or raw bytes (null/undefined → empty payload). */
export function encodePayload(value) {
  if (value === undefined || value === null) return { data: EMPTY, encoding: JSON_ENCODING };
  if (value instanceof Uint8Array) return { data: value, encoding: BYTES_ENCODING };
  if (ArrayBuffer.isView(value)) return { data: new Uint8Array(value.buffer, value.byteOffset, value.byteLength), encoding: BYTES_ENCODING };
  return { data: te.encode(JSON.stringify(value)), encoding: JSON_ENCODING };
}

/** KV values are JSON records. */
export const encodeJSON = (value) => te.encode(JSON.stringify(value === undefined ? null : value));

function lenient(bytes) {
  let text;
  try {
    text = tdStrict.decode(bytes);
  } catch {
    return bytes;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The media type of an encoding (a zenoh-ts Encoding or its string), lower-case, without schema/parameters. */
export function mediaType(encoding) {
  if (!encoding) return '';
  const s = typeof encoding === 'string' ? encoding : encoding.toString();
  const semi = s.indexOf(';');
  return (semi < 0 ? s : s.slice(0, semi)).trim().toLowerCase();
}

/** Payload bytes → a value. Raw bytes come back as the given view (treat it as read-only). */
export function decode(bytes, encoding) {
  if (!bytes?.length) return null;
  const type = mediaType(encoding);
  if (type === 'application/octet-stream') return bytes;
  if (type.startsWith('text/') && type !== 'text/json') return td.decode(bytes);
  if (type === 'zenoh/string') return td.decode(bytes);
  if (type === 'application/json' || type === 'text/json' || type.endsWith('+json')) {
    try {
      return JSON.parse(td.decode(bytes));
    } catch {
      return lenient(bytes);
    }
  }
  return lenient(bytes);
}

/** A KV value (JSON); a non-JSON value written by another client is returned as text. */
export const decodeJSON = (bytes, encoding) => decode(bytes, encoding);

// One decoded value per delivered sample: every subscription it matches (a wildcard and a narrower pattern, two
// panels' patterns) gets the same value instead of parsing the payload again. The memo is the last sample decoded
// per key, recognised by exact bytes and encoding; values are read-only everywhere.
const recent = new Map(); // key → { type, bytes, value }
const RECENT_MAX = 64;
const RECENT_MAX_BYTES = 8192;

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Decode a zenoh-ts Sample (once per sample, however many subscriptions it reaches). */
export function decodeSample(sample, key = sample.keyexpr().toString()) {
  const bytes = sample.payload().toBytes();
  if (!bytes?.length) return null;
  const type = mediaType(sample.encoding());
  if (bytes.length > RECENT_MAX_BYTES) return decode(bytes, type);
  const seen = recent.get(key);
  if (seen && seen.type === type && sameBytes(seen.bytes, bytes)) return seen.value;
  const value = decode(bytes, type);
  if (seen) recent.delete(key);
  else if (recent.size >= RECENT_MAX) recent.delete(recent.keys().next().value);
  recent.set(key, { type, bytes, value });
  return value;
}
