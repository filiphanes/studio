/**
 * WHEP on the playout side (GSTREAMER.md §2.5, T30): the target parser, the `playout=wr=<target>` graph
 * builder, the session table, and the `ext.playout.http` routes behind the hub's `/playout/whep` mount.
 *
 * Targets:
 * - `<c>`: the channel mix, `ch=<c>=v` / `ch=<c>=a`;
 * - `<c>/<n>`: the layer's picture, i.e. the producer on the front side of its machine;
 * - `<c>/<n>/next`: the back side (the preloaded `next`, or the incoming side of a running take);
 * - `input/<i>`: one input, `in=<i>=v` / `in=<i>=a`.
 *
 * A target resolves to the intersrc producer names playout already publishes: a media, page or transport
 * producer on layer side `a`/`b` is `ly=<c>=<n>=<side>=v|a`; an input producer (or the `input/<i>` target)
 * is `in=<i>=v|a`; a `color` producer has no graph of its own, so it has no WHEP stream (404) — the
 * channel target shows it mixed.
 *
 * The `wr` graph is a KV `gst.graph.*` key like any other: it is written here, read by the engine, and its
 * status is read-only. Sessions live only in this backend's memory. The graph is removed 10 s after its
 * last session closes, so a reconnecting viewer finds it again; its key is `persist:false` by the `gst`
 * graph rule (the hub never persists `gst.graph.*`).
 *
 * Pure graph building: `parseTarget`, `resolveTarget`, `wrGraph` take no I/O; `createWhep` takes a small
 * dependency object (`put`, `deleteKey`, `request`, `waitForGraph`, `status`) so the tests use a fake bus
 * and KV. `whepRoutes` is the route table for the SDK's `ext-http` router (`sdk/node/ext-http.js`).
 */
import { AUDIO_TYPES, chooseEncoder, encoderElement, ENCODERS, GraphError, hasElement, OWNER } from './graphs.js';

/** The hub mount the manifest declares. */
export const WHEP_PREFIX = '/playout/whep';
/** How long a `wr` graph stays after its last viewer leaves (a reconnect window, §2.5). */
export const WHEP_GRAPH_GRACE_MS = 10_000;
/** The KV prefix of the graphs this module owns. */
export const WR_GRAPH_PREFIX = `gst.graph.${OWNER}=wr=`;

const CHANNEL_ID = /^[a-z0-9][a-z0-9_-]*$/;
const LAYER = /^[1-9]\d*$/;
const GRAPH_ID = /^[-_=a-zA-Z0-9]+$/;

/** An HTTP-shaped failure: `status` is what the hub mount replies with. */
export class WhepError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'WhepError';
    this.status = status;
    this.code = status;
  }
}

/** `<c>`, `<c>/<n>`, `<c>/<n>/next`, `input/<i>` → a target record, or null for anything else. */
export function parseTarget(spec) {
  const raw = String(spec ?? '').replace(/^\/+|\/+$/g, '');
  if (!raw) return null;
  const parts = raw.split('/');
  if (parts.length === 1 && parts[0] !== 'input' && CHANNEL_ID.test(parts[0])) return { kind: 'channel', channel: parts[0], path: raw };
  if (parts.length === 2 && parts[0] === 'input' && CHANNEL_ID.test(parts[1])) return { kind: 'input', input: parts[1], path: raw };
  if (
    (parts.length === 2 || parts.length === 3) &&
    CHANNEL_ID.test(parts[0]) &&
    LAYER.test(parts[1]) &&
    (parts.length === 2 || parts[2] === 'next')
  ) {
    return { kind: 'layer', channel: parts[0], layer: Number(parts[1]), next: parts.length === 3, path: raw };
  }
  return null;
}

/** The graph id of a target: `playout=wr=<target with / as _>` (one key token, §2.3). */
export function wrGraphId(target, pt = null) {
  const base = `${OWNER}=wr=${target.path.replace(/\//g, '_')}`;
  // The engine's rtph264pay fixes its payload type from the first offer of a graph. A viewer that offers
  // another PT gets its own graph (`wr=main_102` beside `wr=main`) instead of a 415 "only the first viewer".
  const id = pt ? `${base}_${pt}` : base;
  if (!GRAPH_ID.test(id)) throw new WhepError(400, `target ${JSON.stringify(target.path)} is not a graph id`);
  return id;
}

/** The H.264 payload type of an SDP offer (`a=rtpmap:<pt> H264/90000`), or null. */
export function videoPt(sdp) {
  const m = /^a=rtpmap:(\d+)\s+H264\/90000/mi.exec(String(sdp ?? ''));
  return m ? Number(m[1]) : null;
}

/** `gst.graph.<id>` of a target. */
export function wrGraphKey(target) {
  return `gst.graph.${wrGraphId(target)}`;
}

/** The side of a layer machine that carries the picture: the front side, or the other for `next`. */
export function sideOf(mixer, next = false) {
  const front = mixer?.front === 'b' ? 'b' : 'a';
  if (!next) return front;
  return front === 'a' ? 'b' : 'a';
}

/** The intersrc names of a producer on a layer side, or null when it has no graph of its own. */
export function producerSources(channel, layer, side, producer) {
  if (producer == null || typeof producer !== 'object' || Array.isArray(producer)) return null;
  if (producer.type === 'input') {
    if (typeof producer.input !== 'string' || !producer.input) return null;
    return { video: `in=${producer.input}=v`, audio: `in=${producer.input}=a` };
  }
  if (producer.type === 'media' || producer.type === 'page' || producer.type === 'transport') {
    return {
      video: `ly=${channel}=${layer}=${side}=v`,
      audio: AUDIO_TYPES.includes(producer.type) ? `ly=${channel}=${layer}=${side}=a` : null,
    };
  }
  return null; // colour (inside the channel graph), route (the channel graph reads its source), null
}

/**
 * A target's producer names, or null when the target names nothing running. `state` provides the current
 * records: `channel(id)`, `layer(channel, layer)` (the machine's `{ front, sides }`), `input(id)`.
 */
export function resolveTarget(target, state) {
  if (target.kind === 'channel') {
    if (!state.channel?.(target.channel)) return null;
    return { video: `ch=${target.channel}=v`, audio: `ch=${target.channel}=a` };
  }
  if (target.kind === 'input') {
    if (!state.input?.(target.input)) return null;
    return { video: `in=${target.input}=v`, audio: `in=${target.input}=a` };
  }
  const mixer = state.layer?.(target.channel, target.layer);
  if (!mixer) return null;
  const side = sideOf(mixer, target.next);
  return producerSources(target.channel, target.layer, side, mixer.sides?.[side]?.producer);
}

/** The H.264 encoder for WHEP: x264enc when installed (the S6 chain, constrained-baseline), else the table. */
export function whepEncoder(status, platform) {
  if (hasElement(status, 'x264enc')) return { factory: 'x264enc', ...ENCODERS.h264.x264enc };
  return chooseEncoder('h264', status, platform);
}

/**
 * The `playout=wr=<target>` graph: intersrc → videoconvert → the H.264 encoder → h264parse → the
 * constrained-baseline caps → rtph264pay → `tee name=t allow-not-linked=true`; with Opus → rtpopuspay →
 * `tee name=ta` when the target carries audio and the engine has opusenc. Returns `{ id, key, value,
 * video: 't', audio: 'ta'|null }`; throws a `GraphError` (`no-encoder`) when the engine has no H.264.
 */
export function wrGraph(target, sources, { status = null, platform, pt = 102, id = null } = {}) {
  const encoder = whepEncoder(status, platform);
  if (!encoder) {
    throw new GraphError('no-encoder', 'no H.264 encoder is installed for the WHEP graph (x264enc, vtenc_h264_hw, …)');
  }
  const graphId = id ?? wrGraphId(target);
  const key = `gst.graph.${graphId}`;
  const elements = {
    src: { factory: 'intersrc', props: { 'producer-name': sources.video } },
    conv: { factory: 'videoconvert' },
    venc: encoderElement(encoder, { bitrate: 6000, keyint: 50 }),
    // gst-inspect h264parse: "config-interval : Send SPS and PPS … (-1 = with every IDR frame)".
    vparse: { factory: 'h264parse', props: { 'config-interval': -1 } },
    vcaps: { factory: 'capsfilter', props: { caps: 'video/x-h264,profile=constrained-baseline' } },
    // gst-inspect rtph264pay: "config-interval" Integer (-1 = with every IDR), "pt" Unsigned Integer.
    // The engine aligns pt with the first offer (webrtcbin never rewrites it, S6); the offer's PT is passed in.
    pay: { factory: 'rtph264pay', props: { 'config-interval': -1, pt } },
    t: { factory: 'tee', props: { 'allow-not-linked': true } },
  };
  if (encoder.factory === 'x264enc') {
    // The S6 recipe: zero latency and the fastest preset (the graph is only ever re-encoded for WHEP).
    elements.venc.props = { ...elements.venc.props, 'speed-preset': 'ultrafast', bframes: 0 };
  }
  const links = [
    ['src', 'conv'],
    ['conv', 'venc'],
    ['venc', 'vparse'],
    ['vparse', 'vcaps'],
    ['vcaps', 'pay'],
    ['pay', 't'],
  ];
  const opus = sources.audio ? chooseEncoder('opus', status, platform) : null;
  if (opus) {
    elements.asrc = { factory: 'intersrc', props: { 'producer-name': sources.audio } };
    elements.aconv = { factory: 'audioconvert' };
    elements.ares = { factory: 'audioresample' };
    elements.acaps = { factory: 'capsfilter', props: { caps: 'audio/x-raw,rate=48000,channels=2' } };
    elements.aenc = encoderElement(opus, { bitrate: 128 });
    // gst-inspect rtpopuspay: "pt" Unsigned Integer.
    elements.apay = { factory: 'rtpopuspay', props: { pt: 111 } };
    elements.ta = { factory: 'tee', props: { 'allow-not-linked': true } };
    links.push(['asrc', 'aconv'], ['aconv', 'ares'], ['ares', 'acaps'], ['acaps', 'aenc'], ['aenc', 'apay'], ['apay', 'ta']);
  }
  return {
    id: graphId,
    key,
    payPt: pt,
    value: { owner: OWNER, state: 'playing', elements, links },
    video: 't',
    audio: opus ? 'ta' : null,
  };
}

/** The SDP text of a request body: text, bytes (the hub's bodyBase64) or a JSON `{ sdp }`. */
export function sdpOf(req) {
  if (typeof req?.body === 'string') return req.body;
  if (req?.body instanceof Uint8Array) return new TextDecoder().decode(req.body);
  if (typeof req?.bodyBase64 === 'string') {
    return new TextDecoder().decode(Uint8Array.from(Buffer.from(req.bodyBase64, 'base64')));
  }
  if (req?.body && typeof req.body === 'object' && typeof req.body.sdp === 'string') return req.body.sdp;
  return '';
}

const engineFailure = (err) => {
  if (err instanceof WhepError) return err;
  const code = Number(err?.code);
  return new WhepError(code >= 400 && code <= 599 ? code : 503, err?.message ?? String(err));
};

/**
 * The session table and graph lifetime. Dependencies (all injectable for tests):
 * - `put(key, value)`, `deleteKey(key)`: KV writes of the `gst.*` keys;
 * - `request(subject, payload)`: the bus request (`gst.webrtc.offer|close`);
 * - `waitForGraph(id)`: resolves when the engine reports the graph playing/paused, rejects when it errors;
 * - `status()`: `gst.status`, for the encoder table;
 * - `state()`: `{ channel(id), layer(channel, layer), input(id) }` for the live records;
 * - `requestInput(id)`: brings a directly viewed input up (an `input/<i>` viewer is a reference);
 * - `onInputsChange()`: a viewer set changed; the backend re-derives the active inputs;
 * - `schedule(fn, ms)` / `cancel(handle)`: the removal timer;
 * - `removeDelayMs`: the grace period.
 */
export function createWhep({
  put,
  deleteKey,
  request,
  waitForGraph = async () => true,
  status = () => null,
  platform,
  state = () => ({ channel: () => undefined, layer: () => undefined, input: () => undefined }),
  requestInput = async () => {},
  onInputsChange = () => {},
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
  removeDelayMs = WHEP_GRAPH_GRACE_MS,
  log = () => {},
} = {}) {
  const sessions = new Map(); // engine session id → { graph, location }
  const graphs = new Map(); // graph id → { id, key, target, plan, sessions: Set, timer }
  const creating = new Map(); // graph id → the in-flight creation
  const pendingInputs = new Set(); // `input/<i>` viewers whose graph is still being opened

  /** The inputs that are running because a WHEP viewer watches them (pending or with a graph). */
  function activeInputs() {
    const out = new Set(pendingInputs);
    for (const graph of graphs.values()) if (graph.target?.kind === 'input') out.add(graph.target.input);
    return out;
  }

  async function removeGraph(graph) {
    graphs.delete(graph.id);
    onInputsChange();
    try {
      await deleteKey(graph.key);
      log(`whep: removed ${graph.key} after its last viewer left`);
    } catch (err) {
      log(`whep: could not remove ${graph.key}: ${err.message}`);
    }
  }

  function armRemoval(graph) {
    if (graph.timer) return;
    graph.timer = schedule(() => {
      graph.timer = null;
      if (graph.sessions.size) return;
      void removeGraph(graph);
    }, removeDelayMs);
    log(`whep: ${graph.key}: no viewers, removing in ${removeDelayMs} ms`);
    // Node's timers keep the process alive; a playout backend has its own life cycle.
    graph.timer?.unref?.();
  }

  function disarmRemoval(graph) {
    if (!graph.timer) return;
    cancel(graph.timer);
    graph.timer = null;
  }

  async function ensureGraph(target, sources, pt = 102) {
    const wanted = Number.isInteger(pt) ? pt : 102;
    const base = wrGraphId(target);
    const suffixed = wrGraphId(target, wanted);
    // A graph made for this payload type is shared; another PT gets its own graph.
    for (const id of new Set([base, suffixed])) {
      const graph = graphs.get(id);
      if (graph && (graph.plan.payPt ?? 102) === wanted) return graph;
      const inflight = creating.get(id);
      if (inflight) {
        const made = await inflight;
        if ((made.plan.payPt ?? 102) === wanted) return made;
      }
    }
    // The first graph keeps the plain target id; a second payload type takes the suffixed id.
    const id = graphs.has(base) || creating.has(base) ? suffixed : base;
    const promise = (async () => {
      const plan = wrGraph(target, sources, { status: status(), platform, pt: wanted, id });
      await put(plan.key, plan.value);
      try {
        await waitForGraph(id);
      } catch (err) {
        await deleteKey(plan.key).catch(() => {});
        throw engineFailure(err);
      }
      const graph = { id, key: plan.key, target, plan, sessions: new Set(), timer: null };
      graphs.set(id, graph);
      onInputsChange();
      log(`whep: ${plan.key} runs for ${target.path}`);
      return graph;
    })().finally(() => creating.delete(id));
    creating.set(id, promise);
    return promise;
  }

  /**
   * Opens a session: POST `<target>` with an SDP offer. Resolves `{ session, sdp, location }`; throws a
   * `WhepError` (404 unknown target, 415 no H264/Opus, 503 no engine/graph, …).
   */
  async function open(spec, sdp) {
    const target = parseTarget(spec);
    if (!target) throw new WhepError(404, `no WHEP target ${JSON.stringify(String(spec ?? ''))}`);
    const pt = videoPt(sdp);
    // A direct input viewer is a reference: the backend brings the input up before the `wr` graph reads it.
    const pending = target.kind === 'input' ? target.input : null;
    if (pending) {
      if (!state().input?.(pending)) throw new WhepError(404, `target ${target.path} has no running stream`);
      pendingInputs.add(pending);
      try {
        await requestInput(pending);
      } catch (err) {
        pendingInputs.delete(pending);
        onInputsChange();
        throw err;
      }
    }
    try {
      const sources = resolveTarget(target, state());
      if (!sources) throw new WhepError(404, `target ${target.path} has no running stream`);
      const graph = await ensureGraph(target, sources, pt);
      disarmRemoval(graph);
      let answer;
      try {
        answer = await request('gst.webrtc.offer', {
          graph: graph.id,
          video: graph.plan.video,
          ...(graph.plan.audio ? { audio: graph.plan.audio } : {}),
          sdp,
        });
      } catch (err) {
        if (!graph.sessions.size) armRemoval(graph);
        throw engineFailure(err);
      }
      const session = answer?.session;
      if (typeof session !== 'string' || !session) {
        if (!graph.sessions.size) armRemoval(graph);
        throw new WhepError(502, 'the engine answered without a session id');
      }
      sessions.set(session, { graph: graph.id, location: `${WHEP_PREFIX}/session/${session}` });
      graph.sessions.add(session);
      log(`whep: session ${session} on ${graph.id}`);
      return { session, sdp: String(answer.sdp ?? ''), location: `${WHEP_PREFIX}/session/${session}` };
    } finally {
      if (pending) {
        pendingInputs.delete(pending);
        onInputsChange();
      }
    }
  }

  /** Closes one session; true when it existed. The graph follows after the grace period. */
  async function close(session) {
    const entry = sessions.get(session);
    if (!entry) return false;
    sessions.delete(session);
    log(`whep: session ${session} closed`);
    const graph = graphs.get(entry.graph);
    if (graph) {
      graph.sessions.delete(session);
      if (!graph.sessions.size) armRemoval(graph);
    }
    try {
      await request('gst.webrtc.close', { session });
    } catch (err) {
      log(`whep: close ${session}: ${err.message}`);
    }
    return true;
  }

  /** Stops every session and forgets every graph, without waiting out the grace period (backend stop). */
  async function closeAll({ deleteGraphs = true } = {}) {
    const ids = [...sessions.keys()];
    for (const id of ids) {
      sessions.delete(id);
      try {
        await request('gst.webrtc.close', { session: id });
      } catch {
        /* the engine may already be gone */
      }
    }
    const owned = [...graphs.values()];
    for (const graph of owned) {
      disarmRemoval(graph);
      graphs.delete(graph.id);
    }
    pendingInputs.clear();
    onInputsChange();
    if (deleteGraphs) {
      for (const graph of owned) await deleteKey(graph.key).catch(() => {});
    }
    return ids.length;
  }

  /** Closes the viewers of graphs whose intersrc reads one of `sources`, and removes those graphs. */
  async function invalidateSources(sources) {
    const wanted = new Set(sources);
    let closed = 0;
    for (const graph of [...graphs.values()]) {
      const src = graph.plan?.value?.elements?.src?.props?.['producer-name'];
      if (!wanted.has(src)) continue;
      for (const session of [...graph.sessions]) {
        await close(session);
        closed += 1;
      }
      disarmRemoval(graph);
      await removeGraph(graph);
    }
    return closed;
  }

  /** Deletes stale `wr` graphs of a previous backend run (their sessions died with it). */
  async function sweep(keys) {
    let removed = 0;
    for (const key of keys) {
      if (!key.startsWith(WR_GRAPH_PREFIX)) continue;
      await deleteKey(key).catch(() => {});
      removed += 1;
    }
    return removed;
  }

  return { open, close, closeAll, sweep, invalidateSources, sessions, graphs, activeInputs };
}

/** The route table for `sdk/node/ext-http.js`'s `handle()` behind the `/playout/whep` mount. */
export function whepRoutes(whep) {
  return [
    [
      'POST',
      /^\/(.+)$/,
      async ([target], req) => {
        const sdp = sdpOf(req);
        if (!/^v=0/m.test(sdp.trim())) throw new WhepError(400, 'the request body is not an SDP offer');
        const out = await whep.open(target, sdp);
        return {
          status: 201,
          headers: { 'content-type': 'application/sdp', location: out.location },
          body: out.sdp,
        };
      },
    ],
    [
      'DELETE',
      /^\/session\/([^/]+)$/,
      async ([session]) => {
        if (!(await whep.close(session))) throw new WhepError(404, `no session ${session}`);
        return { status: 200, headers: { 'content-type': 'application/json' }, body: {} };
      },
    ],
  ];
}
