/**
 * The derive step of the playout backend: it turns the playout state
 * into the engine primitives and writes what changed.
 *
 *   Producer  `gst/producer/in=<i>` / `gst/producer/ly=<c>=<n>=<side>`   one media source each
 *   Channel   `gst/channel/<c>`                                        a stage and mixer
 *   Consumer  `gst/consumer/out=<c>=<o>`                                 an output
 *   Sampler   `gst/sampler/px=<ext>=<entry>=<id>`                       colors another extension asked for (samplers.js)
 *
 * Below a spec: `/transport`, `/volume` and `/uniforms` (producers), `/layer/<n>` and `/master` (channels, the typed mixer
 * runtime). The engine writes `gst/*\/status`; derive never touches it.
 *
 * The read-only statuses `playout/input/<i>/status` and `playout/<c>/output/<o>/status` are derived keys too: a
 * record the builders refuse, else the engine's status of its graph (`connecting`/`starting` until the engine
 * reports one). An input that is not active and an output that is off have none, so derive deletes them.
 *
 * Pure: `desiredKeys`, `inputStatus`, `outputStatus` and `statusEvent`. Everything else is `createDerive(kv)`,
 * which writes through an injected KV-like object:
 *   get(key) → value | undefined · keys(pattern) → [key] (a key expression pattern, as the KV's keys takes)
 *   put(key, value, { latest }) (latest: the fast layer groups, where the newest wins) · delete(key)
 *
 * The snapshot is the keys the step reads: `channel/playout/<c>`, `playout/*`, `gst/status`, `gst/devices`, the
 * status of a producer (its media duration) and the `media/<ch>/live` record each media input follows. Mixer state comes in
 * with each sync as `mixers`: a Map `<c>.<n>` → `{ front, transition, at, sides? }`.
 */
import {
  AUDIO_TYPES,
  channelSpec,
  consumerSpec,
  DECKLINK_AUDIO_ONLY_MODE,
  DECKLINK_DEFAULT_INPUT_MODE,
  DECKLINK_DEFAULT_OUTPUT_MODE,
  GraphError,
  inputProducer,
  inputUniforms,
  layerProducer,
  OWNER,
  sideSource,
} from './templates.js';
import { LAYER_RE } from './interface.js';
import { layerRuntime, masterRuntime } from './layers.js';
import { channelFx, masterFxGroup } from './master-fx.js';
import { consumerId, inputProducerId, layerPad, layerProducerId, layerRuntimeKey, masterRuntimeKey } from './names.js';
import { routeCycleProblem, routeSourceName } from './routes.js';
import { layerTransport, transportKey, inputHold, inputTransport, inputTransportKey, inputVolumeKey } from './transport.js';
import { DB_FLOOR, linearToDb, compElementProps, eqElementProps, gateElementProps, masterProcessorElementProps } from '../audio.js';
import { COMP_DEFAULT, EQ_BANDS, EQ_DEFAULT, EQ_TYPES, GATE_DEFAULT, MASTER_PROCESSOR_DEFAULT } from './defaults.js';
import { canon } from './canon.js';
import { isObj, num } from '@studio/util';

const finite = (v) => (Number.isFinite(v) ? v : undefined);

/** A desired key: its canonical `text`, and its `value` parsed from that text on first use. */
function desired(text, fast) {
  let value;
  let parsed = false;
  return {
    text,
    fast,
    get value() {
      if (!parsed) {
        value = JSON.parse(text);
        parsed = true;
      }
      return value;
    },
  };
}

/** The mixer of a layer that has no machine yet. */
const NO_MIXER = Object.freeze({});
const sameItems = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);

/** Every key the engine's primitives may hold; `sync` filters it with `derivedKey`. */
const GRAPH_STORE = 'gst/**';
const stripOf = (status) =>
  status?.elements?.['stromdsp-gate'] === true && status?.elements?.['stromdsp-compressor'] === true && status?.elements?.['stromdsp-equalizer'] === true;
const masterFxOf = (status) => status?.elements?.['stromdsp-broadcastprocessor'] === true;

/** `gst/<kind>/<id>[/<rest>]` → `{ kind, id, rest }`, or null for any other key. */
function primitiveKey(key) {
  const m = /^gst\/(producer|channel|consumer|sampler)\/([^\/]+)(?:\/(.+))?$/.exec(key);
  return m ? { kind: m[1], id: m[2], rest: m[3] ?? '' } : null;
}

/** The keys below a primitive derive may write (never `/status`, the engine's). */
const isDerivedRest = (rest) => ['', 'transport', 'volume', 'uniforms', 'master'].includes(rest) || rest.startsWith('layer/');

/**
 * A key derive writes and may delete. WHEP consumers (`wr=…`) are owned by the backend's session table, and
 * the engine's `gst/status`/`gst/devices` are not primitives.
 */
const derivedKey = (key) => {
  const k = primitiveKey(key);
  if (!k || !isDerivedRest(k.rest)) return false;
  if (k.kind === 'producer') return k.id.startsWith('in=') || k.id.startsWith('ly=');
  if (k.kind === 'consumer') return k.id.startsWith('out=');
  if (k.kind === 'sampler') return k.id.startsWith('px=');
  return true;
};

/** A status key derive owns: deleted when the input or output it describes no longer has one. */
const STATUS_KEY = /^playout\/(?:input\/[^\/]+|[^\/]+\/output\/[^\/]+)\/status$/;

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
    const t = key.split('/');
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
 * a builder refuses, `{ kind, address, statusKey?, updated?, code, runtime?, message }`. `opts`: `httpUrl`,
 * `platform`, `mixers`, the active inputs / probed media audio and the `samplers` that run (samplers.js).
 *
 * `runtimes` (a Map the caller keeps between calls) holds the layer runtime records, over half of the work: one is used
 * again while the layer's entries and its mixer are the same objects. The owner replaces both and never changes them.
 */
export function desiredKeys(snapshot, { httpUrl, platform, mixers, activeInputs, mediaAudio, shaders = new Map(), samplers = [], now = Date.now, runtimes = null } = {}) {
  const st = readState(snapshot);
  const at = now();
  const status = snapshot.get('gst/status')?.value ?? null;
  const devices = snapshot.get('gst/devices')?.value ?? [];
  const active = activeInputs === undefined ? null : new Set(activeInputs);
  const entries = new Map();
  const problems = [];
  // The canonical text is the entry; its value (a private copy) is parsed only for a key that is written or read.
  const put = (key, value, fast = false) => entries.set(key, desired(canon(value), fast));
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
  const plansByLayer = new Map(); // channel → Map(layer → plan)
  const planOf = (c, props, n) => {
    const layer = Number(n);
    const mixer = mixers?.get(`${c}.${layer}`) ?? NO_MIXER;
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
      times: { transform: finite(props.get('transform')?.updated), on: finite(props.get('on')?.updated), mute: finite(props.get('mute')?.updated), transition: finite(mixer.at) },
      state: { transform: value('transform'), blend: value('blend'), on: value('on'), fade: value('fade'), transition: mixer.transition ?? null },
    };
  };
  for (const c of st.channels.keys()) {
    const plans = [];
    const byLayer = new Map();
    for (const [n, props] of [...(st.layers.get(c) ?? new Map())].sort(([a], [b]) => Number(a) - Number(b))) {
      const plan = planOf(c, props, n);
      plans.push(plan);
      byLayer.set(plan.layer, plan);
    }
    plansByChannel.set(c, plans);
    plansByLayer.set(c, byLayer);
  }
  const frontOf = (channel, layer) => plansByLayer.get(channel)?.get(Number(layer))?.front ?? 'a';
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
        problems.push({ kind: 'route', address: `playout/${c}/layer/${p.layer}`, code: 'cycle', message: cycle.message });
      }
    }
    if (!cut) break;
  }

  const routeSource = (producer) => routeSourceName(producer, { routeSide: frontOf });

  // ── producers: inputs ──
  for (const [id, entry] of st.inputs) {
    if (active && !active.has(id)) continue;
    const where = { kind: 'input', address: `playout/input/${id}`, statusKey: `playout/input/${id}/status`, updated: entry.updated };
    const record = entry.value;
    const live = isObj(record) && record.kind === 'media' && typeof record.channel === 'string' ? snapshot.get(`media/${record.channel}/live`)?.value : undefined;
    const file = isObj(live) ? live.file : undefined;
    const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
    const refused = problems.length;
    const shader = isObj(record) && record.kind === 'shader' ? shaders.get(record.shader) : undefined;
    const graphs = build(where, () => inputProducer(id, record, status, devices, { httpUrl, live, hasAudio, platform, shader }));
    // Ahead of the graph, so that its first frame already has them.
    const uniforms = graphs.length ? inputUniforms(id, record, shader) : null;
    if (uniforms) put(uniforms.key, uniforms.value);
    for (const g of graphs) put(g.key, g.value);
    const t = inputTransport(record, live, at);
    if (t) {
      put(inputTransportKey(id), t);
      put(inputVolumeKey(id), inputHold(record, live, at) ? 0 : 1);
    }
    const since = finite(entry.updated) ?? 0;
    const engine = snapshot.get(`gst/producer/${inputProducerId(id)}/status`)?.value;
    put(where.statusKey, problems.length > refused ? problemStatus(problems.at(-1), since) : { ...inputStatus(engine, record, { since, graph: graphs.length > 0 }), ...statusInfo(record, 'input') });
  }

  // ── producers: layer sides ──
  for (const [c, channel] of st.channels) {
    const plans = plansByChannel.get(c) ?? [];
    for (const { layer, props, sides, mixer } of plans) {
      const value = (name) => props.get(name)?.value;
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer) continue;
        const machine = mixer.sides?.[side];
        const lyDuration = snapshot.get(`gst/producer/${layerProducerId(c, layer, side)}/status`)?.value?.duration;
        const duration = Number.isFinite(lyDuration) && lyDuration > 0 ? lyDuration : undefined;
        const where = { kind: 'layer', address: `playout/${c}/layer/${layer}` };
        const file = producer.type === 'media' ? producer.file : undefined;
        const hasAudio = mediaAudio ? (typeof file === 'string' && mediaAudio.get(file) === true) : true;
        for (const g of build(where, () => layerProducer(c, layer, side, producer, status, { httpUrl, channel: channel.value, hasAudio }))) put(g.key, g.value);
        if (machine) {
          if (machine.transport) put(transportKey(c, layer, side), machine.transport);
        } else {
          const keys = { paused: value('paused'), position: value('position'), loop: value('loop'), speed: value('speed'), in: value('in'), out: value('out') };
          const startedAt = Math.max(finite(props.get('paused')?.updated) ?? 0, finite(props.get('position')?.updated) ?? 0);
          for (const t of layerTransport(c, layer, side, producer, keys, { startedAt, duration })) {
            if (t.key.includes('/transport')) put(t.key, t.value);
            else put(t.key, t.value, true);
          }
        }
      }
    }
  }

  // ── consumers ──
  for (const [c, outs] of st.outputs) {
    for (const [o, { record, on }] of outs) {
      if (on?.value !== true || !isObj(record?.value)) continue;
      const where = { kind: 'output', address: `playout/${c}/output/${o}`, statusKey: `playout/${c}/output/${o}/status`, updated: record.updated };
      const refused = problems.length;
      const made = build(where, () => consumerSpec(c, o, record.value, status, { platform, devices }));
      if (made.key) put(made.key, made.value);
      const since = finite(on.updated) ?? 0;
      const engine = snapshot.get(`gst/consumer/${consumerId(c, o)}/status`)?.value;
      put(where.statusKey, problems.length > refused ? problemStatus(problems.at(-1), since) : { ...outputStatus(engine, { since }), ...statusInfo(record.value, 'output') });
    }
  }

  // ── samplers ──
  // One of a channel or an input that is gone waits for it.
  for (const { id, target, spec } of samplers) {
    if (target.kind === 'input' ? st.inputs.has(target.input) : st.channels.has(target.channel)) put(`gst/sampler/${id}`, spec);
  }

  // ── channels and their runtime groups ──
  for (const [c, channel] of st.channels) {
    const plans = plansByChannel.get(c) ?? [];
    const stripReady = stripOf(status);
    const masterFxReady = masterFxOf(status);
    const mixerLayers = [];
    const pads = new Set();
    for (const p of plans) {
      const hasAudio = {};
      const sides = {};
      for (const side of ['a', 'b']) {
        const producer = p.sides[side];
        if (!producer) continue;
        const source = build({ kind: 'layer', address: `playout/${c}/layer/${p.layer}` }, () =>
          sideSource(c, p.layer, side, producer, { routeSource, hasAudio: mediaAudio && producer.type === 'media' ? mediaAudio.get(producer.file) === true : true }),
        );
        if (!source) continue;
        sides[side] = producer;
        hasAudio[side] = source.audio;
        pads.add(layerPad(p.layer, side));
      }
      if (!sides.a && !sides.b) continue;
      mixerLayers.push({ layer: p.layer, sides, front: p.front, hasAudio });
    }
    const built = build({ kind: 'channel', address: `channel/playout/${c}` }, () => channelSpec(c, channel.value, mixerLayers, { routeSource, hasAudio: true }));
    if (!built.key) continue;
    put(built.key, built.value);

    for (const { layer, props, mixer, front, sides, state, times } of plans) {
      const value = (name) => props.get(name)?.value;
      const withPicture = ['a', 'b'].filter((side) => pads.has(layerPad(layer, side)));
      // All that the record below is made from; every key of the layer counts, also one it does not read.
      const key = layerRuntimeKey(c, layer);
      const from = [mixer, stripReady, withPicture.join(), sides.a, sides.b, ...props.values()];
      const known = runtimes?.get(key);
      if (known && sameItems(known.from, from)) {
        entries.set(key, known.entry);
        continue;
      }
      const muted = value('mute') === true;
      const levelDb = value('on') === false ? DB_FLOOR : num(value('volume'), 0);
      const volumeDb = muted ? DB_FLOOR : levelDb;
      const transition = isObj(mixer.transition) ? mixer.transition : null;
      const position = Math.min(1, Math.max(0, num(transition?.position, 0)));
      const at = finite(mixer.at);
      const duration = num(transition?.duration, 0);
      const running = duration > 0 && at !== undefined && transition?.style !== 'cut';
      const volume = {};
      const strip = {};
      for (const side of ['a', 'b']) {
        const producer = sides[side];
        if (!producer || !AUDIO_TYPES.includes(producer.type)) continue;
        if (running) {
          const incoming = side !== front;
          volume[side] = {
            db: incoming ? volumeDb : DB_FLOOR,
            tween: { startedAt: at, duration, easing: transition.easing, fromDb: incoming ? DB_FLOOR : volumeDb },
          };
        } else {
          const gain = dbGain(levelDb) * (side === front ? 1 - position : position);
          volume[side] = muteFade(linearToDb(gain), muted, times.mute);
        }
        if (stripReady) {
          const gate = { ...GATE_DEFAULT, ...(isObj(value('gate')) ? value('gate') : {}) };
          const comp = { ...COMP_DEFAULT, ...(isObj(value('comp')) ? value('comp') : {}) };
          const eq = isObj(value('eq')) && Array.isArray(value('eq').bands) && value('eq').bands.length === EQ_BANDS ? value('eq') : EQ_DEFAULT;
          const { 'num-bands': _numBands, ...eqRuntime } = eqElementProps(eq, { types: EQ_TYPES, bands: EQ_BANDS });
          strip[side] = { gate: gateElementProps(gate), comp: compElementProps(comp), eq: eqRuntime };
        }
      }
      // One write per layer: the pads and the wipe, volume and strip elements are one runtime record, so a take
      // cannot show a half-applied state (the old per-group keys arrived one at a time).
      put(key, layerRuntime(c, layer, state, times, { sides: withPicture, front, volume, strip }), true);
      runtimes?.set(key, { from, entry: entries.get(key) });
    }

    let processor;
    if (masterFxReady) {
      const record = snapshot.get(`playout/${c}/masterProcessor`)?.value;
      const master = { ...MASTER_PROCESSOR_DEFAULT, ...(isObj(record) ? record : {}) };
      const { 'latency-mode': _latency, 'num-bands': _bands, ...runtime } = masterProcessorElementProps(master);
      processor = runtime;
    }
    const masterMute = snapshot.get(`playout/${c}/masterMute`);
    put(
      masterRuntimeKey(c),
      masterRuntime({ volume: muteFade(num(snapshot.get(`playout/${c}/master`)?.value, 0), masterMute?.value === true, finite(masterMute?.updated)), fx: masterFxGroup(channelFx(plans)), processor }),
      true,
    );
  }
  return { entries, problems };
}

/** The sound goes and comes back over this many ms at a mute, because a step in the middle of a wave clicks. */
const MUTE_MS = 40;
/** A level under its mute, which was written at hub ms `at`: `{ db, tween? }`. */
function muteFade(db, muted, at) {
  if (at === undefined) return { db: muted ? DB_FLOOR : db };
  return { db: muted ? DB_FLOOR : db, tween: { startedAt: at, duration: MUTE_MS, easing: 'linear', fromDb: muted ? db : DB_FLOOR } };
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
 * The derive step over an injected kv (see the header). `sync(snapshot, { mixers, activeInputs, mediaAudio, shaders, samplers })`
 * writes what changed and deletes what it wrote before and no longer wants, and returns the `events` the changed
 * statuses make (`statusEvent`); `forget(keys)` makes the next sync write them again.
 */
export function createDerive(kv, { now = () => Date.now(), httpUrl, platform } = {}) {
  const written = new Map();
  const runtimes = new Map(); // see desiredKeys
  let started = false;
  let queue = Promise.resolve();
  const inOrder = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  async function adopt(snapshot, entries, stored, owned) {
    for (const key of stored) {
      const want = entries.get(key);
      if (!want || !owned(key)) continue;
      if (canon(await kv.fetch(key)) === want.text) written.set(key, want.text);
    }
    for (const [key, e] of entries) {
      if (!key.startsWith('gst/') && canon(snapshot.get(key)?.value) === e.text) written.set(key, e.text);
    }
  }

  async function syncNow(snapshot, inputs) {
    const { entries, problems } = desiredKeys(snapshot, { ...inputs, httpUrl, platform, now, runtimes });
    for (const key of runtimes.keys()) if (!entries.has(key)) runtimes.delete(key);

    let changed = false;
    for (const [key, e] of entries) {
      if (!e.fast && written.get(key) !== e.text) {
        changed = true;
        break;
      }
    }
    if (!changed) for (const key of written.keys()) {
      if (!entries.has(key)) {
        changed = true;
        break;
      }
    }
    const stored = !started || changed ? new Set(await kv.keys(GRAPH_STORE)) : null;
    const owners = new Map();
    if (stored) {
      await Promise.all(
        [...stored]
          .filter((key) => derivedKey(key) && primitiveKey(key)?.rest === '')
          .map(async (key) => owners.set(key, (await kv.fetch(key))?.owner)),
      );
    }
    const baseOf = (key) => {
      const k = primitiveKey(key);
      return k ? `gst/${k.kind}/${k.id}` : key;
    };
    const owned = (key) => {
      if (!derivedKey(key)) return false;
      const base = baseOf(key);
      // An existing base record decides ownership, including for its runtime children. A new record is ours when
      // the desired spec says so. An orphaned runtime key keeps the old namespace-based cleanup behaviour.
      if (owners.has(base)) return owners.get(base) === OWNER;
      return entries.get(base)?.value?.owner !== undefined ? entries.get(base).value.owner === OWNER : true;
    };
    if (stored) {
      for (const key of stored) {
        if (!entries.has(key) || primitiveKey(key)?.rest !== '' || owners.get(key) === OWNER) continue;
        problems.push({ kind: primitiveKey(key).kind, address: key, code: 'owner', message: `${key} belongs to ${JSON.stringify(owners.get(key) ?? 'another owner')}, not ${OWNER}` });
      }
    }
    if (!started) {
      await adopt(snapshot, entries, stored, owned);
      started = true;
    }

    const puts = [];
    const sets = [];
    for (const [key, e] of entries) {
      if (stored && key.startsWith('gst/') && !owned(key)) continue;
      const inStore = !stored || !derivedKey(key) || stored.has(key);
      if (written.get(key) === e.text && inStore) continue;
      (e.fast ? sets : puts).push([key, e]);
    }
    const dels = new Set([...written.keys()].filter((key) => !entries.has(key) && (!stored || !key.startsWith('gst/') || owned(key))));
    for (const key of stored ?? []) if (!entries.has(key) && owned(key)) dels.add(key);
    // A status left from before a restart, or by a write derive did not make, goes like any other unwanted key.
    for (const key of snapshot.keys()) if (STATUS_KEY.test(key) && !entries.has(key)) dels.add(key);

    const events = [];
    for (const [key, e] of puts) {
      if (!STATUS_KEY.test(key)) continue;
      const before = written.get(key) ?? (snapshot.get(key) ? canon(snapshot.get(key).value) : null);
      const ev = statusEvent(key, before ? JSON.parse(before) : null, e.value, now());
      if (ev) events.push(ev);
    }

    const jobs = [
      ...puts.map(([key, e]) => attempt('put', key, () => kv.put(key, e.value), () => written.set(key, e.text))),
      ...sets.map(([key, e]) => attempt('set', key, () => kv.put(key, e.value, { latest: true }), () => written.set(key, e.text))),
      ...[...dels].map((key) => attempt('delete', key, () => kv.delete(key), () => written.delete(key))),
    ];
    const results = await Promise.all(jobs);
    return {
      written: results.filter((r) => r.ok && r.op !== 'delete').map((r) => r.key),
      deleted: results.filter((r) => r.ok && r.op === 'delete').map((r) => r.key),
      failed: results.filter((r) => !r.ok),
      problems,
      events,
    };
  }

  return {
    sync: (snapshot, inputs = {}) => inOrder(() => syncNow(snapshot, inputs)),
    forget: (keys) => {
      for (const key of keys) written.delete(key);
    },
  };
}

const errorText = (e) => (typeof e === 'string' ? e : typeof e?.message === 'string' ? e.message : 'error');

/** The status of a record the builders refused: `unavailable` (a missing runtime, with its `code`) or `error`. */
function problemStatus(p, since) {
  const value = { state: p.code === 'unavailable' ? 'unavailable' : 'error', since: finite(p.updated) ?? since, error: p.message };
  if (p.runtime) value.code = p.runtime;
  return value;
}

/**
 * An active input's status from its graph's engine status `gs`: `live` while it plays (a media input also while
 * paused: it holds its frame), `error`/`unavailable` as the engine says, `connecting` until the engine has
 * reported a settled state, and `idle` for an input with no graph (a media input with nothing to play) or one
 * its owner idled. `since` (the record's write time) dates a state the engine has not dated.
 */
export function inputStatus(gs, record = null, { since = 0, graph = true } = {}) {
  const at = finite(gs?.since) ?? since;
  if (!graph) return { state: 'idle', since };
  if (gs?.state === 'unavailable' || gs?.state === 'error') return { state: gs.state, since: at, error: errorText(gs.error) };
  if (gs?.state === 'playing' || (record?.kind === 'media' && gs?.state === 'paused')) return { state: 'live', since: at };
  if (gs?.state == null || gs.state === 'null') return { state: 'connecting', since: at };
  return { state: 'idle', since: at };
}

/** An enabled output's status from its consumer's engine status: `live`, `retry` (the engine retries an error), `unavailable`, `starting` until it reports, else `idle`. */
export function outputStatus(gs, { since = 0 } = {}) {
  const at = finite(gs?.since) ?? since;
  if (gs?.state === 'unavailable') return { state: 'unavailable', since: at, error: errorText(gs.error) };
  if (gs?.state === 'error') return { state: 'retry', since: at, error: errorText(gs.error) };
  if (gs?.state === 'playing') return { state: 'live', since: at };
  if (gs?.state == null || gs.state === 'null') return { state: 'starting', since: at };
  return { state: 'idle', since: at };
}

/** The device and mode a DeckLink input or output status reports beyond the engine's own state. */
export function statusInfo(record, kind) {
  if (!isObj(record) || record.kind !== 'decklink') return {};
  const device = Number.isInteger(record.deviceNumber) && record.deviceNumber >= 0 ? record.deviceNumber : 0;
  const fallback = kind === 'output' ? DECKLINK_DEFAULT_OUTPUT_MODE : DECKLINK_DEFAULT_INPUT_MODE;
  const mode = record.stream === 'audio' ? DECKLINK_AUDIO_ONLY_MODE : typeof record.decklinkMode === 'string' ? record.decklinkMode : fallback;
  return { device, mode };
}

const FAILED = new Set(['error', 'retry', 'unavailable']);

/**
 * The event a status change makes, `{ key, payload }`, or null. A failure is news when it is new (another
 * state or message; the engine's retries of the same error are not), and so is the recovery from one:
 * input `lost`/`back` on `event/playout/input`, output `retrying` (`failed` for a record that cannot build) and
 * `connected` on `event/playout/output`.
 */
export function statusEvent(key, before, after, time) {
  const input = /^playout\/input\/([^\/]+)\/status$/.exec(key);
  const output = input ? null : /^playout\/([^\/]+)\/output\/([^\/]+)\/status$/.exec(key);
  if ((!input && !output) || !isObj(after)) return null;
  const failed = FAILED.has(after.state);
  const wasFailed = FAILED.has(before?.state);
  let state;
  if (failed && (!wasFailed || before.state !== after.state || before.error !== after.error)) {
    state = input ? 'lost' : after.state === 'retry' ? 'retrying' : 'failed';
  } else if (after.state === 'live' && wasFailed) {
    state = input ? 'back' : 'connected';
  } else {
    return null;
  }
  const data = input ? { input: input[1], state } : { channel: output[1], output: output[2], state };
  if (failed && after.error) data.error = after.error;
  const payload = {
    level: failed ? 'warn' : 'info',
    code: failed ? (after.code ?? after.state) : 'state',
    address: key.slice(0, -'/status'.length),
    data,
    time,
  };
  if (failed && after.error) payload.message = after.error;
  return { key: `event/${OWNER}/${input ? 'input' : 'output'}`, payload };
}
