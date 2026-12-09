/**
 * Zenoh's value types for the native client: the enums, Encoding, Timestamp and ZenohId with zenoh-ts' names,
 * values and methods (the session API the bus modules were written against), and nothing else. Durations are
 * plain milliseconds. Pure; Node and browsers.
 */

export const Priority = Object.freeze({ REAL_TIME: 1, INTERACTIVE_HIGH: 2, INTERACTIVE_LOW: 3, DATA_HIGH: 4, DATA: 5, DATA_LOW: 6, BACKGROUND: 7, DEFAULT: 5 });
export const CongestionControl = Object.freeze({ DROP: 0, BLOCK: 1, DEFAULT_PUSH: 0, DEFAULT_REQUEST: 1, DEFAULT_RESPONSE: 1 });
export const Reliability = Object.freeze({ BEST_EFFORT: 0, RELIABLE: 1, DEFAULT: 1 });
export const Locality = Object.freeze({ SESSION_LOCAL: 0, REMOTE: 1, ANY: 2, DEFAULT: 2 });
export const SampleKind = Object.freeze({ PUT: 0, DELETE: 1 });
export const QueryTarget = Object.freeze({ BEST_MATCHING: 0, ALL: 1, ALL_COMPLETE: 2, DEFAULT: 0 });
export const ConsolidationMode = Object.freeze({ AUTO: 0, NONE: 1, MONOTONIC: 2, LATEST: 3, DEFAULT: 0 });

// The predefined encodings in id order (Zenoh 1.x): an id is its index.
const PREDEFINED = (
  'zenoh/bytes zenoh/string zenoh/serialized application/octet-stream text/plain application/json text/json ' +
  'application/cdr application/cbor application/yaml text/yaml text/json5 application/python-serialized-object ' +
  'application/protobuf application/java-serialized-object application/openmetrics-text image/png image/jpeg ' +
  'image/gif image/bmp image/webp application/xml application/x-www-form-urlencoded text/html text/xml text/css ' +
  'text/javascript text/markdown text/csv application/sql application/coap-payload application/json-patch+json ' +
  'application/json-seq application/jsonpath application/jwt application/mp4 application/soap+xml application/yang ' +
  'audio/aac audio/flac audio/mp4 audio/ogg audio/vorbis video/h261 video/h263 video/h264 video/h265 video/h266 ' +
  'video/mp4 video/ogg video/raw video/vp8 video/vp9'
).split(' ');
const ID_OF = new Map(PREDEFINED.map((name, id) => [name, id]));
const CUSTOM = 0xffff;

export class Encoding {
  constructor(id, schema) {
    this.id = id;
    this.schema = schema;
  }

  toString() {
    if (this.id === CUSTOM) return this.schema ?? '';
    const name = PREDEFINED[this.id] ?? '';
    return this.schema === undefined ? name : `${name};${this.schema}`;
  }

  static fromString(input) {
    if (!input) return new Encoding(0);
    const i = input.indexOf(';');
    const name = i < 0 ? input : input.slice(0, i);
    const id = ID_OF.get(name);
    if (id === undefined) return new Encoding(CUSTOM, input);
    return new Encoding(id, i < 0 ? undefined : input.slice(i + 1));
  }

  static from(input) {
    return input instanceof Encoding ? input : Encoding.fromString(String(input));
  }
}
for (const [name, id] of ID_OF) Encoding[name.toUpperCase().replace(/[/+-]/g, '_')] = new Encoding(id);

const HEX = '0123456789abcdef';

export class ZenohId {
  /** @param {Uint8Array} zid  16 bytes, little-endian */
  constructor(zid) {
    if (zid.length !== 16) throw new Error('a Zenoh id is 16 bytes');
    this.zid = zid;
  }

  toLeBytes() {
    return this.zid;
  }

  /** Hex, most significant byte first, without leading zeros (Zenoh's own spelling). */
  toString() {
    let out = '';
    for (let i = 15; i >= 0; i--) out += HEX[this.zid[i] >> 4] + HEX[this.zid[i] & 15];
    return out.replace(/^0+/, '');
  }
}

export class Timestamp {
  /** @param {ZenohId} zid  @param {bigint} ntp64  seconds in the upper 32 bits, the fraction in the lower */
  constructor(zid, ntp64) {
    this.zid = zid;
    this.ntp64 = ntp64;
  }

  getId() {
    return this.zid;
  }

  getNtp64() {
    return this.ntp64;
  }

  getMsSinceUnixEpoch() {
    return Number(this.ntp64 >> 32n) * 1000 + (Number(this.ntp64 & 0xffffffffn) * 1000) / 4294967296;
  }

  asDate() {
    return new Date(this.getMsSinceUnixEpoch());
  }
}
