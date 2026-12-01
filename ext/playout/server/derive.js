/**
 * The derive step of the playout backend (GSTREAMER.md §2.2 recovery, GST.md §7): it turns the playout state
 * into the three engine primitives and writes what changed.
 *
 *   Producer  `gst.producer.in=<i>` / `gst.producer.ly=<c>=<n>=<side>`   one media source each
 *   Channel   `gst.channel.<c>` / `gst.channel.sub=<c>=<min>=<max>`      a stage and mixer
 *   Consumer  `gst.consumer.out=<c>=<o>`                                 an output
 *
 * Below a spec: `.transport` (producers), `.prop.<element>[.<pad>].<group>` (the mixer pads, wipes, faders and
 * the audio strip). The engine writes `.status`; derive never touches it.
 *
 * Pure: `desiredKeys`, `statusTarget`, `inputStatus`, `outputStatus` and `eventFor`. Everything else is
 * `createDerive(kv)`, which writes through an injected KV-like object:
 *   get(key) → value | undefined · keys(pattern) → [key] (a NATS subject pattern, as the bucket's keys takes)
 *   put(key, value) · set(key, value) (latest-wins: the fast layer groups) · delete(key)
 *
 * The snapshot is the keys the step reads: `channel.playout.<c>`, `playout.*`, `gst.status`, `gst.devices`, the
 * status of a producer (its media duration) and the `live` key of each transport producer. Mixer state comes in
 * with each sync as `mixers`: a Map `<c>.<n>` → `{ front, transition, at, sides? }`.
 */
import {
  channelSpec,
  consumerSpec,
  DECKLINK_AUDIO_ONLY_MODE,
  DECKLINK_DEFAULT_OUTPUT_MODE,
  GraphError,
  inputProducer,
  layerProducer,
  outputRange,
  OWNER,
  sideSource,
  subChannelSpec,
} from './templates.js';
import { LAYER_RE } from './interface.js';
import { audioGroup, layerProps, masterPropKey, volumePropKey } from './layers.js';
import { channelFx, masterFxGroup } from './master-fx.js';
import { channelId, layerPad, layerProducerId, subChannelId } from './names.js';
import { routeCycleProblem, routeRange, routeSourceName } from './routes.js';
import { layerTransport, transportKey, inputHold, inputTransport, inputTransportKey, inputVolumeKey } from './transport.js';
import { DB_FLOOR, linearToDb, compElementProps, eqElementProps, gateElementProps, masterProcessorElementProps, neutralComp, neutralEq, neutralGate, neutralMasterProcessor } from '../audio.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const copy = (v) => JSON.parse(JSON.stringify(v));
/** Every key the engine's primitives may hold; `sync` filters it with `derivedKey`. */
const GRAPH_STORE = 'gst.>';
/** The channel element a prop group belongs to: `gst.channel.<c>.prop.<element>.<group>`. */
const elementGroupKey = (channel, element, group) => `gst.channel.${channelId(channel)}.prop.${element}.${group}`;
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

/** `gst.<kind>.<id>[.<rest>]` → `{ kind, id, rest }`, or null for any other key. */
function primitiveKey(key) {
  const m = /^gst\.(producer|channel|consumer)\.([^.]+)(?:\.(.+))?$/.exec(key);
  return m ? { kind: m[1], id: m[2], rest: m[3] ?? '' } : null;
}

/** The keys below a primitive derive may write (never `.status`, the engine's). */
const isDerivedRest = (rest) => rest === '' || rest === 'transport' || rest === 'prop.' || rest.startsWith('prop.');

/**
 * A key derive writes and may delete. WHEP consumers (`wr=…`) are owned by the backend's session table, and
 * the engine's `gst.status`/`gst.devices` are not primitives.
 */
const derivedKey = (key) => {
  const k = primitiveKey(key);
  if (!k || !isDerivedRest(k.rest)) return false;
  if (k.kind === 'producer') return k.id.startsWith('in=') || k.id.startsWith('ly=');
  if (k.kind === 'consumer') return k.id.startsWith('out=');
  return true;
};

/** The playout status record a primitive status routes to, or null. */
export function statusTarget(gstKey) {
  const k = primitiveKey(String(gstKey));
  if (!k || k.rest !== 'status') return null;
  if (k.kind === 'producer') {
    const m = /^in=(.+)$/.exec(k.id);
    return m ? { kind: 'input', input: m[1], key: `playout.input.${m[1]}.status` } : null;
  }
  if (k.kind === 'consumer') {
    const m = /^out=([^.=]+)=(.+)$/.exec(k.id);
    return m ? { kind: 'output', channel: m[1], output: m[2], key: `playout.${m[1]}.output.${m[2]}.status` } : null;
  }
  return null;
}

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
 * The desired primitive keys of a snapshot. `entries`: key → `{ value, text, fast }`. `problems`: one per record
 * a builder refuses, `{ kind, address, statusKey?, updated?, code, runtime?, message }`. `opts`: `filesDir`,
 * `httpUrl`, `platform`, `mixers` and the active inputs / probed media audio.
 */
export function desiredKeys(snapshot, { filesDir, httpUrl, platform, mixers, activeInputs, mediaAudio, now = Date.now } = {}) {
  const st = readState(snapshot);
  const at = now();
  const status = snapshot.get('gst.status')?.value ?? null;
  const devices = snapshot.get('gst.devices')?.value ?? [];
  const active = activeInputs === undefined ? null : new Set(activeInputs);
  const entries = new Map();
  const problems = [];
  const put = (key, value, fast = false) => {
    const v = copy(value);
    entries.set(key, { value: v, text: canon(v), fast });
  };
  const build = (where, fn) => {
    try {
      return fn();
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      problems.push({ ...where, code: err.code, runtime: err.runtime, message: err.message });
      return [];
    }
  };

  // The plans of every channel, once: what each side holds, the graph side of the picture and the layer keys.
  const plansByChannel = new Map();
  const planOf = (c, props, n) => {
    const layer = Number(n);
    const mixer = mixers?.get(`${c}.${layer}`) ?? {};
    const front = mixer.front === 'b' ? 'b' : 'a';
    const sides = { a: null, b: null };
    if (mixer.sides) {
      for (const side of ['a', 'b']) sides[side] = isObj(mixer.sides[side]?.producer) ? mixer.sides[side].producer : null;
    } else {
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

  // A route cycle is a pipeline no engine can start. Cut the route producers of every cyclic layer until no
  // cycle is left, with one problem per layer, so the rest of the channel still runs.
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
    if (!cut) break;
  }

  // The sub-mix channels any route range or output range reads: one per channel and range.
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
        if (!(err instanceof GraphError)) throw err;
      }
    }
  }
  const routeSource = (producer) => routeSourceName(producer, { routeSide: frontOf }).name;
  for (const { channel: c2, min, max } of subs.values()) {
    const channel = st.channels.get(c2);
    const list = (plansByChannel.get(c2) ?? []).filter((p) => p.layer >= min && p.layer <= max);
    const built = build({ kind: 'sub', address: `channel.playout.${c2}` }, () => subChannelSpec(c2, channel.value, list, { min, max, mapSource: routeSource }));
    if (!built.key) continue;
    put(built.key, built.value);
    // The sub-mixer's pads need the same identity and layer groups as the main channel's, on its own key.
    const id = subChannelId(c2, min, max);
    for (const p of list) {
      const front = p.front;
      const producer = p.sides[front];
      if (!producer) continue;
      const source = sideSource(c2, p.layer, front, producer, { routeSource });
      if (!source) continue;
      put(`gst.channel.${id}.prop.mix.${layerPad(p.layer, 'a')}.identity`, { values: { layer: p.layer, side: 'a' } });
      for (const g of layerProps(c2, p.layer, p.state, p.times, { graph: id, sides: ['a'], front: 'a', transition: false })) put(g.key, g.value, true);
    }
  }

  // ── producers: inputs ──
  for (const [id, entry] of st.inputs) {
    if (active && !active.has(id)) continue;
    const where = { kind: 'input', address: `playout.input.${id}`, statusKey: `playout.input.${id}.status`, updated: entry.updated };
    const record = entry.value;
    const live = isObj(record) && record.kind === 'media' && typeof record.channel === 'string' ? snapshot.get(`media.${record.channel}.live`)?.value : undefined;
    const file = isObj(live) ? live.file : undefined;
    const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
    for (const g of build(where, () => inputProducer(id, record, status, devices, { httpUrl, filesDir, live, hasAudio }))) put(g.key, g.value);
    const t = inputTransport(record, live, at);
    if (t) {
      put(inputTransportKey(id), t);
      put(inputVolumeKey(id), { values: { volume: inputHold(record, live, at) ? 0 : 1 } });
    }
  }

  // ── producers: layer sides ──
  for (const [c, channel] of st.channels) {
    const plans = plansByChannel.get(c) ?? [];
    for (const { layer, sides, mixer } of plans) {
      const value = (name) => plans.find((p) => p.layer === layer)?.props.get(name)?.value;
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer) continue;
        const machine = mixer.sides?.[side];
        const live = producer.type === 'transport' ? snapshot.get(producer.live)?.value : undefined;
        const lyDuration = snapshot.get(`gst.producer.${layerProducerId(c, layer, side)}.status`)?.value?.duration;
        const duration = Number.isFinite(lyDuration) && lyDuration > 0 ? lyDuration : undefined;
        const where = { kind: 'layer', address: `playout.${c}.layer.${layer}` };
        const file = producer.type === 'media' ? producer.file : producer.type === 'transport' && isObj(live) ? live.file : undefined;
        const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
        for (const g of build(where, () => layerProducer(c, layer, side, producer, status, { filesDir, httpUrl, live, channel: channel.value, hasAudio }))) put(g.key, g.value);
        if (machine) {
          if (machine.transport) put(transportKey(c, layer, side), machine.transport);
        } else {
          const keys = { paused: value('paused'), position: value('position'), loop: value('loop'), speed: value('speed'), in: value('in'), out: value('out') };
          const startedAt = Math.max(propsTime(plans, layer, 'paused') ?? 0, propsTime(plans, layer, 'position') ?? 0);
          for (const t of layerTransport(c, layer, side, producer, keys, { startedAt, duration, live })) {
            if (t.key.includes('.transport')) put(t.key, t.value);
            else put(t.key, t.value, true);
          }
        }
      }
    }
  }

  // ── consumers ──
  for (const [c, outs] of st.outputs) {
    for (const [o, { record, on }] of outs) {
      if (on?.value !== true) continue;
      const where = { kind: 'output', address: `playout.${c}.output.${o}`, statusKey: `playout.${c}.output.${o}.status`, updated: record?.updated };
      const made = build(where, () => consumerSpec(c, o, record?.value, status, { platform, devices, filesDir }));
      if (made.key) put(made.key, made.value);
    }
  }

  // ── channels and their runtime groups ──
  for (const [c, channel] of st.channels) {
    const plans = plansByChannel.get(c) ?? [];
    const stripReady = stripOf(status);
    const masterFxReady = masterFxOf(status);
    const mixerLayers = [];
    for (const p of plans) {
      const hasAudio = {};
      const sides = {};
      for (const side of ['a', 'b']) {
        const producer = p.sides[side];
        if (!producer) continue;
        const source = build({ kind: 'layer', address: `playout.${c}.layer.${p.layer}` }, () =>
          sideSource(c, p.layer, side, producer, { routeSource, hasAudio: mediaAudio ? hasMediaAudio(producer, snapshot, mediaAudio) : true }),
        );
        if (!source) continue;
        sides[side] = producer;
        hasAudio[side] = source.audio;
      }
      if (!sides.a && !sides.b) continue;
      mixerLayers.push({ layer: p.layer, sides, front: p.front, hasAudio });
    }
    const built = build({ kind: 'channel', address: `channel.playout.${c}` }, () => channelSpec(c, channel.value, mixerLayers, { routeSource, hasAudio: true }));
    if (!built.key) continue;
    put(built.key, built.value);
    const pads = new Set();
    for (const layer of mixerLayers) {
      for (const side of ['a', 'b']) {
        const producer = layer.sides[side];
        if (!producer) continue;
        const source = sideSource(c, layer.layer, side, producer, { routeSource, hasAudio: layer.hasAudio[side] });
        if (source) pads.add(layerPad(layer.layer, side));
      }
    }

    for (const { layer, props, mixer, front, sides, state, times } of plans) {
      const value = (name) => props.get(name)?.value;
      const when = (name) => finite(props.get(name)?.updated);
      const withPicture = ['a', 'b'].filter((side) => pads.has(layerPad(layer, side)));
      // Every pad the mixer manages needs its identity group (channel.rs reads it to know the layer and the
      // side): the front side is identity a, the preloaded side b.
      for (const side of withPicture) {
        put(`gst.channel.${channelId(c)}.prop.mix.${layerPad(layer, side)}.identity`, { values: { layer, side: side === front ? 'a' : 'b' } });
      }
      if (withPicture.length) for (const g of layerProps(c, layer, state, times, { sides: withPicture, front })) put(g.key, g.value, true);

      const volumeDb = value('on') === false ? DB_FLOOR : num(value('volume'), 0);
      const transition = isObj(mixer.transition) ? mixer.transition : null;
      const position = Math.min(1, Math.max(0, num(transition?.position, 0)));
      const at = finite(mixer.at);
      const duration = num(transition?.duration, 0);
      const running = duration > 0 && at !== undefined && transition?.style !== 'cut';
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer || !['media', 'transport', 'input'].includes(producer.type)) continue;
        if (running) {
          const incoming = side !== front;
          put(
            volumePropKey(c, layer, side),
            incoming
              ? audioGroup(volumeDb, { startedAt: at, duration, easing: transition.easing, fromDb: DB_FLOOR })
              : audioGroup(DB_FLOOR, { startedAt: at, duration, easing: transition.easing, fromDb: volumeDb }),
            true,
          );
        } else {
          const gain = side === front ? dbGain(volumeDb) * (1 - position) : dbGain(volumeDb) * position;
          put(volumePropKey(c, layer, side), audioGroup(linearToDb(gain)), true);
        }
        if (stripReady) {
          const sfx = `${layer}_${side}`;
          const gate = { ...neutralGate(), ...(isObj(value('gate')) ? value('gate') : {}) };
          const comp = { ...neutralComp(), ...(isObj(value('comp')) ? value('comp') : {}) };
          const eq = isObj(value('eq')) && Array.isArray(value('eq').bands) && value('eq').bands.length === 4 ? value('eq') : neutralEq();
          const { 'num-bands': _numBands, ...eqRuntime } = eqElementProps(eq);
          put(elementGroupKey(c, `gate_${sfx}`, 'gate'), { values: gateElementProps(gate) }, true);
          put(elementGroupKey(c, `comp_${sfx}`, 'comp'), { values: compElementProps(comp) }, true);
          put(elementGroupKey(c, `eq_${sfx}`, 'eq'), { values: eqRuntime }, true);
        }
      }
    }

    put(elementGroupKey(c, 'vfx', 'fx'), masterFxGroup(channelFx(plans)), true);
    put(masterPropKey(c), audioGroup(num(snapshot.get(`playout.${c}.master`)?.value, 0)), true);
    if (masterFxReady) {
      const record = snapshot.get(`playout.${c}.masterProcessor`)?.value;
      const master = { ...neutralMasterProcessor(), ...(isObj(record) ? record : {}) };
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

function propsTime(plans, layer, name) {
  return finite(plans.find((p) => p.layer === layer)?.props.get(name)?.updated);
}

function hasMediaAudio(producer, snapshot, mediaAudio) {
  if (producer.type !== 'media' && producer.type !== 'transport') return true;
  const file = producer.type === 'media' ? producer.file : snapshot.get(producer.live)?.value?.file;
  return typeof file === 'string' ? mediaAudio.get(file) === true : true;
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
 * The derive step over an injected kv (see the header). `sync(snapshot, { mixers, activeInputs, mediaAudio })`
 * writes what changed and deletes what it wrote before and no longer wants; `route(primitiveKey, value, record)`
 * maps a producer/consumer status to its playout record; `forget(keys)` makes the next sync write them again.
 */
export function createDerive(kv, { now = () => Date.now(), filesDir, httpUrl, platform } = {}) {
  const written = new Map();
  const errorSince = new Map();
  let started = false;
  let queue = Promise.resolve();
  const inOrder = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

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
      const since = finite(p.updated) ?? (prev?.message === p.message ? prev.since : now());
      errorSince.set(p.statusKey, { message: p.message, since });
      const value = { state: p.code === 'unavailable' ? 'unavailable' : 'error', since, error: p.message };
      if (p.runtime) value.code = p.runtime;
      entries.set(p.statusKey, { value, text: canon(value), fast: false });
    }

    const changed = [...entries].some(([key, e]) => !e.fast && written.get(key) !== e.text) || [...written.keys()].some((key) => !entries.has(key));
    const stored = !started || changed ? new Set(await kv.keys(GRAPH_STORE)) : null;
    if (!started) {
      await adopt(snapshot, entries, stored);
      started = true;
    }

    const puts = [];
    const sets = [];
    for (const [key, e] of entries) {
      const inStore = !stored || !derivedKey(key) || stored.has(key);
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
      if (written.has(target.key)) return null;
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
    forget: (keys) => {
      for (const key of keys) written.delete(key);
    },
  };
}

/**
 * The device and mode an input or output status reports beyond the engine's own state (STROM.md ST11).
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

/** An engine producer status → `playout.input.<i>.status`. */
export function inputStatus(gs, record = null) {
  if (gs?.state === 'unavailable') return { state: 'unavailable', since: sinceOf(gs), error: errorText(gs.error) };
  if (gs?.state === 'error') return { state: 'error', since: sinceOf(gs), error: errorText(gs.error) };
  const playing = gs?.state === 'playing' || (record?.kind === 'media' && gs?.state === 'paused');
  return { state: playing ? 'live' : 'idle', since: sinceOf(gs) };
}

/** An engine consumer status → `playout.<c>.output.<o>.status`. */
export function outputStatus(gs) {
  if (gs?.state === 'unavailable') return { state: 'unavailable', since: sinceOf(gs), error: errorText(gs.error) };
  if (gs?.state === 'error') return { state: 'retry', since: sinceOf(gs), error: errorText(gs.error) };
  return { state: gs?.state === 'playing' ? 'live' : 'idle', since: sinceOf(gs) };
}

/**
 * Whether an engine event is news for `reported` (an input/output address → the state and error last
 * published). The engine emits an error on every retry (2, 5, then every 10 s); only a new state or message
 * is news, so a dead camera does not toast on every station every 10 s.
 */
export function eventNews(reported, ev) {
  const signature = `${ev.payload.data.state}\n${ev.payload.data.error ?? ''}`;
  if (reported.get(ev.payload.address) === signature) return false;
  reported.set(ev.payload.address, signature);
  return true;
}

/**
 * An engine `gst.event` → the playout event it becomes, `{ subject, payload }`, or null. Only the input and
 * output primitives are routed: a producer `in=<i>` failure is `lost`, a consumer `out=<c>=<o>` failure is
 * `retrying`; a unit that settles in `playing` is `back`/`connected`.
 */
export function eventFor(gst, now) {
  if (!isObj(gst) || gst.owner !== OWNER || typeof gst.id !== 'string') return null;
  let target = null;
  if (gst.kind === 'producer') {
    const m = /^in=(.+)$/.exec(gst.id);
    if (m) target = { kind: 'input', input: m[1] };
  } else if (gst.kind === 'consumer') {
    const m = /^out=([^.=]+)=(.+)$/.exec(gst.id);
    if (m) target = { kind: 'output', channel: m[1], output: m[2] };
  }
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
