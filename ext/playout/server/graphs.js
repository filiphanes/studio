/**
 * The playout graph builders (GSTREAMER.md §2.2, §2.3 GraphSpec, §2.5, T21): pure functions from playout records
 * to `gst.graph.<g>` keys. Each returns a list of `{ key, value }` (a GraphSpec with owner `playout`, plus the
 * prop groups of the mixer pads it requests: identity and transform for the channel and sub-mix graphs). No I/O
 * of any kind: what a builder needs from outside (the files root, the hub's HTTP URL, a transport record, the
 * platform) is an argument.
 *
 * | kind | graph id                        | built by        | ends in                                   |
 * | ---- | ------------------------------- | --------------- | ----------------------------------------- |
 * | in   | `playout=in=<i>`                | `inputGraph`    | intersink `in=<i>=v` / `in=<i>=a`         |
 * | ly   | `playout=ly=<c>=<n>=<side>`     | `producerGraph` | intersink `ly=<c>=<n>=<side>=v` / `…=a`   |
 * | ch   | `playout=ch=<c>`                 | `channelGraph`  | intersink `ch=<c>=v` / `ch=<c>=a`         |
 * | sub  | `playout=sub=<c>=<min>=<max>`   | `subGraph`      | intersink `sub=<c>=<min>=<max>=v`         |
 * | out  | `playout=out=<c>=<o>`           | `outputGraph`   | srtsink, rtmp2sink, rtspclientsink, ndisink, decklinkvideosink, a native screen window, or an RTSP mount |
 *
 * A record a builder cannot turn into a graph (a missing uri, an unknown device, no encoder installed, no
 * window server for a screen output, a kind that comes in a later task) throws a `GraphError` with a `code`;
 * the caller reports it on the record's status.
 * A producer with no graph of its own (`color`, `input`, `route`, null) gives an empty list; a route that reads
 * its own channel output is a `cycle` error even from `producerGraph`, so no caller can build one.
 *
 * A sub-mix (`subGraph`, T32) is the picture of a channel's layers `[min, max]`, each on its own transform and
 * look, for a route range or an output's clean feed. It carries video only: a route range is a video source, and
 * an output range keeps the channel's own audio (`ch=<c>=a`), so a range can never mix the same audio twice.
 *
 * Video that enters a channel mixer is limited to the formats its `sink_%u` pads take from system memory
 * (`LAYER_CAPS`, which spike S1 must confirm for `glvideomixer`, A11), so a decoder or a capture device that would
 * otherwise hand GL or a YUV format the mixer lacks is converted by the `videoconvert` before it. Audio is converted
 * per layer side (`audioconvert`, then `audioresample` and a capsfilter to the channel's format; T21 as amended), and
 * the channel's `acaps` fixes the mixed format (`audio/x-raw,F32LE,<rate>,<n>`).
 *
 * Every property set here was checked with `gst-inspect-1.0` 1.28.9 (macOS, Homebrew) where the element is
 * installed; the line it comes from is quoted next to it. The elements that are not installed on that machine
 * (wpesrc, nvh264enc, qsvh264enc, mfh264enc, vah264enc, openh264enc, fdkaacenc, voaacenc) were checked against
 * the GStreamer 1.28 plugin documentation cache (`subprojects/gst-plugins-bad/docs/plugins/gst_plugins_cache.json`,
 * branch 1.28), quoted as "docs 1.28"; `cefsrc`/`cefdemux` (gstcefsrc) are not in it and are quoted from their README.
 */
import { AUDIO_MIXER, channelGraphId, inputGraphId, layerGraphId, layerPad, MIXER, outputGraphId, subGraphId } from './names.js';
import { compElementProps, eqElementProps, gateElementProps, masterProcessorElementProps, neutralComp, neutralEq, neutralGate, neutralMasterProcessor } from '../audio.js';
import { mediaKindOfFile } from '../../../public/media-channel.js';
import { layerProps } from './layers.js';
import { directRouteCycle, routeSourceName } from './routes.js';

export const OWNER = 'playout';

/**
 * A record that cannot be built into a graph: `code` is one of the codes below, the message names the field.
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

/** `gst.graph.<g>`: a graph id is one key token (§2.3). */
const GRAPH_ID_RE = /^[-_=a-zA-Z0-9]+$/;
const graphKey = (id) => {
  if (!GRAPH_ID_RE.test(id)) fail('invalid-id', `graph id "${id}" is not one key token [-_=a-zA-Z0-9]+`);
  return `gst.graph.${id}`;
};
/** The key of a prop group on a pad of an element of graph `id` (§2.3). */
const padGroupKey = (id, element, pad, group) => `${graphKey(id)}.prop.${element}.${pad}.${group}`;

const graph = (elements, links, extra = {}) => ({ owner: OWNER, state: 'playing', ...extra, elements, links });
const el = (factory, props) => (props && Object.keys(props).length ? { factory, props } : { factory });

/**
 * The video formats the channel mixer's `sink_%u` pads take from system memory: the four the comparison baseline
 * takes (A11). Spike S1 must confirm this list for `glvideomixer`, whose bin's sink template lists these four under
 * `video/x-raw(memory:SystemMemory)` among many others (gst-inspect glvideomixer).
 */
export const LAYER_CAPS = 'video/x-raw,format=(string){ RGBA, BGRA, NV12, I420 }';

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
export function fileUri(root, file) {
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
  const segments = [...base.split('/'), ...parts];
  const encoded = segments.map((s, i) => (drive && i === 0 ? s : encodeURIComponent(s))).join('/');
  // A POSIX root starts with '/' (an empty first segment); a Windows root gets the third slash: file:///C:/…
  return drive ? `file:///${encoded}` : `file://${encoded}`;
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
export const SRT_DEFAULT_LATENCY = 125;
export const SRT_MODES = Object.freeze(['caller', 'listener', 'rendezvous']);
export const SRT_PBKKEYLENS = Object.freeze([16, 24, 32]);
export const SRT_PASSPHRASE_MIN = 10;
export const SRT_PASSPHRASE_MAX = 79;
/** The queue in front of a calling `srtsink` holds `latency + 2 s`, and at least 3 s of media. */
export const SRT_QUEUE_MARGIN_MS = 2000;
export const SRT_QUEUE_MIN_MS = 3000;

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

/** The ns a calling sink's queue holds: `max(latency + 2 s, 3 s)`, the upstream SRT recipe for a leaky queue. */
export const srtQueueTime = (latency = SRT_DEFAULT_LATENCY) => Math.max(latency + SRT_QUEUE_MARGIN_MS, SRT_QUEUE_MIN_MS) * MS;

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

// ── shared chains ──

/**
 * A video branch into an intersink: `<from>` → videoconvert → capsfilter (the mixer's formats, or `caps`) →
 * intersink `<producer>`. Element names are `<p>conv`, `<p>caps`, `<p>out`.
 */
function videoOut(elements, links, from, producer, { prefix = 'v', caps = LAYER_CAPS } = {}) {
  elements[`${prefix}conv`] = el('videoconvert');
  // A capture device can report a broken pixel aspect ratio (macOS AVFoundation: 1/2147483647 on a
  // portrait mode); normalize it at the boundary so the mixer never sees it.
  // gst-inspect capsfilter: "caps : Restrict the possible allowed capabilities (NULL means ANY)".
  elements[`${prefix}caps`] = el('capsfilter', { caps: `${caps},pixel-aspect-ratio=1/1` });
  // gst-inspect intersink: "producer-name : Producer Name to use" String.
  elements[`${prefix}out`] = el('intersink', { 'producer-name': producer });
  links.push([from, `${prefix}conv`], [`${prefix}conv`, `${prefix}caps`], [`${prefix}caps`, `${prefix}out`]);
}

/** An audio branch into an intersink: `<from>` → audioconvert → audioresample → [volume] → intersink `<producer>`. */
function audioOut(elements, links, from, producer, { prefix = 'a', volume = false } = {}) {
  elements[`${prefix}conv`] = el('audioconvert');
  elements[`${prefix}res`] = el('audioresample');
  // gst-inspect intersink: "producer-name : Producer Name to use" String.
  elements[`${prefix}out`] = el('intersink', { 'producer-name': producer });
  links.push([from, `${prefix}conv`], [`${prefix}conv`, `${prefix}res`]);
  if (volume) {
    // A media input's own fader: derive writes 0 while the last frame is held, so the held segment is silent.
    elements[`${prefix}vol`] = el('volume');
    links.push([`${prefix}res`, `${prefix}vol`], [`${prefix}vol`, `${prefix}out`]);
  } else {
    links.push([`${prefix}res`, `${prefix}out`]);
  }
}

/**
 * A browser page as a video source: Linux `wpesrc`, macOS/Windows `cefsrc` + `cefdemux`, capped BGRA into the
 * intersink `producer`. The `page` producer and the `page` input share it; `status.browser` says which engine
 * source exists (`wpe`/`cef`), and without one the graph fails `no-browser`.
 */
function pageVideo(elements, links, status, url, { producer, width, height, rate }) {
  const caps = `video/x-raw,format=BGRA,width=${width},height=${height},framerate=${rate},pixel-aspect-ratio=1/1`;
  if (status?.browser === 'wpe') {
    // docs 1.28 wpesrc: "location" gchararray "The URL to display"; "draw-background" gboolean "Whether to draw the WebView background".
    elements.src = el('wpesrc', { location: url, 'draw-background': false });
    elements.caps = el('capsfilter', { caps });
    elements.out = el('intersink', { 'producer-name': producer });
    links.push(['src.video', 'caps'], ['caps', 'out']);
  } else if (status?.browser === 'cef') {
    // gstcefsrc (not installed here; from its README): `cefsrc url=… ! video/x-raw,width=…,height=…,framerate=… ! cefdemux name=d d.video ! …`.
    // cefsrc outputs BGRA video carrying the page's audio as meta; cefdemux splits it into 'video' and audio pads.
    elements.src = el('cefsrc', { url });
    elements.caps = el('capsfilter', { caps });
    elements.demux = el('cefdemux');
    elements.out = el('intersink', { 'producer-name': producer });
    links.push(['src', 'caps'], ['caps', 'demux'], ['demux.video', 'out']);
  } else {
    fail('no-browser', 'the engine has no browser source (gst.status.browser is neither wpe nor cef)');
  }
}

// ── inputs (playout=in=<i>) ──

/** The input kinds `inputGraph` builds; `whip` comes with T30 and is `unsupported` here. */
export const INPUT_KINDS = Object.freeze(['rtsp', 'srt', 'uri', 'device', 'ndi', 'decklink', 'page', 'media', 'color']);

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

export function inputGraph(id, input, status, devices = [], opts = {}) {
  if (!isObj(input)) fail('invalid', `input "${id}" has no record`);
  const key = graphKey(inputGraphId(id));
  const elements = {};
  const links = [];
  if (input.kind === 'rtsp') {
    // rtspsrc is the source element itself (A10). Its stream pads are the sometimes pads 'stream_%u' with
    // application/x-rtp caps (gst-inspect rtspsrc: SRC template 'stream_%u', Availability: Sometimes). The engine links
    // `src.video` / `src.audio` to the RTP pad whose `media` field names the kind (graph.rs `is_media`), and a decodebin
    // on each stream depayloads and decodes it, since RTP carries no raw media.
    elements.src = el('rtspsrc', {
      // gst-inspect rtspsrc: "location : Location of the RTSP url to read" String.
      location: inputUri(input),
      // gst-inspect rtspsrc: "latency : Amount of ms to buffer" Unsigned Integer (default 2000).
      latency: inputLatency(input),
      // gst-inspect rtspsrc: "protocols : Allowed lower transport protocols" flags (GstRTSPLowerTrans), nicks udp and tcp.
      // UDP first with TCP as the fallback (`udp+tcp`); a `tcp` transport is TCP only. Never `udp` alone.
      protocols: input.transport === 'tcp' ? 'tcp' : 'udp+tcp',
    });
    elements.decv = el('decodebin');
    links.push(['src.video', 'decv']);
    videoOut(elements, links, 'decv.video', `in=${id}=v`);
    elements.deca = el('decodebin');
    links.push(['src.audio', 'deca']);
    audioOut(elements, links, 'deca.audio', `in=${id}=a`);
  } else if (input.kind === 'srt' || input.kind === 'uri') {
    // fallbacksrc reconnects, and a dummy stream plays while the source is away. Its timeout is 2 s plus the latency:
    // no data for that long switches to the dummy stream.
    const latency = inputLatency(input) ?? 0;
    elements.src = el('fallbacksrc', {
      // gst-inspect fallbacksrc: "uri : URI to use" String.
      uri: inputUri(input),
      // "timeout : Timeout for switching to the fallback URI" Unsigned Integer64 (ns, default 5000000000).
      timeout: INPUT_TIMEOUTS.timeout + latency * MS,
      // "restart-timeout : Timeout for restarting an active source" Unsigned Integer64 (ns).
      'restart-timeout': INPUT_TIMEOUTS.restartTimeout,
      // "retry-timeout : Timeout for stopping after repeated failure" Unsigned Integer64 (ns, default 60 s).
      'retry-timeout': INPUT_TIMEOUTS.retryTimeout,
      // "restart-on-eos : Restart source on EOS" Boolean: a sender that stops is waited for, like one that drops.
      'restart-on-eos': true,
    });
    // fallbacksrc pads are the sometimes pads 'video_%u' / 'audio_%u' (gst-inspect "SRC template: 'video_%u' Availability: Sometimes").
    videoOut(elements, links, 'src.video', `in=${id}=v`);
    audioOut(elements, links, 'src.audio', `in=${id}=a`);
  } else if (input.kind === 'device') {
    const list = Array.isArray(devices) ? devices : [];
    const device = list.find((d) => isObj(d) && d.id === input.device);
    if (!device) fail('no-device', `input "${id}": no device "${input.device ?? ''}" in gst.devices`);
    if (typeof device.element !== 'string' || !device.element) fail('no-device', `input "${id}": device "${device.id}" names no element`);
    elements.src = el(device.element, isObj(device.props) ? { ...device.props } : undefined);
    const cls = String(device.class ?? '');
    if (cls.startsWith('Video/')) {
      const mode = parseDeviceMode(input.deviceMode);
      if (mode) {
        elements.mode = el('capsfilter', {
          caps: `video/x-raw,width=${mode.width},height=${mode.height}${mode.frameRate ? `,framerate=${mode.frameRate}/1` : ''}`,
        });
        links.push(['src', 'mode']);
        videoOut(elements, links, 'mode', `in=${id}=v`);
      } else {
        videoOut(elements, links, 'src', `in=${id}=v`);
      }
    } else if (cls.startsWith('Audio/')) audioOut(elements, links, 'src', `in=${id}=a`);
    else fail('no-device', `input "${id}": device "${device.id}" is a ${cls || 'device of no class'}, not a video or audio source`);
  } else if (input.kind === 'ndi') {
    const where = `input "${id}"`;
    const s = ndiSettings(input, { mode: 'input', where });
    requireFactories(status, ['ndisrc', 'ndisrcdemux'], 'ndi-runtime', where, 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
    // gst-inspect ndisrc: "ndi-name : NDI stream name of the sender" String; "url-address : URL/address and port
    // of the sender" String; "bandwidth : Bandwidth, -10 metadata-only, 10 audio-only, 100 highest" Integer;
    // "timeout : Receive timeout in ms" Unsigned Integer (default 5000); "connect-timeout : Connection timeout in
    // ms" Unsigned Integer (default 10000). The name and the address are alternatives; the record refuses neither.
    elements.src = el('ndisrc', {
      ...(s.name ? { 'ndi-name': s.name } : { 'url-address': s.url }),
      bandwidth: s.bandwidth,
      timeout: NDI_TIMEOUT_MS,
      'connect-timeout': NDI_CONNECT_TIMEOUT_MS,
    });
    // gst-inspect ndisrcdemux: SRC templates 'video' and 'audio', Availability: Sometimes.
    elements.demux = el('ndisrcdemux');
    links.push(['src', 'demux']);
    if (s.stream !== 'audio') videoOut(elements, links, 'demux.video', `in=${id}=v`);
    if (s.stream !== 'video') audioOut(elements, links, 'demux.audio', `in=${id}=a`);
  } else if (input.kind === 'decklink') {
    const where = `input "${id}"`;
    const s = decklinkSettings(input, { where });
    const factories = s.stream === 'video' ? ['decklinkvideosrc'] : ['decklinkvideosrc', 'decklinkaudiosrc'];
    requireFactories(status, factories, 'decklink-runtime', where, 'the Blackmagic Desktop Video driver and GStreamer’s DeckLink plugin (gst-plugins-bad)');
    requireDecklinkDevice(devices, s.deviceNumber, where);
    // gst-inspect decklinkvideosrc: "device-number : Output device instance to use" Integer 0–2147483647;
    // "mode : Video Mode to use for playback" Enum "GstDecklinkModes" (auto, ntsc, …, 1080p25, …);
    // "connection : Video input connection to use" Enum "GstDecklinkConnection" (auto, sdi, hdmi, …);
    // "video-format : Video format type to use for input (Only use auto for mode=auto)" Enum.
    elements.src = el('decklinkvideosrc', {
      'device-number': s.deviceNumber,
      mode: s.mode,
      connection: s.connection,
      'video-format': s.videoFormat,
    });
    if (s.stream === 'audio') {
      // The plugin refuses decklinkaudiosrc without a video source on the same device, so the video source is
      // always created; in audio-only mode its output is drained. Strom's decklink.rs does the same.
      elements.drain = el('fakesink', { sync: false, async: false, silent: true });
      links.push(['src', 'drain']);
    } else {
      videoOut(elements, links, 'src', `in=${id}=v`);
    }
    if (s.stream !== 'video') {
      // gst-inspect decklinkaudiosrc: "channels : Audio channels" Enum GstDecklinkAudioChannels (2, 8, 16, max);
      // "connection : Audio input connection to use" Enum (auto, embedded, aes, analog, analog-xlr, analog-rca).
      // SDI/HDMI carry embedded audio; any other video connector leaves the audio connection to the card.
      elements.asrc = el('decklinkaudiosrc', {
        'device-number': s.deviceNumber,
        connection: decklinkAudioConnection(s.connection),
        channels: String(s.audioChannels),
      });
      audioOut(elements, links, 'asrc', `in=${id}=a`);
    }
  } else if (input.kind === 'page') {
    const url = pageUrl(input.pageUrl, opts.httpUrl);
    const width = Number.isInteger(input.width) ? input.width : 1920;
    const height = Number.isInteger(input.height) ? input.height : 1080;
    const rate = fraction(input.frameRate ?? 50);
    pageVideo(elements, links, status, url, { producer: `in=${id}=v`, width, height, rate });
    // A page carries no sound: silence keeps the layer's audio source (`in=<id>=a`) connected.
    elements.silence = el('audiotestsrc', { wave: 'silence', 'is-live': true });
    audioOut(elements, links, 'silence', `in=${id}=a`);
  } else if (input.kind === 'media') {
    // A media input follows a media channel's live record: the file is the channel's, the transport (play, pause,
    // seek, loop) is its `gst.graph.playout=in=<i>.transport`, and the engine holds the last frame at EOS or loops
    // while the channel loops. Without a file there is nothing to play.
    const file = isObj(opts.live) ? opts.live.file : null;
    if (typeof file !== 'string' || !file) return [];
    const image = opts.live.itemKind === 'image' || mediaKindOfFile(file) === 'image';
    const audioOnly = opts.live.itemKind === 'audio' || mediaKindOfFile(file) === 'audio';
    // A blanked still shows black, not its last picture; it still needs a live branch for a layer's audio side.
    if (image && opts.live.blank === true) {
      colourSource(elements, links, 'blank', '#000000', fraction(50), { width: 320, height: 180 });
      elements.q_blank = el('queue');
      videoOut(elements, links, 'q_blank', `in=${id}=v`);
      elements.silence = el('audiotestsrc', { wave: 'silence', 'is-live': true });
      audioOut(elements, links, 'silence', `in=${id}=a`, { volume: true });
      return [{ key, value: graph(elements, links) }];
    }
    // The source element is named after the file: a new file is a new decoder, never a `uri` swapped under a
    // running (or EOS-ed) `uridecodebin3`, which would keep the old stream. The graph id and its status stay.
    const src = `src_${fileTag(file)}`;
    elements[src] = el('uridecodebin3', { uri: fileUri(opts.filesDir, file) });
    if (audioOnly) {
      // An audio file has no video pad: publish a black picture so a layer's video side and the Multiview cell
      // connect, and let the transport drive the sound.
      colourSource(elements, links, 'audio', '#000000', fraction(50), { width: 320, height: 180 });
      elements.q_audio = el('queue');
      videoOut(elements, links, 'q_audio', `in=${id}=v`);
      if (opts.hasAudio !== false) audioOut(elements, links, `${src}.audio`, `in=${id}=a`, { volume: true });
      else {
        elements.silence = el('audiotestsrc', { wave: 'silence', 'is-live': true });
        audioOut(elements, links, 'silence', `in=${id}=a`, { volume: true });
      }
      return [{ key, value: graph(elements, links) }];
    }
    if (image) {
      // A still has no transport (see `inputTransport`): imagefreeze turns its one decoded frame into a live
      // stream, so a viewer that connects after the decode still gets a picture (the Multiview's input cell).
      elements[`${src}_freeze`] = el('imagefreeze', { 'is-live': true });
      links.push([`${src}.video`, `${src}_freeze`]);
      videoOut(elements, links, `${src}_freeze`, `in=${id}=v`);
    } else {
      videoOut(elements, links, `${src}.video`, `in=${id}=v`);
    }
    // The backend probes the file: a still or a silent clip has no audio pad, and asking for one would not preroll.
    // A layer that uses the input always looks for its audio branch, so the graph publishes silence instead.
    if (opts.hasAudio !== false) audioOut(elements, links, `${src}.audio`, `in=${id}=a`, { volume: true });
    else {
      elements.silence = el('audiotestsrc', { wave: 'silence', 'is-live': true });
      audioOut(elements, links, 'silence', `in=${id}=a`, { volume: true });
    }
  } else if (input.kind === 'color') {
    // A solid colour as a live source. 320×180 keeps it 16:9 (the Multiview card and a WHEP viewer show a full
    // frame) at almost no bandwidth; the mixer scales it like any input. Silence keeps a layer's audio branch
    // connected, exactly as a page input does.
    colourSource(elements, links, 'color', input.color, fraction(input.frameRate ?? 50), { width: 320, height: 180 });
    elements.q_color = el('queue');
    videoOut(elements, links, 'q_color', `in=${id}=v`);
    elements.silence = el('audiotestsrc', { wave: 'silence', 'is-live': true });
    audioOut(elements, links, 'silence', `in=${id}=a`);
  } else {
    fail('unsupported', `input "${id}": kind "${input.kind}" is not supported yet`);
  }
  return [{ key, value: graph(elements, links) }];
}

// ── layer producers (playout=ly=<c>=<n>=<side>) ──

/** The producer types that run a pipeline of their own (§2.5). `color` lives in the channel graph, `input` has none. */
export const OWN_GRAPH_TYPES = Object.freeze(['media', 'page', 'transport']);
/** The producer types whose layer side carries audio into the channel's audiomixer. */
export const AUDIO_TYPES = Object.freeze(['media', 'transport', 'input']);

/** A decoded file: uridecodebin3 → video into `ly=…=v`; audio into `ly=…=a` when the file has audio. */
function mediaGraph(uri, producer, hasAudio = true) {
  const elements = {
    // gst-inspect uridecodebin3: "uri : URI to decode" String; src pads 'video_%u' / 'audio_%u' (Sometimes).
    dec: el('uridecodebin3', { uri }),
  };
  const links = [];
  videoOut(elements, links, 'dec.video', `${producer}=v`);
  // A file without audio never gets an audio pad; asking for one leaves the demuxer waiting (the pipeline does
  // not preroll). The backend probes the file and tells the builder, so a silent clip plays video-only.
  if (hasAudio) audioOut(elements, links, 'dec.audio', `${producer}=a`);
  return graph(elements, links);
}

/**
 * The graph of one layer side's producer, or `[]` when the producer has none (null, `color`, `input`, `route`).
 * A `route` reads another graph as an intersrc from the channel graph, so it opens no pipeline of its own; a
 * route that reads its own channel output throws `cycle` here too, so every caller is safe.
 * The playback of `media` and `transport` follows `gst.graph.<g>.transport`, written by T22.
 * `opts`:
 * - `filesDir`: the files root (`STUDIO_FILES_DIR`) for `media` and `transport`;
 * - `httpUrl`: the hub's HTTP URL (`STUDIO_HTTP_URL`) a relative page URL resolves against;
 * - `live`: the value of the producer's `live` key (a transport record) for `transport`;
 * - `channel`: the channel record, whose size and rate a page producer takes when it names none.
 */
export function producerGraph(c, n, side, producer, status, opts = {}) {
  if (side !== 'a' && side !== 'b') fail('invalid', `layer side "${side}" is not a or b`);
  if (isObj(producer) && producer.type === 'route') {
    const why = directRouteCycle(c, Number(n), producer);
    if (why) fail('cycle', why);
    return [];
  }
  if (!isObj(producer) || !OWN_GRAPH_TYPES.includes(producer.type)) return [];
  const id = layerGraphId(c, n, side);
  const key = graphKey(id);
  const name = `ly=${c}=${n}=${side}`;
  const hasAudio = opts.hasAudio !== false;
  if (producer.type === 'media') return [{ key, value: mediaGraph(fileUri(opts.filesDir, producer.file), name, hasAudio) }];
  if (producer.type === 'transport') {
    const file = isObj(opts.live) ? opts.live.file : null;
    if (!file) return []; // the transport record plays nothing (yet)
    return [{ key, value: mediaGraph(fileUri(opts.filesDir, file), name, hasAudio) }];
  }
  // page
  const url = pageUrl(producer.url, opts.httpUrl);
  const ch = isObj(opts.channel) ? opts.channel : {};
  const width = producer.width ?? ch.width ?? 1920;
  const height = producer.height ?? ch.height ?? 1080;
  const rate = fraction(producer.frameRate ?? ch.frameRate ?? 50);
  const elements = {};
  const links = [];
  pageVideo(elements, links, status, url, { producer: `${name}=v`, width, height, rate });
  return [{ key, value: graph(elements, links) }];
}

// ── channels (playout=ch=<c>) ──

/**
 * The intersink producer a layer side's video or audio comes from, or null (no stream of that kind). `opts` is
 * what a route needs: `routeSide(channel, layer)` names the routed layer's front graph side (default `a`).
 * A route is video only (T32): its layer side carries no audio into the routing channel.
 */
function sideSource(c, n, side, producer, kind, opts = {}) {
  if (!isObj(producer)) return null;
  if (producer.type === 'input') return producer.input ? `in=${producer.input}=${kind}` : null;
  if (producer.type === 'route') {
    if (kind !== 'v') return null;
    const why = directRouteCycle(c, Number(n), producer);
    if (why) fail('cycle', why);
    return routeSourceName(producer, opts).name;
  }
  if (kind === 'v' && OWN_GRAPH_TYPES.includes(producer.type)) return `ly=${c}=${n}=${side}=v`;
  if (kind === 'a' && AUDIO_TYPES.includes(producer.type)) return `ly=${c}=${n}=${side}=a`;
  return null;
}

/**
 * A solid colour as a video source: `videotestsrc` (`solid-color`, the colour as big-endian ARGB) → a 16×16 BGRA
 * capsfilter (the mixer scales the frame to its pad) → queue `q_<sfx>`. A `color` layer and the channel's background
 * are built the same way.
 */
function colourSource(elements, links, sfx, color, rate, { width = 16, height = 16 } = {}) {
  // gst-inspect videotestsrc: "pattern" Enum (solid-color); "foreground-color : Foreground color to use (big-endian
  // ARGB)" Unsigned Integer; "is-live : Whether to act as a live source" Boolean. A small BGRA frame carries the
  // colour and its alpha (checked: 0x80FF8000 → bytes 00 80 ff 80); the mixer scales it to the layer. A colour
  // input uses a 16:9 frame so the Multiview card is a full picture, not a square.
  elements[`src_${sfx}`] = el('videotestsrc', { pattern: 'solid-color', 'foreground-color': colorArgb(color), 'is-live': true });
  elements[`caps_${sfx}`] = el('capsfilter', { caps: `video/x-raw,format=BGRA,width=${width},height=${height},framerate=${rate}` });
  links.push([`src_${sfx}`, `caps_${sfx}`], [`caps_${sfx}`, `q_${sfx}`]);
}

/**
 * The channel graph and the prop groups of its mixer pads: the identity of each requested layer pad, and the full
 * frame of the background pad.
 *
 * `channel` is the record `channel.playout.<c>` (`width`, `height`, `frameRate`, `sampleRate`, `audioChannels`,
 * `background`). `layers` lists the layers: `{ layer: n, sides: { a?: Producer|null, b?: Producer|null },
 * front?: 'a'|'b' }`. `front` is the graph side the mixer treats as its `a` (the current picture; default `a`):
 * after a take swaps the side assignments (T24), the pad of graph side `b` gets identity side `a`.
 *
 * Video (`glvideomixer`, A11). The background is a solid colour source at zorder 0, on pad `layerPad(0, 'a')` (layers
 * are ≥ 1, so no layer uses that pad). It is always present, so the shape of the graph does not depend on the colour;
 * only its `foreground-color` does. Each layer side with a picture: intersrc (or, for `color`, a solid colour source)
 * → queue → videoconvert (RGBA) → glupload → glshader (the wipe pass, ST06) → the mixer pad `layerPad(n, side)`.
 * The mixer → capsfilter (RGBA at the channel's size and rate) → queue → the intersink `ch=<c>=v`. The
 * queue decouples the mixer from a consumer that has not attached yet (the screen, WHEP or record graph
 * attaches later), so the graph can preroll.
 *
 * The `glshader` is on both sides, always: a take's incoming side is whichever side the layer machine is not
 * showing (`front` flips after every take, T24), so both pads need the pass; a `wipe` prop group on the shader
 * keeps it the identity except during a wipe. `glupload` is required before `glshader`: without it the shader
 * makes its own GL context and its GLMemory cannot be linked to the mixer's shared-context pads. The GLSL lives
 * in the engine (`src/mixer/wipe.glsl`); the graph only marks the element `"wipe": true`.
 *
 * Audio (§2.5 Audio, T21 as amended). Each layer side with sound (media, transport, input): intersrc → audioconvert →
 * audioresample → capsfilter `acaps_<n>_<side>` (the channel's format) → volume `vol_<n>_<side>` → the layer's audiomixer
 * `amix_<n>`. A layer with no audio side gets a silent audiotestsrc → capsfilter `silcaps_<n>` (the same format) into its
 * `amix_<n>`. `amix_<n>` → level `lv_<n>` (the layer meter: post-fader and pre-mix) → the channel audiomixer
 * `amix` → capsfilter (the channel's format) → volume `master` → level `level` (the master meter) → intersink
 * `ch=<c>=a`. Every layer has exactly one `lv_<n>`, so the meter frame depends on the set of layers only. The meter
 * (`playout.<c>.meter`) lists the layers' levels in ascending layer number, then `level`.
 *
 * Every audio mixer input is a request pad (`sink_%u`): audio has no prop groups, so its pads need no fixed names.
 * No livesync (A2). Every mixer is `force-live`, so an empty channel still runs: its background and silence.
 * `opts.routeSide(channel, layer)` names the front graph side of a layer a route reads (default `a`, T32).
 */
export function channelGraph(c, channel, layers, status, opts = {}) {
  if (!isObj(channel)) fail('invalid', `channel "${c}" has no record`);
  const id = channelGraphId(c);
  const key = graphKey(id);
  const width = channel.width ?? 1920;
  const height = channel.height ?? 1080;
  const rate = fraction(channel.frameRate ?? 50);
  const sampleRate = channel.sampleRate ?? 48000;
  const audioChannels = channel.audioChannels ?? 2;
  // The channel's audio format (§2.5): every audio source is converted to it before the mixers (T21 as amended).
  const audioCaps = `audio/x-raw,format=F32LE,layout=interleaved,rate=${sampleRate},channels=${audioChannels}`;
  // §2.5 Audio: the per-side strip (gate → compressor → EQ) and the master processor chain exist only when the
  // engine has the statically linked strom-dsp elements (ST01). Their values are prop groups from derive.js, so
  // the graph shape does not change when an operator edits them.
  const stripReady = hasElement(status, 'stromdsp-gate') && hasElement(status, 'stromdsp-compressor') && hasElement(status, 'stromdsp-equalizer');
  const masterFx = hasElement(status, 'stromdsp-broadcastprocessor');
  const loudnessMeter = hasElement(status, 'stromdsp-meter');
  const elements = {
    // gst-inspect glvideomixer (A11): `background` is the enum checker|black|white|transparent (default checker). The
    // colour is the solid source below, so the mixer's own background is `transparent`: nothing shows through the
    // colour's alpha. `force-live` is a construct-only property of the bin (gst-inspect: default false), set here.
    [MIXER]: el('glvideomixer', { background: 'transparent', 'force-live': true }),
    // ST07: the post-mix master FX pass. The engine supplies its fragment (`master-fx.glsl`); the `fx`
    // prop group selects an effect and its progress, and `none` is an identity pass. `glshader` emits
    // GLMemory, so `gldownload` is the boundary back to the system-memory capsfilter and the queue.
    vfx: { factory: 'glshader', 'master-fx': true },
    vfxdown: el('gldownload'),
    vcaps: el('capsfilter', { caps: `video/x-raw,format=RGBA,width=${width},height=${height},framerate=${rate},pixel-aspect-ratio=1/1` }),
    q_vout: el('queue'),
    vout: el('intersink', { 'producer-name': `ch=${c}=v` }),
    [AUDIO_MIXER]: el('audiomixer', { 'force-live': true }),
    acaps: el('capsfilter', { caps: audioCaps }),
    master: el('volume'),
    aout: el('intersink', { 'producer-name': `ch=${c}=a` }),
  };
  if (masterFx) {
    // ST03: the processor stays in the chain when disabled (its bypass is a dry path delayed by its own latency,
    // 5.60 ms standard at 48 kHz); derive.js drives `mfx` and the loudness meter element.
    elements.mfx = el('stromdsp-broadcastprocessor', { ...masterProcessorElementProps(neutralMasterProcessor()), 'meter-interval': 0 });
    if (loudnessMeter) {
      // ST03: the element's message becomes `playout.<c>.loudness` at its interval (2 Hz).
      elements.mmeter = {
        factory: 'stromdsp-meter',
        props: { interval: 500, 'true-peak': true },
        loudness: { subject: `playout.${c}.loudness`, element: 'mmeter', interval: 500 },
      };
    }
    // The processor takes and returns F32LE interleaved (`acaps` above); the convert after the meter is the
    // boundary back to whatever the intersink negotiates (§2.5 Audio).
    elements.mconv = el('audioconvert');
  }
  const links = [
    [MIXER, 'vfx'],
    ['vfx', 'vfxdown'],
    ['vfxdown', 'vcaps'],
    ['vcaps', 'q_vout'],
    ['q_vout', 'vout'],
  ];
  const groups = [];
  const meters = [];
  // The background (A11): a solid colour at zorder 0, always present. Its pad is layer 0's, which no layer uses.
  const bgPad = layerPad(0, 'a');
  colourSource(elements, links, 'bg', channel.background ?? '#000000', rate);
  elements.q_bg = el('queue');
  links.push(['q_bg', `${MIXER}.${bgPad}`]);
  // Its zorder is its layer (0), and its frame is the whole output: a pad's width and height default to 0 (gst-inspect
  // glvideomixer), so the 16×16 source needs an explicit size to fill the output. The values are normalized (§2.5).
  groups.push({ key: padGroupKey(id, MIXER, bgPad, 'identity'), value: { values: { layer: 0, side: 'a' } } });
  groups.push({ key: padGroupKey(id, MIXER, bgPad, 'transform'), value: { values: { x: 0, y: 0, width: 1, height: 1 } } });
  const list = (Array.isArray(layers) ? layers : []).filter((l) => isObj(l) && Number.isInteger(l.layer) && l.layer >= 1);
  const seen = new Set();
  for (const l of [...list].sort((a, b) => a.layer - b.layer)) {
    if (seen.has(l.layer)) fail('invalid', `layer ${l.layer} is listed twice`);
    seen.add(l.layer);
    const n = l.layer;
    const front = l.front === 'b' ? 'b' : 'a';
    for (const side of ['a', 'b']) {
      const producer = l.sides?.[side];
      if (!isObj(producer)) continue;
      const pad = layerPad(n, side);
      const sfx = `${n}_${side}`;
      let picture = false;
      if (producer.type === 'color') {
        colourSource(elements, links, sfx, producer.color, rate);
        picture = true;
      } else {
        const v = sideSource(c, n, side, producer, 'v', opts);
        if (v) {
          // gst-inspect intersrc: "producer-name : Producer Name to consume from" String.
          elements[`src_${sfx}`] = el('intersrc', { 'producer-name': v });
          links.push([`src_${sfx}`, `q_${sfx}`]);
          picture = true;
        }
      }
      if (picture) {
        elements[`q_${sfx}`] = el('queue');
        // ST06: the wipe pass. videoconvert fixes RGBA; glupload shares the mixer's GL context (a glshader on
        // system memory would make its own, and its GLMemory could not link to the mixer's pads).
        elements[`vconv_${sfx}`] = el('videoconvert');
        elements[`glup_${sfx}`] = el('glupload');
        elements[`wipe_${sfx}`] = { factory: 'glshader', wipe: true };
        links.push(
          [`q_${sfx}`, `vconv_${sfx}`],
          [`vconv_${sfx}`, `glup_${sfx}`],
          [`glup_${sfx}`, `wipe_${sfx}`],
          [`wipe_${sfx}`, `${MIXER}.${pad}`],
        );
        // The pad's identity (§2.4: `zorder` = layer, and `b` is the incoming side of a transition): a pad property, so a
        // prop group on the pad (§2.3).
        groups.push({ key: padGroupKey(id, MIXER, pad, 'identity'), value: { values: { layer: n, side: side === front ? 'a' : 'b' } } });
      }
    }
    // Audio (§2.5 Audio, T21 as amended): each layer side with sound goes through its volume into the layer's audiomixer;
    // a layer with none gets a silent source instead, so every layer has a meter.
    const audio = ['a', 'b'].flatMap((side) => {
      const source = sideSource(c, n, side, l.sides?.[side], 'a');
      return source ? [{ side, source }] : [];
    });
    for (const { side, source } of audio) {
      const sfx = `${n}_${side}`;
      elements[`asrc_${sfx}`] = el('intersrc', { 'producer-name': source });
      elements[`aconv_${sfx}`] = el('audioconvert');
      // audiomixer does not convert rates (a 44.1 kHz source into a 48 kHz mixer is not-negotiated), so the source is
      // resampled and its format fixed to the channel's before the volume.
      elements[`ares_${sfx}`] = el('audioresample');
      elements[`acaps_${sfx}`] = el('capsfilter', { caps: audioCaps });
      // §2.5 Audio (ST04): the console strip order is gate → compressor → EQ → fader. The element values come as
      // prop groups from derive.js; the graph sets the neutral record (all disabled), so adding the strip changes
      // no sound. Without the strom-dsp elements the chain is the capsfilter into the volume.
      if (stripReady) {
        elements[`gate_${sfx}`] = el('stromdsp-gate', gateElementProps(neutralGate()));
        elements[`comp_${sfx}`] = el('stromdsp-compressor', compElementProps(neutralComp()));
        elements[`eq_${sfx}`] = el('stromdsp-equalizer', eqElementProps(neutralEq()));
      }
      // gst-inspect volume: "volume : volume factor, 1.0=100%" Double 0–10. T28 drives it with prop groups.
      elements[`vol_${sfx}`] = el('volume');
      links.push([`asrc_${sfx}`, `aconv_${sfx}`], [`aconv_${sfx}`, `ares_${sfx}`], [`ares_${sfx}`, `acaps_${sfx}`]);
      if (stripReady) links.push([`acaps_${sfx}`, `gate_${sfx}`], [`gate_${sfx}`, `comp_${sfx}`], [`comp_${sfx}`, `eq_${sfx}`], [`eq_${sfx}`, `vol_${sfx}`]);
      else links.push([`acaps_${sfx}`, `vol_${sfx}`]);
      links.push([`vol_${sfx}`, `amix_${n}.sink_%u`]);
    }
    if (!audio.length) {
      // gst-inspect audiotestsrc: "wave" Enum (silence = 4); "is-live : Whether to act as a live source" Boolean. Live, so
      // it paces with the clock instead of flooding the mixer.
      elements[`silence_${n}`] = el('audiotestsrc', { wave: 'silence', 'is-live': true });
      // The same format as a source with sound (T21 as amended).
      elements[`silcaps_${n}`] = el('capsfilter', { caps: audioCaps });
      links.push([`silence_${n}`, `silcaps_${n}`], [`silcaps_${n}`, `amix_${n}.sink_%u`]);
    }
    // gst-inspect audiomixer: `force-live` is construct-only (default false). As on the channel's mixer, the layer's mix
    // keeps running when a side stops, so its level keeps posting.
    elements[`amix_${n}`] = el('audiomixer', { 'force-live': true });
    elements[`lv_${n}`] = el('level');
    links.push([`amix_${n}`, `lv_${n}`], [`lv_${n}`, `${AUDIO_MIXER}.sink_%u`]);
    meters.push(`lv_${n}`);
  }
  // The master meter: the layers' meters in ascending layer number, then this one, the last of the frame (§2.5).
  elements.level = { factory: 'level', meter: { subject: `playout.${c}.meter`, elements: [...meters, 'level'] } };
  links.push([AUDIO_MIXER, 'acaps'], ['acaps', 'master']);
  if (masterFx) {
    links.push(['master', 'mfx']);
    if (loudnessMeter) links.push(['mfx', 'mmeter'], ['mmeter', 'level']);
    else links.push(['mfx', 'level']);
    links.push(['level', 'mconv'], ['mconv', 'aout']);
  } else {
    links.push(['master', 'level'], ['level', 'aout']);
  }
  return [{ key, value: graph(elements, links) }, ...groups];
}

// ── sub-mixes (playout=sub=<c>=<min>=<max>) ──

/**
 * The sub-mix graph of a channel's layers `[min, max]` (T32), and the prop groups of its mixer pads:
 * `glvideomixer` → capsfilter (RGBA, the channel's size and rate) → intersink `sub=<c>=<min>=<max>=v`.
 *
 * Each layer in the range with a picture on its front side contributes one pad, `layerPad(n, 'a')`: an intersrc
 * of the routed producer (`ly=…=v`, `in=…=v`, or the source a nested route names), or a solid colour source for a
 * `color` layer. The pad groups come from the layer's own keys (`transform`, `blend`, `levels`, `on`/`fade`), so a
 * range keeps the layers' placement and opacity; there is no transition group, since a sub-mix has one side per
 * layer. `layers` entries are `{ layer, sides, front, state, times }` (the shape `channelGraph` takes plus the
 * layer prop values its pads need). `opts.routeSide` resolves a nested route's front side.
 *
 * The background colour source exists only when `min <= 0`: layer 0 is the background (the clean-feed convention
 * `layers: [0, <bus>]` in §2.6), so a range above 0 is transparent where no layer paints. The graph is video
 * only: a route range is a video source, and an output range keeps the channel's own audio.
 */
export function subGraph(c, channel, layers, status, { min, max, routeSide } = {}) {
  if (!isObj(channel)) fail('invalid', `channel "${c}" has no record`);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) {
    fail('invalid', `sub-mix range [${min}, ${max}] is not two integers with 0 ≤ min ≤ max`);
  }
  const id = subGraphId(c, min, max);
  const key = graphKey(id);
  const width = channel.width ?? 1920;
  const height = channel.height ?? 1080;
  const rate = fraction(channel.frameRate ?? 50);
  const elements = {
    // The same mixer as the channel (A11). `transparent` lets the routed layer show through a range without a
    // background; the background colour below is the solid source at zorder 0 when the range includes layer 0.
    [MIXER]: el('glvideomixer', { background: 'transparent', 'force-live': true }),
    vcaps: el('capsfilter', { caps: `video/x-raw,format=RGBA,width=${width},height=${height},framerate=${rate},pixel-aspect-ratio=1/1` }),
    vout: el('intersink', { 'producer-name': `sub=${c}=${min}=${max}=v` }),
  };
  const links = [
    [MIXER, 'vcaps'],
    ['vcaps', 'vout'],
  ];
  const groups = [];
  if (min <= 0) {
    const bgPad = layerPad(0, 'a');
    colourSource(elements, links, 'bg', channel.background ?? '#000000', rate);
    elements.q_bg = el('queue');
    links.push(['q_bg', `${MIXER}.${bgPad}`]);
    groups.push({ key: padGroupKey(id, MIXER, bgPad, 'identity'), value: { values: { layer: 0, side: 'a' } } });
    groups.push({ key: padGroupKey(id, MIXER, bgPad, 'transform'), value: { values: { x: 0, y: 0, width: 1, height: 1 } } });
  }
  const list = (Array.isArray(layers) ? layers : []).filter((l) => isObj(l) && Number.isInteger(l.layer) && l.layer >= 1);
  const seen = new Set();
  for (const l of [...list].sort((a, b) => a.layer - b.layer)) {
    const n = l.layer;
    if (n < Math.max(1, min) || n > max || seen.has(n)) continue;
    seen.add(n);
    const front = l.front === 'b' ? 'b' : 'a';
    const producer = l.sides?.[front];
    if (!isObj(producer)) continue;
    const pad = layerPad(n, 'a');
    let picture = false;
    if (producer.type === 'color') {
      colourSource(elements, links, `${n}_a`, producer.color, rate);
      picture = true;
    } else {
      const source = sideSource(c, n, front, producer, 'v', { routeSide });
      if (source) {
        elements[`src_${n}_a`] = el('intersrc', { 'producer-name': source });
        links.push([`src_${n}_a`, `q_${n}_a`]);
        picture = true;
      }
    }
    if (!picture) continue;
    elements[`q_${n}_a`] = el('queue');
    links.push([`q_${n}_a`, `${MIXER}.${pad}`]);
    groups.push({ key: padGroupKey(id, MIXER, pad, 'identity'), value: { values: { layer: n, side: 'a' } } });
    for (const g of layerProps(c, n, l.state ?? {}, l.times ?? {}, { graph: id, sides: ['a'], front: 'a', transition: false })) groups.push(g);
  }
  return [{ key, value: graph(elements, links) }, ...groups];
}

// ── outputs (playout=out=<c>=<o>) ──

/** The output kinds `outputGraph` builds; `record` comes with a later task. */
export const OUTPUT_KINDS = Object.freeze(['srt', 'rtmp', 'rtsp', 'ndi', 'screen', 'decklink']);

/**
 * The encode chains of an output: the channel's video (`video`, an intersrc producer name; `ch=<c>=v` by default,
 * `sub=<c>=<min>=<max>=v` for a layer range) → videoconvert → H.264 encoder → h264parse, and audio (intersrc
 * `ch=<c>=a` → audioconvert → audioresample → stereo 48 kHz → AAC encoder → aacparse). A range is picture only:
 * the audio stays the channel's full mix. Returns the elements and links; `vparse` and `aparse` are the ends.
 */
function encodeChains(c, record, status, platform, video = `ch=${c}=v`) {
  const videoEncoder = needEncoder('h264', status, platform);
  const audio = needEncoder('aac', status, platform);
  const v = isObj(record.video) ? record.video : {};
  const a = isObj(record.audio) ? record.audio : {};
  const elements = {
    vsrc: el('intersrc', { 'producer-name': video }),
    vconv: el('videoconvert'),
    venc: encoderElement(videoEncoder, { bitrate: v.bitrate ?? 6000, keyint: v.keyint ?? 50 }),
    // gst-inspect h264parse: "config-interval : Send SPS and PPS Insertion Interval in seconds … (-1 = send with every IDR frame)" Integer.
    vparse: el('h264parse', { 'config-interval': -1 }),
    asrc: el('intersrc', { 'producer-name': `ch=${c}=a` }),
    aconv: el('audioconvert'),
    ares: el('audioresample'),
    acaps: el('capsfilter', { caps: 'audio/x-raw,rate=48000,channels=2' }),
    aenc: encoderElement(audio, { bitrate: a.bitrate ?? 128 }),
    aparse: el('aacparse'),
  };
  const links = [
    ['vsrc', 'vconv'],
    ['vconv', 'venc'],
    ['venc', 'vparse'],
    ['asrc', 'aconv'],
    ['aconv', 'ares'],
    ['ares', 'acaps'],
    ['acaps', 'aenc'],
    ['aenc', 'aparse'],
  ];
  return { elements, links };
}

/**
 * The graph of an NDI output (STROM.md ST10, Strom's `ndi.rs`): raw video, never H.264. `audio_video` combines
 * the channel's video and audio in `ndisinkcombiner` (its `audio` pad is on request, caps F32LE interleaved) and
 * feeds `ndisink`; `video` and `audio` skip the combiner and feed `ndisink` directly (its sink takes
 * `video/x-raw` or `audio/x-raw` F32LE). `ndi-name` is the published stream name, `async=false` keeps a sink with
 * no data yet from holding the output in PAUSED.
 */
function ndiOutput(c, o, record, status, video = `ch=${c}=v`) {
  const where = `output "${o}"`;
  const s = ndiSettings(record, { mode: 'output', where });
  requireFactories(status, ['ndisink', ...(s.stream === 'audio_video' ? ['ndisinkcombiner'] : [])], 'ndi-runtime', where, 'the NDI runtime (NDI Tools or the NDI SDK) and the GStreamer NDI plugin (gst-plugin-ndi)');
  const elements = {
    // gst-inspect ndisink: "ndi-name : NDI Name to use" String; "async : Go asynchronously to PAUSED" Boolean;
    // the sink pad takes video/x-raw (UYVY, BGRA, …) or audio/x-raw F32LE interleaved.
    sink: el('ndisink', { 'ndi-name': s.name, async: false }),
  };
  const links = [];
  if (s.stream !== 'audio') {
    // gst-inspect intersrc: "producer-name : Producer Name to consume from" String.
    elements.vsrc = el('intersrc', { 'producer-name': video });
    elements.vconv = el('videoconvert');
    links.push(['vsrc', 'vconv']);
  }
  if (s.stream !== 'video') {
    elements.asrc = el('intersrc', { 'producer-name': `ch=${c}=a` });
    elements.aconv = el('audioconvert');
    elements.ares = el('audioresample');
    // The combiner's request pad and ndisink's audio branch take interleaved F32LE (§1: the DSP boundary).
    elements.acaps = el('capsfilter', { caps: 'audio/x-raw,format=F32LE,layout=interleaved' });
    links.push(['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'acaps']);
  }
  if (s.stream === 'audio_video') {
    // gst-inspect ndisinkcombiner: SINK pads 'video' (always) and 'audio' (on request), SRC 'src' (video/x-raw).
    elements.comb = el('ndisinkcombiner');
    links.push(['vconv', 'comb.video'], ['acaps', 'comb.audio'], ['comb', 'sink']);
  } else {
    links.push([s.stream === 'video' ? 'vconv' : 'acaps', 'sink']);
  }
  return graph(elements, links);
}

/**
 * The settings of a `screen` output record (T53): the monitor index, fullscreen or windowed, the windowed
 * size and the media it carries. `fullscreen` defaults to true (a show output fills its monitor); a window
 * defaults to 1280×720. The window title is the record's `name`.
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
function screenOutput(c, o, record, status, video = `ch=${c}=v`) {
  const where = `output "${o}"`;
  const s = screenSettings(record, where);
  if (status?.display?.available !== true) {
    fail('unavailable', `${where}: the engine has no window server; a screen output needs a desktop session on the hub machine`, 'screen-runtime');
  }
  requireFactories(status, s.stream === 'audio' ? ['autoaudiosink'] : ['appsink', ...(s.stream === 'video' ? [] : ['autoaudiosink'])], 'screen-runtime', where, 'GStreamer’s core plugins and an audio sink (gst-plugins-base/good)');
  const elements = {};
  const links = [];
  if (s.stream !== 'audio') {
    // gst-inspect intersrc: "producer-name : Producer Name to consume from" String.
    elements.vsrc = el('intersrc', { 'producer-name': video });
    elements.vconv = el('videoconvert');
    // The engine's display presents RGBA (or BGRA) frames; fixing RGBA keeps one texture format for every
    // channel size and lets the window's texture upload be a row copy.
    elements.vcaps = el('capsfilter', { caps: 'video/x-raw,format=RGBA' });
    elements.sink = {
      factory: 'appsink',
      // gst-inspect appsink: "sync : Sync on the clock" Boolean; "max-buffers : Maximum number of buffers to
      // queue" Unsigned Integer; "drop : Drop old buffers when the buffer queue is full" Boolean.
      props: { sync: true, 'max-buffers': 1, drop: true, 'enable-last-sample': false },
      display: {
        mode: s.fullscreen ? 'fullscreen' : 'window',
        display: s.display,
        // The engine caps a window title at 200 bytes; 50 code points fit in that at UTF-8's 4 bytes.
        title: [...String(record?.name || o)].slice(0, 50).join(''),
        ...(s.fullscreen ? {} : { width: s.width, height: s.height }),
      },
    };
    links.push(['vsrc', 'vconv'], ['vconv', 'vcaps'], ['vcaps', 'sink']);
  }
  if (s.stream !== 'video') {
    elements.asrc = el('intersrc', { 'producer-name': `ch=${c}=a` });
    elements.aconv = el('audioconvert');
    elements.ares = el('audioresample');
    // gst-inspect autoaudiosink: the best audio sink the machine has (osxaudiosink, wasapisink,
    // pulsesink/pipewiresink). It is a bin, so it is not given a capsfilter: it negotiates through the
    // converters. `sync` stays at its default (true), so sound follows the same pipeline clock as the window.
    elements.asink = el('autoaudiosink');
    links.push(['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'asink']);
  }
  return graph(elements, links);
}

/** The black filler that drives an audio-only DeckLink output's videosink (Strom's `video_filler`). */
function decklinkFiller() {
  return {
    src: el('videotestsrc', { pattern: 'black', 'is-live': true }),
    // gst-inspect decklinkvideosink 1080p25 takes UYVY 1920×1080 progressive at 25 fps.
    caps: el('capsfilter', { caps: 'video/x-raw,format=UYVY,width=1920,height=1080,framerate=25/1,interlace-mode=progressive' }),
  };
}

/**
 * The graph of a DeckLink output (STROM.md ST11, Strom's `decklink.rs`): raw video to `decklinkvideosink`
 * (`mode`, `video-format`, `keyer-mode`) and audio to `decklinkaudiosink` on the same device. The video sink is
 * always created; in `audio` mode a live black `videotestsrc` drives it so the pipeline reaches PLAYING. The stock
 * sink has no genlock property, so `genlock` is accepted and documented as a mode-matched output (see the README).
 */
function decklinkOutput(c, o, record, status, devices = [], video = `ch=${c}=v`) {
  const where = `output "${o}"`;
  const s = decklinkSettings(record, { output: true, where });
  const factories = ['decklinkvideosink', ...(s.stream === 'video' ? [] : ['decklinkaudiosink'])];
  requireFactories(status, factories, 'decklink-runtime', where, 'the Blackmagic Desktop Video driver and GStreamer’s DeckLink plugin (gst-plugins-bad)');
  requireDecklinkDevice(devices, s.deviceNumber, where);
  const elements = {};
  const links = [];
  if (s.stream === 'audio') {
    Object.assign(elements, decklinkFiller());
    elements.sink = el('decklinkvideosink', {
      'device-number': s.deviceNumber,
      mode: DECKLINK_AUDIO_ONLY_MODE,
      'video-format': DECKLINK_AUDIO_ONLY_FORMAT,
    });
    links.push(['src', 'caps'], ['caps', 'sink']);
  } else {
    elements.vsrc = el('intersrc', { 'producer-name': video });
    elements.vconv = el('videoconvert');
    elements.vcaps = el('capsfilter', { caps: decklinkCaps(s.mode, s.videoFormat) });
    // gst-inspect decklinkvideosink: "mode : Video Mode to use for playback" Enum "GstDecklinkModes";
    // "video-format : Video format type to use" Enum "GstDecklinkVideoFormat"; "keyer-mode : Keyer mode to be
    // enabled" Enum "GstDecklinkKeyerMode" (off, internal, external).
    const props = { 'device-number': s.deviceNumber, mode: s.mode, 'video-format': s.videoFormat };
    if (s.keyer !== 'off') props['keyer-mode'] = s.keyer;
    elements.sink = el('decklinkvideosink', props);
    links.push(['vsrc', 'vconv'], ['vconv', 'vcaps'], ['vcaps', 'sink']);
  }
  if (s.stream !== 'video') {
    elements.asrc = el('intersrc', { 'producer-name': `ch=${c}=a` });
    elements.aconv = el('audioconvert');
    elements.ares = el('audioresample');
    // gst-inspect decklinkaudiosink: sink caps S16LE/S32LE, 2/8/16 channels, 48 kHz, interleaved. `async=false`
    // keeps a sink with no audio yet from holding the pipeline in PAUSED.
    elements.acaps = el('capsfilter', { caps: `audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=${s.audioChannels}` });
    elements.asink = el('decklinkaudiosink', { 'device-number': s.deviceNumber, async: false });
    links.push(['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'acaps'], ['acaps', 'asink']);
  }
  return graph(elements, links);
}

/**
 * Why an input record cannot become a graph (a message), or null. The networked kinds are checked the way
 * `inputUri` does, so an invalid SRT or RTSP URI is refused at the write with `event.playout.error` naming the
 * input rather than only failing its graph later. NDI and DeckLink records are checked by their own settings
 * functions (the fields the schema cannot require), so an NDI input without a name/address and a DeckLink
 * record with an unknown mode are refused the same way.
 */
export function inputRecordProblem(record) {
  if (!isObj(record)) return null;
  try {
    if (['srt', 'rtsp', 'uri'].includes(record.kind)) inputUri(record);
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
    if (record.kind === 'srt') srtOutput(record);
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
 * `opts.platform` picks the encoder table (default: from `gst.status`, `platformOf`); `opts.devices` is the
 * engine's `gst.devices` list, which a DeckLink output checks for its card. A `layers` range reads the sub-mix
 * `sub=<c>=<min>=<max>=v` (T32) as its video and keeps the channel's audio; `record` comes later
 * (GraphError `unsupported`).
 */
export function outputGraph(c, o, record, status, opts = {}) {
  if (!isObj(record)) fail('invalid', `output "${o}" has no record`);
  if (!OUTPUT_KINDS.includes(record.kind)) fail('unsupported', `output "${o}": kind "${record.kind}" is not supported yet`);
  const range = outputRange(record.layers);
  const id = outputGraphId(c, o);
  const key = graphKey(id);
  const platform = opts.platform ?? platformOf(status);
  const named = (run) => {
    try {
      return run();
    } catch (err) {
      if (err instanceof GraphError) fail(err.code, `output "${o}": ${err.message}`, err.runtime);
      throw err;
    }
  };
  // NDI and DeckLink carry raw media: they have no encode chains and their own settings checks. An output range
  // uses the sub-mix for video and keeps the channel's audio, like the encoded kinds.
  const videoSource = range ? `sub=${c}=${range[0]}=${range[1]}=v` : `ch=${c}=v`;
  if (record.kind === 'ndi') return [{ key, value: ndiOutput(c, o, record, status, videoSource) }];
  if (record.kind === 'screen') return [{ key, value: screenOutput(c, o, record, status, videoSource) }];
  if (record.kind === 'decklink') return [{ key, value: decklinkOutput(c, o, record, status, opts.devices, videoSource) }];
  // The kind-specific URL and options are checked before the encoders, so an invalid URI is the error a record
  // reports even on a machine without an encoder installed.
  const srt = record.kind === 'srt' ? named(() => srtOutput(record)) : null;
  const rtmp = record.kind === 'rtmp' ? named(() => rtmpLocation(record)) : null;
  const rtsp = record.kind === 'rtsp' ? named(() => rtspOutput(record)) : null;
  const video = range ? `sub=${c}=${range[0]}=${range[1]}=v` : `ch=${c}=v`;
  const { elements, links } = encodeChains(c, record, status, platform, video);

  if (srt) {
    // gst-inspect mpegtsmux: "alignment : Number of packets per buffer … (7 for UDP streaming)" Integer; pads 'sink_%d' (request).
    elements.mux = el('mpegtsmux', { alignment: 7 });
    // gst-inspect srtsink: "uri : URI in the form of srt://address:port" String; "mode : SRT connection mode"
    // Enum (caller, listener, rendezvous); "latency : Minimum latency (milliseconds)" Integer; "passphrase :
    // Password for the encrypted transmission" String (write only); "pbkeylen : Crypto key length in bytes"
    // Enum (16, 24, 32); "auto-reconnect : Automatically reconnect when connection fails" Boolean (default
    // true); "wait-for-connection : Block the stream until a client connects" Boolean (default true).
    elements.sink = el('srtsink', srt.sink);
    links.push(['vparse', 'mux.sink_%d'], ['aparse', 'mux.sink_%d']);
    if (srt.queue) {
      // gst-inspect queue: "leaky : Where the queue leaks…" Enum (downstream); "max-size-time : Max. amount of
      // data in the queue (in ns)" Unsigned Integer64.
      elements.qsink = el('queue', srt.queue);
      links.push(['mux', 'qsink'], ['qsink', 'sink']);
    } else {
      links.push(['mux', 'sink']);
    }
    return [{ key, value: graph(elements, links) }];
  }

  if (record.kind === 'rtmp') {
    // gst-inspect flvmux: "streamable : If set to true, the output should be as if it is to be streamed …" Boolean;
    // request pads 'video' and 'audio' (gst-inspect "SINK template: 'video' Availability: On request").
    elements.mux = el('flvmux', { streamable: true });
    // gst-inspect rtmp2sink: "location : Location of RTMP stream to access" String; "async : Go asynchronously to
    // PAUSED" Boolean. `async=false` keeps an unreachable server from holding the pipeline in PAUSED: it reports
    // an error instead, which the engine rebuilds after 2, 5, then 10 s (rtmp2sink has no reconnect property).
    elements.sink = el('rtmp2sink', { location: rtmp, async: false });
    links.push(['vparse', 'mux.video'], ['aparse', 'mux.audio'], ['mux', 'sink']);
    return [{ key, value: graph(elements, links) }];
  }

  // rtsp
  if (rtsp.mode === 'serve') {
    // gst-inspect rtph264pay: "config-interval : Send SPS and PPS Insertion Interval in seconds … (-1 = with every IDR)"
    // Integer; "pt : The payload type of the packets" Unsigned Integer. gst-inspect rtpmp4gpay: "pt" likewise.
    elements.pay0 = el('rtph264pay', { 'config-interval': -1, pt: 96 });
    elements.pay1 = el('rtpmp4gpay', { pt: 97 });
    links.push(['vparse', 'pay0'], ['aparse', 'pay1']);
    return [{ key, value: graph(elements, links, { mount: `/${c}/${o}` }) }];
  }
  // gst-inspect rtspclientsink: "location : Location of the RTSP url to read" String; "latency : Amount of ms to
  // buffer" Unsigned Integer; pads 'sink_%u' (request).
  const sink = { location: rtsp.location };
  if (Number.isInteger(record.latency)) sink.latency = record.latency;
  elements.sink = el('rtspclientsink', sink);
  links.push(['vparse', 'sink.sink_%u'], ['aparse', 'sink.sink_%u']);
  return [{ key, value: graph(elements, links) }];
}
