/**
 * The playout templates (GST.md §7): pure functions from playout records to the engine's three primitives.
 *
 * | builder | record | key |
 * | --- | --- | --- |
 * | `inputProducer` | `playout.input.<i>` | `gst.producer.in=<i>` |
 * | `layerProducer` | a layer side's media/page/transport producer | `gst.producer.ly=<c>=<n>=<side>` |
 * | `channelSpec` | `channel.playout.<c>` and its layers | `gst.channel.<c>` |
 * | `subChannelSpec` | a route/output `[min, max]` range | `gst.channel.sub=<c>=<min>=<max>` |
 * | `consumerSpec` | `playout.<c>.output.<o>` | `gst.consumer.out=<c>=<o>` |
 *
 * No I/O: what a builder needs from outside (the files root, the hub's HTTP URL, an engine status, the platform,
 * a probed media audio flag) is an argument. A record the builder refuses throws a `GraphError` with a `code`;
 * the caller reports it on the record's status. The producer pipelines are `gst-launch` strings; the consumer
 * pipelines name their `in_v` / `in_a` entry elements, which the engine links to a channel's mix. The validation
 * helpers (SRT, NDI, DeckLink, encoder choice, files/pages) are the same ones the UI uses for write checks.
 */
import { mediaKindOfFile } from '../../../public/media-channel.js';
import {
  CONSUMER_TEMPLATES as PIPELINE_CONSUMER_TEMPLATES,
  element,
  prop,
  props,
  PRODUCER_TEMPLATES,
  SRT_DEFAULT_LATENCY,
  SRT_QUEUE_MARGIN_MS,
  SRT_QUEUE_MIN_MS,
  srtQueueTime,
} from '../pipelines.js';

export { PRODUCER_TEMPLATES, SRT_DEFAULT_LATENCY, SRT_QUEUE_MARGIN_MS, SRT_QUEUE_MIN_MS, srtQueueTime };

export const OWNER = 'playout';
const el = (factory, props) => (props && Object.keys(props).length ? { factory, props } : { factory });

/**
 * A record that cannot become a primitive: `code` is one of the codes below, the message names the field.
 * `runtime` names the optional runtime the machine lacks (`ndi-runtime`, `decklink-runtime`) when `code` is
 * `unavailable`, so the status and the event can say which install is missing.
 */
export class GraphError extends Error {
  constructor(code, message, runtime) {
    super(message);
    this.name = 'GraphError';
    this.code = code; // invalid | invalid-id | invalid-file | unsupported | unavailable | no-device | no-browser | no-encoder | no-files-dir | no-http-url | cycle
    this.runtime = runtime;
  }
}

const fail = (code, message, runtime) => {
  throw new GraphError(code, message, runtime);
};
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// ── time and colour helpers ──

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
  if (!m) fail('invalid', `colour ${JSON.stringify(color)} is not #RRGGBB or #RRGGBBAA`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) : 255];
}
/** `0xAARRGGBB`, the videotestsrc `foreground-color` (gst-inspect videotestsrc: "foreground-color : Foreground color to use (big-endian ARGB)", Unsigned Integer). */
export const colorArgb = (color) => {
  const [r, g, b, a] = rgba(color);
  return ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
};

// ── URIs ──

/**
 * A media file as a `file://` URI under the files root (`STUDIO_FILES_DIR`, passed in). `file` is a path under
 * that folder (`ograf/media/clip.mp4`) or the hub URL of one (`/files/ograf/media/clip%20a.mp4`, the form a
 * `media.<ch>.live#file` holds). Absolute paths, `..` and empty segments are refused.
 */
function fileParts(root, file) {
  if (typeof root !== 'string' || !root) fail('no-files-dir', 'the files root (STUDIO_FILES_DIR) is not known');
  let rel = String(file ?? '').trim();
  if (rel.startsWith('/files/')) {
    try {
      rel = decodeURIComponent(rel.slice('/files/'.length).split(/[?#]/)[0]);
    } catch {
      fail('invalid-file', `file ${JSON.stringify(file)} is not a valid /files/ URL`);
    }
  }
  const parts = rel.split(/[\\/]/);
  if (!rel || rel.startsWith('/') || /^[a-z]:/i.test(rel) || parts.some((p) => p === '' || p === '.' || p === '..')) {
    fail('invalid-file', `file ${JSON.stringify(file)} is not a path under the files folder`);
  }
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const drive = /^[a-z]:(\/|$)/i.test(base); // a Windows root, C:/…
  if (!drive && !base.startsWith('/')) fail('no-files-dir', `the files root ${JSON.stringify(root)} is not an absolute path`);
  return { base, parts, drive };
}

export function fileUri(root, file) {
  const { base, parts, drive } = fileParts(root, file);
  const segments = [...base.split('/'), ...parts];
  const encoded = segments.map((s, i) => (drive && i === 0 ? s : encodeURIComponent(s))).join('/');
  // A POSIX root starts with '/' (an empty first segment); a Windows root gets the third slash: file:///C:/…
  return drive ? `file:///${encoded}` : `file://${encoded}`;
}

/** The absolute filesystem path of a file under the files root, as `filesink location` wants it (not a URI). */
function filePath(root, file) {
  const { base, parts } = fileParts(root, file);
  return [...base.split('/'), ...parts].join('/');
}

/** An absolute page URL: `http(s)://…` as given, anything else resolved against the hub's HTTP URL (`STUDIO_HTTP_URL`). */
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
 * The SRT options (ST12), as `srtsink`/`srtsrc` read them (gst-inspect 1.28.9, gst-plugins-bad ext/srt):
 *
 * - `mode` is the connection mode: caller, listener or rendezvous (the element's enum, default caller).
 * - `latency` is the minimum latency in ms (element default 125; a networked input defaults to 200, A10).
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
export const SRT_MODES = Object.freeze(['caller', 'listener', 'rendezvous']);
export const SRT_PBKKEYLENS = Object.freeze([16, 24, 32]);
export const SRT_PASSPHRASE_MIN = 10;
export const SRT_PASSPHRASE_MAX = 79;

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
    if (key === 'pbkeylen' && !['0', '16', '24', '32'].includes(value)) bad('is not 16, 24 or 32');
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
 * The SRT settings of a record and its URI (ST12): validates both and resolves `{ host, port, mode, latency,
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
  const latency = r.latency !== undefined && r.latency !== null ? r.latency : parsed.query.has('latency') ? Number(parsed.query.get('latency')) : SRT_DEFAULT_LATENCY;
  if (!Number.isInteger(latency) || latency < 0 || latency > 2147483647) {
    fail('invalid', `${at}srt latency ${JSON.stringify(latency)} is not a whole number of milliseconds from 0 to 2147483647`);
  }
  if (r.passphrase !== undefined && r.passphrase !== null && typeof r.passphrase !== 'string') {
    fail('invalid', `${at}an srt passphrase is a string`);
  }
  const passphrase = typeof r.passphrase === 'string' ? r.passphrase : (parsed.query.get('passphrase') ?? '');
  if (passphrase && (passphrase.length < SRT_PASSPHRASE_MIN || passphrase.length > SRT_PASSPHRASE_MAX)) {
    fail('invalid', `${at}an srt passphrase is ${passphrase.length} characters; libsrt takes ${SRT_PASSPHRASE_MIN} to ${SRT_PASSPHRASE_MAX}`);
  }
  const pbkeylen = r.pbkeylen !== undefined && r.pbkeylen !== null ? r.pbkeylen : parsed.query.has('pbkeylen') ? Number(parsed.query.get('pbkeylen')) : 0;
  if (![0, ...SRT_PBKKEYLENS].includes(pbkeylen)) fail('invalid', `${at}srt pbkeylen ${JSON.stringify(pbkeylen)} is not 16, 24 or 32`);
  for (const field of ['autoReconnect', 'waitForConnection']) {
    if (r[field] !== undefined && typeof r[field] !== 'boolean') fail('invalid', `${at}the srt option ${field} is not a boolean`);
  }
  return { host: parsed.host, port: parsed.port, query: parsed.query, mode, latency, passphrase, pbkeylen };
}

/**
 * A calling `srtsink` gets a bounded leaky queue of its own (ST12): a missing peer blocks the sink in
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
function srtOutput(record, where = '') {
  const raw = String(record?.url ?? '').trim();
  const srt = srtSettings(raw, record, where);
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

// ── NDI (STROM.md ST10) ──

/**
 * NDI is the LAN video transport of gst-plugin-ndi (`ndisrc`, `ndisrcdemux`, `ndisinkcombiner`, `ndisink`).
 * The recipe is Strom's `blocks/builtin/ndi.rs` (commit b06d0a9): a source is found by its NDI name or by its
 * `url-address`, and a sink publishes under its NDI name. `bandwidth` is the element's receive mode: 100
 * highest, 10 audio only, -10 metadata only (gst-inspect ndisrc: Integer -10..100, default 100).
 */
export const NDI_TIMEOUT_MS = 5000;
export const NDI_CONNECT_TIMEOUT_MS = 10000;
export const NDI_DEFAULT_BANDWIDTH = 100;
export const NDI_BANDWIDTH_MIN = -10;
export const NDI_BANDWIDTH_MAX = 100;
/** The media a graph carries: both, or one branch only. Both NDI and DeckLink use it, never the SRT `mode`. */
export const STREAM_MODES = Object.freeze(['audio_video', 'video', 'audio']);

/** `record.stream` (`audio_video` by default), or a GraphError naming the record. */
function streamMode(record, where) {
  const stream = record?.stream ?? 'audio_video';
  if (!STREAM_MODES.includes(stream)) fail('invalid', `${whereAt(where)}stream ${JSON.stringify(stream)} is not ${STREAM_MODES.join(', ')}`);
  return stream;
}

/**
 * The settings of an NDI record (`playout.input.<i>` with `mode: 'input'`, `playout.<c>.output.<o>` with
 * `mode: 'output'`): `{ stream, name, url, bandwidth }`. An input needs `ndiName` or `url`; an output needs
 * `ndiName` (the name it publishes). `bandwidth` is an integer -10..100 and is input-only.
 */
export function ndiSettings(record, { mode = 'input', where = '' } = {}) {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const stream = streamMode(r, where);
  const name = typeof r.ndiName === 'string' ? r.ndiName.trim() : '';
  const url = typeof r.url === 'string' ? r.url.trim() : '';
  if (mode === 'input' && !name && !url) fail('invalid', `${at}an ndi input needs "ndiName" or "url"`);
  if (mode === 'output' && !name) fail('invalid', `${at}an ndi output needs "ndiName"`);
  const bandwidth = r.bandwidth ?? NDI_DEFAULT_BANDWIDTH;
  if (!Number.isInteger(bandwidth) || bandwidth < NDI_BANDWIDTH_MIN || bandwidth > NDI_BANDWIDTH_MAX) {
    fail('invalid', `${at}ndi bandwidth ${JSON.stringify(bandwidth)} is not a whole number from ${NDI_BANDWIDTH_MIN} to ${NDI_BANDWIDTH_MAX}`);
  }
  return { stream, name, url, bandwidth };
}

// ── DeckLink (STROM.md ST11) ──

/**
 * DeckLink is gst-plugins-bad's `decklink*` elements on Blackmagic's Desktop Video driver. The modes are the
 * plugin's `GstDecklinkModes` nicks (gst-inspect decklinkvideosrc 1.28.9), `videoFormat` its
 * `GstDecklinkVideoFormat` nicks and `connection` its video `GstDecklinkConnection` nicks. The recipe is Strom's
 * `blocks/builtin/decklink.rs` (commit b06d0a9): the video source/sink is always created, because the audio
 * element needs it on the same device; audio-only drains the source or feeds the sink black frames.
 */
export const DECKLINK_MODES = Object.freeze([
  'auto',
  'ntsc',
  'ntsc2398',
  'pal',
  'ntsc-p',
  'pal-p',
  '1080p2398',
  '1080p24',
  '1080p25',
  '1080p2997',
  '1080p30',
  '1080i50',
  '1080i5994',
  '1080i60',
  '1080p50',
  '1080p5994',
  '1080p60',
  '720p50',
  '720p5994',
  '720p60',
  '1556p2398',
  '1556p24',
  '1556p25',
  '2kdcip2398',
  '2kdcip24',
  '2kdcip25',
  '2kdcip2997',
  '2kdcip30',
  '2kdcip50',
  '2kdcip5994',
  '2kdcip60',
  '2160p2398',
  '2160p24',
  '2160p25',
  '2160p2997',
  '2160p30',
  '2160p50',
  '2160p5994',
  '2160p60',
  'ntsc-widescreen',
  'ntsc2398-widescreen',
  'pal-widescreen',
  'ntsc-p-widescreen',
  'pal-p-widescreen',
  '4kdcip2398',
  '4kdcip24',
  '4kdcip25',
  '4kdcip2997',
  '4kdcip30',
  '4kdcip50',
  '4kdcip5994',
  '4kdcip60',
  '8kp2398',
  '8kp24',
  '8kp25',
  '8kp2997',
  '8kp30',
  '8kp50',
  '8kp5994',
  '8kp60',
  '8kdcip2398',
  '8kdcip24',
  '8kdcip25',
  '8kdcip2997',
  '8kdcip30',
  '8kdcip50',
  '8kdcip5994',
  '8kdcip60',
  '640x480p60',
  '800x600p60',
  '1440x900p50',
  '1440x900p60',
  '1440x1080p50',
  '1440x1080p60',
  '1600x1200p50',
  '1600x1200p60',
  '1920x1200p50',
  '1920x1200p60',
  '1920x1440p50',
  '1920x1440p60',
  '2560x1440p50',
  '2560x1440p60',
  '2560x1600p50',
  '2560x1600p60',
]);
export const DECKLINK_VIDEO_FORMATS = Object.freeze(['auto', '8bit-yuv', '10bit-yuv', '8bit-argb', '8bit-bgra', '10bit-rgb']);
export const DECKLINK_CONNECTIONS = Object.freeze(['auto', 'sdi', 'hdmi', 'optical-sdi', 'component', 'composite', 'svideo']);
export const DECKLINK_AUDIO_CHANNELS = Object.freeze([2, 8, 16]);
export const DECKLINK_KEYERS = Object.freeze(['off', 'internal', 'external']);
/** The default mode of an output (and the mode of an audio-only output's black filler) and its pixel format. */
export const DECKLINK_DEFAULT_OUTPUT_MODE = '1080p25';
export const DECKLINK_AUDIO_ONLY_MODE = DECKLINK_DEFAULT_OUTPUT_MODE;
export const DECKLINK_AUDIO_ONLY_FORMAT = '8bit-yuv';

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
  if (/^(?:.*?)i\d+$/.test(String(mode))) return 'interleaved';
  if (/^(?:.*?)p\d+$/.test(String(mode))) return 'progressive';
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
 * Refuses a DeckLink record whose card is not in `gst.devices` when the list has entries: the device monitor
 * sees the DeckLink provider's cards as `decklinkvideosrc`/`decklinkaudiosrc` elements. An empty list means the
 * monitor has not reported yet, so the element gets its chance instead. This is what turns "no card" into
 * `unavailable` before a pipeline is built; a card that disappears later is the element's own error (retry).
 */
function requireDecklinkDevice(devices, deviceNumber, where) {
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) return;
  const cards = list.filter((d) => isObj(d) && (d.element === 'decklinkvideosrc' || d.element === 'decklinkaudiosrc'));
  if (!cards.length) {
    fail('unavailable', `${where}: no DeckLink card in gst.devices (device ${deviceNumber} is not present); connect the card or install the Blackmagic Desktop Video driver`, 'decklink-runtime');
  }
  const present = cards.some((d) => {
    const number = isObj(d.props) ? d.props['device-number'] : undefined;
    return number === undefined || number === null || Number(number) === deviceNumber;
  });
  if (!present) fail('unavailable', `${where}: DeckLink device ${deviceNumber} is not in gst.devices; choose a connected card`, 'decklink-runtime');
}

/**
 * The settings of a DeckLink record: `{ stream, deviceNumber, mode, videoFormat, connection, audioChannels,
 * keyer, genlock }`. `output` adds `keyer` and `genlock`; an input ignores them. The values are the plugin's
 * nicks/enums, so an invalid one is refused here and never reaches `gst_element_set_property`.
 */
export function decklinkSettings(record, { output = false, where = '' } = {}) {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const stream = streamMode(r, where);
  const deviceNumber = r.deviceNumber ?? 0;
  if (!Number.isInteger(deviceNumber) || deviceNumber < 0) {
    fail('invalid', `${at}decklink deviceNumber ${JSON.stringify(deviceNumber)} is not a whole number from 0`);
  }
  const mode = r.decklinkMode ?? (output ? DECKLINK_DEFAULT_OUTPUT_MODE : 'auto');
  if (!DECKLINK_MODES.includes(mode)) fail('invalid', `${at}decklink mode ${JSON.stringify(mode)} is not a GstDecklinkModes nick`);
  const videoFormat = r.videoFormat ?? 'auto';
  if (!DECKLINK_VIDEO_FORMATS.includes(videoFormat)) fail('invalid', `${at}decklink videoFormat ${JSON.stringify(videoFormat)} is not ${DECKLINK_VIDEO_FORMATS.join(', ')}`);
  const connection = r.connection ?? 'auto';
  if (!DECKLINK_CONNECTIONS.includes(connection)) fail('invalid', `${at}decklink connection ${JSON.stringify(connection)} is not ${DECKLINK_CONNECTIONS.join(', ')}`);
  const audioChannels = r.audioChannels ?? 2;
  if (!DECKLINK_AUDIO_CHANNELS.includes(audioChannels)) fail('invalid', `${at}decklink audioChannels ${JSON.stringify(audioChannels)} is not 2, 8 or 16`);
  const keyer = r.keyer ?? 'off';
  if (!DECKLINK_KEYERS.includes(keyer)) fail('invalid', `${at}decklink keyer ${JSON.stringify(keyer)} is not ${DECKLINK_KEYERS.join(', ')}`);
  if (r.genlock !== undefined && typeof r.genlock !== 'boolean') fail('invalid', `${at}decklink genlock is not a boolean`);
  return { stream, deviceNumber, mode, videoFormat, connection, audioChannels, keyer: output ? keyer : 'off', genlock: r.genlock === true };
}

/**
 * The factories a graph of `runtime` needs. A machine without the optional plugin reports them false (or does not
 * list them) in `gst.status.elements`; the record then cannot become a graph, but nothing crashes and the channel
 * keeps running. The message names the missing factory and the install, and `runtime` becomes the event code.
 */
function requireFactories(status, factories, runtime, where, hint) {
  const missing = factories.filter((factory) => status?.elements?.[factory] !== true);
  if (!missing.length) return;
  const optional = { 'ndi-runtime': 'NDI', 'decklink-runtime': 'DeckLink', 'screen-runtime': 'local window' }[runtime] ?? 'optional';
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
 * The platform of the engine as `process.platform` names it. The engine runs on the hub's machine, as playout
 * does, so a caller passes its own `process.platform`; without one it is read from the GPU backend in
 * `gst.status` (metal → darwin, dx12 → win32, anything else → linux).
 */
export function platformOf(status) {
  const backend = status?.gpu?.backend;
  if (backend === 'metal') return 'darwin';
  if (backend === 'dx12') return 'win32';
  return 'linux';
}

/** Whether `gst.status` reports a factory installed: `elements[name]` true, or listed in `encoders.video|audio`. */
export function hasElement(status, name) {
  if (status?.elements?.[name] === true) return true;
  const enc = status?.encoders;
  return !!(Array.isArray(enc?.video) && enc.video.includes(name)) || !!(Array.isArray(enc?.audio) && enc.audio.includes(name));
}

/**
 * The encoder for `codec` (`h264`, `aac`, `opus`): the first one in the platform's preference order that the
 * engine reports installed, with the software encoders first when the engine renders on a software adapter
 * (`gst.status.gpu.software`). `{ factory, ...entry }`, or null when none is installed.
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

/**
 * The input kinds `inputGraph` builds; `whip` comes with T30 and is `unsupported` here. `custom` is a
 * user-written `gst-launch` bin description, the same Producer harness every other input uses.
 */
export const INPUT_KINDS = Object.freeze(['rtsp', 'srt', 'uri', 'device', 'ndi', 'decklink', 'page', 'media', 'color', 'custom']);

/** The latency (ms) of an srt or rtsp input whose record has none (A10). */
const DEFAULT_LATENCY = 200;

/**
 * The latency of a networked input in ms (A3, A10): the record's when it has one, else 200 for srt and rtsp. A uri
 * input has none (null): its URI carries a latency only when its record does, as before.
 */
const inputLatency = (input) => {
  if (Number.isInteger(input.latency)) return input.latency;
  return input.kind === 'srt' || input.kind === 'rtsp' ? DEFAULT_LATENCY : null;
};

/** The fallbacksrc timeouts (ns): no data for 2 s plus the latency switches to the dummy stream, restart 2 s later, never give up. */
export const INPUT_TIMEOUTS = Object.freeze({ timeout: 2000 * MS, restartTimeout: 2000 * MS, retryTimeout: FOREVER_NS });

/**
 * The URI a networked input opens (its `location` for rtsp). SRT takes its connection settings as URI query
 * parameters (srtsrc reads `mode`, `latency`, `passphrase`, `pbkeylen`, `streamid` from the URI:
 * GST_DEBUG=srtobject:7 shows "Opening SRT socket with parameters: … latency=(int)321, mode=listener,
 * passphrase=…, streamid=…" for `srt://127.0.0.1:45991?latency=321&mode=listener&…`), so its `latency` is
 * `inputLatency` (A3, A10) and every option is validated first (ST12). An rtsp URI is given as it is: rtspsrc
 * takes the transport from its `protocols` property and the latency from its own property.
 */
export function inputUri(input) {
  const raw = String(input?.uri ?? '').trim();
  if (!raw) fail('invalid', `a ${input?.kind} input needs "uri"`);
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1]?.toLowerCase();
  if (!scheme) fail('invalid', `"uri" ${JSON.stringify(raw)} has no scheme`);
  if (input.kind === 'srt' && scheme !== 'srt') fail('invalid', `an srt input needs an srt:// uri, not ${JSON.stringify(raw)}`);
  if (input.kind === 'rtsp' && !['rtsp', 'rtspt', 'rtsps', 'rtspst'].includes(scheme)) fail('invalid', `an rtsp input needs an rtsp:// uri, not ${JSON.stringify(raw)}`);
  if (scheme === 'srt') {
    const srt = srtSettings(
      raw,
      {
        mode: input.kind === 'srt' ? input.mode : undefined,
        latency: inputLatency(input) ?? undefined,
        passphrase: input.kind === 'srt' ? input.passphrase : undefined,
        pbkeylen: input.kind === 'srt' ? input.pbkeylen : undefined,
      },
      `${input.kind} input`,
    );
    return withQuery(raw, {
      // A uri input keeps the mode its URI names; an srt input states it (listener by default from the record).
      mode: input.kind === 'srt' ? srt.mode : undefined,
      // An srt input always states its fixed latency; a uri input only when its record names one.
      latency: input.kind === 'srt' || input.latency !== undefined ? srt.latency : undefined,
      passphrase: input.kind === 'srt' ? srt.passphrase : undefined,
      pbkeylen: input.kind === 'srt' && srt.pbkeylen ? srt.pbkeylen : undefined,
      streamid: input.kind === 'srt' ? input.streamid : undefined,
    });
  }
  return raw;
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
 * The graph of input `id` (`playout.input.<i>`): its video at intersink `in=<i>=v`, its audio at `in=<i>=a`.
 * - `rtsp`: rtspsrc itself (A10): the record's latency (200 ms by default), a decodebin on each stream, and the
 *   transport as `protocols`.
 * - `srt`, `uri`: fallbacksrc (reconnects, a dummy stream while the source is away).
 * - `device`: the device's element with its props, from `devices` (`gst.devices`), by the record's `device` id.
 * - `ndi`: ndisrc → ndisrcdemux, its `video`/`audio` sometimes pads into `in=<i>=v|a`; `ndiName` or `url`
 *   selects the sender, `bandwidth` its receive mode, `stream` drops one branch.
 * - `decklink`: decklinkvideosrc (always, also for audio-only, drained to a fakesink) and decklinkaudiosrc on the
 *   same device; `stream` drops one branch. See `decklinkSettings`.
 * - `page`: a browser page (`pageUrl`, `width`, `height`, `frameRate`) through the engine's `wpesrc`/`cefsrc`,
 *   e.g. an OGraf renderer output. The page has no sound, so the input publishes silence at `in=<i>=a` (a layer
 *   that uses an input always looks for its audio branch).
 * - `media`: a media channel's file (`channel`), through `uridecodebin3`; the channel's `live` record also becomes
 *   the input graph's transport (`opts.live`, `opts.hasAudio`), so the engine holds the last frame at EOS or loops.
 *   A still image has no transport: `imagefreeze` makes its one frame a live stream, and a blank still is black.
 *   An audio file (MP3) decodes into `in=<i>=a` with a black picture on `in=<i>=v`.
 * - `color`: a solid colour (`color`) from a live `videotestsrc` (a 16:9 frame, so the Multiview shows a full
 *   picture), plus silence at `in=<i>=a` for a layer's audio branch.
 * `whip` comes with T30 (GraphError `unsupported`).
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

/** `1920x1080@30` → `{ width: 1920, height: 1080, frameRate: 30 }`; null when empty or malformed. */
export function parseDeviceMode(value) {
  const m = /^(\d{2,4})x(\d{2,4})(?:@(\d{1,3}))?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  const frameRate = m[3] ? Number(m[3]) : null;
  return width > 0 && height > 0 ? { width, height, frameRate } : null;
}


export function inputRecordProblem(record) {
  if (!isObj(record)) return null;
  try {
    if (record.kind === 'custom') {
      if (typeof record.pipeline !== 'string' || !record.pipeline.trim()) fail('invalid', 'a custom input needs a "pipeline"');
    } else if (['srt', 'rtsp', 'uri'].includes(record.kind)) inputUri(record);
    else if (record.kind === 'ndi') ndiSettings(record, { mode: 'input', where: 'ndi input' });
    else if (record.kind === 'decklink') decklinkSettings(record, { where: 'decklink input' });
    else if (record.kind === 'page') pageUrl(record.pageUrl, 'http://localhost');
    else if (record.kind === 'media') {
      // The media channel the input follows; the file and the transport come from `media.<channel>.live`.
      if (typeof record.channel !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(record.channel)) {
        fail('invalid', 'a media input needs a media channel id in "channel"');
      }
    } else if (record.kind === 'color') {
      // The solid colour the input produces; `rgba` refuses a malformed value before a graph is built.
      if (typeof record.color !== 'string' || !record.color) fail('invalid', 'a color input needs a colour in "color"');
      rgba(record.color);
    }
  } catch (err) {
    if (err instanceof GraphError) return err.message;
    throw err;
  }
  return null;
}

/** An RTMP output's `location`: `url` with the record's stream key appended. The scheme and host are checked. */
function rtmpLocation(record, where = '') {
  const at = whereAt(where);
  const text = String(record?.url ?? '').trim();
  if (!/^rtmps?:\/\//i.test(text)) fail('invalid', `${at}an rtmp output needs an rtmp:// or rtmps:// "url"`);
  if (/\s/.test(text)) fail('invalid', `${at}an rtmp URL has no whitespace`);
  const authority = text.slice(text.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const host = hostPort.startsWith('[') ? hostPort.slice(1, hostPort.indexOf(']')) : hostPort.split(':')[0];
  if (!host) fail('invalid', `${at}the rtmp URL ${JSON.stringify(text)} has no host`);
  const key = String(record?.key ?? '').trim();
  if (/\s/.test(key)) fail('invalid', `${at}an rtmp stream key has no whitespace`);
  return key ? `${text.replace(/\/+$/, '')}/${key}` : text;
}

/** An RTSP output's mode and, for a push, its location. Serve is the default. */
function rtspOutput(record, where = '') {
  const at = whereAt(where);
  const mode = record?.mode ?? 'serve';
  if (mode === 'serve') return { mode };
  if (mode !== 'push') fail('invalid', `${at}rtsp mode ${JSON.stringify(mode)} is not serve or push`);
  const text = String(record?.url ?? '').trim();
  if (!/^rtsps?:\/\//i.test(text)) fail('invalid', `${at}an rtsp push output needs an rtsp:// "url"`);
  return { mode, location: text };
}

/**
 * Why an output record's kind-specific fields cannot become a graph (a message), or null. It is the URL and
 * option check of `outputGraph` without the encoders or the engine status, so `writeProblem` (interface.js)
 * can refuse an invalid URI or NDI/DeckLink field at the write, with `event.playout.error` naming the record,
 * instead of only failing the graph later. Only the kinds `OUTPUT_KINDS` names are checked.
 */
export function outputRecordProblem(record) {
  if (!isObj(record)) return null;
  try {
    outputRange(record.layers);
    if (record.kind === 'custom') {
      if (typeof record.pipeline !== 'string' || !record.pipeline.trim()) fail('invalid', 'a custom output needs a "pipeline"');
    } else if (record.kind === 'record') recordingPath(record, 'recording output');
    else if (record.kind === 'srt') srtOutput(record);
    else if (record.kind === 'rtmp') rtmpLocation(record);
    else if (record.kind === 'rtsp') rtspOutput(record);
    else if (record.kind === 'ndi') ndiSettings(record, { mode: 'output', where: 'ndi output' });
    else if (record.kind === 'screen') screenSettings(record, 'screen output');
    else if (record.kind === 'decklink') decklinkSettings(record, { output: true, where: 'decklink output' });
  } catch (err) {
    if (err instanceof GraphError) return err.message;
    throw err;
  }
  return null;
}

/**
 * An output's `layers` range: `[min, max]` with `0 ≤ min ≤ max` (0 is the background, the clean-feed convention),
 * or null when absent. Throws GraphError `invalid`.
 */
export function outputRange(range) {
  if (range === undefined) return null;
  if (!Array.isArray(range) || range.length !== 2 || !range.every((v) => Number.isInteger(v)) || range[0] < 0 || range[1] < range[0]) {
    fail('invalid', `"layers" must be [min, max] with 0 ≤ min ≤ max`);
  }
  return range;
}

/**
 * The graph of output `o` of channel `c` (`playout.<c>.output.<o>`):
 * - `srt`: H.264 + AAC → mpegtsmux → [leaky queue when calling] → srtsink (`uri`, `mode`
 *   caller|listener|rendezvous, `latency`, `passphrase`, `pbkeylen`, `auto-reconnect`, `wait-for-connection`);
 * - `rtmp`: H.264 + AAC → flvmux streamable → rtmp2sink `location` = `<url>/<key>` (`async=false`, so an
 *   unreachable server is an error the engine retries instead of a pipeline stuck in PAUSED);
 * - `rtsp` `serve` (the default mode): a mount `/<c>/<o>` on the engine's RTSP server, ending in `pay0` (H.264)
 *   and `pay1` (AAC);
 * - `rtsp` `push`: H.264 + AAC → rtspclientsink `location`;
 * - `ndi`: raw video/audio → `ndisinkcombiner` → `ndisink` (`ndiName`, `stream`); no encoder;
 * - `screen`: raw video → an `appsink` with the engine's `display` annotation (a native window on monitor
 *   `display`, fullscreen or `width`×`height`), and audio → `autoaudiosink` (`stream`); no encoder (T53);
 * - `decklink`: raw video → `decklinkvideosink` and audio → `decklinkaudiosink` (`deviceNumber`,
 *   `decklinkMode`, `videoFormat`, `audioChannels`, `keyer`); no encoder.
 * - `record`: H.264 + AAC → mpegtsmux → `filesink` at `file`, a path under the files root.
 * - `custom`: the operator's own chain, with `in_v`/`in_a` entry elements like every other consumer.
 * `opts.platform` picks the encoder table (default: from `gst.status`, `platformOf`); `opts.devices` is the
 * engine's `gst.devices` list, which a DeckLink output checks for its card. A `layers` range reads the sub-mix
 * `sub=<c>=<min>=<max>=v` (T32) as its video and keeps the channel's audio.
 */

export function screenSettings(record, where = '') {
  const at = whereAt(where);
  const r = isObj(record) ? record : {};
  const stream = streamMode(r, where);
  const display = r.display ?? 0;
  if (!Number.isInteger(display) || display < 0 || display > 0xffffffff) fail('invalid', `${at}display ${JSON.stringify(display)} is not a whole number from 0 to 4294967295`);
  const fullscreen = r.fullscreen ?? true;
  if (typeof fullscreen !== 'boolean') fail('invalid', `${at}fullscreen ${JSON.stringify(fullscreen)} is not a boolean`);
  const width = r.width ?? 1280;
  const height = r.height ?? 720;
  for (const [field, value] of [['width', width], ['height', height]]) {
    if (!Number.isInteger(value) || value < 16 || value > 7680) fail('invalid', `${at}${field} ${JSON.stringify(value)} is not a whole number from 16 to 7680`);
  }
  return { stream, display, fullscreen, width, height };
}

/**
 * The graph of a local screen output (T53): the channel's video (or its `layers` range) → `videoconvert` →
 * RGBA caps → an `appsink` with the engine's `display` annotation, which opens a native window on the hub
 * machine's monitor `display` (fullscreen, or a `width`×`height` window) and presents the frames with wgpu.
 * With audio, the channel's mix goes to the machine's default audio device (`audiosink`): a screen output
 * is a local monitor, not an encode. The engine reports whether it has a window server
 * (`gst.status.display.available`); without one the record is `unavailable` with `code: screen-runtime`.
 */
// ── the CasparCG primitives (GST.md §7) ─────────────────────────────────────────────────────────────

/** What a layer side can carry (a Producer's own pipeline, an input, a channel route or a colour). */
export const OWN_GRAPH_TYPES = Object.freeze(['media', 'page', 'transport']);
export const OUTPUT_KINDS = Object.freeze(['srt', 'rtmp', 'rtsp', 'record', 'ndi', 'screen', 'decklink', 'custom']);
/** The producer types whose layer side carries audio into the channel (a page has none). */
export const AUDIO_TYPES = Object.freeze(['media', 'transport', 'input']);

/** The producer key and the `gst.producer.<id>` record. */
const producer = (id, pipeline, hasVideo, hasAudio) => ({
  key: `gst.producer.${id}`,
  value: { owner: OWNER, id, pipeline, has_video: hasVideo, has_audio: hasAudio },
});

/** A browser page as a producer pipeline (the engine's wpe or cef source). */
function pagePipeline(status, url, { width = 1920, height = 1080, fps = '50/1' } = {}) {
  const caps = `video/x-raw,format=BGRA,width=${width},height=${height},framerate=${fps}`;
  if (status?.browser === 'wpe') return `wpesrc location="${url}" draw-background=false ! ${caps} ! queue name=pageout`;
  if (status?.browser === 'cef') return `cefsrc url="${url}" ! ${caps} ! cefdemux name=d d.video ! queue`;
  fail('no-browser', 'the engine has no browser source (gst.status.browser is neither wpe nor cef)');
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
  if (input.kind === 'rtsp') {
    const latency = inputLatency(input);
    const srtsrc = element('rtspsrc', {
      location: inputUri(input),
      latency,
      protocols: input.transport === 'tcp' ? 'tcp' : 'udp+tcp',
      name: 'src',
    });
    return {
      pipeline: `${srtsrc} src. ! decodebin name=dv src. ! decodebin name=da`,
      has_video: true,
      has_audio: true,
    };
  }
  if (input.kind === 'srt' || input.kind === 'uri') {
    const latency = inputLatency(input) ?? 0;
    const src = element('fallbacksrc', {
      uri: inputUri(input),
      timeout: INPUT_TIMEOUTS.timeout + latency * MS,
      'restart-timeout': INPUT_TIMEOUTS.restartTimeout,
      'retry-timeout': INPUT_TIMEOUTS.retryTimeout,
      'restart-on-eos': true,
    });
    return { pipeline: src, has_video: true, has_audio: true };
  }
  if (input.kind === 'device') {
    const list = Array.isArray(devices) ? devices : [];
    const device = list.find((d) => isObj(d) && d.id === input.device);
    if (!device) fail('no-device', `input "${opts.id ?? ''}": no device "${input.device ?? ''}" in gst.devices`);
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
  if (input.kind === 'ndi') {
    const where = `input "${opts.id ?? ''}"`;
    const s = ndiSettings(input, { mode: 'input', where });
    requireFactories(status, ['ndisrc', 'ndisrcdemux'], 'ndi-runtime', where, 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
    const src = element('ndisrc', {
      ...(s.name ? { 'ndi-name': s.name } : { 'url-address': s.url }),
      bandwidth: s.bandwidth,
      timeout: NDI_TIMEOUT_MS,
      'connect-timeout': NDI_CONNECT_TIMEOUT_MS,
    });
    return { pipeline: `${src} ! ndisrcdemux name=d`, has_video: s.stream !== 'audio', has_audio: s.stream !== 'video' };
  }
  if (input.kind === 'decklink') {
    const where = `input "${opts.id ?? ''}"`;
    const s = decklinkSettings(input, { where });
    const factories = s.stream === 'video' ? ['decklinkvideosrc'] : ['decklinkvideosrc', 'decklinkaudiosrc'];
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
  if (input.kind === 'page') {
    const url = pageUrl(input.pageUrl, opts.httpUrl);
    const width = Number.isInteger(input.width) ? input.width : 1920;
    const height = Number.isInteger(input.height) ? input.height : 1080;
    const fps = fraction(input.frameRate ?? 50);
    return { pipeline: pagePipeline(status, url, { width, height, fps }), has_video: true, has_audio: false };
  }
  if (input.kind === 'media') {
    const file = isObj(opts.live) ? opts.live.file : null;
    if (typeof file !== 'string' || !file) return null;
    const image = opts.live.itemKind === 'image' || mediaKindOfFile(file) === 'image';
    const audioOnly = opts.live.itemKind === 'audio' || mediaKindOfFile(file) === 'audio';
    if (image && opts.live.blank === true) {
      return {
        pipeline: `${element('videotestsrc', { 'is-live': true, pattern: 'solid-color', 'foreground-color': colorArgb('#000000') })} ! video/x-raw,format=RGBA,width=320,height=180,framerate=50/1 ! queue name=out`,
        has_video: true,
        has_audio: false,
      };
    }
    const uri = fileUri(opts.filesDir, file);
    if (image) {
      return { pipeline: `uridecodebin3 uri="${uri}" ! imagefreeze is-live=true`, has_video: true, has_audio: false };
    }
    return { pipeline: `uridecodebin3 uri="${uri}"`, has_video: !audioOnly, has_audio: audioOnly ? true : hasAudio };
  }
  if (input.kind === 'color') {
    return {
      pipeline: `${element('videotestsrc', { 'is-live': true, pattern: 'solid-color', 'foreground-color': colorArgb(input.color) })} ! video/x-raw,format=RGBA,width=320,height=180,framerate=${fraction(input.frameRate ?? 50)} ! queue name=out`,
      has_video: true,
      has_audio: false,
    };
  }
  fail('unsupported', `input "${opts.id ?? ''}": kind "${input.kind}" is not supported yet`);
}

/** The `gst.producer.in=<i>` of an input, or null when it plays nothing (a media input with no file). */
export function inputProducer(id, input, status, devices = [], opts = {}) {
  if (!isObj(input)) fail('invalid', `input "${id}" has no record`);
  const made = inputPipeline(input, status, devices, { ...opts, id });
  if (!made) return [];
  return [{ ...producer(`in=${id}`, made.pipeline, made.has_video, made.has_audio), id }];
}

/** The `gst.producer.ly=<c>=<n>=<side>` of a layer side, or [] for a source that opens none. */
export function layerProducer(c, n, side, value, status, opts = {}) {
  if (side !== 'a' && side !== 'b') fail('invalid', `layer side "${side}" is not a or b`);
  if (!isObj(value) || !OWN_GRAPH_TYPES.includes(value.type)) return [];
  const id = `ly=${c}=${n}=${side}`;
  if (value.type === 'media' || value.type === 'transport') {
    const file = value.type === 'media' ? value.file : isObj(opts.live) ? opts.live.file : null;
    if (typeof file !== 'string' || !file) return [];
    return [
      {
        ...producer(id, `uridecodebin3 uri="${fileUri(opts.filesDir, file)}"`, true, opts.hasAudio !== false),
        id,
      },
    ];
  }
  // page
  const url = pageUrl(value.url, opts.httpUrl);
  const ch = isObj(opts.channel) ? opts.channel : {};
  const width = value.width ?? ch.width ?? 1920;
  const height = value.height ?? ch.height ?? 1080;
  const fps = fraction(value.frameRate ?? ch.frameRate ?? 50);
  return [{ ...producer(id, pagePipeline(status, url, { width, height, fps }), true, false), id }];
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
    return {
      source: `prod=ly=${c}=${n}=${side}`,
      audio: value.type !== 'page' && opts.hasAudio !== false,
    };
  }
  return null;
}

/**
 * `gst.channel.<c>`: the Stage and Mixer. `layers` are `{ layer, sides: { a, b }, front }` records from
 * derive; only a side that carries something is in the spec.
 */
export function channelSpec(c, channel, layers, opts = {}) {
  if (!isObj(channel)) fail('invalid', `channel "${c}" has no record`);
  const width = channel.width ?? 1920;
  const height = channel.height ?? 1080;
  const rate = fraction(channel.frameRate ?? 50);
  const sampleRate = channel.sampleRate ?? 48000;
  const audioChannels = channel.audioChannels ?? 2;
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
    key: `gst.channel.${c}`,
    value: {
      owner: OWNER,
      id: c,
      width,
      height,
      fps: rate,
      sample_rate: sampleRate,
      audio_channels: audioChannels,
      background: channel.background ?? '#000000',
      layers: out,
      ...(opts.meter === false ? {} : { meter: `playout.${c}.meter`, loudness: `playout.${c}.loudness` }),
    },
  };
}

/** A clean-feed sub-mix is just another Channel (GST.md §1): the layers [min, max], video only. */
export const subChannelId = (c, min, max) => `sub=${c}=${min}=${max}`;

export function subChannelSpec(c, channel, layers, { min, max, mapSource } = {}) {
  if (!isObj(channel)) fail('invalid', `channel "${c}" has no record`);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) {
    fail('invalid', `sub-mix range [${min}, ${max}] is not two integers with 0 ≤ min ≤ max`);
  }
  const id = subChannelId(c, min, max);
  const out = [];
  for (const layer of Array.isArray(layers) ? layers : []) {
    const n = layer?.layer;
    if (!Number.isInteger(n) || n < Math.max(1, min) || n > max) continue;
    const front = layer.front === 'b' ? 'b' : 'a';
    const made = sideSource(c, n, front, layer.sides?.[front], { routeSource: mapSource });
    if (!made) continue;
    out.push({ layer: n, front: 'a', a: { source: made.source, audio: false } });
  }
  return {
    key: `gst.channel.${id}`,
    value: {
      owner: OWNER,
      id,
      width: channel.width ?? 1920,
      height: channel.height ?? 1080,
      fps: fraction(channel.frameRate ?? 50),
      sample_rate: channel.sampleRate ?? 48000,
      audio_channels: channel.audioChannels ?? 2,
      background: min <= 0 ? (channel.background ?? '#000000') : 'none',
      layers: out,
    },
  };
}

// ── consumers ──

const encoderChain = (status, platform, record, videoEntry = 'in_v', audioEntry = 'in_a') => {
  const videoEncoder = needEncoder('h264', status, platform);
  const audio = needEncoder('aac', status, platform);
  const v = isObj(record.video) ? record.video : {};
  const a = isObj(record.audio) ? record.audio : {};
  const venc = encoderElement(videoEncoder, { bitrate: v.bitrate ?? 6000, keyint: v.keyint ?? 50 });
  const aenc = encoderElement(audio, { bitrate: a.bitrate ?? 128 });
  return {
    video: `videoconvert n-threads=2 name=${videoEntry} ! ${venc.factory}${props(venc.props) ? ` ${props(venc.props)}` : ''} ! h264parse config-interval=-1 name=vparse`,
    audio: `audioconvert name=${audioEntry} ! audioresample ! audio/x-raw,rate=48000,channels=2 ! ${aenc.factory}${props(aenc.props) ? ` ${props(aenc.props)}` : ''} ! aacparse name=aparse`,
  };
};

function ndiPipeline(record, status) {
  const s = ndiSettings(record, { mode: 'output', where: 'ndi output' });
  requireFactories(status, ['ndisink', ...(s.stream === 'audio_video' ? ['ndisinkcombiner'] : [])], 'ndi-runtime', 'ndi output', 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
  const sink = element('ndisink', { 'ndi-name': s.name, async: false });
  const video = 'videoconvert n-threads=2 name=in_v';
  const audio = 'audioconvert name=in_a ! audioresample ! audio/x-raw,format=F32LE,layout=interleaved';
  if (s.stream === 'audio_video') return `${video} ! ndisinkcombiner name=comb.video ${audio} ! comb.audio comb. ! ${sink}`;
  if (s.stream === 'video') return `${video} ! ${sink}`;
  return `${audio} ! ${sink}`;
}

/**
 * The file of a recording output: a path under the files root (`ograf/media/clip.mp4` or `/files/…`), the
 * same rule `fileUri` applies to media. Absolute paths, `..` and empty segments are refused before a
 * pipeline is written.
 */
function recordingPath(record, where = '') {
  const file = String(record?.file ?? '').trim();
  if (!file) fail('invalid', `${whereAt(where)}a recording output needs a "file" path under the files folder`);
  fileUri('/files', file);
  return file;
}

function decklinkPipeline(record, status, devices) {
  const s = decklinkSettings(record, { output: true, where: 'decklink output' });
  const factories = ['decklinkvideosink', ...(s.stream === 'video' ? [] : ['decklinkaudiosink'])];
  requireFactories(status, factories, 'decklink-runtime', 'decklink output', 'the Blackmagic Desktop Video driver and GStreamer’s DeckLink plugin (gst-plugins-bad)');
  requireDecklinkDevice(devices, s.deviceNumber, 'decklink output');
  const propsV = { 'device-number': s.deviceNumber, mode: s.mode, 'video-format': s.videoFormat };
  if (s.keyer !== 'off') propsV['keyer-mode'] = s.keyer;
  const vsink = element('decklinkvideosink', propsV);
  const asink = element('decklinkaudiosink', { 'device-number': s.deviceNumber, async: false });
  const caps = decklinkCaps(s.mode, s.videoFormat);
  const video = s.stream === 'audio'
    ? `${element('videotestsrc', { pattern: 'black', 'is-live': true })} ! video/x-raw,format=UYVY,width=1920,height=1080,framerate=25/1,interlace-mode=progressive ! ${vsink}`
    : `videoconvert n-threads=2 name=in_v ! ${caps} ! ${vsink}`;
  if (s.stream === 'video') return video;
  const audio = `audioconvert name=in_a ! audioresample ! audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=${s.audioChannels} ! ${asink}`;
  return `${video} ${audio}`;
}

/**
 * `gst.consumer.out=<c>=<o>`: a whole output. A range reads its sub-mix Channel for video and the channel's
 * full mix for audio. `{ kind, pipeline?, mount? }`.
 */
export function consumerSpec(c, o, record, status, opts = {}) {
  if (!isObj(record)) fail('invalid', `output "${o}" has no record`);
  if (!OUTPUT_KINDS.includes(record.kind)) fail('unsupported', `output "${o}": kind "${record.kind}" is not supported yet`);
  const range = outputRange(record.layers);
  const videoChannel = range ? subChannelId(c, range[0], range[1]) : c;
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
    channel: videoChannel,
    ...(range ? { audio_source: `ch=${c}` } : {}),
    stream: streamMode(record, `output "${o}"`),
  };
  if (record.kind === 'custom') {
    const pipeline = String(record.pipeline ?? '').trim();
    if (!pipeline) fail('invalid', `output "${o}": a custom output needs a "pipeline"`);
    return { key: `gst.consumer.${id}`, value: { ...base, kind: { type: 'pipeline', pipeline } } };
  }
  if (record.kind === 'record') {
    if (!opts.filesDir) fail('no-files-dir', `output "${o}": the files folder (STUDIO_FILES_DIR) is not known`);
    const file = recordingPath(record, `output "${o}"`);
    const platform = opts.platform ?? platformOf(status);
    const chains = encoderChain(status, platform, record);
    return {
      key: `gst.consumer.${id}`,
      value: {
        ...base,
        kind: {
          type: 'pipeline',
          pipeline: `${chains.video} ${chains.audio} vparse. ! mpegtsmux alignment=7 name=mux aparse. ! mux. mux. ! ${element('filesink', { location: filePath(opts.filesDir, file) })}`,
        },
      },
    };
  }
  if (record.kind === 'ndi') {
    return { key: `gst.consumer.${id}`, value: { ...base, kind: { type: 'pipeline', pipeline: ndiPipeline(record, status) } } };
  }
  if (record.kind === 'decklink') {
    return { key: `gst.consumer.${id}`, value: { ...base, kind: { type: 'pipeline', pipeline: decklinkPipeline(record, status, opts.devices) } } };
  }
  if (record.kind === 'screen') {
    const s = screenSettings(record, `output "${o}"`);
    if (status?.display?.available !== true) {
      fail('unavailable', `output "${o}": the engine has no window server; a screen output needs a desktop session on the hub machine`, 'screen-runtime');
    }
    return {
      key: `gst.consumer.${id}`,
      value: {
        ...base,
        stream: s.stream,
        kind: {
          type: 'screen',
          mode: s.fullscreen ? 'fullscreen' : 'window',
          display: s.display,
          title: [...String(record?.name || o)].slice(0, 50).join(''),
          ...(s.fullscreen ? {} : { width: s.width, height: s.height }),
        },
      },
    };
  }
  const platform = opts.platform ?? platformOf(status);
  const chains = encoderChain(status, platform, record);
  const srt = record.kind === 'srt' ? at(() => srtOutput(record)) : null;
  const rtmp = record.kind === 'rtmp' ? at(() => rtmpLocation(record)) : null;
  const rtsp = record.kind === 'rtsp' ? at(() => rtspOutput(record)) : null;
  if (srt) {
    const sink = element('srtsink', srt.sink);
    const queue = srt.queue ? ` ! ${element('queue', srt.queue)}` : '';
    return {
      key: `gst.consumer.${id}`,
      value: {
        ...base,
        kind: {
          type: 'pipeline',
          pipeline: `${chains.video} ${chains.audio} vparse. ! mpegtsmux alignment=7 name=mux aparse. ! mux. mux.${queue} ! ${sink}`,
        },
      },
    };
  }
  if (rtmp) {
    return {
      key: `gst.consumer.${id}`,
      value: {
        ...base,
        kind: {
          type: 'pipeline',
          pipeline: `${chains.video} ${chains.audio} vparse. ! flvmux streamable=true name=mux aparse. ! mux. mux. ! ${element('rtmp2sink', { location: rtmp, async: false })}`,
        },
      },
    };
  }
  if (rtsp.mode === 'serve') {
    return {
      key: `gst.consumer.${id}`,
      value: {
        ...base,
        kind: {
          type: 'pipeline',
          mount: `/${c}/${o}`,
          pipeline: `${chains.video} ${chains.audio} vparse. ! rtph264pay config-interval=-1 pt=96 name=pay0 aparse. ! rtpmp4gpay pt=97 name=pay1`,
        },
      },
    };
  }
  return {
    key: `gst.consumer.${id}`,
    value: {
      ...base,
      kind: {
        type: 'pipeline',
        pipeline: `${chains.video} ${chains.audio} vparse. ! ${element('rtspclientsink', { location: rtsp.location, ...(Number.isInteger(record.latency) ? { latency: record.latency } : {}), name: 'sink' })} aparse. ! sink.`,
      },
    },
  };
}

// ── UI templates (GST.md §7.1–7.2) ─────────────────────────────────────────────────────────────────
//
// The pure pipeline templates live in ../pipelines.js, which the panels import directly over HTTP and this
// module imports in Node — one implementation for both runtimes. The two consumer entries that need the
// engine's status and probed devices stay here; PRODUCER_TEMPLATES is re-exported unchanged at the top.

/** Encoded output chains the UI offers, plus the server-side entries that need the engine's runtime. */
export const CONSUMER_TEMPLATES = Object.freeze({
  ...PIPELINE_CONSUMER_TEMPLATES,
  decklink: ({ record = {}, status, devices = [] } = {}) => ({ pipeline: decklinkPipeline(record, status, devices) }),
  screen: () => null,
});
