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
export const JSON_TYPE = 'application/json';
export const BYTES_TYPE = 'application/octet-stream';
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

/** A value → payload data (bytes are sent as they are; mark them with encodePayload's type). */
export const encode = (data) => encodePayload(data).data;

/** KV values are JSON records. */
export const encodeJSON = (data) => JSON.stringify(data === undefined ? null : data);

function lenient(bytes) {
  let text;
  try {
    text = tdStrict.decode(bytes);
  } catch {
    return bytes.slice(); // not text: raw bytes
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Payload bytes → a value. `contentType` is the message's Content-Type header (or null).
 * @param {Uint8Array} bytes  @param {string|null|undefined} contentType
 */
export function decode(bytes, contentType) {
  if (!bytes?.length) return null;
  const type = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';
  if (type === BYTES_TYPE) return bytes.slice();
  if (type.startsWith('text/')) return td.decode(bytes);
  return lenient(bytes);
}

/** A KV value (JSON); a non-JSON value written by another client is returned as text. */
export const decodeJSON = (bytes) => decode(bytes, null);

/** The Content-Type of a nats.js message (or null). */
export const contentTypeOf = (msg) => msg?.headers?.get?.('Content-Type') || null;

/** Decode a nats.js message. */
export const decodeMsg = (msg) => decode(msg.data, contentTypeOf(msg));
