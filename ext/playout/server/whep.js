/**
 * WHEP on the playout side: the target parser, the `playout=wr=<target>` graph
 * builder, the session table, and the `ext/playout/@http` routes behind the hub's `/playout/whep` mount.
 *
 * Targets:
 * - `<c>`: the channel mix, `ch=<c>=v` / `ch=<c>=a`;
 * - `<c>/<n>`: the layer's picture, i.e. the producer on the front side of its machine;
 * - `<c>/<n>/next`: the back side (the preloaded `next`, or the incoming side of a running take);
 * - `input/<i>`: one input, `in=<i>=v` / `in=<i>=a`.
 *
 * A target resolves to the intersrc producer names playout already publishes: a media or page
 * producer on layer side `a`/`b` is `ly=<c>=<n>=<side>=v|a`; an input producer (or the `input/<i>` target)
 * is `in=<i>=v|a`; a `color` producer has no producer of its own, so it has no WHEP stream (404) — the
 * channel target shows it mixed.
 *
 * The `wr` Consumer is a KV `gst/consumer/*` key like any other: it is written here, read by the engine, and its
 * status is read-only. Sessions live only in this backend's memory. A session ends with its viewer's DELETE, or with
 * the engine's token of it (`sessionAlive`) when the viewer crashed and sent none. The Consumer is removed 10 s after its
 * last session ends, so a reconnecting viewer finds it again; its key is `persist:false` by the `gst`
 * extension's rule (the hub never persists `gst/consumer/*`).
 *
 * Pure graph building: `parseTarget`, `resolveTarget`, `wrGraph` take no I/O; `createWhep` takes a small
 * dependency object (`put`, `deleteKey`, `request`, `waitForGraph`, `status`) so the tests use a fake bus
 * and KV. `whepRoutes` is the route table for the SDK's `ext-http` router (`sdk/node/ext-http.js`).
 */
import { LAYER_RE } from './interface.js';
import { codeOfStatus, httpStatus } from '@studio/codes';
import { isId } from '@studio/util';
import { chooseEncoder, encoderElement, ENCODERS, GraphError, hasElement, OWNER } from './templates.js';

/** The hub mount the manifest declares. */
export const WHEP_PREFIX = '/playout/whep';
/** How long a `wr` graph stays after its last viewer leaves (a reconnect window). */
export const WHEP_GRAPH_GRACE_MS = 10_000;
/** The liveliness token that the engine holds for each session it has answered: `gst/@webrtc/session/<id>`. */
export const SESSION_TOKENS = 'gst/@webrtc/session/*';
/** The KV prefix of the graphs this module owns. */
export const WR_GRAPH_PREFIX = 'gst/consumer/wr=';

const GRAPH_ID = /^[-_=a-zA-Z0-9]+$/;

/** An HTTP-shaped failure: `status` is what the hub mount replies with. */
export class WhepError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'WhepError';
    this.status = status;
    this.code = codeOfStatus(status);
  }
}

/** `<c>`, `<c>/<n>`, `<c>/<n>/next`, `input/<i>` → a target record, or null for anything else. */
export function parseTarget(spec) {
  const raw = String(spec ?? '').replace(/^\/+|\/+$/g, '');
  if (!raw) return null;
  const parts = raw.split('/');
  if (parts.length === 1 && parts[0] !== 'input' && isId(parts[0])) return { kind: 'channel', channel: parts[0], path: raw };
  if (parts.length === 2 && parts[0] === 'input' && isId(parts[1])) return { kind: 'input', input: parts[1], path: raw };
  if (
    (parts.length === 2 || parts.length === 3) &&
    isId(parts[0]) &&
    LAYER_RE.test(parts[1]) &&
    (parts.length === 2 || parts[2] === 'next')
  ) {
    return { kind: 'layer', channel: parts[0], layer: Number(parts[1]), next: parts.length === 3, path: raw };
  }
  return null;
}

/** The consumer id of a target: `wr=<target with / as _>` (one key token). */
export function wrGraphId(target, pt = null) {
  const base = `wr=${target.path.replace(/\//g, '_')}`;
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

/** `gst/consumer/<id>` of a target. */
export function wrGraphKey(target) {
  return `gst/consumer/${wrGraphId(target)}`;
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
  if (producer.type === 'media' || producer.type === 'page') {
    return { video: `ly=${channel}=${layer}=${side}=v`, audio: `ly=${channel}=${layer}=${side}=a` };
  }
  return null; // color (inside the channel graph), route (the channel graph reads its source), null
}

/**
 * A target's producer names, or null when the target names nothing running. `state` provides the current
 * records: `channel(id)`, `layer(channel, layer)` (the machine's `{ front, sides }`), `input(id)` and,
 * optionally, `channelId(nameOrId)` for a channel named by its display name (`view.html?channel=Main`).
 */
export function resolveTarget(target, state) {
  if (target.kind === 'channel') {
    const channel = state.channelId?.(target.channel) ?? target.channel;
    if (!state.channel?.(channel)) return null;
    return { video: `ch=${channel}=v`, audio: `ch=${channel}=a` };
  }
  if (target.kind === 'input') {
    if (!state.input?.(target.input)) return null;
    return { video: `in=${target.input}=v`, audio: `in=${target.input}=a` };
  }
  const channel = state.channelId?.(target.channel) ?? target.channel;
  const mixer = state.layer?.(channel, target.layer);
  if (!mixer) return null;
  const side = sideOf(mixer, target.next);
  return producerSources(channel, target.layer, side, mixer.sides?.[side]?.producer);
}

/**
 * The H.264 encoder for WHEP: VideoToolbox when the engine has it (x264 costs about half a core more per 1080p50
 * graph), then x264enc when installed, else the table. The engine's elements tell, not `platform`: `gst/status`
 * names no platform, and its GPU backend is `gl` everywhere.
 */
export function whepEncoder(status, platform) {
  if (status?.gpu?.software !== true && hasElement(status, 'vtenc_h264_hw')) return { factory: 'vtenc_h264_hw', ...ENCODERS.h264.vtenc_h264_hw };
  if (hasElement(status, 'x264enc')) return { factory: 'x264enc', ...ENCODERS.h264.x264enc };
  return chooseEncoder('h264', status, platform);
}

/**
 * The WHEP Consumer: the target's channel or producer read through `in_v`/`in_a`, encoded to H.264 and Opus and
 * ending in the tees `t` / `ta` the engine's WebRTC registry attaches viewers to. Returns
 * `{ id, key, video: 't', audio: 'ta'|null }`; throws a `GraphError` (`no-encoder`) when the engine has no H.264.
 */
export function wrGraph(target, sources, { status = null, platform, pt = 102, id = null } = {}) {
  const encoder = whepEncoder(status, platform);
  if (!encoder) {
    throw new GraphError('no-encoder', 'no H.264 encoder is installed for the WHEP graph (x264enc, vtenc_h264_hw, …)');
  }
  const graphId = id ?? wrGraphId(target);
  const key = `gst/consumer/${graphId}`;
  const base = (name) => {
    const text = String(name).replace(/=[va]$/, '');
    return text.startsWith('in=') || text.startsWith('ly=') ? `prod=${text}` : text;
  };
  const videoBase = base(sources.video);
  const audioBase = sources.audio ? base(sources.audio) : null;
  const venc = encoderElement(encoder, { bitrate: 6000, keyint: 60 });
  const vprops = { ...(venc.props ?? {}) };
  if (encoder.factory === 'x264enc') Object.assign(vprops, { 'speed-preset': 'ultrafast', bframes: 0 });
  // VideoToolbox takes no RGBA, so the picture is converted to NV12 on the GPU; and it names its profile `baseline`,
  // which constrained-baseline caps refuse. The other encoders convert on the CPU, as a software GPU would.
  const vt = encoder.factory === 'vtenc_h264_hw';
  // Its default rate control only aims at an average: test bars set to 6 Mbit/s came out at 28.
  if (vt) vprops['rate-control'] = 'cbr';
  const entry = vt
    ? 'glupload name=in_v ! glcolorconvert ! video/x-raw(memory:GLMemory),format=NV12 ! gldownload'
    : 'videoconvert n-threads=2 name=in_v';
  const pipeline = [
    `${entry} ! ${venc.factory}${Object.keys(vprops).length ? ` ${Object.entries(vprops).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''} ! h264parse config-interval=-1 ! video/x-h264,profile=${vt ? 'baseline' : 'constrained-baseline'} ! rtph264pay config-interval=-1 pt=${pt} ! tee name=t allow-not-linked=true`,
  ];
  const opus = audioBase ? chooseEncoder('opus', status, platform) : null;
  if (opus) {
    const aenc = encoderElement(opus, { bitrate: 128 });
    pipeline.push(
      `audioconvert name=in_a ! audioresample ! audio/x-raw,rate=48000,channels=2 ! ${aenc.factory}${aenc.props ? ` ${Object.entries(aenc.props).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''} ! rtpopuspay pt=111 ! tee name=ta allow-not-linked=true`,
    );
  }
  return {
    id: graphId,
    key,
    payPt: pt,
    value: {
      owner: OWNER,
      id: graphId,
      channel: target.channel ?? '',
      source: videoBase,
      ...(audioBase ? { audio_source: audioBase } : {}),
      stream: opus ? 'audio_video' : 'video',
      kind: { type: 'pipeline', pipeline: pipeline.join(' ') },
    },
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
  // A bus refusal carries a code (public/codes.js); a request nobody answered is the engine being away.
  return new WhepError(err?.code ? httpStatus(err.code) : 503, err?.message ?? String(err));
};

/**
 * The session table and graph lifetime. Dependencies (all injectable for tests):
 * - `put(key, value)`, `deleteKey(key)`: KV writes of the `gst/*` keys;
 * - `request(key, payload)`: the bus request (`gst/@webrtc/offer|close`);
 * - `waitForGraph(id)`: resolves when the engine reports the graph playing/paused, rejects when it errors;
 * - `status()`: `gst/status`, for the encoder table;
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
  const graphs = new Map(); // graph id → { id, key, target, plan, sessions: Set, gone: Set (their token went), timer }
  const creating = new Map(); // graph id → the in-flight creation
  const pendingInputs = new Map(); // `input/<i>` → the number of viewers whose graph is still being opened
  let generation = 0; // bumped by closeAll: an open that resumes after an await must not create anything

  const current = (gen) => gen === generation;
  const closing = () => new WhepError(503, 'the WHEP service is closing');

  /** A pending input viewer is a reference; concurrent viewers of one input must count. */
  function retainInput(id) {
    pendingInputs.set(id, (pendingInputs.get(id) ?? 0) + 1);
  }

  function releaseInput(id) {
    const left = (pendingInputs.get(id) ?? 0) - 1;
    if (left > 0) pendingInputs.set(id, left);
    else pendingInputs.delete(id);
  }

  /** The inputs that are running because a WHEP viewer watches them (pending or with a graph). */
  function activeInputs() {
    const out = new Set(pendingInputs.keys());
    for (const graph of graphs.values()) if (graph.target?.kind === 'input') out.add(graph.target.input);
    return out;
  }

  async function removeGraph(graph) {
    const gen = generation;
    graphs.delete(graph.id);
    onInputsChange();
    try {
      await deleteKey(graph.key);
      for (const session of graph.gone) sessions.delete(session);
      log(`whep: removed ${graph.key} after its last viewer left`);
    } catch (err) {
      log(`whep: could not remove ${graph.key}: ${err.message}`);
      // The engine is out of reach, and may still encode for nobody when it is back: try again after another grace period.
      if (!current(gen) || graphs.has(graph.id) || creating.has(graph.id)) return;
      graphs.set(graph.id, graph);
      onInputsChange();
      armRemoval(graph);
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

  async function ensureGraph(target, sources, pt = 102, gen = generation) {
    if (!current(gen)) throw closing();
    const wanted = Number.isInteger(pt) ? pt : 102;
    const base = wrGraphId(target);
    const suffixed = wrGraphId(target, wanted);
    // A graph made for this payload type is shared; another PT gets its own graph.
    for (const id of new Set([base, suffixed])) {
      if (!current(gen)) throw closing();
      const graph = graphs.get(id);
      if (graph && (graph.plan.payPt ?? 102) === wanted) return graph;
      const inflight = creating.get(id);
      if (inflight) {
        const made = await inflight;
        if (!current(gen)) throw closing();
        if ((made.plan.payPt ?? 102) === wanted) return made;
      }
    }
    // The first graph keeps the plain target id; a second payload type takes the suffixed id.
    const id = graphs.has(base) || creating.has(base) ? suffixed : base;
    const promise = (async () => {
      if (!current(gen)) throw closing();
      const plan = wrGraph(target, sources, { status: status(), platform, pt: wanted, id });
      await put(plan.key, plan.value);
      // closeAll may have run while the key was being written, before this graph was in the table:
      // the late key is this open's to remove.
      if (!current(gen)) {
        await deleteKey(plan.key).catch(() => {});
        throw closing();
      }
      try {
        await waitForGraph(id);
      } catch (err) {
        await deleteKey(plan.key).catch(() => {});
        if (!current(gen)) throw closing();
        throw engineFailure(err);
      }
      if (!current(gen)) {
        await deleteKey(plan.key).catch(() => {});
        throw closing();
      }
      const graph = { id, key: plan.key, target, plan, sessions: new Set(), gone: new Set(), timer: null };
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
    const gen = generation;
    const pt = videoPt(sdp);
    // A direct input viewer is a reference: the backend brings the input up before the `wr` graph reads it.
    const pending = target.kind === 'input' ? target.input : null;
    if (pending) {
      if (!state().input?.(pending)) throw new WhepError(404, `target ${target.path} has no running stream`);
      retainInput(pending);
      try {
        await requestInput(pending);
        if (!current(gen)) throw closing();
      } catch (err) {
        releaseInput(pending);
        onInputsChange();
        throw err;
      }
    }
    try {
      if (!current(gen)) throw closing();
      const sources = resolveTarget(target, state());
      if (!sources) throw new WhepError(404, `target ${target.path} has no running stream`);
      const graph = await ensureGraph(target, sources, pt, gen);
      if (!current(gen)) throw closing();
      disarmRemoval(graph);
      let answer;
      try {
        answer = await request('gst/@webrtc/offer', {
          graph: graph.id,
          video: graph.plan.video,
          ...(graph.plan.audio ? { audio: graph.plan.audio } : {}),
          sdp,
        });
      } catch (err) {
        if (current(gen) && !graph.sessions.size) armRemoval(graph);
        throw engineFailure(err);
      }
      const session = answer?.session;
      if (!current(gen)) {
        // closeAll removed the table while the offer was in flight: the engine session is this open's
        // to release, and it never enters the session table.
        if (typeof session === 'string' && session) await request('gst/@webrtc/close', { session }).catch(() => {});
        throw closing();
      }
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
        releaseInput(pending);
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
      graph.gone.delete(session);
      if (!graph.sessions.size) armRemoval(graph);
    }
    try {
      await request('gst/@webrtc/close', { session });
    } catch (err) {
      log(`whep: close ${session}: ${err.message}`);
    }
    return true;
  }

  /**
   * The engine's token of a session came or went. A session without one has ended and nobody sent a DELETE: its viewer
   * crashed, its graph was rebuilt or the engine is gone. The tokens also go while a hub restarts and come back with the
   * engine's link, so such a session is only counted out: its graph's grace period decides.
   */
  function sessionAlive(session, alive) {
    const graph = graphs.get(sessions.get(session)?.graph);
    if (!graph) return;
    if (alive) {
      graph.gone.delete(session);
      graph.sessions.add(session);
      disarmRemoval(graph);
    } else if (graph.sessions.delete(session)) {
      graph.gone.add(session);
      log(`whep: session ${session} ended without a DELETE`);
      if (!graph.sessions.size) armRemoval(graph);
    }
  }

  /**
   * Stops every session and forgets every graph, without waiting out the grace period (backend stop). The
   * generation bump is first: an open that is waiting on KV, the engine or an input request must not create
   * a graph or a session after this point, and removes the graph key it wrote itself.
   */
  async function closeAll({ deleteGraphs = true } = {}) {
    generation += 1;
    const ids = [...sessions.keys()];
    for (const id of ids) {
      sessions.delete(id);
      try {
        await request('gst/@webrtc/close', { session: id });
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
    const normal = (source) => String(source ?? '').replace(/=[va]$/, '').replace(/^prod=/, '');
    const wanted = new Set(sources.map(normal));
    let closed = 0;
    for (const graph of [...graphs.values()]) {
      if (!wanted.has(normal(graph.plan?.value?.source))) continue;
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

  return { open, close, closeAll, sweep, invalidateSources, sessionAlive, sessions, graphs, activeInputs };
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
