/**
 * The layer state machine of GSTREAMER.md §3 T24: one machine per layer, pure (no I/O, no clock, no timers).
 *
 * A layer has two sides: `front` is the graph side that carries the picture (the mixer's identity `a`), the other side
 * is the back (identity `b`): the incoming producer of a take, or the preloaded `next`. A take swaps the sides, not the
 * graphs: at its end the back side becomes the front (`front` flips), and the producer that was on air goes to `next`
 * when the take swaps (`transition.swap`).
 *
 *   startLayer(stored, at, { front }) → { state, changes, mixer }
 *       Restores a layer from its stored keys (`{ prop: { value, updated } }`, the derive snapshot's entries, with the
 *       layer's `live` record). A running transition that ran out while playout was down completes; one still running
 *       resumes at its origin. `front` is the graph side of the picture, which the caller reads from the engine's
 *       graphs (the machine cannot tell it from the keys). Nothing that restarts is acted on again: a producer key
 *       that differs from the picture is restored to the picture, not taken.
 *   stepLayer(state, event, at) → { state, changes, mixer }
 *       Applies one event at hub ms `at`. Events:
 *       - `{ type: 'write', prop, value }`: a client's write to a layer key (`undefined` is a deletion);
 *       - `{ type: 'set', prop, value }`: the owner's write of a layer key: the same as `write`, and the key itself
 *         is among the changes (a client's write is already in KV; an owner's is not);
 *       - `{ type: 'take', producer, transition?, startAt?, nextRef? }`: the owner's take of an explicit producer,
 *         scheduled (not before hub ms `startAt`) when given. The `producer` key is written; `nextRef` is the
 *         `next` the take represents, consumed on completion only while `next` still holds it;
 *       - `{ type: 'command', name, arg }`: `play`, `cut`, `stop`, `pause` or `clear` (§2.5 commands); `play` and
 *         `cut` accept an internal `startAt` (a stinger schedules its take beneath the clip);
 *       - `{ type: 'graph', side, state, duration? }`: an engine status of a side's graph (`playing`, `paused`, …);
 *       - `{ type: 'eos', side }`: end of stream of a side's graph (the engine's `gst.event`);
 *       - `{ type: 'source', key, value }`: the record of a transport producer's `live` key;
 *       - `{ type: 'tick' }`: the clock moved (a transition or a fade may have run out).
 *       The result: `state` (a new object); `changes`, the layer keys to write in order, `{ prop, op: 'set', value,
 *       fast? }` or `{ prop, op: 'delete' }`, with `live` (LayerLive) among them; and `mixer`, the entry derive.js
 *       takes in its `mixers` map: `{ front, transition, at, sides }`. The caller stamps each event with the hub clock
 *       (`bus.now()`), so the tests run on fixed times.
 *
 * Behaviour (§2.5, §2.6):
 * - A take (a `producer` write, `play`, `cut`, `stop`, `auto` at the end of the picture, or a fader from `next`) puts
 *   its producer on the back side. It waits there until the graph reports `playing` or `paused` (the preload; a
 *   producer without a graph is ready at once) and gives up after `PRELOAD_TIMEOUT` and takes anyway. Then the
 *   transition runs: the mixer's `transition-position` tweens from where it stands to 1 over the take's duration and
 *   easing. A cut (style `cut`, no duration) or a take onto an empty layer completes at once.
 * - Completion: the back side becomes the front. The `producer` key holds the take's producer; with `swap` the old
 *   producer goes to `next` (without the take-only `transition` that put it on air, so the next take uses the layer
 *   transition); a take of `next` (`play`, `cut`, `auto`, the fader) consumes it. A producer write keeps `next` and
 *   preloads it again, since its side is free once the take ends.
 * - `mix`: a fader writes the transition position directly (no tween). Reaching 1 completes the take; going back to 0
 *   cancels it (the layer keeps `next`, and a producer write is undone). A fader moved during a timed take takes it over.
 * - `on` and `fade`: the visibility fades over `fade` from wherever it stands. The visibility group itself is derived
 *   by derive.js from the keys; this machine keeps the fade's record for LayerLive.
 * - Transports: a clip's playhead is re-based at every write that moves it (a seek, a pause, a change of `speed`,
 *   `loop`, `in` or `out`), so it never jumps. The back side of a preload sits paused on its first frame (`in`), and
 *   the take starts it playing from there at the take's start.
 * - `live`: LayerLive is written whenever its content changes, so at the start and at the end of every change.
 *
 * Decisions, where the spec is open (GSTREAMER.md §2.5/§2.6): a take onto an empty layer is a cut, since the mixer
 * blends two pads and an empty layer has no picture to fade out of; a mix or a take that starts while another take
 * runs begins from the position the mixer shows (the newest take wins, and a waiting take holds that position); an
 * EOS during a take is ignored; `auto` checks `next.auto` only.
 */
import { canon } from './derive.js';
import { ease } from '../easing.js';
import { OWN_GRAPH_TYPES } from './templates.js';
import { MASTER_FX } from './master-fx.js';
import { transportRecord } from './transport.js';
import { mediaElapsed } from '../../../public/media-channel.js';

/** How long a take waits for its preload before it takes anyway (T24: 3 s). */
export const PRELOAD_TIMEOUT = 3000;

/** The transition styles a fader can drive (§2.4); any other style is mixed. */
const MIXER_STYLES = new Set(['mix', 'dip', 'wipe', 'push', 'slide']);
/** The engine states in which a preloaded graph is ready for a take (§2.5, "playing or paused"). */
const READY = new Set(['playing', 'paused']);
/** LayerLive's transport fields (manifest `playout.*.layer.*.live`), taken from the picture's transport record. */
const TRANSPORT_FIELDS = ['file', 'paused', 'position', 'startedAt', 'start', 'end', 'loop', 'speed', 'duration'];

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);
const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const other = (side) => (side === 'b' ? 'a' : 'b');
const sameValue = (a, b) => canon(a ?? null) === canon(b ?? null);
const isMedia = (p) => isObj(p) && p.type === 'media';
const needsGraph = (p) => isObj(p) && OWN_GRAPH_TYPES.includes(p.type);
const stripAuto = (p) => {
  if (!isObj(p)) return null;
  const { auto: _auto, ...rest } = p;
  return rest;
};
/**
 * A picture as a source for `next`: the `transition` of the take that put it on air is an instruction for that take,
 * not a property of the source. Letting it travel with the producer makes the next take use the old take's settings
 * (a program click's `cut` has no `swap`, so the CUT that follows would consume `next` instead of refilling it).
 */
const stripTake = (p) => {
  if (!isObj(p)) return null;
  const { transition: _transition, ...rest } = p;
  return rest;
};
/** The first frame of a clip: its trim in-point (`in`, 0 when unset). */
const inValue = (keys) => (Number.isFinite(keys.in) && keys.in > 0 ? keys.in : 0);
/** Whether the back side is the incoming of a take that is running (the take's producer plays). */
const running = (s) => s.take?.phase === 'run' || s.take?.phase === 'manual';
/** The graph side a role sits on: the picture on `front`, the other role on the other side. */
const sideOf = (s, role) => (role === 'air' ? s.front : other(s.front));

/**
 * The transition a take runs with, from a `transition` record (§2.5): `style` (default `mix`), `duration` in ms
 * (default 500), `easing`, `color`, `wipe` and `swap`. No record is a cut, as is `cut: true` (style `cut`, no duration).
 */
export function takeConfig(transition, { cut = false } = {}) {
  const t = isObj(transition) ? transition : null;
  const style = cut || !t ? 'cut' : typeof t.style === 'string' && t.style ? t.style : 'mix';
  return {
    style,
    duration: cut || !t ? 0 : num(t.duration, 500),
    easing: t && typeof t.easing === 'string' && t.easing ? t.easing : 'linear',
    color: t?.color,
    wipe: t?.wipe,
    swap: t?.swap === true,
  };
}

/** What the mixer shows for a transition: its style, colour and wipe (the mixer's `transition` input). */
const shapeOf = (config, style = config.style) => ({ style, color: config.color, wipe: config.wipe });
/**
 * A fader drives a progressive style: the base of a master FX (`whipLeft` under a push, `flash` under a
 * mix), the style of the transition, or `mix` when that is a cut or a sting.
 */
const manualShapeOf = (config) => {
  const base = MASTER_FX[config.style]?.base ?? config.style;
  return shapeOf(config, MIXER_STYLES.has(base) ? base : 'mix');
};

function blankState(front) {
  return {
    keys: {}, // the layer's key values as the machine knows them (`undefined`: absent)
    stamps: {}, // hub ms of the last write of a key (restored keys only)
    front, // the graph side that carries the picture
    air: { producer: null, transport: null }, // the picture: its producer and clip transport (clips only)
    back: { producer: null, transport: null }, // the back side: the incoming or preloaded producer
    graphs: {}, // per graph side: `{ state, duration }`, as the engine reported them
    sources: {}, // the transport producers' live records, by key
    take: null, // the running take: see `takeTo`
    mixPos: 0, // the fader's position while a manual take runs
    fade: null, // `{ from, to, startedAt, duration, easing }` of the visibility
    tweens: {}, // `transform` and `levels` tweens in progress: `{ from, to, startedAt, duration, easing }`
    shown: null, // the LayerLive record last written
  };
}

/** The position the mixer shows at `at`: a waiting take holds it, a running one eases toward 1, a fader sets it. */
function positionAt(s, at) {
  const t = s.take;
  if (!t) return 0;
  if (t.phase === 'manual') return s.mixPos;
  if (t.phase === 'run') return t.from + (1 - t.from) * ease(t.config.easing, clamp01((at - t.start) / t.config.duration));
  return t.from;
}

/** The visibility at `at`: a running fade's value, else the `on` key (visible unless `false`). */
function visibilityAt(s, at) {
  const f = s.fade;
  if (f) return f.from + (f.to - f.from) * ease(f.easing, clamp01((at - f.startedAt) / f.duration));
  return s.keys.on === false ? 0 : 1;
}

/**
 * The transport record of a side: a clip's record from its own transport state and the layer's keys (`in`, `out`,
 * `loop`, `speed`), a transport producer's from its `live` record. A preloaded transport producer sits paused on its
 * first frame. null for a producer without a transport.
 */
function recOf(s, role) {
  const slot = s[role];
  const p = slot.producer;
  if (!isObj(p)) return null;
  const duration = s.graphs[sideOf(s, role)]?.duration;
  if (p.type === 'media') {
    if (!slot.transport) return null;
    const layer = { paused: slot.transport.paused, position: slot.transport.position, loop: s.keys.loop, speed: s.keys.speed, in: s.keys.in, out: s.keys.out };
    return transportRecord(p, layer, { startedAt: slot.transport.origin, duration });
  }
  if (p.type === 'transport') {
    const rec = transportRecord(p, {}, { live: s.sources[p.live], duration });
    if (rec && role === 'back' && !running(s)) return { ...rec, paused: true, position: rec.start };
    return rec;
  }
  return null;
}

/** The transport a preloaded clip starts with: paused on its first frame, the origin being when it was preloaded. */
const preloadOf = (s, at) => ({ paused: true, position: inValue(s.keys), origin: at });

/**
 * Re-bases a clip's transport at `at`, so its playhead carries over: a patch sets what changed (`paused`, or a seek's
 * `position`). A preloaded back side is not running, so it sits on its first frame again (`in` may have moved).
 */
function rebase(s, role, at, patch = {}) {
  const slot = s[role];
  if (!isMedia(slot.producer)) return;
  if (role === 'back' && !running(s)) {
    slot.transport = preloadOf(s, at);
    return;
  }
  if (!slot.transport) return;
  const playhead = mediaElapsed(recOf(s, role), at, s.graphs[sideOf(s, role)]?.duration);
  slot.transport = { paused: patch.paused ?? slot.transport.paused, position: patch.position ?? playhead, origin: at };
}

/** The clip transport of the picture, as the layer's own keys: a frozen clip writes its position back to its key. */
function syncAirKeys(s, changes) {
  const slot = s.air;
  if (!isMedia(slot.producer) || !slot.transport) return;
  const paused = slot.transport.paused === true;
  if ((s.keys.paused === true) !== paused) {
    s.keys.paused = paused;
    changes.push({ prop: 'paused', op: 'set', value: paused });
  }
  const position = slot.transport.position;
  if (num(s.keys.position, 0) !== position) {
    s.keys.position = position;
    changes.push({ prop: 'position', op: 'set', value: position, fast: true });
  }
}

/**
 * Puts a producer on the back side (a preload): a new producer resets the engine state of its graph, which the engine
 * reports again when it is ready; a clip sits paused on its first frame.
 */
function placeBack(s, producer, at) {
  const p = stripAuto(producer);
  if (!sameValue(s.back.producer, p)) {
    s.back.producer = p;
    s.back.transport = null;
    s.graphs[sideOf(s, 'back')] = { state: null }; // the engine reports the new graph again (state and duration)
  }
  if (!isMedia(p)) s.back.transport = null;
  else if (s.back.transport?.paused !== true) s.back.transport = preloadOf(s, at);
}

/**
 * Starts a take: the back side gets the incoming producer and the take waits for it (`wait`). `shape` is what the mixer
 * shows while it waits: the shape of the take it interrupts when that one stands partway (the newest take wins, and
 * the picture holds until the new transition starts), otherwise the new take's. `startAt` (hub ms) holds the take
 * until that instant even when its preload is ready, so a stinger can cut beneath its clip on the clip's clock; the
 * transition then starts at `startAt`, not at the tick that observed it. `nextRef` is the staged `next` the take
 * represents (the value it consumes on completion while `next` still equals it).
 */
function takeTo(s, incoming, fromNext, config, at, { startAt, nextRef } = {}) {
  const hold = s.take ? positionAt(s, at) : 0;
  const shape = hold > 0 && s.take ? s.take.shape : shapeOf(config);
  const notBefore = Number.isFinite(startAt) ? startAt : null;
  // A scheduled take has a hard instant: it starts there whether or not its preload arrived (the clip beneath
  // must not slip); an unscheduled take waits for the preload, at most PRELOAD_TIMEOUT.
  const deadline = notBefore !== null ? notBefore : at + PRELOAD_TIMEOUT;
  s.take = {
    phase: 'wait',
    incoming,
    fromNext,
    config,
    shape,
    from: hold,
    start: 0,
    deadline,
    notBefore,
    nextRef: canon(nextRef === undefined ? (s.keys.next ?? null) : nextRef),
  };
  s.mixPos = 0;
  placeBack(s, incoming, at);
}

/** The back side starts playing: a clip plays from its first frame at `at`. */
function startIncoming(s, at) {
  if (isMedia(s.back.producer)) s.back.transport = { paused: false, position: inValue(s.keys), origin: at };
}

/** Starts the transition at `at`. A cut, a transition with no duration, or a take onto an empty layer completes at once. */
function startRun(s, at, changes) {
  const t = s.take;
  // A scheduled take starts on its own hub instant, even when a tick observed it a little later: the transition
  // tween is written with that origin, so the engine lands on the frame the plan named.
  const start = Number.isFinite(t.notBefore) ? t.notBefore : at;
  t.phase = 'run';
  t.start = start;
  t.shape = shapeOf(t.config);
  startIncoming(s, start);
  if (t.config.style === 'cut' || !(t.config.duration > 0) || !s.air.producer) complete(s, start, changes);
}

/**
 * The end of a take: the back side becomes the picture (the front flips; the graphs stay where they are), the producer
 * key holds it, the clip's transport is written as the picture's, and `next` takes the producer that was on air when
 * the take swaps; otherwise a take of `next` consumes it. The back side is then preloaded with whatever `next` is.
 */
function complete(s, at, changes) {
  const t = s.take;
  const incoming = t.incoming ?? null;
  const outgoing = s.air.producer ?? null;
  const nextBefore = s.keys.next ?? null;
  s.air = { producer: incoming, transport: s.back.transport ?? null };
  s.front = other(s.front);
  s.back = { producer: null, transport: null };
  s.take = null;
  s.mixPos = 0;

  const value = stripAuto(incoming);
  if (!sameValue(s.keys.producer, value)) {
    s.keys.producer = value;
    changes.push({ prop: 'producer', op: 'set', value });
  }
  syncAirKeys(s, changes);

  let staged;
  if (t.config.swap) staged = stripTake(outgoing);
  else if (t.fromNext && canon(nextBefore) === t.nextRef) staged = null; // `next` was taken and nothing replaced it
  else staged = nextBefore;
  if (!sameValue(s.keys.next, staged)) {
    s.keys.next = staged;
    changes.push({ prop: 'next', op: 'set', value: staged });
  }
  placeBack(s, staged, at);
}

/** Cancels a take (a fader back at 0): the back side returns to `next`, and a producer write is undone. */
function cancel(s, at, changes) {
  s.take = null;
  s.mixPos = 0;
  placeBack(s, s.keys.next ?? null, at);
  if (!sameValue(s.keys.producer, s.air.producer)) {
    s.keys.producer = s.air.producer ?? null;
    changes.push({ prop: 'producer', op: 'set', value: s.keys.producer });
  }
}

/**
 * A fader (`mix`): a manual transition to `next`, or the take that is running, taken over. Reaching 1 completes it; 0
 * cancels it. A fader on an empty layer cuts.
 */
function mixWrite(s, m, at, changes) {
  if (m <= 0) {
    if (s.take) cancel(s, at, changes);
    return;
  }
  const t = s.take;
  if (t && t.phase !== 'manual') {
    t.phase = 'manual';
    t.shape = manualShapeOf(t.config);
    startIncoming(s, at);
  } else if (!t) {
    const next = s.keys.next;
    if (!isObj(next)) return; // nothing staged: the fader moves nothing
    const config = takeConfig(next.transition ?? s.keys.transition);
    placeBack(s, next, at);
    s.take = { phase: 'manual', incoming: stripAuto(next), fromNext: true, config, shape: manualShapeOf(config), from: 0, start: at, deadline: 0, nextRef: canon(s.keys.next ?? null) };
    startIncoming(s, at);
  }
  s.mixPos = m;
  if (s.take && (!s.air.producer || m >= 1)) complete(s, at, changes);
}

/** A `write` of one layer key. The machine applies it, and its effects (a take, a fade, a tween, a re-based clip). */
function write(s, prop, value, at, changes) {
  switch (prop) {
    case 'live':
      return; // the owner's record: the backend restores a client's write to it
    case 'producer': {
      s.keys.producer = value;
      const config = takeConfig(isObj(value) ? value.transition : undefined);
      takeTo(s, stripAuto(value), false, config, at);
      return;
    }
    case 'next':
      s.keys.next = value;
      if (!s.take) placeBack(s, value, at); // while a take runs, `next` waits until the back side is free
      return;
    case 'mix':
      s.keys.mix = clamp01(num(value, 0));
      mixWrite(s, s.keys.mix, at, changes);
      return;
    case 'paused':
      rebase(s, 'air', at, { paused: value === true });
      s.keys.paused = value === true;
      syncAirKeys(s, changes);
      return;
    case 'position':
      rebase(s, 'air', at, { position: num(value, 0) });
      s.keys.position = num(value, 0);
      syncAirKeys(s, changes);
      return;
    case 'loop':
    case 'speed':
    case 'in':
    case 'out': {
      // The playheads are re-based with the old keys, then the new value is stored; a preload then sits on the new `in`.
      const isRunning = running(s);
      rebase(s, 'air', at);
      if (isRunning) rebase(s, 'back', at);
      s.keys[prop] = value;
      syncAirKeys(s, changes);
      if (!isRunning) rebase(s, 'back', at);
      return;
    }
    case 'on': {
      const from = visibilityAt(s, at);
      s.keys.on = value;
      const timing = s.keys.fade;
      const duration = isObj(timing) && Number.isFinite(timing.duration) ? timing.duration : 0;
      s.fade = duration > 0 ? { from, to: value === false ? 0 : 1, startedAt: at, duration, easing: typeof timing.easing === 'string' && timing.easing ? timing.easing : 'linear' } : null;
      return;
    }
    case 'fade':
      s.keys.fade = value;
      return;
    case 'transform':
    case 'levels': {
      const prev = s.keys[prop];
      s.keys[prop] = value;
      const timing = isObj(value) ? value.tween : undefined;
      const duration = isObj(timing) && Number.isFinite(timing.duration) ? timing.duration : 0;
      if (duration > 0) {
        s.tweens[prop] = { from: prev ?? null, to: value, startedAt: at, duration, easing: typeof timing.easing === 'string' && timing.easing ? timing.easing : 'linear' };
      } else {
        delete s.tweens[prop];
      }
      return;
    }
    default:
      s.keys[prop] = value; // transition, blend, key, volume, label: the machine only holds them
  }
}

/** The layer's commands (§2.5). `play` and `cut` take `next`; `stop` takes nothing; `pause` toggles the clip. */
function command(s, name, arg, at, changes) {
  const next = isObj(s.keys.next) ? s.keys.next : null;
  const opts = Number.isFinite(arg?.startAt) ? { startAt: arg.startAt } : undefined;
  switch (name) {
    case 'play':
      if (next) takeTo(s, stripAuto(next), true, takeConfig(arg?.transition ?? next.transition ?? s.keys.transition), at, opts);
      return;
    case 'cut':
      // A caller may give the transition explicitly (the Switcher sends its bus transition, whose `swap` keeps
      // the replaced picture on preview); otherwise the staged producer's own transition is the take's.
      if (next) takeTo(s, stripAuto(next), true, takeConfig(arg?.transition ?? next.transition ?? s.keys.transition, { cut: true }), at, opts);
      return;
    case 'stop':
      takeTo(s, null, false, takeConfig(arg?.transition ?? s.keys.transition), at);
      return;
    case 'pause': {
      // A command writes its own key (a client's write is not echoed), so `paused` is emitted here.
      const paused = isMedia(s.air.producer) && s.air.transport ? s.air.transport.paused : s.keys.paused === true;
      write(s, 'paused', !paused, at, changes);
      changes.push({ prop: 'paused', op: 'set', value: !paused });
      return;
    }
    case 'clear':
      clearLayer(s, changes);
      return;
    default:
      throw new TypeError(`unknown layer command "${name}"`);
  }
}

/** `clear`: every key of the layer is deleted, and the picture, the take and the fade go with them. */
function clearLayer(s, changes) {
  for (const [prop, value] of Object.entries(s.keys)) if (value !== undefined) changes.push({ prop, op: 'delete' });
  Object.assign(s, { keys: {}, stamps: {}, front: 'a', air: { producer: null, transport: null }, back: { producer: null, transport: null }, graphs: {}, take: null, mixPos: 0, fade: null, tweens: {} });
}

/** An engine status of a side's graph: its readiness and its duration (the clip's out point when none is set). */
function graph(s, ev) {
  const prev = s.graphs[ev.side] ?? {};
  s.graphs[ev.side] = { state: ev.state ?? null, duration: finite(ev.duration) ?? prev.duration };
}

/** The picture's end of stream: with `auto` on `next`, `next` is taken. A take in progress ignores it. */
function eos(s, side, at) {
  if (side !== s.front || s.take || !s.air.producer) return;
  const next = s.keys.next;
  if (!isObj(next) || next.auto !== true) return;
  takeTo(s, stripAuto(next), true, takeConfig(next.transition ?? s.keys.transition), at);
}

/** Whether a take's wait is over: its scheduled instant has come, and the preload is ready or the timeout has run out. */
const waitOver = (s, t, at) => {
  if (Number.isFinite(t.notBefore) && at < t.notBefore) return false;
  return !needsGraph(t.incoming) || READY.has(s.graphs[sideOf(s, 'back')]?.state) || at >= t.deadline;
};

/**
 * Runs what the clock has decided: a wait that is over starts its transition, a transition that has run out completes,
 * and fades and tweens that have run out end. Repeats until nothing changes (a cut starts and completes at once).
 */
function settle(s, at, changes) {
  for (let guard = 0; guard < 8; guard++) {
    const t = s.take;
    if (t?.phase === 'wait' && waitOver(s, t, at)) startRun(s, at, changes);
    else if (t?.phase === 'run' && at >= t.start + t.config.duration) complete(s, at, changes);
    else break;
  }
  if (s.fade && at >= s.fade.startedAt + s.fade.duration) s.fade = null;
  for (const k of ['transform', 'levels']) {
    const tw = s.tweens[k];
    if (tw && at >= tw.startedAt + tw.duration) delete s.tweens[k];
  }
}

/** The mixer's entry for derive.js: the picture's side, the transition, and what each side holds and runs. */
export function mixerOf(s) {
  const t = s.take;
  let transition = { style: 'cut', position: 0 };
  let at;
  if (t?.phase === 'wait') transition = { ...t.shape, position: t.from };
  else if (t?.phase === 'manual') transition = { ...t.shape, position: s.mixPos };
  else if (t?.phase === 'run') {
    transition = { ...t.shape, position: 1, duration: t.config.duration, easing: t.config.easing };
    at = t.start;
  }
  const backState = !s.back.producer ? null : running(s) || !needsPreload(s.back.producer) ? 'playing' : 'paused';
  const front = s.front;
  return {
    front,
    transition,
    at,
    // The take phase is what tells derive.js a timed effect (run) from a T-bar (manual); a waiting take
    // has not started either.
    phase: t?.phase ?? null,
    sides: {
      [front]: { producer: s.air.producer ?? null, state: s.air.producer ? 'playing' : null, transport: recOf(s, 'air') },
      [other(front)]: { producer: s.back.producer ?? null, state: backState, transport: recOf(s, 'back') },
    },
  };
}

/** A producer that is preloaded paused: a clip or a transport (its first frame), not a live graph. */
const needsPreload = (p) => isMedia(p) || (isObj(p) && p.type === 'transport');

/** LayerLive (§2.5) of the state: the picture and the back side, the running changes, and the picture's transport. */
function liveOf(s) {
  const t = s.take;
  const air = recOf(s, 'air');
  const inputs = [s.air.producer, s.back.producer].filter((p) => p?.type === 'input' && p.input).map((p) => p.input);
  const tweens = {};
  for (const k of ['transform', 'levels']) {
    const tw = s.tweens[k];
    if (tw) tweens[k] = { from: tw.from, to: tw.to, startedAt: tw.startedAt, duration: tw.duration, easing: tw.easing };
  }
  const rec = {
    producer: s.air.producer ?? null,
    next: s.back.producer ?? null,
    // The graph side the picture sits on. A restart rebuilds the same sides instead of moving every
    // picture to `a` (which would replace both producers and briefly drop the picture).
    front: s.front,
    visible: s.keys.on !== false,
    inputs: [...new Set(inputs)],
    transition: t?.phase === 'run' ? { style: t.shape.style, startedAt: t.start, duration: t.config.duration, easing: t.config.easing } : t?.phase === 'manual' ? { manual: true } : null,
    fade: s.fade ? { from: s.fade.from, to: s.fade.to, startedAt: s.fade.startedAt, duration: s.fade.duration, easing: s.fade.easing } : null,
    tweens,
  };
  if (air) for (const k of TRANSPORT_FIELDS) if (air[k] !== undefined) rec[k] = air[k];
  return rec;
}

/**
 * LayerLive as a change: written when its content changes, deleted when the layer has no keys left (a layer exists
 * while any of its keys does).
 */
function emitLive(s, changes) {
  const empty = Object.values(s.keys).every((v) => v === undefined) && !s.air.producer && !s.back.producer && !s.take;
  if (empty) {
    if (s.shown) changes.push({ prop: 'live', op: 'delete' });
    s.shown = null;
    return;
  }
  const rec = liveOf(s);
  if (canon(rec) === canon(s.shown)) return;
  s.shown = rec;
  changes.push({ prop: 'live', op: 'set', value: rec, fast: true });
}

/**
 * Restores a layer from its stored keys at hub ms `at`. The LayerLive record, when there is one, says what is on air and
 * on the back side, which graph side carries the picture and what is running; it is read before the keys, which hold
 * the take's target and `next`.
 */
export function startLayer(stored = {}, at, { front = 'a' } = {}) {
  assertTime(at);
  const s = blankState(front === 'b' ? 'b' : 'a');
  for (const [prop, entry] of Object.entries(stored)) {
    if (prop === 'live' || entry?.value === undefined) continue;
    s.keys[prop] = clone(entry.value);
    s.stamps[prop] = num(entry.updated, 0);
  }
  const live = isObj(stored.live?.value) ? stored.live.value : null;
  const changes = [];
  if (live) {
    s.shown = clone(live);
    // The picture keeps the side it was on: the caller's `front` is only the fallback for a record written
    // before LayerLive carried it.
    if (live.front === 'a' || live.front === 'b') s.front = live.front;
    if (live.duration > 0) s.graphs[s.front] = { duration: live.duration }; // the picture's duration until the engine reports it
    s.air.producer = live.producer ?? null;
    s.air.transport = isMedia(s.air.producer) ? { paused: live.paused === true, position: num(live.position, 0), origin: num(live.startedAt, 0) } : null;
    s.back.producer = null;
    const tr = live.transition;
    // A producer key that differs from the picture is a take the restart does not act on (restore, do not act).
    const producerWrite = !sameValue(s.keys.producer, s.air.producer);
    if (isObj(tr) && Number.isFinite(tr.startedAt) && tr.duration > 0) {
      const incoming = live.next ?? null;
      const fromNext = !producerWrite && sameValue(incoming, stripAuto(s.keys.next));
      const source = producerWrite ? s.keys.producer?.transition : fromNext ? (s.keys.next?.transition ?? s.keys.transition) : s.keys.transition;
      const config = { ...takeConfig(source), style: typeof tr.style === 'string' && tr.style ? tr.style : 'mix', duration: tr.duration, easing: typeof tr.easing === 'string' && tr.easing ? tr.easing : 'linear' };
      s.back.producer = stripAuto(incoming);
      s.take = { phase: 'run', incoming: stripAuto(incoming), fromNext, config, shape: shapeOf(config), from: 0, start: tr.startedAt, deadline: 0, nextRef: canon(s.keys.next ?? null) };
      startIncoming(s, tr.startedAt);
    }
    if (isObj(live.fade) && Number.isFinite(live.fade.startedAt) && live.fade.duration > 0) {
      s.fade = { from: num(live.fade.from, 0), to: num(live.fade.to, 0), startedAt: live.fade.startedAt, duration: live.fade.duration, easing: live.fade.easing ?? 'linear' };
    }
    if (isObj(live.tweens)) {
      for (const k of ['transform', 'levels']) if (isObj(live.tweens[k])) s.tweens[k] = clone(live.tweens[k]);
    }
    if (!s.take) placeBack(s, s.keys.next ?? null, at);
  } else {
    s.air.producer = s.keys.producer ?? null;
    s.air.transport = isMedia(s.air.producer) ? { paused: s.keys.paused === true, position: num(s.keys.position, 0), origin: num(s.stamps.position ?? s.stamps.paused, 0) } : null;
    placeBack(s, s.keys.next ?? null, at);
  }
  settle(s, at, changes);
  if (!s.take && !sameValue(s.keys.producer, s.air.producer)) {
    s.keys.producer = s.air.producer ?? null;
    changes.push({ prop: 'producer', op: 'set', value: s.keys.producer });
  }
  emitLive(s, changes);
  return { state: s, changes, mixer: mixerOf(s) };
}

function assertTime(at) {
  if (!Number.isFinite(at)) throw new TypeError(`layer time must be hub ms, got ${at}`);
}

/** Applies one event at hub ms `at` (see the header). The input state is not changed. */
export function stepLayer(state, event, at) {
  assertTime(at);
  const s = clone(state);
  const changes = [];
  switch (event?.type) {
    case 'write':
      write(s, event.prop, event.value, at, changes);
      break;
    case 'set': {
      // The owner writes a layer key: apply it as a client's write would, and write the key itself too (an
      // owner write is not already in KV, unlike a client's).
      const prop = String(event.prop ?? '');
      const before = s.keys[prop];
      write(s, prop, event.value, at, changes);
      if (!sameValue(before, s.keys[prop])) changes.push({ prop, op: 'set', value: s.keys[prop] });
      break;
    }
    case 'take': {
      const incoming = stripAuto(event.producer);
      s.keys.producer = incoming;
      changes.push({ prop: 'producer', op: 'set', value: incoming });
      takeTo(s, incoming, event.nextRef !== undefined, takeConfig(event.transition), at, {
        startAt: finite(event.startAt),
        nextRef: event.nextRef,
      });
      break;
    }
    case 'command':
      command(s, event.name, event.arg ?? null, at, changes);
      break;
    case 'graph':
      if (event.side !== 'a' && event.side !== 'b') throw new TypeError(`graph side "${event.side}" is not a or b`);
      graph(s, event);
      break;
    case 'eos':
      eos(s, event.side, at);
      break;
    case 'source':
      if (event.value === undefined) delete s.sources[event.key];
      else s.sources[event.key] = clone(event.value);
      break;
    case 'tick':
      break;
    default:
      throw new TypeError(`unknown layer event "${event?.type}"`);
  }
  settle(s, at, changes);
  emitLive(s, changes);
  return { state: s, changes, mixer: mixerOf(s) };
}
