/**
 * The derive step of the playout backend (GSTREAMER.md §2.2 recovery, §2.3 `gst` keys, §2.5 `playout` keys, T23).
 * It turns the playout state into the desired `gst.graph.*` keys with the T21 and T22 builders, writes what changed,
 * deletes the keys it no longer wants, and routes the engine's graph statuses and events back to playout.
 *
 * Pure: `desiredKeys`, `statusTarget`, `inputStatus`, `outputStatus` and `eventFor`. Everything else is
 * `createDerive(kv)`, which writes through an injected KV-like object:
 *   get(key) → value | undefined · keys(pattern) → [key] (a NATS subject pattern, as the bucket's keys takes)
 *   put(key, value) · set(key, value) (latest-wins: the fast layer groups) · delete(key)
 * Writes to playout's own keys (`playout.*`, the status records) must reach params (`params.set`, `params.delete`):
 * the SDK restores a raw write to a read-only key as a client's write (sdk/node/params.js). The kv the backend passes
 * in routes those keys there (T24).
 *
 * The snapshot is a Map of KV key → `{ value, updated }` (`updated`: the hub ms of the write, the origin of a tween).
 * It holds the keys this step reads: `channel.playout.<c>`, `playout.*`, `gst.status`, `gst.devices`, the status of a
 * producer graph (its media duration) and the `live` key of each transport producer. Mixer state (T24, layer.js) comes
 * in with each sync as `mixers`: a Map `<c>.<n>` → `{ front, transition, at, sides? }`. `front` is the graph side that
 * carries the picture (identity `a`), `transition` the mixer transition and `at` its hub ms. With `sides` (the layer
 * machine always gives it), `sides.<a|b>` = `{ producer, state, transport }`: what that side holds, its engine state
 * (`playing` | `paused`) and its transport (none for a producer without one); the keys are not read for the sides.
 * Without a mixer entry the keys say: the producer sits on `front`, `next` on the other side.
 * Graph ids with the `playout=` prefix are playout's (the graph spec names `playout` as its owner too).
 *
 * T32: `desiredKeys` also writes the sub-mix graph (`playout=sub=<c>=<min>=<max>`, video only) of every route
 * range and on output range, once per channel and range, and cuts a route cycle it finds in the state (an initial
 * replay or a raw write) with a `cycle` problem, so the graph builders never read their own output.
 */
import { channelGraph, DECKLINK_AUDIO_ONLY_MODE, DECKLINK_DEFAULT_OUTPUT_MODE, GraphError, inputGraph, OWNER, outputGraph, outputRange, producerGraph, subGraph } from './graphs.js';
import { LAYER_RE } from './interface.js';
import { audioGroup, layerProps, masterPropKey, volumePropKey } from './layers.js';
import { channelFx, masterFxGroup } from './master-fx.js';
import { AUDIO_MIXER, layerGraphId, layerPad, channelGraphId } from './names.js';
import { routeCycleProblem, routeRange } from './routes.js';
import { layerTransport, transportKey, inputHold, inputTransport, inputTransportKey, inputVolumeKey } from './transport.js';
import { DB_FLOOR, linearToDb, compElementProps, eqElementProps, gateElementProps, masterProcessorElementProps, neutralComp, neutralEq, neutralGate, neutralMasterProcessor } from '../audio.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const copy = (v) => JSON.parse(JSON.stringify(v));
const GRAPHS = 'gst.graph.>';
/** The producer kinds whose layer side carries audio into the channel's `volume` element (§2.5 Audio). */
const AUDIO_TYPES = new Set(['media', 'transport', 'input']);
/** A prop group on a named element of the channel graph. */
const elementGroupKey = (channel, element, group) => `gst.graph.${channelGraphId(channel)}.prop.${element}.${group}`;
const stripOf = (status) =>
  status?.elements?.['stromdsp-gate'] === true && status?.elements?.['stromdsp-compressor'] === true && status?.elements?.['stromdsp-equalizer'] === true;
const masterFxOf = (status) => status?.elements?.['stromdsp-broadcastprocessor'] === true;

/** A value as canonical text, object keys sorted, so equal values compare equal whatever their key order. */
export function canon(value) {
  return JSON.stringify(sorted(value));
}
function sorted(v) {
  if (Array.isArray(v)) return v.map(sorted);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
}

/** A graph id → what it is: `{ kind: 'input', input }`, `{ kind: 'output', channel, output }`, or null. */
function graphTarget(id) {
  const t = String(id).split('=');
  if (t[0] !== OWNER) return null;
  if (t.length === 3 && t[1] === 'in') return { kind: 'input', input: t[2] };
  if (t.length === 4 && t[1] === 'out') return { kind: 'output', channel: t[2], output: t[3] };
  return null;
}

/** `gst.graph.<id>[.<rest>]` → `{ id, rest }` (rest '' for the graph's own spec), or null for any other key. */
function graphKey(key) {
  const m = /^gst\.graph\.([^.]+)(?:\.(.+))?$/.exec(key);
  return m ? { id: m[1], rest: m[2] ?? '' } : null;
}

/** The keys derive writes below a graph: its spec, its transport and its prop groups (never `.status`, the engine's). */
const isDerived = (rest) => rest === '' || rest === 'transport' || rest.startsWith('prop.');

/**
 * A key derive writes and may delete: a spec, transport or prop group of a playout graph. The WHEP graphs
 * (`playout=wr=<target>`) look like playout's but are owned by the backend's session table (`server/whep.js`):
 * derive must neither adopt them nor delete them when they are absent from its own desired set.
 */
const derivedKey = (key) => {
  const g = graphKey(key);
  return !!g && g.id.startsWith(`${OWNER}=`) && !g.id.startsWith(`${OWNER}=wr=`) && isDerived(g.rest);
};

/** The playout state of a snapshot, by id: channels, inputs, outputs (with `on`) and layers (by number, then prop). */
function readState(snapshot) {
  const channels = new Map();
  const inputs = new Map();
  const outputs = new Map(); // channel → Map(output → { record, on })
  const layers = new Map(); // channel → Map(layer → Map(prop → entry))
  const sub = (map, k) => {
    if (!map.has(k)) map.set(k, new Map());
    return map.get(k);
  };
  for (const [key, entry] of snapshot) {
    if (entry?.value === undefined) continue;
    const t = key.split('.');
    if (t[0] === 'channel' && t[1] === OWNER && t.length === 3) channels.set(t[2], entry);
    else if (t[0] === OWNER && t[1] === 'input' && t.length === 3) inputs.set(t[2], entry);
    else if (t[0] === OWNER && t[2] === 'output' && (t.length === 4 || (t.length === 5 && t[4] === 'on'))) {
      const out = sub(outputs, t[1]);
      if (!out.has(t[3])) out.set(t[3], {});
      if (t.length === 4) out.get(t[3]).record = entry;
      else out.get(t[3]).on = entry;
    } else if (t[0] === OWNER && t.length === 5 && t[2] === 'layer' && LAYER_RE.test(t[3])) {
      sub(sub(layers, t[1]), t[3]).set(t[4], entry);
    }
  }
  return { channels, inputs, outputs, layers };
}

/**
 * The desired `gst.graph.*` keys of a snapshot. `entries`: key → `{ value, text, fast }`, where `fast` marks a layer
 * prop group (written latest-wins). `problems`: one per record a builder refuses, `{ kind, address, statusKey?,
 * updated?, code, runtime?, message }`; `statusKey` is the record's own status (inputs and outputs), `code`
 * `unavailable` marks a missing optional runtime (NDI/DeckLink) and `runtime` is the event code it reports.
 * `opts`: `filesDir` and `httpUrl` (media and page producers), `platform` (the encoder table, default from gst.status),
 * `mixers` (see the header).
 */
export function desiredKeys(snapshot, { filesDir, httpUrl, platform, mixers, activeInputs, mediaAudio, now = Date.now } = {}) {
  const st = readState(snapshot);
  const at = now();
  const status = snapshot.get('gst.status')?.value ?? null;
  const devices = snapshot.get('gst.devices')?.value ?? [];
  // T25: an input runs while a layer references it (or it is `always`); `activeInputs` undefined means every
  // record (the pure builders and their tests do not know the references).
  const active = activeInputs === undefined ? null : new Set(activeInputs);
  const entries = new Map();
  const problems = [];
  const put = (key, value, fast = false) => {
    const v = copy(value);
    entries.set(key, { value: v, text: canon(v), fast });
  };
  // A record a builder refuses is a problem to report, not a crash: the builders throw GraphError for those.
  const build = (where, fn) => {
    try {
      return fn();
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      problems.push({ ...where, code: err.code, runtime: err.runtime, message: err.message });
      return [];
    }
  };

  // The plans of every channel, once: what each side holds, the graph side of the picture, and the prop values
  // of its layer keys (the channel and sub-mix pads read the same values).
  const plansByChannel = new Map();
  const planOf = (c, props, n) => {
    const layer = Number(n);
    const mixer = mixers?.get(`${c}.${layer}`) ?? {};
    const front = mixer.front === 'b' ? 'b' : 'a';
    const sides = { a: null, b: null };
    if (mixer.sides) {
      // The layer machine (layer.js) says what each side holds, and runs.
      for (const side of ['a', 'b']) sides[side] = isObj(mixer.sides[side]?.producer) ? mixer.sides[side].producer : null;
    } else {
      // No machine: the keys say (the producer on the picture side, next on the other).
      const producer = props.get('producer')?.value;
      const next = props.get('next')?.value;
      sides[front] = isObj(producer) ? producer : null;
      sides[front === 'a' ? 'b' : 'a'] = isObj(next) ? next : null;
    }
    const value = (name) => props.get(name)?.value;
    return {
      layer,
      props,
      mixer,
      front,
      sides,
      times: { transform: finite(props.get('transform')?.updated), levels: finite(props.get('levels')?.updated), on: finite(props.get('on')?.updated), transition: finite(mixer.at) },
      state: { transform: value('transform'), blend: value('blend'), levels: value('levels'), on: value('on'), fade: value('fade'), transition: mixer.transition ?? null },
    };
  };
  for (const c of st.channels.keys()) {
    const plans = [];
    for (const [n, props] of [...(st.layers.get(c) ?? new Map())].sort(([a], [b]) => Number(a) - Number(b))) plans.push(planOf(c, props, n));
    plansByChannel.set(c, plans);
  }
  const frontOf = (channel, layer) => plansByChannel.get(channel)?.find((p) => p.layer === Number(layer))?.front ?? 'a';
  const layersOf = new Map([...plansByChannel].map(([c, plans]) => [c, new Set(plans.map((p) => p.layer))]));
  const channels = [...st.channels.keys()];
  for (const c of channels) if (!layersOf.has(c)) layersOf.set(c, new Set());

  // T32: a route cycle is a graph no engine can start. The write check refuses one; cycles that reach the store
  // another way are cut here (the route producers of every cyclic layer become null), with one event per layer,
  // until no cycle is left, so the rest of the channel still runs.
  const seenCycles = new Set();
  for (;;) {
    const routes = [];
    for (const [c, plans] of plansByChannel) {
      for (const p of plans) {
        for (const side of ['a', 'b']) if (p.sides[side]?.type === 'route') routes.push({ channel: c, layer: p.layer, producer: p.sides[side] });
      }
    }
    const cycle = routeCycleProblem(routes, { channels, layers: layersOf });
    if (!cycle) break;
    const nodes = new Set(cycle.nodes);
    let cut = false;
    for (const [c, plans] of plansByChannel) {
      for (const p of plans) {
        if (!nodes.has(`ly:${c}:${p.layer}`)) continue;
        let broke = false;
        for (const side of ['a', 'b']) {
          if (p.sides[side]?.type !== 'route') continue;
          p.sides[side] = null;
          broke = true;
          cut = true;
        }
        if (!broke || seenCycles.has(`${c}.${p.layer}`)) continue;
        seenCycles.add(`${c}.${p.layer}`);
        problems.push({ kind: 'route', address: `playout.${c}.layer.${p.layer}`, code: 'cycle', message: cycle.message });
      }
    }
    if (!cut) break; // a cycle with no route producer on its nodes cannot happen; never loop forever
  }

  // The sub-mixes any route range or on output range reads: one graph per channel and range, however many
  // routes use it. An output range is only built while the output is on (its graph is the only reader).
  const subs = new Map();
  const addSub = (channel, min, max) => {
    if (!st.channels.has(channel) || !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) return;
    subs.set(`${channel}=${min}=${max}`, { channel, min, max });
  };
  for (const plans of plansByChannel.values()) {
    for (const p of plans) {
      for (const side of ['a', 'b']) {
        const producer = p.sides[side];
        if (producer?.type !== 'route' || producer.background === true) continue;
        const range = routeRange(producer);
        if (range?.length === 2) addSub(producer.channel, range[0], range[1]);
      }
    }
  }
  for (const [c, outs] of st.outputs) {
    for (const { record, on } of outs.values()) {
      if (on?.value !== true) continue;
      try {
        const range = outputRange(record?.value?.layers);
        if (range) addSub(c, range[0], range[1]);
      } catch (err) {
        if (!(err instanceof GraphError)) throw err; // the output's own build reports it below
      }
    }
  }
  for (const { channel: c2, min, max } of subs.values()) {
    const channel = st.channels.get(c2);
    const list = (plansByChannel.get(c2) ?? []).filter((p) => p.layer >= min && p.layer <= max);
    const built = build({ kind: 'sub', address: `channel.playout.${c2}` }, () => subGraph(c2, channel.value, list, status, { min, max, routeSide: frontOf }));
    // The graph spec is a normal key; the pad groups are fast (a drag writes with kv.set, like the channel's).
    built.forEach((g, i) => put(g.key, g.value, i > 0));
  }

  for (const [id, entry] of st.inputs) {
    if (active && !active.has(id)) continue;
    const where = { kind: 'input', address: `playout.input.${id}`, statusKey: `playout.input.${id}.status`, updated: entry.updated };
    const record = entry.value;
    // A media input follows a media channel's live record: its file becomes the source, its transport the graph's
    // (the engine holds the last frame at EOS or loops while the channel loops).
    const live = isObj(record) && record.kind === 'media' && typeof record.channel === 'string' ? snapshot.get(`media.${record.channel}.live`)?.value : undefined;
    const file = isObj(live) ? live.file : undefined;
    const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
    for (const g of build(where, () => inputGraph(id, record, status, devices, { httpUrl, filesDir, live, hasAudio }))) put(g.key, g.value);
    const t = inputTransport(record, live, at);
    if (t) {
      put(inputTransportKey(id), t);
      // The input graph's own fader: 0 while a video holds its last frame, so the held tail is silent.
      put(inputVolumeKey(id), { values: { volume: inputHold(record, live, at) ? 0 : 1 } });
    }
  }

  for (const [c, outs] of st.outputs) {
    for (const [o, { record, on }] of outs) {
      if (on?.value !== true) continue; // an output that is off has no graph (and no error to report)
      const where = { kind: 'output', address: `playout.${c}.output.${o}`, statusKey: `playout.${c}.output.${o}.status`, updated: record?.updated };
      for (const g of build(where, () => outputGraph(c, o, record?.value, status, { platform, devices }))) put(g.key, g.value);
    }
  }

  for (const [c, channel] of st.channels) {
    const plans = plansByChannel.get(c) ?? [];
    const stripReady = stripOf(status);
    const masterFxReady = masterFxOf(status);

    const mixerLayers = plans.filter((p) => p.sides.a || p.sides.b).map((p) => ({ layer: p.layer, sides: p.sides, front: p.front }));
    const chGroups = build({ kind: 'channel', address: `channel.playout.${c}` }, () => channelGraph(c, channel.value, mixerLayers, status, { routeSide: frontOf }));
    for (const g of chGroups) put(g.key, g.value); // the graph and the identity groups of its mixer pads (not fast)
    // channelGraph requests a mixer pad only for a side with a picture, and gives each such pad an identity group.
    const pads = new Set(chGroups.slice(1).map((g) => g.key.split('.').at(-2)));

    for (const { layer, props, mixer, front, sides, state, times } of plans) {
      const value = (name) => props.get(name)?.value;
      const when = (name) => finite(props.get(name)?.updated);
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer) continue;
        const machine = mixer.sides?.[side]; // the layer machine's engine state and transport for this side, if any
        const live = producer.type === 'transport' ? snapshot.get(producer.live)?.value : undefined;
        const lyDuration = snapshot.get(`gst.graph.${layerGraphId(c, layer, side)}.status`)?.value?.duration;
        const duration = Number.isFinite(lyDuration) && lyDuration > 0 ? lyDuration : undefined;
        const where = { kind: 'layer', address: `playout.${c}.layer.${layer}` };
        const file = producer.type === 'media' ? producer.file : producer.type === 'transport' && isObj(live) ? live.file : undefined;
        // Without a probe (the pure builders) every file is assumed to have audio; the backend's map answers.
        const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
        for (const g of build(where, () => producerGraph(c, layer, side, producer, status, { filesDir, httpUrl, live, channel: channel.value, hasAudio }))) {
          put(g.key, machine ? { ...g.value, state: machine.state } : g.value);
        }
        if (machine) {
          if (machine.transport) put(transportKey(c, layer, side), machine.transport);
        } else {
          const keys = { paused: value('paused'), position: value('position'), loop: value('loop'), speed: value('speed'), in: value('in'), out: value('out') };
          const startedAt = Math.max(when('paused') ?? 0, when('position') ?? 0);
          for (const t of layerTransport(c, layer, side, producer, keys, { startedAt, duration, live })) put(t.key, t.value);
        }
      }

      const withPicture = ['a', 'b'].filter((side) => pads.has(layerPad(layer, side)));
      if (withPicture.length) {
        for (const g of layerProps(c, layer, state, times, { sides: withPicture, front })) put(g.key, g.value, true);
      }

      // Audio (T28): each side with sound has a `volume` element (§2.5 Audio). The picture side carries the layer's
      // gain; the other side is silent until a take runs, then the two sides crossfade with the transition. `on`
      // false mutes the layer; a tween is the take's own timing (hub ms), never a clock read here.
      const volumeDb = value('on') === false ? DB_FLOOR : num(value('volume'), 0);
      const transition = isObj(mixer.transition) ? mixer.transition : null;
      const position = Math.min(1, Math.max(0, num(transition?.position, 0)));
      const at = finite(mixer.at);
      const duration = num(transition?.duration, 0);
      const running = duration > 0 && at !== undefined && transition?.style !== 'cut';
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer || !AUDIO_TYPES.has(producer.type)) continue;
        if (running) {
          const incoming = side !== front;
          // The outgoing side goes to silence, the incoming one comes up, both on linear volume.
          put(
            volumePropKey(c, layer, side),
            incoming
              ? audioGroup(volumeDb, { startedAt: at, duration, easing: transition.easing, fromDb: DB_FLOOR })
              : audioGroup(DB_FLOOR, { startedAt: at, duration, easing: transition.easing, fromDb: volumeDb }),
            true,
          );
        } else {
          // A manual mix sets the two sides by the fader's position; otherwise only the picture is audible.
          const gain = side === front ? dbGain(volumeDb) * (1 - position) : dbGain(volumeDb) * position;
          put(volumePropKey(c, layer, side), audioGroup(linearToDb(gain)), true);
        }
        // ST04: the strip's controls are prop groups on its elements; a record this layer does not have is the
        // neutral record (all disabled), so the graph's sound never depends on a missing key.
        if (stripReady) {
          const sfx = `${layer}_${side}`;
          const gate = { ...neutralGate(), ...(isObj(value('gate')) ? value('gate') : {}) };
          const comp = { ...neutralComp(), ...(isObj(value('comp')) ? value('comp') : {}) };
          const eq = isObj(value('eq')) && Array.isArray(value('eq').bands) && value('eq').bands.length === 4 ? value('eq') : neutralEq();
          // `num-bands` is READY-only: the graph sets it at construction and derive never touches it while playing.
          const { 'num-bands': _numBands, ...eqRuntime } = eqElementProps(eq);
          put(elementGroupKey(c, `gate_${sfx}`, 'gate'), { values: gateElementProps(gate) }, true);
          put(elementGroupKey(c, `comp_${sfx}`, 'comp'), { values: compElementProps(comp) }, true);
          put(elementGroupKey(c, `eq_${sfx}`, 'eq'), { values: eqRuntime }, true);
        }
      }
    }

    // ST07: the post-mix master FX. The group is always complete (mode `none` when no take runs), so a
    // finished effect is reset in the same sync; a timed take animates itself from its hub start.
    put(elementGroupKey(c, 'vfx', 'fx'), masterFxGroup(channelFx(plans)), true);
    // The master fader (T28) and the processor (ST03): one `volume` element and one processor after the channel mixer.
    put(masterPropKey(c), audioGroup(num(snapshot.get(`playout.${c}.master`)?.value, 0)), true);
    if (masterFxReady) {
      const record = snapshot.get(`playout.${c}.masterProcessor`)?.value;
      const master = { ...neutralMasterProcessor(), ...(isObj(record) ? record : {}) };
      // `latency-mode` and `num-bands` are READY-only: the graph sets them at construction.
      const { 'latency-mode': _latency, 'num-bands': _bands, ...runtime } = masterProcessorElementProps(master);
      put(elementGroupKey(c, 'mfx', 'audio'), { values: runtime }, true);
    }
  }
  return { entries, problems };
}

/** The linear gain of a stored dB value (the −200 floor is silence). */
function dbGain(db) {
  return db <= DB_FLOOR ? 0 : 10 ** (db / 20);
}

/** One write as `{ op, key, ok, error? }`; `done` runs only when the write succeeded. */
function attempt(op, key, run, done) {
  let call;
  try {
    call = Promise.resolve(run());
  } catch (err) {
    call = Promise.reject(err);
  }
  return call.then(
    () => {
      done();
      return { op, key, ok: true };
    },
    (err) => ({ op, key, ok: false, error: err.message }),
  );
}

/**
 * The derive step over an injected kv (see the header). `now` is the hub clock in ms; `filesDir`, `httpUrl` and
 * `platform` go to the builders. Returns:
 * - `sync(snapshot, { mixers })` → `{ written, deleted, failed, problems }`. It writes the desired keys that differ from
 *   what this instance last wrote (fast groups with `set`, the rest with `put`) and deletes the keys it wrote before
 *   that are no longer desired. A sync that writes a graph key or deletes one first lists the store's graph keys, so
 *   a key the store lost is written again and a playout key it holds that is not desired is deleted. The first sync
 *   also reads the values of the keys it wants: a playout key that matches is kept without a write, a restart's stale
 *   keys are deleted, and the rest are written. A sync that changes nothing reads nothing.
 * - `route(gstKey, value, record?)`: an engine `gst.graph.<g>.status` → the playout status record; `value`
 *   undefined (the engine removed the status) deletes it, unless this instance holds an error record for that
 *   status. `record` (the playout record that built the graph) adds the DeckLink device and mode to the status.
 * Calls run one at a time, in order.
 */
export function createDerive(kv, { now = () => Date.now(), filesDir, httpUrl, platform } = {}) {
  const written = new Map(); // key → canon text of what this instance wrote or adopted
  const errorSince = new Map(); // status key → { message, since } of the last error reported for it
  let started = false;
  let queue = Promise.resolve();
  const inOrder = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  /** The first sync: a desired key the store already holds with its value is adopted, so it is not written again. */
  async function adopt(snapshot, entries, stored) {
    for (const key of stored) {
      const want = entries.get(key);
      if (!want || !derivedKey(key)) continue;
      if (canon(await kv.get(key)) === want.text) written.set(key, want.text);
    }
    for (const [key, e] of entries) {
      if (!key.startsWith('gst.') && canon(snapshot.get(key)?.value) === e.text) written.set(key, e.text);
    }
  }

  async function syncNow(snapshot, mixers, activeInputs, mediaAudio) {
    const { entries, problems } = desiredKeys(snapshot, { filesDir, httpUrl, platform, mixers, activeInputs, mediaAudio, now });
    for (const p of problems) {
      if (!p.statusKey) continue;
      const prev = errorSince.get(p.statusKey);
      // A record's error is dated from the record's own write, so it stays the same while the record does.
      const since = finite(p.updated) ?? (prev?.message === p.message ? prev.since : now());
      errorSince.set(p.statusKey, { message: p.message, since });
      // A missing optional runtime (NDI, DeckLink) is not a failed record: its status says `unavailable` and
      // the event names the install, while the rest of the channel keeps running.
      const value = { state: p.code === 'unavailable' ? 'unavailable' : 'error', since, error: p.message };
      if (p.runtime) value.code = p.runtime;
      entries.set(p.statusKey, { value, text: canon(value), fast: false });
    }

    // A graph key (not a fast group) or a removal is about to be written: read the store's graph key names first.
    const graphsChanged = [...entries].some(([key, e]) => !e.fast && written.get(key) !== e.text) || [...written.keys()].some((key) => !entries.has(key));
    const stored = !started || graphsChanged ? new Set(await kv.keys(GRAPHS)) : null;
    if (!started) {
      await adopt(snapshot, entries, stored);
      started = true;
    }

    const puts = [];
    const sets = [];
    for (const [key, e] of entries) {
      const inStore = !stored || !key.startsWith('gst.graph.') || stored.has(key);
      if (written.get(key) === e.text && inStore) continue;
      (e.fast ? sets : puts).push([key, e]);
    }
    const dels = new Set([...written.keys()].filter((key) => !entries.has(key)));
    for (const key of stored ?? []) if (!entries.has(key) && derivedKey(key)) dels.add(key);

    const jobs = [
      ...puts.map(([key, e]) => attempt('put', key, () => kv.put(key, e.value), () => written.set(key, e.text))),
      ...sets.map(([key, e]) => attempt('set', key, () => kv.set(key, e.value), () => written.set(key, e.text))),
      ...[...dels].map((key) => attempt('delete', key, () => kv.delete(key), () => written.delete(key))),
    ];
    const results = await Promise.all(jobs);
    return {
      written: results.filter((r) => r.ok && r.op !== 'delete').map((r) => r.key),
      deleted: results.filter((r) => r.ok && r.op === 'delete').map((r) => r.key),
      failed: results.filter((r) => !r.ok),
      problems,
    };
  }

  async function routeNow(gstKey, value, record) {
    const target = statusTarget(gstKey);
    if (!target) return null;
    if (value === undefined) {
      if (written.has(target.key)) return null; // this instance's error record, not the engine's status
      await kv.delete(target.key);
      return { key: target.key, deleted: true };
    }
    const status = { ...(target.kind === 'input' ? inputStatus(value, record) : outputStatus(value)), ...statusInfo(record, target.kind) };
    await kv.put(target.key, status);
    return { key: target.key, status };
  }

  return {
    sync: (snapshot, { mixers, activeInputs, mediaAudio } = {}) => inOrder(() => syncNow(snapshot, mixers, activeInputs, mediaAudio)),
    route: (gstKey, value, record) => inOrder(() => routeNow(gstKey, value, record)),
    /** Forget keys this instance wrote, so the next sync writes them again even if their desired value is unchanged. */
    forget: (keys) => {
      for (const key of keys) written.delete(key);
    },
  };
}

/** The playout status record a graph's status routes to, or null for a graph that is not an input or an output. */
export function statusTarget(gstKey) {
  const m = /^gst\.graph\.([^.]+)\.status$/.exec(String(gstKey));
  const g = m ? graphTarget(m[1]) : null;
  if (!g) return null;
  return g.kind === 'input'
    ? { kind: 'input', input: g.input, key: `playout.input.${g.input}.status` }
    : { kind: 'output', channel: g.channel, output: g.output, key: `playout.${g.channel}.output.${g.output}.status` };
}

/**
 * The device and mode an input or output status reports beyond the engine graph's own state (STROM.md ST11):
 * DeckLink's card index and mode. The engine reports neither, so they come from the record that built the graph.
 * `kind` is the status target's kind: an output without a mode runs the sink's default (`1080p25`), and an
 * audio-only output runs the filler mode. Empty for every other kind and without a record.
 */
export function statusInfo(record, kind) {
  if (!isObj(record) || record.kind !== 'decklink') return {};
  const device = Number.isInteger(record.deviceNumber) && record.deviceNumber >= 0 ? record.deviceNumber : 0;
  const fallback = kind === 'output' ? DECKLINK_DEFAULT_OUTPUT_MODE : 'auto';
  const mode = record.stream === 'audio' ? DECKLINK_AUDIO_ONLY_MODE : typeof record.decklinkMode === 'string' ? record.decklinkMode : fallback;
  return { device, mode };
}

const errorText = (e) => (typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : 'error');
const sinceOf = (gs) => (Number.isFinite(gs?.since) ? gs.since : 0);

/**
 * An engine graph status → `playout.input.<i>.status` (§2.5). A playing graph is live; a failed one is an error (the
 * engine rebuilds it); a graph whose optional runtime is missing is `unavailable` (derive writes that one itself).
 * A media input paused by its media channel (or holding the last frame at EOS) still shows a picture, so it stays
 * `live`. The engine reports no connecting or lost state, so those are not derived here.
 */
export function inputStatus(gs, record = null) {
  if (gs?.state === 'unavailable') return { state: 'unavailable', since: sinceOf(gs), error: errorText(gs.error) };
  if (gs?.state === 'error') return { state: 'error', since: sinceOf(gs), error: errorText(gs.error) };
  const playing = gs?.state === 'playing' || (record?.kind === 'media' && gs?.state === 'paused');
  return { state: playing ? 'live' : 'idle', since: sinceOf(gs) };
}

/**
 * An engine graph status → `playout.<c>.output.<o>.status` (§2.5). A failed graph is a retry: the engine rebuilds it
 * after 2, 5, then 10 s (ext/gst/README.md). A record that cannot be built is an error, written by the derive step;
 * a missing optional runtime is `unavailable`.
 */
export function outputStatus(gs) {
  if (gs?.state === 'unavailable') return { state: 'unavailable', since: sinceOf(gs), error: errorText(gs.error) };
  if (gs?.state === 'error') return { state: 'retry', since: sinceOf(gs), error: errorText(gs.error) };
  return { state: gs?.state === 'playing' ? 'live' : 'idle', since: sinceOf(gs) };
}

/**
 * An engine `gst.event` → the playout event it becomes, `{ subject, payload }` in the shape of public/events.js, or
 * null. Only the playout input and output graphs are routed: a failure (`error`) of an input is `lost`, of an output
 * `retrying` (the engine retries it); a graph that settles in `playing` is an input `back` or an output `connected`.
 * The data follows the manifest's `events.input` and `events.output`. `now` (hub ms) dates an event without a time.
 */
export function eventFor(gst, now) {
  if (!isObj(gst) || gst.owner !== OWNER || typeof gst.graph !== 'string') return null;
  const target = graphTarget(gst.graph);
  if (!target) return null;
  const isInput = target.kind === 'input';
  let state;
  let level;
  if (gst.type === 'error') {
    state = isInput ? 'lost' : 'retrying';
    level = 'warn';
  } else if (gst.type === 'state' && gst.message === 'playing') {
    state = isInput ? 'back' : 'connected';
    level = 'info';
  } else {
    return null;
  }
  const message = typeof gst.message === 'string' ? gst.message : undefined;
  const data = isInput ? { input: target.input, state } : { channel: target.channel, output: target.output, state };
  if (message && (state === 'lost' || state === 'retrying')) data.error = message;
  const payload = { level, code: gst.type, address: isInput ? `playout.input.${target.input}` : `playout.${target.channel}.output.${target.output}`, data };
  if (message) payload.message = message;
  const time = finite(gst.time) ?? finite(now);
  if (time !== undefined) payload.time = time;
  return { subject: `event.${OWNER}.${isInput ? 'input' : 'output'}`, payload };
}
