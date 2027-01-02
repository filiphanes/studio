/**
 * The playout templates: pure functions from playout records to the engine's three primitives.
 *
 * | builder | record | key |
 * | --- | --- | --- |
 * | `inputProducer` | `playout/input/<i>` | `gst/producer/in=<i>` |
 * | `layerProducer` | a layer side's media/page producer | `gst/producer/ly=<c>=<n>=<side>` |
 * | `channelSpec` | `channel/playout/<c>` and its layers | `gst/channel/<c>` |
 * | `consumerSpec` | `playout/<c>/output/<o>` | `gst/consumer/out=<c>=<o>` |
 *
 * No I/O: what a builder needs from outside (the files root, the hub's HTTP URL, an engine status, the platform,
 * a probed media audio flag) is an argument. A record the builder refuses throws a `GraphError` with a `code`;
 * the caller reports it on the record's status. The producer pipelines are `gst-launch` strings; the consumer
 * pipelines name their `in_v` / `in_a` entry elements, which the engine links to a channel's mix. The validation
 * helpers (SRT, NDI, DeckLink, encoder choice, files/pages) are the same ones the UI uses for write checks.
 */
import { mediaCarries, mediaItemKind, mediaKindOfFile } from '@studio/media-channel';
import { filesRelative } from '@studio/node/files';
import {
  element,
  props,
  RUNTIME_FACTORIES,
  SCREEN_CAPTURE_FACTORIES,
  SCREEN_CAPTURE_HINTS,
  SRT_DEFAULT_LATENCY,
  srtQueueTime,
  statusPlatform,
} from '../pipelines.js';
import { monitorAt, monitorName, monitorsOf } from '../monitors.js';
import { isfFragment, isfUniforms, isfVertex } from '../isf.js';
import { parseDeviceMode } from '../source-aspect.js';
import { isOwnAddress, srtModeOf, streamScheme } from '../stream-address.js';
import { isObj } from '@studio/util';
import { inputProducerId } from './names.js';
import {
  AES67_DEFAULT,
  AES67_ENCODINGS,
  AES67_SAMPLE_RATES,
  DECKLINK_AUDIO_CHANNELS,
  DECKLINK_CONNECTIONS,
  DECKLINK_DEFAULT_INPUT_MODE,
  DECKLINK_DEFAULT_OUTPUT_MODE,
  DECKLINK_KEYERS,
  DEFAULT_CHANNEL,
  SCREEN_OUTPUT_MODES,
  STREAM_DEFAULT,
  DECKLINK_MODES,
  DECKLINK_VIDEO_FORMATS,
  INPUT_DEFAULTS,
  INPUT_FIELDS,
  NDI_BANDWIDTH_MAX,
  NDI_BANDWIDTH_MIN,
  NDI_DEFAULT_BANDWIDTH,
  OUTPUT_DEFAULTS,
  OUTPUT_FIELDS,
  OUTPUT_KINDS,
  SRT_MODES,
  SRT_PASSPHRASE_MAX,
  SRT_PASSPHRASE_MIN,
  SRT_PBKKEYLENS,
  STREAM_MODES,
  TEXT_ALIGNS,
} from './defaults.js';

export { SRT_DEFAULT_LATENCY, srtQueueTime, parseDeviceMode };
export {
  AES67_DEFAULT,
  DECKLINK_AUDIO_CHANNELS,
  DECKLINK_CONNECTIONS,
  DECKLINK_DEFAULT_INPUT_MODE,
  DECKLINK_DEFAULT_OUTPUT_MODE,
  DECKLINK_KEYERS,
  DECKLINK_MODES,
  DECKLINK_VIDEO_FORMATS,
  NDI_BANDWIDTH_MAX,
  NDI_BANDWIDTH_MIN,
  NDI_DEFAULT_BANDWIDTH,
  SRT_MODES,
  SRT_PASSPHRASE_MAX,
  SRT_PASSPHRASE_MIN,
  SRT_PBKKEYLENS,
  STREAM_MODES,
};

export const OWNER = 'playout';
const el = (factory, props) => (props && Object.keys(props).length ? { factory, props } : { factory });

/**
 * A record that cannot become a primitive: `code` is one of the codes below, the message names the field.
 * `runtime` names the optional runtime the machine lacks (`ndi-runtime`, `decklink-runtime`, `text-runtime`,
 * `screen-capture-runtime`) when `code` is `unavailable`, so the status and the event can say which install is missing.
 */
export class GraphError extends Error {
  constructor(code, message, runtime) {
    super(message);
    this.name = 'GraphError';
    this.code = code; // invalid | invalid-id | invalid-file | unsupported | unavailable | no-device | no-browser | no-encoder | no-http-url | cycle
    this.runtime = runtime;
  }
}

const fail = (code, message, runtime) => {
  throw new GraphError(code, message, runtime);
};

/** Refuses a number outside the bounds of its field's `schema`, or one that is not whole where the field is an integer. */
function checkNumber(value, schema, what) {
  const whole = schema.type === 'integer';
  const ok = whole ? Number.isInteger(value) : Number.isFinite(value);
  if (ok && value >= schema.minimum && value <= schema.maximum) return;
  fail('invalid', `${what} ${JSON.stringify(value)} is not a ${whole ? 'whole ' : ''}number from ${schema.minimum} to ${schema.maximum}`);
}

// ── time and color helpers ──

const MS = 1_000_000; // ns per ms
/** fallbacksrc keeps retrying for Number.MAX_SAFE_INTEGER ns (about 104 days): longer than any show. */
const FOREVER_NS = Number.MAX_SAFE_INTEGER;

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
/** A frame rate as a caps fraction: `50` → `50/1`, the NTSC rates (29.97, 59.94, 23.976…) → `N×1000/1001`. */
export function fraction(fps) {
  const f = Number(fps);
  if (!(f > 0) || !Number.isFinite(f)) fail('invalid', `frame rate ${JSON.stringify(fps)} is not a positive number`);
  if (Number.isInteger(f)) return `${f}/1`;
  const ntsc = Math.round(f * 1.001);
  if (Math.abs((ntsc * 1000) / 1001 - f) < 0.005) return `${ntsc * 1000}/1001`;
  const num = Math.round(f * 1000);
  const d = gcd(num, 1000);
  return `${num / d}/${1000 / d}`;
}

/** `#RRGGBB` or `#RRGGBBAA` → `[r, g, b, a]` bytes (alpha 255 when absent). */
function rgba(color) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(color ?? ''));
  if (!m) fail('invalid', `color ${JSON.stringify(color)} is not #RRGGBB or #RRGGBBAA`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) : 255];
}
/** `0xAARRGGBB`, the videotestsrc `foreground-color` (gst-inspect videotestsrc: "foreground-color : Foreground color to use (big-endian ARGB)", Unsigned Integer). */
export const colorArgb = (color) => {
  const [r, g, b, a] = rgba(color);
  return ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
};

/** Pango markup text content: `&`, `<` and `>` (quotes are literal in text, not an attribute). */
const escapeMarkup = (text) => String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/**
 * A `#RRGGBB[AA]` color as Pango markup attributes. Pango has no 8-digit hex: alpha is its own attribute,
 * 0–65536 or a percentage, and `rgba()` is not accepted by pango_layout_set_markup.
 */
function pangoColor(color) {
  const [r, g, b, a] = rgba(color);
  const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  return { hex, alpha: a === 255 ? '' : ` alpha="${Math.round((a / 255) * 100)}%"` };
}

// ── URIs ──

/**
 * A file the engine reads or writes, as its `studio-file:<ns>/<path>` reference (segments percent-encoded). `file` is
 * a path under the files folder (`ograf/media/clip.mp4`) or the agent URL of one (`/files/ograf/media/clip%20a.mp4`,
 * the form a `media/<ch>/live#file` holds). The engine resolves it under its own files folder, and reads
 * a file that is not there through its agent (docs/MESH.md "Files"), so the spec is right on any machine. Absolute paths, `..`,
 * empty and hidden segments are refused.
 */
export function studioFile(file) {
  const rel = filesRelative(file);
  const parts = rel ? rel.split(/[\\/]/) : [];
  if (!rel || parts.some((p) => p.startsWith('.'))) fail('invalid-file', `file ${JSON.stringify(file)} is not a path under the files folder`);
  return `studio-file:${parts.map(encodeURIComponent).join('/')}`;
}

/**
 * An absolute page URL: `http(s)://…` as given, anything else resolved against `httpUrl`: the engine's agent as its
 * status advertises it (`gst/<node>/status#httpUrl`, an address on the engine's machine, which renders the page),
 * else this backend's own agent (`STUDIO_HTTP_URL`). Every agent serves the same pages.
 */
export function pageUrl(url, httpUrl) {
  const u = String(url ?? '').trim();
  if (!u) fail('invalid', 'a page needs a URL');
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (typeof httpUrl !== 'string' || !httpUrl) fail('no-http-url', `page "${u}" is relative and the hub URL (STUDIO_HTTP_URL) is not known`);
  return new URL(u, httpUrl).href;
}

/** `uri` with query parameters set (existing ones kept unless named here). Values are percent-encoded; srtsrc decodes them. */
function withQuery(uri, params) {
  const hash = uri.indexOf('#');
  const head = hash < 0 ? uri : uri.slice(0, hash);
  const tail = hash < 0 ? '' : uri.slice(hash);
  const q = head.indexOf('?');
  const base = q < 0 ? head : head.slice(0, q);
  const set = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!set.length) return uri;
  const names = new Set(set.map(([k]) => k));
  const kept = q < 0 ? [] : head.slice(q + 1).split('&').filter((p) => p && !names.has(decodeURIComponent(p.split('=')[0])));
  const added = set.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return `${base}?${[...kept, ...added].join('&')}${tail}`;
}

/** `uri` without the query parameters named in `names`; the rest of the query and the fragment are kept. */
function withoutQuery(uri, names) {
  const hash = uri.indexOf('#');
  const head = hash < 0 ? uri : uri.slice(0, hash);
  const tail = hash < 0 ? '' : uri.slice(hash);
  const q = head.indexOf('?');
  if (q < 0) return uri;
  const kept = head
    .slice(q + 1)
    .split('&')
    .filter((p) => {
      if (!p) return false;
      try {
        return !names.includes(decodeURIComponent(p.split('=')[0]));
      } catch {
        return true;
      }
    });
  return `${head.slice(0, q)}${kept.length ? `?${kept.join('&')}` : ''}${tail}`;
}

// ── SRT ──

/**
 * The SRT options, as `srtsink`/`srtsrc` read them (gst-inspect 1.28.9, gst-plugins-bad ext/srt):
 *
 * - `mode` is the connection mode: caller, listener or rendezvous (the element's enum, default caller).
 * - `latency` is the minimum latency in ms (element default 125; a networked input defaults to 200).
 * - `passphrase` and `pbkeylen` are the encryption pair (libsrt: 10–79 characters, key length 16, 24 or 32
 *   bytes; 0/none is no encryption). `auto-reconnect` (default true) and `wait-for-connection` (default true)
 *   are element properties.
 * - The URI query carries the same options and libsrt's socket options. GStreamer's SRT elements crash on a
 *   query key without `=` (the upstream bug srt_uri_check.rs guards), so every URL is checked here first.
 *
 * The record's fields win over the URI's query, and the URI's query fills in what the record does not name.
 * The output builder then normalizes the four connection options it owns back into the URI: `srtsink`'s URI
 * handler resets each option the URI does not name, and the engine sets an element's properties
 * alphabetically (`uri` last), so a property would be wiped by the URI that follows it.
 */
/** The query keys `gst_srt_object_set_uri` reads (GStreamer 1.28.9): its own and libsrt's socket options. */
export const SRT_URI_KEYS = Object.freeze([
  'mode',
  'localaddress',
  'localport',
  'poll-timeout',
  'mss',
  'fc',
  'sndbuf',
  'rcvbuf',
  'maxbw',
  'tsbpdmode',
  'latency',
  'inputbw',
  'oheadbw',
  'passphrase',
  'pbkeylen',
  'ipttl',
  'iptos',
  'tlpktdrop',
  'snddropdelay',
  'nakreport',
  'conntimeo',
  'drifttracer',
  'lossmaxttl',
  'rcvlatency',
  'peerlatency',
  'minversion',
  'streamid',
  'congestion',
  'messageapi',
  'payloadsize',
  'transtype',
  'kmrefreshrate',
  'kmpreannounce',
  'enforcedencryption',
  'peeridletimeo',
  'bindtodevice',
  'packetfilter',
  'retransmitalgo',
]);

const SRT_INTEGER_KEYS = new Set([
  'localport',
  'poll-timeout',
  'mss',
  'fc',
  'sndbuf',
  'rcvbuf',
  'maxbw',
  'inputbw',
  'oheadbw',
  'ipttl',
  'iptos',
  'snddropdelay',
  'conntimeo',
  'lossmaxttl',
  'rcvlatency',
  'peerlatency',
  'minversion',
  'payloadsize',
  'kmrefreshrate',
  'kmpreannounce',
  'peeridletimeo',
]);
const SRT_BOOLEAN_KEYS = new Set(['tsbpdmode', 'tlpktdrop', 'nakreport', 'drifttracer', 'messageapi', 'enforcedencryption']);

/** The connection options the output resolves from the record and the URI; the others stay in the URI. */
/** The latency of a record (seconds) in ms, as GStreamer and an SRT address have it; what is no number stays, for the checks. */
const latencyMs = (record) => (typeof record?.latency === 'number' ? Math.round(record.latency * 1000) : record?.latency);
const SRT_RECORD_KEYS = Object.freeze(['mode', 'latency', 'passphrase', 'pbkeylen']);

const whereAt = (where) => (where ? `${where}: ` : '');

const decodeQuery = (text, where) => {
  try {
    return decodeURIComponent(text);
  } catch {
    fail('invalid', `${whereAt(where)}the SRT URI query has an invalid percent escape in ${JSON.stringify(text)}`);
  }
};

/**
 * An `srt://host:port?key=value` URI, checked: the scheme, a host (empty only for a listener, which binds
 * every interface) and a port, then every query key against `SRT_URI_KEYS` and its value against the type
 * that key takes. A bare key is an error, never a GStreamer crash. Returns
 * `{ host, port, query }`, where `query` is a Map of the decoded values (the last one wins for a repeated key).
 */
export function parseSrtUri(raw, where = '') {
  const at = whereAt(where);
  const text = String(raw ?? '').trim();
  const m = /^srt:\/\/([^/?#]*)(\?[^#]*)?(#.*)?$/i.exec(text);
  if (!m) fail('invalid', `${at}${JSON.stringify(text)} is not an srt:// URI of the form srt://host:port?key=value`);
  const authority = m[1];
  if (authority.includes('@')) fail('invalid', `${at}an srt URI has no user name or password`);
  let host;
  let portText;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0 || authority[end + 1] !== ':') fail('invalid', `${at}the srt URI ${JSON.stringify(text)} has no [address]:port`);
    host = authority.slice(1, end);
    portText = authority.slice(end + 2);
    if (!/^[0-9a-f:.]+$/i.test(host)) fail('invalid', `${at}${JSON.stringify(host)} is not an IPv6 address`);
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon < 0) fail('invalid', `${at}the srt URI ${JSON.stringify(text)} has no port (write srt://host:port)`);
    host = authority.slice(0, colon);
    portText = authority.slice(colon + 1);
    if (host.includes(':')) fail('invalid', `${at}wrap an IPv6 address in brackets: srt://[address]:port`);
  }
  if (!/^\d{1,5}$/.test(portText)) fail('invalid', `${at}the srt URI ${JSON.stringify(text)} has no numeric port (write srt://host:port)`);
  const port = Number(portText);
  if (port < 1 || port > 65535) fail('invalid', `${at}the srt URI port ${port} is not 1–65535`);
  const query = new Map();
  for (const segment of (m[2]?.slice(1) ?? '').split('&')) {
    if (!segment) continue;
    const eq = segment.indexOf('=');
    if (eq < 0) {
      const key = decodeQuery(segment, where);
      const named = SRT_URI_KEYS.includes(key) ? `"${key}"` : 'a query parameter';
      fail('invalid', `${at}the SRT URI ${named} has no value (write key=<value>); GStreamer's SRT elements crash on a key without "="`);
    }
    const key = decodeQuery(segment.slice(0, eq), where);
    if (!SRT_URI_KEYS.includes(key)) fail('invalid', `${at}${JSON.stringify(key)} is not an SRT URI option`);
    const value = decodeQuery(segment.slice(eq + 1), where);
    const bad = (why) => fail('invalid', `${at}the SRT URI option ${key}=${JSON.stringify(value)} ${why}`);
    if (key === 'mode' && !SRT_MODES.includes(value)) bad(`is not ${SRT_MODES.join(', ')}`);
    if (key === 'latency' && !/^\d{1,10}$/.test(value)) bad('is not a number of milliseconds');
    if (key === 'latency' && Number(value) > 2147483647) bad('is above 2147483647 ms');
    if (key === 'pbkeylen' && ![0, ...SRT_PBKKEYLENS].map(String).includes(value)) bad(`is not ${SRT_PBKKEYLENS.join(', ')}`);
    if (key === 'passphrase' && value && (value.length < SRT_PASSPHRASE_MIN || value.length > SRT_PASSPHRASE_MAX)) {
      bad(`is ${value.length} characters; libsrt takes ${SRT_PASSPHRASE_MIN} to ${SRT_PASSPHRASE_MAX}`);
    }
    if (SRT_INTEGER_KEYS.has(key) && !/^-?\d+$/.test(value)) bad('is not an integer');
    if (SRT_BOOLEAN_KEYS.has(key) && !/^(0|1|true|false)$/i.test(value)) bad('is not 0, 1, true or false');
    if ((key === 'congestion' || key === 'transtype') && !/^(live|file)$/i.test(value)) bad('is not live or file');
    query.set(key, value);
  }
  return { host, port, query };
}

/**
 * The SRT settings of a record and its URI: validates both and resolves `{ host, port, mode, latency,
 * passphrase, pbkeylen, query }`. `record` is the output or input record (its `mode`, `latency`,
 * `passphrase`, `pbkeylen` win over the URI's query); `where` prefixes a message (an output's id).
 * Throws GraphError `invalid` for a missing host/port, an unknown or valueless query key, a malformed value,
 * a mode that is not caller/listener/rendezvous, a passphrase outside 10–79 characters or a pbkeylen that is
 * not 16, 24 or 32.
 */
export function srtSettings(raw, record = {}, where = '') {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const parsed = parseSrtUri(raw, where);
  const mode = r.mode !== undefined && r.mode !== null ? r.mode : (parsed.query.get('mode') ?? 'caller');
  if (!SRT_MODES.includes(mode)) fail('invalid', `${at}srt mode ${JSON.stringify(mode)} is not ${SRT_MODES.join(', ')}`);
  // GStreamer opens a sink with no host as a listener whatever its mode says; refuse the ambiguity instead
  // (a listener uses the empty host on purpose: it binds every interface).
  if (!parsed.host && mode !== 'listener') fail('invalid', `${at}a ${mode} srt URI needs a host; only a listener may bind every interface (srt://:port?mode=listener)`);
  const latency = r.latency !== undefined && r.latency !== null ? latencyMs(r) : parsed.query.has('latency') ? Number(parsed.query.get('latency')) : SRT_DEFAULT_LATENCY;
  if (!Number.isInteger(latency) || latency < 0 || latency > 2147483647) {
    fail('invalid', `${at}srt latency ${JSON.stringify(r.latency ?? latency)} is not a time from 0 to 2147483 seconds`);
  }
  if (r.passphrase !== undefined && r.passphrase !== null && typeof r.passphrase !== 'string') {
    fail('invalid', `${at}an srt passphrase is a string`);
  }
  const passphrase = typeof r.passphrase === 'string' ? r.passphrase : (parsed.query.get('passphrase') ?? '');
  if (passphrase && (passphrase.length < SRT_PASSPHRASE_MIN || passphrase.length > SRT_PASSPHRASE_MAX)) {
    fail('invalid', `${at}an srt passphrase is ${passphrase.length} characters; libsrt takes ${SRT_PASSPHRASE_MIN} to ${SRT_PASSPHRASE_MAX}`);
  }
  const pbkeylen = r.pbkeylen !== undefined && r.pbkeylen !== null ? r.pbkeylen : parsed.query.has('pbkeylen') ? Number(parsed.query.get('pbkeylen')) : 0;
  if (![0, ...SRT_PBKKEYLENS].includes(pbkeylen)) fail('invalid', `${at}srt pbkeylen ${JSON.stringify(pbkeylen)} is not ${SRT_PBKKEYLENS.join(', ')}`);
  for (const field of ['autoReconnect', 'waitForConnection']) {
    if (r[field] !== undefined && typeof r[field] !== 'boolean') fail('invalid', `${at}the srt option ${field} is not a boolean`);
  }
  return { host: parsed.host, port: parsed.port, query: parsed.query, mode, latency, passphrase, pbkeylen };
}

/**
 * A calling `srtsink` gets a bounded leaky queue of its own: a missing peer blocks the sink in
 * `render` (it waits for its connection and retries), and the queue drops the oldest media instead of
 * holding the output's pipeline or growing without bound. It is bounded by time only — `latency + 2 s`, at
 * least 3 s — because only time can be set so that it never binds while the sink is connected and keeping
 * up; buffer and byte caps would drop a healthy stream at some bitrates and not others. A listener keeps the
 * direct link (`wait-for-connection=false` keeps it from blocking).
 *
 * The connection options go in the URI, not on the element: `gst_srt_object_set_uri` resets each option the
 * URI does not name to its default, and the engine sets an element's properties alphabetically, so `uri`
 * (last) would wipe a `mode`/`latency`/`passphrase`/`pbkeylen` property set before it. The URI carries the
 * effective values and the element parses them in one go.
 */
function srtOutput(raw, record, where = '') {
  const srt = srtSettings(raw, { ...record, mode: srtModeOf(record) }, where);
  const uri = withQuery(withoutQuery(raw, SRT_RECORD_KEYS), {
    mode: srt.mode !== 'caller' ? srt.mode : undefined,
    latency: srt.latency !== SRT_DEFAULT_LATENCY ? srt.latency : undefined,
    passphrase: srt.passphrase || undefined,
    pbkeylen: srt.pbkeylen || undefined,
  });
  const sink = { uri };
  if (record.autoReconnect === false) sink['auto-reconnect'] = false;
  if (srt.mode === 'listener' && record.waitForConnection !== true) sink['wait-for-connection'] = false;
  // A caller (or rendezvous) keeps wait-for-connection at its default true: from GStreamer 1.24 on, a
  // calling sink with it false spins at 100 % CPU while it connects, and the queue above absorbs the wait.
  const queue = srt.mode === 'listener' ? null : { leaky: 'downstream', 'max-size-buffers': 0, 'max-size-bytes': 0, 'max-size-time': srtQueueTime(srt.latency) };
  return { sink, queue };
}

// ── NDI ──

/**
 * NDI is the LAN video transport of gst-plugin-ndi (`ndisrc`, `ndisrcdemux`, `ndisinkcombiner`, `ndisink`).
 * The recipe is Strom's `blocks/builtin/ndi.rs` (commit b06d0a9): a source is found by its NDI name or by its
 * `url-address`, and a sink publishes under its NDI name. `bandwidth` is the element's receive mode: 100
 * highest, 10 audio only, -10 metadata only (gst-inspect ndisrc: Integer -10..100, default 100).
 */
export const NDI_TIMEOUT_MS = 5000;
export const NDI_CONNECT_TIMEOUT_MS = 10000;

/** `record.stream` (`audio_video` by default), or a GraphError naming the record. */
/**
 * A screen output's settings: `{ display, mode, width, height, sound }`. `display` is the monitor (../monitors.js): its
 * id, or its place in the engine's `gst/status` field `display.screens` (0 by default). `screenMode` is `fullscreen` (the default) or `window`, whose
 * size is `width`×`height` (1280×720 by default). `sound` plays the channel's mix on the machine's default
 * audio device too.
 */
export function screenSettings(record, where = '') {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const display = checkedDisplay(r.display ?? OUTPUT_DEFAULTS.display, OUTPUT_FIELDS.display, at);
  const mode = r.screenMode ?? OUTPUT_DEFAULTS.screenMode;
  if (!SCREEN_OUTPUT_MODES.includes(mode)) fail('invalid', `${at}screenMode ${JSON.stringify(mode)} is not ${SCREEN_OUTPUT_MODES.join(' or ')}`);
  const width = r.width ?? OUTPUT_DEFAULTS.width;
  const height = r.height ?? OUTPUT_DEFAULTS.height;
  for (const [field, value] of [['width', width], ['height', height]]) checkNumber(value, OUTPUT_FIELDS[field], `${at}${field}`);
  const sound = r.sound ?? OUTPUT_DEFAULTS.sound;
  if (typeof sound !== 'boolean') fail('invalid', `${at}sound ${JSON.stringify(sound)} is not true or false`);
  return { display, mode, width, height, sound };
}

function checkedDisplay(display, { maxLength }, at) {
  const ok = typeof display === 'string' ? display !== '' && display.length <= maxLength : Number.isInteger(display) && display >= 0 && display <= 0xffffffff;
  if (!ok) fail('invalid', `${at}display ${JSON.stringify(display)} is not a monitor's id or number (0 is the first)`);
  return display;
}

function streamMode(record, where) {
  const stream = record?.stream ?? STREAM_DEFAULT;
  if (!STREAM_MODES.includes(stream)) fail('invalid', `${whereAt(where)}stream ${JSON.stringify(stream)} is not ${STREAM_MODES.join(', ')}`);
  return stream;
}

/** What follows `ndi://` in an address, percent-encoded or not: a name, or for an input also a network address. */
function ndiName(uri, where, example) {
  let text = uri.replace(/^ndi:\/\//i, '').trim();
  try {
    text = decodeURIComponent(text);
  } catch {} // a name with a percent sign of its own
  if (!text) fail('invalid', `${whereAt(where)}an ndi address needs a name: ${example}`);
  return text;
}

/**
 * The sender an `ndi://` address names: `{ name }` for an NDI name (`HOST (Camera)`, as it is or percent-encoded), or
 * `{ url }` for a network address (`192.168.1.20:5961`), which finds a sender where multicast is blocked.
 */
function ndiSource(uri, where) {
  const text = ndiName(uri, where, 'ndi://HOST (Camera) or ndi://192.168.1.20:5961');
  return /^[^\s()]+:\d{1,5}$/.test(text) ? { url: text } : { name: text };
}

// ── DeckLink ──

/**
 * DeckLink is gst-plugins-bad's `decklink*` elements on Blackmagic's Desktop Video driver. The modes are the
 * plugin's `GstDecklinkModes` nicks (gst-inspect decklinkvideosrc 1.28.9), `videoFormat` its
 * `GstDecklinkVideoFormat` nicks and `connection` its video `GstDecklinkConnection` nicks. The recipe is Strom's
 * `blocks/builtin/decklink.rs` (commit b06d0a9): the video source/sink is always created, because the audio
 * element needs it on the same device; audio-only drains the source or feeds the sink black frames.
 */
/** The mode of an audio-only output's black filler (the output's own default mode). */
export const DECKLINK_AUDIO_ONLY_MODE = DECKLINK_DEFAULT_OUTPUT_MODE;

/** `videoFormat` nick → the raw format a capsfilter pins for the sink (none for `auto`: the card negotiates). */
const DECKLINK_FORMAT_CAPS = Object.freeze({ '8bit-yuv': 'UYVY', '10bit-yuv': 'v210', '8bit-argb': 'ARGB', '8bit-bgra': 'BGRA', '10bit-rgb': 'r210' });

/** The frame rate of a DeckLink mode nick, as a caps fraction; null for `auto` and a nick not in the table. */
export function decklinkFramerate(mode) {
  const m = /^(?:.*?)([pi])(\d+)$/.exec(String(mode ?? ''));
  const suffix = m?.[1];
  const rate = m?.[2];
  const table = {
    2398: '24000/1001',
    24: '24/1',
    25: '25/1',
    2997: '30000/1001',
    30: '30/1',
    50: suffix === 'i' ? '25/1' : '50/1',
    5994: suffix === 'i' ? '30000/1001' : '60000/1001',
    60: suffix === 'i' ? '30/1' : '60/1',
  };
  if (rate && table[rate]) return table[rate];
  if (mode === 'ntsc' || mode === 'ntsc-widescreen') return '30000/1001';
  if (mode === 'ntsc2398' || mode === 'ntsc2398-widescreen') return '24000/1001';
  if (mode === 'pal' || mode === 'pal-widescreen') return '25/1';
  if (mode === 'ntsc-p' || mode === 'ntsc-p-widescreen') return '60000/1001';
  if (mode === 'pal-p' || mode === 'pal-p-widescreen') return '50/1';
  return null;
}

/** The interlace mode a DeckLink mode nick asks for; null for `auto` (the card decides). */
export function decklinkInterlace(mode) {
  if (mode === 'ntsc' || mode === 'ntsc2398' || mode === 'pal' || mode === 'ntsc-widescreen' || mode === 'ntsc2398-widescreen' || mode === 'pal-widescreen') return 'interleaved';
  if (mode === 'ntsc-p' || mode === 'pal-p' || mode === 'ntsc-p-widescreen' || mode === 'pal-p-widescreen') return 'progressive';
  if (mode === 'auto') return null;
  const name = String(mode);
  if (/^(?:.*?)i\d+$/.test(name)) return 'interleaved';
  if (/^(?:.*?)p\d+$/.test(name)) return 'progressive';
  return null;
}

/** The video caps a DeckLink output pins before the sink: its format, the mode's rate and interlace. */
function decklinkCaps(mode, videoFormat) {
  const caps = ['video/x-raw'];
  if (DECKLINK_FORMAT_CAPS[videoFormat]) caps.push(`format=${DECKLINK_FORMAT_CAPS[videoFormat]}`);
  const rate = decklinkFramerate(mode);
  if (rate) caps.push(`framerate=${rate}`);
  const interlace = decklinkInterlace(mode);
  if (interlace) caps.push(`interlace-mode=${interlace}`);
  return caps.join(',');
}

/** The audio input connection a video connection implies: SDI/HDMI/optical carry embedded audio; else auto. */
const decklinkAudioConnection = (connection) => (['sdi', 'hdmi', 'optical-sdi'].includes(connection) ? 'embedded' : 'auto');

/**
 * Refuses a DeckLink record whose card is not in `gst/devices` when the list has entries: the device monitor
 * sees the DeckLink provider's cards as `decklinkvideosrc`/`decklinkaudiosrc` elements. An empty list means the
 * monitor has not reported yet, so the element gets its chance instead. This is what turns "no card" into
 * `unavailable` before a pipeline is built; a card that disappears later is the element's own error (retry).
 */
function requireDecklinkDevice(devices, deviceNumber, where) {
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) return;
  const cards = list.filter((d) => isObj(d) && (d.element === 'decklinkvideosrc' || d.element === 'decklinkaudiosrc'));
  if (!cards.length) {
    fail('unavailable', `${where}: no DeckLink card in gst/devices (device ${deviceNumber} is not present); connect the card or install the Blackmagic Desktop Video driver`, 'decklink-runtime');
  }
  const present = cards.some((d) => {
    const number = isObj(d.props) ? d.props['device-number'] : undefined;
    return number === undefined || number === null || Number(number) === deviceNumber;
  });
  if (!present) fail('unavailable', `${where}: DeckLink device ${deviceNumber} is not in gst/devices; choose a connected card`, 'decklink-runtime');
}

/**
 * The settings of a DeckLink record: `{ stream, deviceNumber, mode, videoFormat, connection, audioChannels,
 * keyer }`. `output` adds `keyer`; an input ignores it. The values are the plugin's
 * nicks/enums, so an invalid one is refused here and never reaches `gst_element_set_property`.
 */
export function decklinkSettings(record, { output = false, where = '' } = {}) {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const stream = streamMode(r, where);
  const deviceNumber = r.deviceNumber ?? (output ? OUTPUT_DEFAULTS.deviceNumber : INPUT_DEFAULTS.deviceNumber);
  if (!Number.isInteger(deviceNumber) || deviceNumber < 0) {
    fail('invalid', `${at}decklink deviceNumber ${JSON.stringify(deviceNumber)} is not a whole number from 0`);
  }
  const defaults = output ? OUTPUT_DEFAULTS : INPUT_DEFAULTS;
  const mode = r.decklinkMode ?? defaults.decklinkMode;
  if (!DECKLINK_MODES.includes(mode)) fail('invalid', `${at}decklink mode ${JSON.stringify(mode)} is not a GstDecklinkModes nick`);
  const videoFormat = r.videoFormat ?? defaults.videoFormat;
  if (!DECKLINK_VIDEO_FORMATS.includes(videoFormat)) fail('invalid', `${at}decklink videoFormat ${JSON.stringify(videoFormat)} is not ${DECKLINK_VIDEO_FORMATS.join(', ')}`);
  const connection = r.connection ?? defaults.connection;
  if (!DECKLINK_CONNECTIONS.includes(connection)) fail('invalid', `${at}decklink connection ${JSON.stringify(connection)} is not ${DECKLINK_CONNECTIONS.join(', ')}`);
  const audioChannels = r.audioChannels ?? defaults.audioChannels;
  if (!DECKLINK_AUDIO_CHANNELS.includes(audioChannels)) fail('invalid', `${at}decklink audioChannels ${JSON.stringify(audioChannels)} is not ${DECKLINK_AUDIO_CHANNELS.join(', ')}`);
  const keyer = r.keyer ?? defaults.keyer ?? DECKLINK_KEYERS[0];
  if (!DECKLINK_KEYERS.includes(keyer)) fail('invalid', `${at}decklink keyer ${JSON.stringify(keyer)} is not ${DECKLINK_KEYERS.join(', ')}`);
  return { stream, deviceNumber, mode, videoFormat, connection, audioChannels, keyer: output ? keyer : 'off' };
}

/**
 * The factories a graph of `runtime` needs. A machine without the optional plugin reports them false (or does not
 * list them) in `gst/status` field `elements`; the record then cannot become a graph, but nothing crashes and the channel
 * keeps running. The message names the missing factory and the install, and `runtime` becomes the event code.
 */
function requireFactories(status, factories, runtime, where, hint) {
  const missing = factories.filter((factory) => status?.elements?.[factory] !== true);
  if (!missing.length) return;
  const optional = { 'ndi-runtime': 'NDI', 'decklink-runtime': 'DeckLink', 'text-runtime': 'Pango text', 'screen-runtime': 'local window', 'gl-runtime': 'OpenGL', 'screen-capture-runtime': 'screen capture' }[runtime] ?? 'optional';
  fail('unavailable', `${where}: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not installed (no ${optional} runtime); install ${hint}, or disable this record`, runtime);
}

// ── encoders ──

/**
 * The encoders, each with how its properties are written. `bitrate: [prop, unit]` (`kbps` or `bps`; records hold
 * kbps), `keyint`: the property for "frames between keyframes", `props`: the fixed low-latency settings,
 * `software`: a CPU encoder. `preference` lists them per platform (`process.platform` names) in order.
 */
export const ENCODERS = Object.freeze({
  h264: Object.freeze({
    // gst-inspect vtenc_h264_hw: "realtime : Configure the encoder for realtime output" Boolean;
    // "allow-frame-reordering : Whether to allow frame reordering or not" Boolean;
    // "max-keyframe-interval : Maximum number of frames between keyframes (0 = auto)" Integer;
    // "bitrate : Target video bitrate in kbps (0 = auto)" Unsigned Integer.
    vtenc_h264_hw: { software: false, bitrate: ['bitrate', 'kbps'], keyint: 'max-keyframe-interval', props: { realtime: true, 'allow-frame-reordering': false } },
    // docs 1.28 nvh264enc: "bitrate" guint "Bitrate in kbit/sec (0 = automatic)"; "gop-size" gint "Number of frames
    // between intra frames (-1 = infinite)"; "bframes" guint; "rc-mode" GstNvEncoderRCMode (…cbr…);
    // "tune" GstNvEncoderTune (…ultra-low-latency…); "zerolatency" gboolean "Zero latency operation (no reordering delay)".
    nvh264enc: { software: false, bitrate: ['bitrate', 'kbps'], keyint: 'gop-size', props: { bframes: 0, 'rc-mode': 'cbr', tune: 'ultra-low-latency', zerolatency: true } },
    // docs 1.28 qsvh264enc: "bitrate" guint "Target bitrate in kbit/sec"; "gop-size" guint "Number of pictures within a
    // GOP"; "b-frames" guint; "rate-control" GstQsvH264EncRateControl (cbr, vbr, …).
    qsvh264enc: { software: false, bitrate: ['bitrate', 'kbps'], keyint: 'gop-size', props: { 'b-frames': 0, 'rate-control': 'cbr' } },
    // docs 1.28 mfh264enc: "bitrate" guint "Bitrate in kbit/sec"; "gop-size" gint "The number of pictures from one GOP
    // header to the next"; "bframes" guint; "rc-mode" GstMFH264EncRCMode (cbr, pcvbr, uvbr, qvbr); "low-latency" gboolean.
    mfh264enc: { software: false, bitrate: ['bitrate', 'kbps'], keyint: 'gop-size', props: { bframes: 0, 'rc-mode': 'cbr', 'low-latency': true } },
    // docs 1.28 vah264enc: "bitrate" guint "The desired bitrate expressed in kbps"; "key-int-max" guint "The maximal
    // distance between two keyframes"; "b-frames" guint; "rate-control" GstVaEncoderRateControl (cbr default).
    vah264enc: { software: false, bitrate: ['bitrate', 'kbps'], keyint: 'key-int-max', props: { 'b-frames': 0, 'rate-control': 'cbr' } },
    // gst-inspect x264enc: "tune : Preset name for non-psychovisual tuning options" Flags (0x4 zerolatency);
    // "speed-preset : Preset name for speed/quality tradeoff options" Enum (3 veryfast); "key-int-max : Maximal
    // distance between two key-frames" Unsigned Integer; "bitrate : Bitrate in kbit/sec" Unsigned Integer;
    // "bframes : Number of B-frames between I and P" Unsigned Integer.
    x264enc: { software: true, bitrate: ['bitrate', 'kbps'], keyint: 'key-int-max', props: { tune: 'zerolatency', 'speed-preset': 'veryfast', bframes: 0 } },
    // docs 1.28 openh264enc: "bitrate" guint "Bitrate (in bits per second)"; "gop-size" guint "Number of frames between
    // intra frames"; "rate-control" RC_MODES (quality, bitrate, buffer, off); "usage-type" EUsageType (camera, screen).
    openh264enc: { software: true, bitrate: ['bitrate', 'bps'], keyint: 'gop-size', props: { 'rate-control': 'bitrate', 'usage-type': 'camera' } },
  }),
  aac: Object.freeze({
    // gst-inspect avenc_aac: "bitrate : set bitrate (in bits/s)" Integer.
    avenc_aac: { software: true, bitrate: ['bitrate', 'bps'], props: {} },
    // docs 1.28 fdkaacenc: "bitrate" gint "Target Audio Bitrate. Only applicable if rate-control=cbr. (0 = fixed …)".
    fdkaacenc: { software: true, bitrate: ['bitrate', 'bps'], props: {} },
    // docs 1.28 voaacenc: "bitrate" gint "Target Audio Bitrate (bits per second)", 0–320000.
    voaacenc: { software: true, bitrate: ['bitrate', 'bps'], props: {} },
  }),
  opus: Object.freeze({
    // gst-inspect opusenc: "bitrate : Specify an encoding bit-rate (in bps)." Integer 4000–650000.
    opusenc: { software: true, bitrate: ['bitrate', 'bps'], props: {} },
  }),
  preference: Object.freeze({
    h264: Object.freeze({
      darwin: Object.freeze(['vtenc_h264_hw', 'x264enc', 'openh264enc']),
      win32: Object.freeze(['nvh264enc', 'qsvh264enc', 'mfh264enc', 'x264enc', 'openh264enc']),
      linux: Object.freeze(['nvh264enc', 'qsvh264enc', 'vah264enc', 'x264enc', 'openh264enc']),
    }),
    aac: Object.freeze(['avenc_aac', 'fdkaacenc', 'voaacenc']),
    opus: Object.freeze(['opusenc']),
  }),
});

/**
 * The platform of the engine as `process.platform` names it: `gst/status#platform` when the engine reports it,
 * else the older GPU-backend hint (metal → darwin, dx12 → win32, anything else → linux).
 */
export function platformOf(status) {
  return statusPlatform(status);
}

/** Whether `gst/status` reports a factory installed: `elements[name]` true, or listed in `encoders.video|audio`. */
export function hasElement(status, name) {
  if (status?.elements?.[name] === true) return true;
  const enc = status?.encoders;
  return !!(Array.isArray(enc?.video) && enc.video.includes(name)) || !!(Array.isArray(enc?.audio) && enc.audio.includes(name));
}

/**
 * The encoder for `codec` (`h264`, `aac`, `opus`): the first one in the platform's preference order that the
 * engine reports installed, with the software encoders first when the engine renders on a software adapter
 * (`gst/status` field `gpu.software`). `{ factory, ...entry }`, or null when none is installed.
 */
export function chooseEncoder(codec, status, platform = platformOf(status)) {
  const table = ENCODERS[codec];
  const pref = ENCODERS.preference[codec];
  if (!table || !pref) fail('invalid', `unknown codec "${codec}"`);
  let order = Array.isArray(pref) ? [...pref] : [...(pref[platform] ?? pref.linux)];
  if (status?.gpu?.software === true) order = [...order.filter((f) => table[f].software), ...order.filter((f) => !table[f].software)];
  const factory = order.find((f) => hasElement(status, f));
  return factory ? { factory, ...table[factory] } : null;
}

/** An encoder element with its properties: `bitrate` in kbps (the records' unit), `keyint` in frames. */
export function encoderElement(choice, { bitrate, keyint } = {}) {
  const props = { ...choice.props };
  if (bitrate != null) {
    const [prop, unit] = choice.bitrate;
    props[prop] = unit === 'bps' ? Math.round(bitrate * 1000) : Math.round(bitrate);
  }
  if (keyint != null && choice.keyint) props[choice.keyint] = Math.round(keyint);
  return el(choice.factory, props);
}

const needEncoder = (codec, status, platform) => {
  const choice = chooseEncoder(codec, status, platform);
  if (!choice) fail('no-encoder', `no ${codec} encoder is installed (${[...new Set(Object.values(ENCODERS.preference[codec]).flat())].join(', ')})`);
  return choice;
};


// ── inputs (playout=in=<i>) ──

/** The latency (ms) of an SRT or RTSP input that names none. */
const DEFAULT_LATENCY = 200;

/** The fallbacksrc timeouts (ns): no data for 2 s plus the latency switches to the dummy stream, restart 2 s later, never give up. */
export const INPUT_TIMEOUTS = Object.freeze({ timeout: 2000 * MS, restartTimeout: 2000 * MS, retryTimeout: FOREVER_NS });

const RTSP_SCHEMES = ['rtsp', 'rtspt', 'rtsps', 'rtspst'];

/** A stream record's address, `{ raw, scheme }`; `schemes` are the ones a refusal suggests. */
function streamAddress(record, where, schemes) {
  const raw = String(record?.uri ?? '').trim();
  if (!raw) fail('invalid', `${whereAt(where)}it needs an address in "uri"`);
  const scheme = streamScheme(raw);
  if (!scheme) fail('invalid', `${whereAt(where)}the address ${JSON.stringify(raw)} does not say how to connect; begin it with ${schemes}`);
  return { raw, scheme };
}

/**
 * A stream input, checked: `{ protocol, uri, latency, stream }`, where the address's scheme chooses the `protocol`
 * (`rtsp`, `ndi`, `srt`, or `other` for what fallbacksrc opens by itself) and with it the fields that count. `ndi` adds
 * its `source` and `bandwidth`.
 *
 * SRT takes its connection settings as URI query parameters (srtsrc reads `mode`, `latency`, `passphrase`, `pbkeylen`,
 * `streamid` from the URI: GST_DEBUG=srtobject:7 shows "Opening SRT socket with parameters: … latency=(int)321,
 * mode=listener, passphrase=…, streamid=…" for `srt://127.0.0.1:45991?latency=321&mode=listener&…`), so they are
 * validated and written into it; the record's fields win over the address's own. Any other address is opened as it is.
 */
export function streamSettings(input, where = 'stream input') {
  const at = whereAt(where);
  const { raw, scheme } = streamAddress(input, where, 'srt://, rtsp://, ndi://, udp://, rtmp:// or http://');
  const stream = streamMode(input, where);
  if (scheme === 'ndi') {
    const bandwidth = input.bandwidth ?? NDI_DEFAULT_BANDWIDTH;
    if (!Number.isInteger(bandwidth) || bandwidth < NDI_BANDWIDTH_MIN || bandwidth > NDI_BANDWIDTH_MAX) {
      fail('invalid', `${at}ndi bandwidth ${JSON.stringify(bandwidth)} is not a whole number from ${NDI_BANDWIDTH_MIN} to ${NDI_BANDWIDTH_MAX}`);
    }
    return { protocol: 'ndi', uri: raw, latency: null, stream, source: ndiSource(raw, where), bandwidth };
  }
  if (RTSP_SCHEMES.includes(scheme)) {
    return { protocol: 'rtsp', uri: raw, latency: latencyMs(input) ?? DEFAULT_LATENCY, stream };
  }
  if (scheme !== 'srt') return { protocol: 'other', uri: raw, latency: latencyMs(input) ?? null, stream };
  const named = parseSrtUri(raw, where).query.has('latency');
  const srt = srtSettings(
    raw,
    { mode: srtModeOf(input), latency: input.latency ?? (named ? undefined : DEFAULT_LATENCY / 1000), passphrase: input.passphrase, pbkeylen: input.pbkeylen },
    where,
  );
  const uri = withQuery(raw, { mode: srt.mode, latency: srt.latency, passphrase: srt.passphrase, pbkeylen: srt.pbkeylen || undefined, streamid: input.streamid });
  return { protocol: 'srt', uri, latency: srt.latency, stream };
}

// ── AES67 ──

/** An IPv4 address, as the AES67 SDP `c=` line writes it. */
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * An AES67 stream input, checked: `{ address, port, encoding, channels, sampleRate, payload, latency, multicastIface }`.
 * The fields are the SDP's: `c=` address (a multicast group, or `0.0.0.0` for unicast), `m=` port and `a=rtpmap` payload,
 * encoding (`L16`/`L24`), rate and channels. `latency` is the RTP jitter buffer in ms (10 by default).
 */
function aes67Settings(input, where = 'aes67 input') {
  const at = whereAt(where);
  const record = isObj(input) ? input : {};
  const address = String(record.address ?? AES67_DEFAULT.address).trim();
  if (!IPV4_RE.test(address)) fail('invalid', `${at}aes67 address ${JSON.stringify(record.address ?? address)} is not an IPv4 address (a multicast group, or 0.0.0.0 for unicast)`);
  const port = record.port ?? AES67_DEFAULT.port;
  checkNumber(port, INPUT_FIELDS.port, `${at}aes67 port`);
  const encoding = record.encoding ?? AES67_DEFAULT.encoding;
  if (!AES67_ENCODINGS.includes(encoding)) fail('invalid', `${at}aes67 encoding ${JSON.stringify(encoding)} is not ${AES67_ENCODINGS.join(' or ')}`);
  const channels = record.channels ?? AES67_DEFAULT.channels;
  checkNumber(channels, INPUT_FIELDS.channels, `${at}aes67 channels`);
  const sampleRate = record.sampleRate ?? AES67_DEFAULT.sampleRate;
  if (!AES67_SAMPLE_RATES.includes(sampleRate)) fail('invalid', `${at}aes67 sample rate ${JSON.stringify(sampleRate)} is not ${AES67_SAMPLE_RATES.join(', ')}`);
  const payload = record.payload ?? AES67_DEFAULT.payload;
  checkNumber(payload, INPUT_FIELDS.payload, `${at}aes67 payload type`);
  const latency = latencyMs(record) ?? AES67_DEFAULT.latency;
  if (!Number.isInteger(latency) || latency < 0) fail('invalid', `${at}aes67 latency ${JSON.stringify(record.latency)} is not a number of seconds from 0 up`);
  if (record.multicastIface !== undefined && record.multicastIface !== null && typeof record.multicastIface !== 'string') fail('invalid', `${at}aes67 multicastIface is not a string`);
  const multicastIface = typeof record.multicastIface === 'string' ? record.multicastIface.trim() : '';
  if (multicastIface && !/^[A-Za-z0-9_.:,-]+$/.test(multicastIface)) fail('invalid', `${at}aes67 multicastIface ${JSON.stringify(record.multicastIface)} is not a network interface name or comma-separated list`);
  return { address, port, encoding, channels, sampleRate, payload, latency, multicastIface };
}

/** The AES67 input: RTP PCM over UDP through the RTP jitter buffer and its L16/L24 depayloader. */
function aes67Pipeline(input, status, where) {
  const s = aes67Settings(input, where);
  requireFactories(status, RUNTIME_FACTORIES.input.aes67, 'aes67-runtime', where, 'GStreamer’s UDP and RTP plugins (gst-plugins-good: udpsrc, rtpjitterbuffer, rtpL16depay and rtpL24depay)');
  const caps = `application/x-rtp,media=audio,clock-rate=${s.sampleRate},encoding-name=${s.encoding},encoding-params=(string)${s.channels},channels=${s.channels},payload=${s.payload}`;
  const src = element('udpsrc', { address: s.address, port: s.port, ...(s.multicastIface ? { 'multicast-iface': s.multicastIface } : {}), caps });
  const jitter = element('rtpjitterbuffer', { latency: s.latency, mode: 'slave', 'drop-on-latency': true });
  const depay = s.encoding === 'L16' ? 'rtpL16depay' : 'rtpL24depay';
  return { pipeline: `${src} ! ${jitter} ! ${depay}`, has_video: false, has_audio: true, audio_channels: s.channels };
}

/** A short stable tag of a file path, used in a media input's source element name (a new file is a new decoder). */
function fileTag(file) {
  let hash = 2166136261;
  const text = String(file);
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * The graph of input `id` (`playout/input/<i>`): its video at intersink `in=<i>=v`, its audio at `in=<i>=a`.
 * - `stream`: a network stream; the scheme of its address (`uri`) chooses the source, and `stream` drops one branch:
 *   `rtsp://` is rtspsrc itself: the record's latency (200 ms by default), a decodebin on each stream, and the
 *   transport as `protocols`. `ndi://` is ndisrc → ndisrcdemux, its `video`/`audio` sometimes pads into `in=<i>=v|a`;
 *   `bandwidth` is its receive mode. Every other one is fallbacksrc (reconnects, a dummy stream while the source is away).
 * - `aes67`: RTP PCM audio (`udpsrc` → `rtpjitterbuffer` → `rtpL16depay`/`rtpL24depay`), audio only, its channel count
 *   carried on the producer's `=a` output.
 * - `device`: the device's element with its props, from `devices` (`gst/devices`), by the record's `device` id.
 * - `decklink`: decklinkvideosrc (always, also for audio-only, drained to a fakesink) and decklinkaudiosrc on the
 *   same device; `stream` drops one branch. See `decklinkSettings`.
 * - `screen`: a display or window of the engine's machine (`display`, `window`, `cursor`, `frameRate`, `region`):
 *   `avfvideosrc capture-screen=true` on macOS, `d3d11screencapturesrc` on Windows (window-handle with WGC), or
 *   `ximagesrc` on Linux/X11. Video only; the engine attaches silence for a layer's audio branch.
 * - `page`: a browser page (`pageUrl`, `width`, `height`, `frameRate`) through the engine's `pagesrc`, e.g. an
 *   OGraf renderer output, with its alpha and its sound (silence while it plays none).
 * - `media`: a media channel's file (`channel`), through `uridecodebin3`; the channel's `live` record also becomes
 *   the input graph's transport (`opts.live`, `opts.hasAudio`), so the engine holds the last frame at EOS or loops.
 *   A still image has no transport: `imagefreeze` makes its one frame a live stream, and a blank still is black.
 *   An audio file (MP3) decodes into `in=<i>=a` with a black picture on `in=<i>=v`.
 * - `color`: a solid color (`color`) from a live `videotestsrc` (a 16:9 frame, so the Multiview shows a full
 *   picture), plus silence at `in=<i>=a` for a layer's audio branch.
 * - `shader`: an ISF shader (`shader`, read by the backend: `opts.shader`) drawn on the GPU at `width`×`height` and `frameRate`.
 *   Its parameters (`params`) are uniforms of the running graph (`inputUniforms`), so they change nothing here.
 * - `text`: plain text (`text`, line breaks kept) in a Pango font (`font`), aligned (`align`) and colored
 *   (`color`), through `dataurisrc` → `textrender`; `imagefreeze` repeats the rendered frame as a live ARGB
 *   stream with a transparent background, so a layer shows the text over what is beneath it. No sound.
 */
/**
 * The capture modes a device's caps offer, as `1920x1080@30` / `1920x1080` strings: 16:9 modes first, then
 * the largest and fastest. A mode is only listed when its framerate is a whole number (the capture-mode field's
 * grammar); ranges and fractional NTSC rates are skipped.
 */
export function deviceModes(caps) {
  const modes = new Map();
  for (const text of Array.isArray(caps) ? caps : []) {
    const w = /(?:^|,)\s*width=(?:\(int\))?(\d+)/.exec(String(text));
    const h = /(?:^|,)\s*height=(?:\(int\))?(\d+)/.exec(String(text));
    if (!w || !h) continue;
    const width = Number(w[1]);
    const height = Number(h[1]);
    if (!(width > 0) || !(height > 0)) continue;
    const f = /(?:^|,)\s*framerate=(?:\(fraction\))?(\d+)\/(\d+)/.exec(String(text));
    let fps = null;
    if (f) {
      const value = Number(f[1]) / Number(f[2]);
      if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) continue;
      fps = value;
    }
    const key = `${width}x${height}${fps ? `@${fps}` : ''}`;
    modes.set(key, { width, height, fps, wide: Math.abs(width / height - 16 / 9) < 0.02 });
  }
  return [...modes]
    .sort(([, a], [, b]) => Number(b.wide) - Number(a.wide) || b.width * b.height - a.width * a.height || (b.fps ?? 0) - (a.fps ?? 0))
    .map(([key]) => key);
}

/** A window handle as a decimal or 0x-hex id: a BigInt, so a 64-bit HWND survives. */
function windowId(text, where, what) {
  const value = String(text ?? '').trim();
  const m = /^(?:0x([0-9a-f]+)|([0-9]+))$/i.exec(value);
  if (!m) fail('invalid', `${whereAt(where)}${what} ${JSON.stringify(text)} is not a decimal or 0x hexadecimal window id`);
  const id = BigInt(m[1] !== undefined ? `0x${m[1]}` : m[2]);
  if (id <= 0n || id > 0xffffffffffffffffn) fail('invalid', `${whereAt(where)}${what} ${JSON.stringify(text)} is not a window id from 1 to 2^64-1`);
  return id;
}

/**
 * The settings of a screen or window capture input (`kind: "screen"`): `{ display, window, cursor, frameRate,
 * region }`. `display` is the engine machine's monitor, as for a screen output; `window` names a window instead (a handle
 * on Windows, an X11 id or title on Linux; macOS captures a display only); `region` is an optional
 * `{ x, y, width, height }` crop of the display (0 width and height mean the whole display). A window and a
 * region cannot be combined.
 */
export function screenInputSettings(record, where = '') {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const display = checkedDisplay(r.display ?? INPUT_DEFAULTS.display, INPUT_FIELDS.display, at);
  const cursor = r.cursor ?? INPUT_DEFAULTS.cursor;
  if (typeof cursor !== 'boolean') fail('invalid', `${at}cursor ${JSON.stringify(cursor)} is not true or false`);
  let window = '';
  if (r.window !== undefined && r.window !== null) {
    if (typeof r.window !== 'string') fail('invalid', `${at}a screen input "window" is a string (a handle, id or title)`);
    window = r.window.trim();
    const { maxLength } = INPUT_FIELDS.window;
    if (window.length > maxLength) fail('invalid', `${at}a screen input "window" is longer than ${maxLength} characters`);
  }
  const frameRate = r.frameRate ?? INPUT_DEFAULTS.frameRate;
  checkNumber(frameRate, INPUT_FIELDS.frameRate, `${at}frameRate`);
  const region = {};
  for (const [name, field] of [['x', 'regionX'], ['y', 'regionY'], ['width', 'regionWidth'], ['height', 'regionHeight']]) {
    const value = r[field] ?? INPUT_DEFAULTS[field];
    checkNumber(value, INPUT_FIELDS[field], `${at}${field}`);
    region[name] = value;
  }
  const hasRegion = region.x > 0 || region.y > 0 || region.width > 0 || region.height > 0;
  if (hasRegion) {
    if (!(region.width > 0) || !(region.height > 0)) fail('invalid', `${at}a screen region needs regionWidth and regionHeight above 0`);
    if (window) fail('invalid', `${at}a screen input captures a window or a region, not both: clear "window" or the region`);
  }
  return { display, window: window || null, cursor, frameRate, region: hasRegion ? region : null };
}

/** The screen/window capture source pipeline of the engine's platform. */
function screenCapturePipeline(input, status, fallbackPlatform, where) {
  const s = screenInputSettings(input, where);
  const at = whereAt(where);
  const platform =
    status && Object.hasOwn(SCREEN_CAPTURE_FACTORIES, status.platform)
      ? status.platform
      : fallbackPlatform && Object.hasOwn(SCREEN_CAPTURE_FACTORIES, fallbackPlatform)
        ? fallbackPlatform
        : platformOf(status);
  const factory = SCREEN_CAPTURE_FACTORIES[platform];
  if (!factory) fail('unsupported', `${at}screen capture is not supported on platform ${JSON.stringify(platform)}`);
  requireFactories(status, [factory], 'screen-capture-runtime', where, SCREEN_CAPTURE_HINTS[platform]);
  const fps = element('capsfilter', { caps: `video/x-raw,framerate=${fraction(s.frameRate)}` });
  const screens = monitorsOf(status);
  const monitor = monitorAt(screens, s.display);
  // Another monitor than the chosen one is never captured: it may show what nobody should see.
  if (!monitor && !s.window && (screens.length || typeof s.display === 'string')) {
    fail('unavailable', `${at}the monitor ${JSON.stringify(monitorName(s.display))} is not connected`, 'monitor');
  }
  if (platform === 'darwin') {
    if (s.window) fail('unsupported', `${at}macOS screen capture captures a display, not one window; leave "window" empty and crop the display with region`);
    const captureIndex = Number.isInteger(monitor?.captureIndex) ? monitor.captureIndex : (monitor?.index ?? s.display);
    const values = { 'capture-screen': true, 'capture-screen-cursor': s.cursor, 'device-index': captureIndex };
    if (s.region) {
      Object.assign(values, {
        'screen-crop-x': s.region.x,
        'screen-crop-y': s.region.y,
        'screen-crop-width': s.region.width,
        'screen-crop-height': s.region.height,
      });
    }
    return { pipeline: `${element('avfvideosrc', values)} ! ${fps}`, has_video: true, has_audio: false };
  }
  if (platform === 'win32') {
    if (s.window) {
      const handle = windowId(s.window, where, 'window handle');
      return {
        pipeline: `${element('d3d11screencapturesrc', { 'capture-api': 'wgc', 'window-handle': handle, 'show-cursor': s.cursor })} ! ${fps}`,
        has_video: true,
        has_audio: false,
      };
    }
    const values = { 'monitor-index': s.display, 'show-cursor': s.cursor };
    if (s.region) Object.assign(values, { 'crop-x': s.region.x, 'crop-y': s.region.y, 'crop-width': s.region.width, 'crop-height': s.region.height });
    return { pipeline: `${element('d3d11screencapturesrc', values)} ! ${fps}`, has_video: true, has_audio: false };
  }
  // Linux: ximagesrc over X11 (XWayland included). It captures one X display or window, not one monitor.
  if (s.display !== 0) fail('unsupported', `${at}ximagesrc captures the whole X display; leave display 0 and crop it with region`);
  const values = { 'use-damage': false, 'show-pointer': s.cursor };
  if (s.window) {
    if (/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(s.window)) values.xid = windowId(s.window, where, 'window id');
    else values.xname = s.window;
  } else if (s.region) {
    values.startx = s.region.x;
    values.starty = s.region.y;
    values.endx = s.region.x + s.region.width - 1;
    values.endy = s.region.y + s.region.height - 1;
  }
  return { pipeline: `${element('ximagesrc', values)} ! ${fps}`, has_video: true, has_audio: false };
}

export function inputRecordProblem(record) {
  if (!isObj(record)) return null;
  try {
    if (record.kind === 'custom') {
      if (typeof record.pipeline !== 'string' || !record.pipeline.trim()) fail('invalid', 'a custom input needs a "pipeline"');
    } else if (record.kind === 'stream') streamSettings(record);
    else if (record.kind === 'aes67') aes67Settings(record);
    else if (record.kind === 'decklink') decklinkSettings(record, { where: 'decklink input' });
    else if (record.kind === 'screen') screenInputSettings(record, 'screen input');
    else if (record.kind === 'page') pageUrl(record.pageUrl, 'http://localhost');
    else if (record.kind === 'media') {
      // The media channel the input follows; the file and the transport come from `media/<channel>/live`.
      if (typeof record.channel !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(record.channel)) {
        fail('invalid', 'a media input needs a media channel id in "channel"');
      }
    } else if (record.kind === 'color') {
      // The solid color the input produces; `rgba` refuses a malformed value before a graph is built.
      if (typeof record.color !== 'string' || !record.color) fail('invalid', 'a color input needs a color in "color"');
      rgba(record.color);
    } else if (record.kind === 'shader') {
      if (typeof record.shader !== 'string' || !record.shader) fail('invalid', 'a shader input needs a file in "shader"');
      if (record.params !== undefined && !isObj(record.params)) fail('invalid', 'the "params" of a shader input are an object of values by name');
    } else if (record.kind === 'text') {
      // The text, its Pango font and alignment, and the color the markup span uses. An empty text is a
      // transparent frame, not an invalid record: the operator is still typing.
      if (record.text !== undefined && typeof record.text !== 'string') fail('invalid', 'a text input needs "text" as a string');
      if (record.font !== undefined && typeof record.font !== 'string') fail('invalid', 'a text input "font" is not a Pango font description');
      if (record.align !== undefined && !TEXT_ALIGNS.includes(record.align)) fail('invalid', `a text input alignment ${JSON.stringify(record.align)} is not ${TEXT_ALIGNS.join(', ')}`);
      if (record.color !== undefined) rgba(record.color);
    }
  } catch (err) {
    if (err instanceof GraphError) return err.message;
    throw err;
  }
  return null;
}

/** An RTMP output's `location`: its address with the record's stream key appended. */
function rtmpLocation(text, record, where = '') {
  const at = whereAt(where);
  if (/\s/.test(text)) fail('invalid', `${at}an rtmp address has no whitespace`);
  if (isOwnAddress(text)) fail('invalid', `${at}the rtmp address ${JSON.stringify(text)} names no server`);
  const key = String(record?.key ?? '').trim();
  if (/\s/.test(key)) fail('invalid', `${at}an rtmp stream key has no whitespace`);
  return key ? `${text.replace(/\/+$/, '')}/${key}` : text;
}

/** The path an RTSP address of this machine is served at, or null for the output's own (`/<c>/<o>`). */
function rtspMount(text, where = '') {
  const [, port, path] = /^[a-z]+:\/\/(?:\[::\]|0\.0\.0\.0)?(:\d*)?(.*)$/i.exec(text) ?? [];
  if (port) fail('invalid', `${whereAt(where)}leave the port out of ${JSON.stringify(text)}: the engine serves every RTSP output on its own port (8554 unless its settings say otherwise)`);
  if (!path || path === '/') return null;
  if (!/^(\/[a-z0-9._~-]+)+$/i.test(path)) fail('invalid', `${whereAt(where)}the path ${JSON.stringify(path)} is not made of letters, digits, ".", "_", "~", "-" and "/"`);
  return path;
}

/**
 * A stream output, checked: `{ protocol, stream, … }`, where the scheme of its address (`uri`) chooses the protocol, and
 * with it the fields that count: `srt` `{ sink, queue }`, `rtmp` `{ location }`, `ndi` `{ name }`, `udp` `{ host, port }`,
 * `rtsp` `{ location }` to publish to a server or `{ mount }` to be served by the engine.
 */
function streamOutput(record, where = 'stream output') {
  const at = whereAt(where);
  const schemes = 'srt://, rtsp://, ndi://, udp:// or rtmp://';
  const { raw, scheme } = streamAddress(record, where, schemes);
  const stream = streamMode(record, where);
  if (scheme === 'srt') return { protocol: 'srt', stream, ...srtOutput(raw, record, where) };
  if (scheme === 'rtmp' || scheme === 'rtmps') return { protocol: 'rtmp', stream, location: rtmpLocation(raw, record, where) };
  if (scheme === 'ndi') return { protocol: 'ndi', stream, name: ndiName(raw, where, 'ndi://Program') };
  if (RTSP_SCHEMES.includes(scheme)) return isOwnAddress(raw) ? { protocol: 'rtsp', stream, mount: rtspMount(raw, where) } : { protocol: 'rtsp', stream, location: raw };
  if (scheme === 'udp') {
    const [, host, rawPort] = /^udp:\/\/(\[[^\]]+\]|[^:/?#\s]+):(\d{1,5})\/?$/i.exec(raw) ?? [];
    const port = Number(rawPort);
    if (!host || isOwnAddress(raw) || !(port > 0 && port < 65536)) fail('invalid', `${at}a udp address names where to send: udp://239.0.0.1:5000`);
    return { protocol: 'udp', stream, host: host.replace(/^\[|\]$/g, ''), port };
  }
  return fail('invalid', `${at}a stream cannot be sent to ${scheme}://; use ${schemes}`);
}

/**
 * Why an output record's kind-specific fields cannot become a graph (a message), or null. It is the URL and
 * option check of `outputGraph` without the encoders or the engine status, so `writeProblem` (interface.js)
 * can refuse an invalid URI or NDI/DeckLink field at the write, with `event/playout/error` naming the record,
 * instead of only failing the graph later. Only the kinds `OUTPUT_KINDS` names are checked.
 */
export function outputRecordProblem(record) {
  if (!isObj(record)) return null;
  if (record.layers !== undefined) return '"layers" is not supported; an output carries the whole channel';
  try {
    if (record.kind === 'custom') {
      if (typeof record.pipeline !== 'string' || !record.pipeline.trim()) fail('invalid', 'a custom output needs a "pipeline"');
    } else if (record.kind === 'record') recordingPath(record, 'recording output');
    else if (record.kind === 'stream') streamOutput(record);
    else if (record.kind === 'decklink') decklinkSettings(record, { output: true, where: 'decklink output' });
    else if (record.kind === 'screen') screenSettings(record, 'screen output');
  } catch (err) {
    if (err instanceof GraphError) return err.message;
    throw err;
  }
  return null;
}

/**
 * The graph of output `o` of channel `c` (`playout/<c>/output/<o>`):
 * - `stream`: a network stream; the scheme of its address (`uri`) chooses the chain (`streamOutput`), and `stream` leaves
 *   out its picture or its sound:
 *   - `srt://`: H.264 + AAC → mpegtsmux → [leaky queue when calling] → srtsink (`uri`, `mode`
 *     caller|listener|rendezvous, `latency`, `passphrase`, `pbkeylen`, `auto-reconnect`, `wait-for-connection`);
 *   - `rtmp://`: H.264 + AAC → flvmux streamable → rtmp2sink `location` = `<uri>/<key>` (`async=false`, so an
 *     unreachable server is an error the engine retries instead of a pipeline stuck in PAUSED);
 *   - `rtsp://0.0.0.0/<path>`: a mount at that path (`/<c>/<o>` without one) on the engine's RTSP server, ending in
 *     `pay0` and `pay1`; any other host: H.264 + AAC → rtspclientsink `location`;
 *   - `udp://`: H.264 + AAC → mpegtsmux → udpsink;
 *   - `ndi://`: raw video/audio → `ndisinkcombiner` → `ndisink` under the address's name; no encoder;
 * - `screen`: a `{ type: 'screen' }` consumer: the engine shows the channel with `glimagesink` in a window it
 *   places on monitor `display` (full screen or `width`×`height`), with `sound` the mix on the default audio
 *   device; no encoder. Without a window server it is `unavailable`, code `window-server`;
 * - `decklink`: raw video → `decklinkvideosink` and audio → `decklinkaudiosink` (`deviceNumber`,
 *   `decklinkMode`, `videoFormat`, `audioChannels`, `keyer`); no encoder.
 * - `record`: H.264 + AAC → mpegtsmux → `filesink` at `file`, a path under the files root.
 * - `custom`: the operator's own chain, with `in_v`/`in_a` entry elements like every other consumer.
 * `opts.platform` picks the encoder table (default: from `gst/status`, `platformOf`); `opts.devices` is the
 * engine's `gst/devices` list, which a DeckLink output checks for its card.
 */

// ── the CasparCG primitives ─────────────────────────────────────────────────────────────

/** What a layer side can carry (a Producer's own pipeline, an input, a channel route or a color). */
export const OWN_GRAPH_TYPES = Object.freeze(['media', 'page']);
/** The producer types whose layer side carries audio into the channel. */
export const AUDIO_TYPES = Object.freeze(['media', 'input', 'page']);

/** The producer key and the `gst/producer/<id>` record; `audioChannels` is left out when the spec uses the stereo default. */
const producer = (id, pipeline, hasVideo, hasAudio, audioChannels) => ({
  key: `gst/producer/${id}`,
  value: { owner: OWNER, id, pipeline, has_video: hasVideo, has_audio: hasAudio, ...(audioChannels !== undefined ? { audio_channels: audioChannels } : {}) },
});

/** A browser page as a producer pipeline: the engine's `pagesrc`, with the page's alpha and sound. */
function pagePipeline(status, url, { width, height, fps }) {
  if (!status?.browser) fail('no-browser', 'the engine has no browser source: install gst-page on its machine (ext/gst/README.md "Web pages") and restart the engine');
  return element('pagesrc', { url, width, height, framerate: fps });
}

/** The pipeline of a network stream, by the protocol of its address. */
function streamPipeline(input, status, where) {
  const s = streamSettings(input, where);
  const has = { has_video: s.stream !== 'audio', has_audio: s.stream !== 'video' };
  if (s.protocol === 'rtsp') {
    const src = element('rtspsrc', { location: s.uri, latency: s.latency, protocols: input.transport === 'tcp' ? 'tcp' : 'udp+tcp', name: 'src' });
    if (has.has_video && has.has_audio) return { pipeline: `${src} src. ! decodebin name=dv src. ! decodebin name=da`, ...has };
    // One stream only: the camera still sends the other one, and rtspsrc stops with `not-linked` unless something takes
    // it. That sink is `async=false`, or a camera that has no other stream would never start.
    const [wanted, name, other] = has.has_video ? ['video', 'dv', 'audio'] : ['audio', 'da', 'video'];
    return { pipeline: `${src} src. ! application/x-rtp,media=${wanted} ! decodebin name=${name} src. ! application/x-rtp,media=${other} ! fakesink sync=false async=false`, ...has };
  }
  if (s.protocol === 'ndi') {
    requireFactories(status, RUNTIME_FACTORIES.input.ndi, 'ndi-runtime', where, 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
    const src = element('ndisrc', {
      ...(s.source.name ? { 'ndi-name': s.source.name } : { 'url-address': s.source.url }),
      bandwidth: s.bandwidth,
      timeout: NDI_TIMEOUT_MS,
      'connect-timeout': NDI_CONNECT_TIMEOUT_MS,
    });
    return { pipeline: `${src} ! ndisrcdemux name=d`, ...has };
  }
  const src = element('fallbacksrc', {
    uri: s.uri,
    timeout: INPUT_TIMEOUTS.timeout + (s.latency ?? 0) * MS,
    'restart-timeout': INPUT_TIMEOUTS.restartTimeout,
    'retry-timeout': INPUT_TIMEOUTS.retryTimeout,
    'restart-on-eos': true,
    ...(has.has_video ? {} : { 'enable-video': false }),
    ...(has.has_audio ? {} : { 'enable-audio': false }),
  });
  return { pipeline: src, ...has };
}

/** The pipeline of an input record, with the streams it carries. */
export function inputPipeline(input, status, devices = [], opts = {}) {
  const hasAudio = opts.hasAudio !== false;
  if (input.kind === 'custom') {
    const pipeline = String(input.pipeline ?? '').trim();
    if (!pipeline) fail('invalid', `input "${opts.id ?? ''}" has no "pipeline"`);
    return {
      pipeline,
      has_video: input.hasVideo !== false,
      has_audio: input.hasAudio === true,
    };
  }
  if (input.kind === 'stream') return streamPipeline(input, status, `input "${opts.id ?? ''}"`);
  if (input.kind === 'aes67') return aes67Pipeline(input, status, `input "${opts.id ?? ''}"`);
  if (input.kind === 'device') {
    const list = Array.isArray(devices) ? devices : [];
    const device = list.find((d) => isObj(d) && d.id === input.device);
    if (!device) fail('no-device', `input "${opts.id ?? ''}": no device "${input.device ?? ''}" in gst/devices`);
    if (typeof device.element !== 'string' || !device.element) fail('no-device', `device "${device.id}" names no element`);
    const cls = String(device.class ?? '');
    const mode = cls.startsWith('Video/') ? parseDeviceMode(input.deviceMode) : null;
    const caps = mode
      ? ` ! video/x-raw,width=${mode.width},height=${mode.height}${mode.frameRate ? `,framerate=${mode.frameRate}/1` : ''}`
      : '';
    return {
      pipeline: `${element(device.element, isObj(device.props) ? device.props : {})}${caps}`,
      has_video: cls.startsWith('Video/'),
      has_audio: cls.startsWith('Audio/'),
    };
  }
  if (input.kind === 'decklink') {
    const where = `input "${opts.id ?? ''}"`;
    const s = decklinkSettings(input, { where });
    const factories = [...RUNTIME_FACTORIES.input.decklink, ...(s.stream === 'video' ? [] : ['decklinkaudiosrc'])];
    requireFactories(status, factories, 'decklink-runtime', where, 'the Blackmagic Desktop Video driver and GStreamer’s DeckLink plugin (gst-plugins-bad)');
    requireDecklinkDevice(devices, s.deviceNumber, where);
    const video = element('decklinkvideosrc', {
      'device-number': s.deviceNumber,
      mode: s.mode,
      connection: s.connection,
      'video-format': s.videoFormat,
    });
    const audio = element('decklinkaudiosrc', {
      'device-number': s.deviceNumber,
      connection: decklinkAudioConnection(s.connection),
      channels: String(s.audioChannels),
    });
    if (s.stream === 'audio') {
      return { pipeline: `${video} ! fakesink sync=false async=false ${audio}`, has_video: false, has_audio: true };
    }
    if (s.stream === 'video') return { pipeline: video, has_video: true, has_audio: false };
    return { pipeline: `${video} ${audio}`, has_video: true, has_audio: true };
  }
  if (input.kind === 'screen') return screenCapturePipeline(input, status, opts.platform, `input "${opts.id ?? ''}"`);
  if (input.kind === 'page') {
    const url = pageUrl(input.pageUrl, status?.httpUrl || opts.httpUrl);
    const width = Number.isInteger(input.width) ? input.width : INPUT_DEFAULTS.width;
    const height = Number.isInteger(input.height) ? input.height : INPUT_DEFAULTS.height;
    const fps = fraction(input.frameRate ?? INPUT_DEFAULTS.frameRate);
    return { pipeline: pagePipeline(status, url, { width, height, fps }), has_video: true, has_audio: true };
  }
  if (input.kind === 'media') {
    const file = isObj(opts.live) ? opts.live.file : null;
    if (typeof file !== 'string' || !file) return null;
    const image = opts.live.itemKind === 'image' || mediaKindOfFile(file) === 'image';
    if (image && opts.live.blank === true) {
      return {
        pipeline: `${element('videotestsrc', { 'is-live': true, pattern: 'solid-color', 'foreground-color': colorArgb('#000000') })} ! video/x-raw,format=RGBA,width=320,height=180,framerate=60/1 ! queue name=out`,
        has_video: true,
        has_audio: false,
      };
    }
    const uri = studioFile(file);
    if (image) {
      return { pipeline: `uridecodebin3 uri="${uri}" ! imagefreeze is-live=true`, has_video: true, has_audio: false };
    }
    const { video, audio } = mediaCarries(opts.live);
    const kind = mediaItemKind(opts.live);
    const sound = kind === 'audio' || hasAudio;
    const has = { has_video: video, has_audio: audio && sound };
    // One stream of a video: a sink takes the other one, so that nothing waits for it.
    const other = !video && kind === 'video' ? 'video' : !audio && sound ? 'audio' : null;
    if (other) return { pipeline: `uridecodebin3 name=src uri="${uri}" src. ! ${other}/x-raw(ANY) ! fakesink sync=false async=false`, ...has };
    return { pipeline: `uridecodebin3 uri="${uri}"`, ...has };
  }
  if (input.kind === 'color') {
    return {
      pipeline: `${element('videotestsrc', { 'is-live': true, pattern: 'solid-color', 'foreground-color': colorArgb(input.color) })} ! video/x-raw,format=RGBA,width=320,height=180,framerate=${fraction(input.frameRate ?? INPUT_DEFAULTS.frameRate)} ! queue name=out`,
      has_video: true,
      has_audio: false,
    };
  }
  if (input.kind === 'shader') {
    // The file is read by the backend (shaders.js); its parameters are the graph's uniforms (`inputUniforms`), not part of it.
    if (!opts.shader) return null;
    const where = `input "${opts.id ?? ''}"`;
    if (opts.shader.error) fail('invalid', `${where}: ${opts.shader.error}`);
    requireFactories(status, RUNTIME_FACTORIES.input.shader, 'gl-runtime', where, 'the GStreamer OpenGL plugin (gst-plugins-base gl)');
    const width = Number.isInteger(input.width) ? input.width : INPUT_DEFAULTS.width;
    const height = Number.isInteger(input.height) ? input.height : INPUT_DEFAULTS.height;
    const es = /OpenGL ES/i.test(status?.gpu?.version ?? '');
    const code = { fragment: isfFragment(opts.shader.isf, { width, height, es }) };
    const vertex = isfVertex({ es });
    if (vertex) code.vertex = vertex;
    return {
      pipeline: `gltestsrc is-live=true pattern=black ! video/x-raw(memory:GLMemory),format=RGBA,width=${width},height=${height},framerate=${fraction(input.frameRate ?? INPUT_DEFAULTS.frameRate)} ! ${element('glshader', { name: 'shader', ...code })} ! gldownload ! queue name=out`,
      has_video: true,
      has_audio: false,
    };
  }
  if (input.kind === 'text') {
    // A static text buffer (`dataurisrc`) through Pango's `textrender`, then `imagefreeze` repeats the one
    // rendered frame as a live stream. The frame is ARGB with a transparent background, so a layer composites
    // the text over the layers below; textrender draws its own dark outline. A change to any field replaces the
    // producer (the engine rebuilds it), so a text edit is a take, not a live property.
    requireFactories(status, RUNTIME_FACTORIES.input.text, 'text-runtime', `input "${opts.id ?? ''}"`, 'GStreamer’s Pango text plugin (gst-plugins-base)');
    const width = Number.isInteger(input.width) ? input.width : INPUT_DEFAULTS.width;
    const height = Number.isInteger(input.height) ? input.height : INPUT_DEFAULTS.height;
    const fps = fraction(input.frameRate ?? INPUT_DEFAULTS.frameRate);
    const font = String(input.font ?? '').trim() || INPUT_DEFAULTS.font;
    const align = input.align ?? INPUT_DEFAULTS.align;
    if (!TEXT_ALIGNS.includes(align)) fail('invalid', `text input alignment ${JSON.stringify(align)} is not ${TEXT_ALIGNS.join(', ')}`);
    const { hex, alpha } = pangoColor(input.color ?? '#ffffff');
    const markup = `<span foreground="${hex}"${alpha}>${escapeMarkup(typeof input.text === 'string' && input.text ? input.text : ' ')}</span>`;
    const uri = `data:text/plain;charset=utf-8,${encodeURIComponent(markup)}`;
    return {
      pipeline: `${element('dataurisrc', { uri })} ! text/x-raw,format=pango-markup ! ${element('textrender', {
        'font-desc': font,
        halignment: align,
        'line-alignment': align,
      })} ! video/x-raw,format=ARGB,width=${width},height=${height},framerate=${fps} ! imagefreeze is-live=true ! queue name=out`,
      has_video: true,
      has_audio: false,
    };
  }
  fail('unsupported', `input "${opts.id ?? ''}": kind "${input.kind}" is not supported yet`);
}

/** The uniforms of a shader input's graph, `{ key, value }`, or null for another input and a shader that cannot run. */
export const inputUniforms = (id, input, shader) =>
  isObj(input) && input.kind === 'shader' && shader?.isf ? { key: `gst/producer/${inputProducerId(id)}/uniforms`, value: isfUniforms(shader.isf, input.params) } : null;

/** The `gst/producer/in=<i>` of an input, or null when it plays nothing (a media input with no file). */
export function inputProducer(id, input, status, devices = [], opts = {}) {
  if (!isObj(input)) fail('invalid', `input "${id}" has no record`);
  const made = inputPipeline(input, status, devices, { ...opts, id });
  if (!made) return [];
  return [{ ...producer(`in=${id}`, made.pipeline, made.has_video, made.has_audio, made.audio_channels), id }];
}

/** The `gst/producer/ly=<c>=<n>=<side>` of a layer side, or [] for a source that opens none. */
export function layerProducer(c, n, side, value, status, opts = {}) {
  if (side !== 'a' && side !== 'b') fail('invalid', `layer side "${side}" is not a or b`);
  if (!isObj(value) || !OWN_GRAPH_TYPES.includes(value.type)) return [];
  const id = `ly=${c}=${n}=${side}`;
  if (value.type === 'media') {
    const file = value.file;
    if (typeof file !== 'string' || !file) return [];
    return [
      {
        ...producer(id, `uridecodebin3 uri="${studioFile(file)}"`, true, opts.hasAudio !== false),
        id,
      },
    ];
  }
  // page
  const url = pageUrl(value.url, status?.httpUrl || opts.httpUrl);
  const ch = isObj(opts.channel) ? opts.channel : {};
  const width = value.width ?? ch.width ?? DEFAULT_CHANNEL.width;
  const height = value.height ?? ch.height ?? DEFAULT_CHANNEL.height;
  const fps = fraction(value.frameRate ?? ch.frameRate ?? DEFAULT_CHANNEL.frameRate);
  return [{ ...producer(id, pagePipeline(status, url, { width, height, fps }), true, true), id }];
}

/** A layer side's source as the ChannelSpec names it: `{ source, audio }`, or null. */
export function sideSource(c, n, side, value, opts = {}) {
  if (!isObj(value)) return null;
  if (value.type === 'input') {
    if (typeof value.input !== 'string' || !value.input) return null;
    return { source: `prod=in=${value.input}`, audio: true };
  }
  if (value.type === 'color') return { source: `color=${value.color}`, audio: false };
  if (value.type === 'route') {
    const name = opts.routeSource ? opts.routeSource(value) : null;
    return name ? { source: name, audio: false } : null;
  }
  if (OWN_GRAPH_TYPES.includes(value.type)) {
    return { source: `prod=ly=${c}=${n}=${side}`, audio: opts.hasAudio !== false };
  }
  return null;
}

/**
 * `gst/channel/<c>`: the Stage and Mixer. `layers` are `{ layer, sides: { a, b }, front }` records from
 * derive; only a side that carries something is in the spec.
 */
export function channelSpec(c, channel, layers, opts = {}) {
  if (!isObj(channel)) fail('invalid', `channel "${c}" has no record`);
  const width = channel.width ?? DEFAULT_CHANNEL.width;
  const height = channel.height ?? DEFAULT_CHANNEL.height;
  const rate = fraction(channel.frameRate ?? DEFAULT_CHANNEL.frameRate);
  const sampleRate = channel.sampleRate ?? DEFAULT_CHANNEL.sampleRate;
  const audioChannels = channel.audioChannels ?? DEFAULT_CHANNEL.audioChannels;
  const out = [];
  for (const layer of Array.isArray(layers) ? layers : []) {
    if (!isObj(layer) || !Number.isInteger(layer.layer) || layer.layer < 1) continue;
    const sides = {};
    for (const side of ['a', 'b']) {
      const made = sideSource(c, layer.layer, side, layer.sides?.[side], {
        ...opts,
        hasAudio: layer.hasAudio?.[side] !== false,
      });
      if (made) sides[side] = made;
    }
    if (!sides.a && !sides.b) continue;
    out.push({
      layer: layer.layer,
      front: layer.front === 'b' ? 'b' : 'a',
      ...(sides.a ? { a: sides.a } : {}),
      ...(sides.b ? { b: sides.b } : {}),
    });
  }
  return {
    key: `gst/channel/${c}`,
    value: {
      owner: OWNER,
      id: c,
      width,
      height,
      fps: rate,
      sample_rate: sampleRate,
      audio_channels: audioChannels,
      background: channel.background ?? DEFAULT_CHANNEL.background,
      layers: out,
      ...(opts.meter === false ? {} : { meter: `playout/${c}/@meter`, loudness: `playout/${c}/@loudness` }),
    },
  };
}

// ── consumers ──

/**
 * The encoded branches of an output, `[{ out, chain }]`: H.264 and AAC, or one of them when the record's `stream` says
 * so. `out` is where each ends (`vparse.`, `aparse.`).
 */
function encoded(status, platform, record, stream) {
  const v = isObj(record.video) ? record.video : {};
  const a = isObj(record.audio) ? record.audio : {};
  const encoder = (codec, options) => {
    const e = encoderElement(needEncoder(codec, status, platform), options);
    return props(e.props) ? `${e.factory} ${props(e.props)}` : e.factory;
  };
  const branches = [];
  if (stream !== 'audio') branches.push({ out: 'vparse.', chain: `videoconvert n-threads=2 name=in_v ! ${encoder('h264', { bitrate: v.bitrate ?? OUTPUT_DEFAULTS.video?.bitrate, keyint: v.keyint ?? OUTPUT_DEFAULTS.video?.keyint })} ! h264parse config-interval=-1 name=vparse` });
  if (stream !== 'video') branches.push({ out: 'aparse.', chain: `audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2 ! ${encoder('aac', { bitrate: a.bitrate ?? OUTPUT_DEFAULTS.audio?.bitrate })} ! aacparse name=aparse` });
  return branches;
}

/** Encoded branches into one element: the first makes it (`target`, which is named `name`), the others join it. */
const joined = (branches, target, name) => [...branches.map((b) => b.chain), ...branches.map((b, i) => `${b.out} ! ${i ? `${name}.` : target}`)].join(' ');

const MPEGTS = 'mpegtsmux alignment=7 name=mux';
/** Encoded branches through a muxer (named `mux`) into `tail`. */
const muxed = (branches, muxer, tail) => `${joined(branches, muxer, 'mux')} mux. ! ${tail}`;

/** The consumer of a stream output, by the protocol of its address: `{ type: 'pipeline', pipeline, mount? }`. */
function streamConsumer(c, o, record, status, platform) {
  const s = streamOutput(record);
  const pipeline = (text, extra = {}) => ({ type: 'pipeline', ...extra, pipeline: text });
  if (s.protocol === 'ndi') return pipeline(ndiPipeline(s, status));
  const branches = encoded(status, platform, record, s.stream);
  if (s.protocol === 'srt') return pipeline(muxed(branches, MPEGTS, [s.queue && element('queue', s.queue), element('srtsink', s.sink)].filter(Boolean).join(' ! ')));
  if (s.protocol === 'udp') return pipeline(muxed(branches, MPEGTS, element('udpsink', { host: s.host, port: s.port })));
  if (s.protocol === 'rtmp') return pipeline(muxed(branches, 'flvmux streamable=true name=mux', element('rtmp2sink', { location: s.location, async: false })));
  if (s.location) return pipeline(joined(branches, element('rtspclientsink', { location: s.location, ...(Number.isFinite(record.latency) ? { latency: latencyMs(record) } : {}), name: 'sink' }), 'sink'));
  // The server looks for payloaders named pay0, pay1, … without a gap.
  const pay = { 'vparse.': 'rtph264pay config-interval=-1 pt=96', 'aparse.': 'rtpmp4gpay pt=97' };
  return pipeline([...branches.map((b) => b.chain), ...branches.map((b, i) => `${b.out} ! ${pay[b.out]} name=pay${i}`)].join(' '), { mount: s.mount ?? `/${c}/${o}` });
}

/** The chain of an NDI output (`s`: `streamOutput`'s settings). */
function ndiPipeline(s, status) {
  requireFactories(status, [...RUNTIME_FACTORIES.output.ndi, ...(s.stream === 'audio_video' ? ['ndisinkcombiner'] : [])], 'ndi-runtime', 'ndi output', 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
  const sink = element('ndisink', { 'ndi-name': s.name, async: false });
  const video = 'videoconvert n-threads=2 name=in_v';
  const audio = 'audioconvert name=in_a ! audioresample ! audio/x-raw,format=F32LE,layout=interleaved';
  if (s.stream === 'audio_video') return `${video} ! ndisinkcombiner name=comb.video ${audio} ! comb.audio comb. ! ${sink}`;
  if (s.stream === 'video') return `${video} ! ${sink}`;
  return `${audio} ! ${sink}`;
}

/**
 * The file of a recording output: a path under the files root (`ograf/media/clip.mp4` or `/files/…`), the
 * same rule `studioFile` applies to media. Absolute paths, `..` and empty segments are refused before a
 * pipeline is written.
 */
function recordingPath(record, where = '') {
  const file = String(record?.file ?? '').trim();
  if (!file) fail('invalid', `${whereAt(where)}a recording output needs a "file" path under the files folder`);
  studioFile(file);
  return file;
}

function decklinkPipeline(record, status, devices) {
  const s = decklinkSettings(record, { output: true, where: 'decklink output' });
  const factories = [...RUNTIME_FACTORIES.output.decklink, ...(s.stream === 'video' ? [] : ['decklinkaudiosink'])];
  requireFactories(status, factories, 'decklink-runtime', 'decklink output', 'the Blackmagic Desktop Video driver and GStreamer’s DeckLink plugin (gst-plugins-bad)');
  requireDecklinkDevice(devices, s.deviceNumber, 'decklink output');
  const propsV = { 'device-number': s.deviceNumber, mode: s.mode, 'video-format': s.videoFormat };
  if (s.keyer !== 'off') propsV['keyer-mode'] = s.keyer;
  const vsink = element('decklinkvideosink', propsV);
  const asink = element('decklinkaudiosink', { 'device-number': s.deviceNumber, async: false });
  const caps = decklinkCaps(s.mode, s.videoFormat);
  const video = s.stream === 'audio'
    ? `${element('videotestsrc', { pattern: 'black', 'is-live': true })} ! video/x-raw,format=UYVY,width=1920,height=1080,framerate=${decklinkFramerate(DECKLINK_AUDIO_ONLY_MODE)},interlace-mode=progressive ! ${vsink}`
    : `videoconvert n-threads=2 name=in_v ! ${caps} ! ${vsink}`;
  if (s.stream === 'video') return video;
  const audio = `audioconvert name=in_a ! audioresample ! audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=${s.audioChannels} ! ${asink}`;
  return `${video} ${audio}`;
}

/**
 * `gst/consumer/out=<c>=<o>`: a whole output. `{ kind, pipeline?, mount? }`.
 */
export function consumerSpec(c, o, record, status, opts = {}) {
  if (!isObj(record)) fail('invalid', `output "${o}" has no record`);
  if (!OUTPUT_KINDS.includes(record.kind)) fail('unsupported', `output "${o}": kind "${record.kind}" is not supported yet`);
  const id = `out=${c}=${o}`;
  const at = (run) => {
    try {
      return run();
    } catch (err) {
      if (err instanceof GraphError) fail(err.code, `output "${o}": ${err.message}`, err.runtime);
      throw err;
    }
  };
  const base = {
    owner: OWNER,
    id,
    channel: c,
    stream: streamMode(record, `output "${o}"`),
  };
  if (record.kind === 'custom') {
    const pipeline = String(record.pipeline ?? '').trim();
    if (!pipeline) fail('invalid', `output "${o}": a custom output needs a "pipeline"`);
    return { key: `gst/consumer/${id}`, value: { ...base, kind: { type: 'pipeline', pipeline } } };
  }
  if (record.kind === 'record') {
    const file = recordingPath(record, `output "${o}"`);
    const branches = encoded(status, opts.platform ?? platformOf(status), record, base.stream);
    return { key: `gst/consumer/${id}`, value: { ...base, kind: { type: 'pipeline', pipeline: muxed(branches, MPEGTS, element('filesink', { location: studioFile(file) })) } } };
  }
  if (record.kind === 'decklink') {
    return { key: `gst/consumer/${id}`, value: { ...base, kind: { type: 'pipeline', pipeline: decklinkPipeline(record, status, opts.devices) } } };
  }
  if (record.kind === 'screen') {
    // The engine writes the chain itself (glimagesink in a window it places, ext/gst/engine/src/screen.rs).
    const s = at(() => screenSettings(record));
    if (status?.display?.available !== true) {
      fail('unavailable', `output "${o}": the engine has no window server; a screen output needs the engine in a desktop session on the hub machine`, 'window-server');
    }
    requireFactories(status, [...RUNTIME_FACTORIES.output.screen, ...(s.sound ? ['autoaudiosink'] : [])], 'screen-runtime', `output "${o}"`, 'the GStreamer OpenGL plugin (gst-plugins-base gl)');
    const kind = { type: 'screen', mode: s.mode, display: s.display, title: [...String(record.name || o)].slice(0, 80).join('') };
    if (s.mode === 'window') Object.assign(kind, { width: s.width, height: s.height });
    return { key: `gst/consumer/${id}`, value: { ...base, stream: s.sound ? 'audio_video' : 'video', kind } };
  }
  return { key: `gst/consumer/${id}`, value: { ...base, kind: at(() => streamConsumer(c, o, record, status, opts.platform ?? platformOf(status))) } };
}

