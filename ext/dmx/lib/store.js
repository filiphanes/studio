/**
 * The page's DMX show: one model of the `dmx/*` KV records, one WASM mirror built from them, one 30 Hz tick, shared
 * by every DMX panel (and the Inspector's DMX editor) mounted in this page.
 *
 *   const show = useShow(ctx, { frames })   attach a panel (released with it); `frames` = it draws live DMX
 *   show.model                               the show model (model.js), updated in place by the KV watch
 *   show.on(fn)                              fn(change) after each batch of KV changes (coalesced per frame):
 *                                            change = { all, structural, kinds: Set, keys: Set }
 *   show.onFrame(fn)                         fn() at ~30 Hz after the mirror ticked, while this panel is visible
 *   show.wire(u)  show.groupIds(id)  show.groupSelection(id) → { ids, parts } (selection.js pack)  show.index()  show.maps()  show.universes()
 *   show.colors(id)                          the last frame of an effect's colors (RGB bytes), or null; frames come
 *                                            only while the effect runs and some panel that draws frames is visible
 *   show.followed(id, field, row)            the value that a field of an effect follows now (follow.js; of a row, its own
 *                                            or that of every row), or undefined
 *   show.mirrorState                         { ready, built, error }
 *   show.goTarget / history                  the page's command-line session (see below)
 *
 * Why a shared instance and not one per panel: a mirror is a compiled engine plus a watch on every show record;
 * five panels each holding their own would compile five engines and tick them five times per frame, and their
 * previews could drift apart. Panels must not keep module-level state (two instances of a panel can be mounted),
 * so the instance is keyed by the page's bus (`@studio/bus`, the one bus every panel's scoped `ctx.bus` wraps) in
 * a WeakMap: it lives exactly as long as that page, two pages never share it, and nothing about it is a panel's
 * own state. It is refcounted: the first attach creates it, the last detach disposes it (after a short grace
 * period, so a panel's hot reload does not recompile the engine). Its KV watch is its own scope of the page bus
 * and is never suspended by one hidden panel; each attached panel's change and frame callbacks are, and the tick
 * runs only while some panel that draws frames is visible. The engine advances by elapsed hub time
 * (`bus.now()`), so after a pause one step catches up with fades and effect phases.
 *
 * The command-line session (the GO target, the history) is page state for the same reason: the Programmer and the
 * Keypad type into one session. The selected fixtures are the layout's `ctx.selection` (`dmxSelection` in ui.js).
 */
import { bus as pageBus } from '@studio/bus';
import { FOLLOWED_KEYS, followTarget, parseFollow } from './follow.js';
import { applyChange, channelIndex, createShow, resolveParts, structuralKey, toMirrorManifest, universesOf } from './model.js';
import { pack } from './selection.js';
import { MAX_TICK_US, WasmMirror } from './mirror.js';
import { universeMaps } from './render.js';

const WASM_URL = new URL('./show.wasm', import.meta.url).href;
const GRACE_MS = 3000;
const FRAME_MS = 1000 / 30;
const REBUILD_MS = 30;
/** Record kinds the engine compiles (a change may need a rebuild). */
const COMPILED = new Set(['family', 'channel-type', 'fixture-type', 'fixture', 'group', 'cuelist', 'cue', 'effect']);
/** Record kinds that change what is derived from the rig: the wire views' maps and universes, the stage pictures. */
const PATCH = new Set(['channel-type', 'fixture-type', 'fixture', 'scenery']);

const stores = new WeakMap(); // page bus → store (see the header)

/** Attach a panel to the page's show (created on first use). */
export function useShow(ctx, { frames = false } = {}) {
  let store = stores.get(pageBus);
  if (!store || store.disposed) stores.set(pageBus, (store = createStore(pageBus)));
  return store.attach(ctx, { frames });
}

function createStore(bus) {
  const model = createShow();
  const scope = bus.scope();
  const consumers = new Set();
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(() => fn(performance.now()), 16);
  const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
  let disposeTimer = null;
  let mirror = null;
  let mirrorReady = false;
  let mirrorError = '';
  let builtKey = null;
  let rebuildTimer = null;
  let patchRev = 0;
  let derived = { rev: -1 };
  let batch = null;
  let batchFrame = 0;
  let loopFrame = 0;
  let lastFrame = 0;
  let lastHub = 0;
  const painted = new Map(); // effect id → { off, rgb }: the last frame of the running effects whose colors come from elsewhere
  const follows = new Map(); // key (follow.js) → the value that a field of an effect follows
  let stopFollows = null;

  const store = {
    disposed: false,
    model,
    goTarget: null,
    history: [],
    attach,
  };

  // ── the mirror ──
  const effectiveGm = () => (model.live.blackout ? 0 : model.live.gm);
  function applyRuntime() {
    const L = model.live;
    mirror.grandMaster(effectiveGm());
    for (const [id, v] of L.groupMaster) mirror.groupMaster(id, v);
    for (const id of model.rec.cuelist.keys()) mirror.cuelistLevel(id, L.level.get(id) ?? 1);
    for (const [id, cue] of L.current) if (cue > 0) mirror.cuelistSnap(id, cue);
    mirror.bpm(L.bpm);
    for (const [id, v] of L.effectLevel) mirror.effectLevel(id, v);
    for (const id of L.effectLive.keys()) seekEffect(id);
    for (const [id, p] of painted) if (p.rgb) mirror.effectFrame(id, p.rgb);
    for (const [key, v] of follows) mirror.effectFollow(parseFollow(key), v);
    for (const [k, v] of L.programmer) {
      const [f, s, ct] = k.split('/').map(Number);
      mirror.programmerSet(f, s, ct, v);
    }
  }
  /** Put an effect where the host has it (`dmx/effect/<id>/live`), at the mirror's own time. */
  function seekEffect(id) {
    const e = model.live.effectLive.get(id);
    if (!e?.running) return;
    lastHub ||= bus.now();
    mirror.effectSeek(id, e.cycles + ((lastHub - e.at) / 1000) * e.speedHz);
  }
  /** Take the frames of the effects that show the colors of a picture now, while someone draws them: no viewer, no traffic. */
  function followColors() {
    const wanted = new Set();
    if (wantsFrames() && !store.disposed) for (const [id, live] of model.live.effectLive) if (live.running && model.rec.effect.get(id)?.colors?.source) wanted.add(id);
    for (const [id, p] of painted) {
      if (wanted.has(id)) continue;
      p.off();
      painted.delete(id);
    }
    for (const id of wanted) {
      if (painted.has(id)) continue;
      const p = { rgb: null };
      p.off = scope.subscribe(`dmx/effect/${id}/@rgb`, (rgb) => {
        if (!(rgb instanceof Uint8Array)) return;
        p.rgb = rgb;
        mirror?.effectFrame(id, rgb);
      });
      painted.set(id, p);
    }
  }
  function follow(key, value) {
    const at = parseFollow(key);
    if (value != null && !['number', 'boolean'].includes(typeof value)) return; // the engine ignores it too
    const v = value == null ? null : Number(value); // null: deleted, the field has its own value again
    if (!at || (v ?? undefined) === follows.get(key)) return;
    if (follows.has(key) !== (v != null)) queue({ kind: 'followed' });
    if (v == null) follows.delete(key);
    else follows.set(key, v);
    mirror?.effectFollow(at, v);
    queue({ kind: 'follow', key });
  }
  /** Take the values that fields follow, while a panel is visible. They are streams: who publishes them is asked for the last ones. */
  function followFields() {
    const want = !store.disposed && [...consumers].some((c) => !c.suspended);
    if (!want) {
      stopFollows?.();
      stopFollows = null;
    }
    if (!want || stopFollows) return;
    let said = new Set(); // since the question: newer than its answer
    let on = true;
    const ask = async () => {
      said = new Set();
      const now = await bus.requestAll(FOLLOWED_KEYS).catch(() => null); // offline: asked again when it is back
      if (!now || !on) return;
      for (const key of new Set([...follows.keys(), ...now.keys()])) if (!said.has(key)) follow(key, now.get(key));
    };
    const offs = [
      scope.subscribe(FOLLOWED_KEYS, (value, key) => {
        said.add(key);
        follow(key, value);
      }),
      scope.on('status', (s) => s === 'online' && ask()),
      () => (on = false),
    ];
    stopFollows = () => offs.forEach((off) => off());
    ask();
  }
  function rebuild() {
    rebuildTimer = null;
    if (!mirrorReady || store.disposed) return;
    const manifest = toMirrorManifest(model);
    const key = structuralKey(manifest);
    if (key === builtKey) return;
    builtKey = key;
    const ok = mirror.build(manifest);
    const e = mirror.readError();
    // A show with nothing patched yet has no engine to run: that is the empty state the panels already
    // explain ("Add fixtures…"), not a failure to show in red (the message is dmx_show.c's).
    const empty = !ok && /no patched fixtures/.test(e ?? '');
    mirrorError = ok || empty ? '' : e && e !== 'ok' ? e : 'compile failed';
    if (ok) {
      applyRuntime();
      mirror.tick(1); // an output to show before the next frame's tick (0 µs renders nothing)
    }
    queue({ structural: true });
    updateLoop();
  }
  const scheduleRebuild = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuild, REBUILD_MS);
  };
  new WasmMirror()
    .init(WASM_URL)
    .then((m) => {
      if (store.disposed) return;
      mirror = m;
      mirrorReady = true;
      rebuild();
    })
    .catch((err) => {
      mirrorError = err?.message ?? String(err);
      queue({ structural: true });
    });

  /** A live key straight into the running engine (records rebuild instead). */
  function applyLive(k, initial) {
    if (!mirror?.built) return;
    const L = model.live;
    if (k.type === 'programmer') {
      const v = L.programmer.get(`${k.fixture}/${k.sub}/${k.channelType}`);
      if (v == null) mirror.programmerRelease(k.fixture, k.sub, k.channelType);
      else mirror.programmerSet(k.fixture, k.sub, k.channelType, v);
      return;
    }
    if (k.kind === 'gm' || k.kind === 'blackout') return mirror.grandMaster(effectiveGm());
    if (k.kind === 'bpm') return mirror.bpm(L.bpm);
    if (k.part === 'master') return mirror.groupMaster(k.id, L.groupMaster.get(k.id) ?? 1);
    if (k.kind === 'effect' && k.part === 'level') return mirror.effectLevel(k.id, L.effectLevel.get(k.id) ?? 0);
    if (k.part === 'level') return mirror.cuelistLevel(k.id, L.level.get(k.id) ?? 1);
    if (k.kind === 'effect' && k.part === 'live') return seekEffect(k.id);
    if (k.part === 'current') {
      const cue = L.current.get(k.id) ?? 0;
      // A replayed value is where the show already is (snap); a write is a take (crossfade).
      if (initial) mirror.cuelistSnap(k.id, cue);
      else mirror.cuelistGoto(k.id, cue);
    }
  }

  // ── the watch ──
  const offWatch = scope.kv.watch('dmx/**', (key, value, meta) => {
    const k = applyChange(model, key, value ?? undefined);
    if (!k) return;
    const kind = k.type === 'cue' ? 'cue' : k.type === 'programmer' ? 'programmer' : k.kind;
    if (k.type === 'record' || k.type === 'cue') {
      if (PATCH.has(kind)) patchRev++;
      if (COMPILED.has(kind)) scheduleRebuild();
    } else applyLive(k, !!meta?.initial);
    if (kind === 'effect') followColors();
    queue({ kind, key });
  });
  store.ready = offWatch.ready ?? Promise.resolve();

  const groupParts = (id) => (mirror?.built ? mirror.groupParts(id) : null) ?? resolveParts(model, id);

  // ── change batches ──
  function queue({ kind = null, key = null, structural = false, all = false } = {}) {
    batch ??= { all: false, structural: false, kinds: new Set(), keys: new Set() };
    if (kind) batch.kinds.add(kind);
    if (key) batch.keys.add(key);
    batch.structural ||= structural;
    batch.all ||= all;
    if (!batchFrame) batchFrame = raf(flush);
  }
  function flush() {
    batchFrame = 0;
    const b = batch;
    batch = null;
    if (!b) return;
    for (const c of [...consumers]) {
      if (c.suspended) c.missed = true;
      else deliver(c, b);
    }
  }
  function deliver(c, b) {
    for (const fn of [...c.fns]) {
      try {
        fn(b);
      } catch (err) {
        c.report(err);
      }
    }
  }

  // ── the tick ──
  const wantsFrames = () => [...consumers].some((c) => !c.suspended && c.frameFns.size);
  function updateLoop() {
    followColors();
    followFields();
    const want = mirror?.built && wantsFrames() && !store.disposed;
    if (want && !loopFrame) {
      lastHub ||= bus.now();
      loopFrame = raf(loop);
    } else if (!want && loopFrame) {
      caf(loopFrame);
      loopFrame = 0;
    }
  }
  function loop(ts) {
    loopFrame = 0;
    if (ts - lastFrame >= FRAME_MS - 4) {
      lastFrame = ts;
      const now = bus.now();
      const step = (now - lastHub) * 1000;
      mirror.tick(step);
      lastHub = now;
      if (step > MAX_TICK_US) for (const id of model.live.effectLive.keys()) seekEffect(id); // the tick was cut short
      for (const c of [...consumers]) {
        if (c.suspended) continue;
        for (const fn of [...c.frameFns]) {
          try {
            fn();
          } catch (err) {
            c.report(err);
          }
        }
      }
    }
    updateLoop();
  }

  // ── derived lookups (rebuilt when the patch changes) ──
  function derive() {
    if (derived.rev !== patchRev) derived = { rev: patchRev, index: null, maps: null, universes: null };
    return derived;
  }

  function dispose() {
    store.disposed = true;
    clearTimeout(rebuildTimer);
    if (loopFrame) caf(loopFrame);
    if (batchFrame) caf(batchFrame);
    painted.clear();
    stopFollows?.();
    scope.dispose();
    mirror = null;
    if (stores.get(bus) === store) stores.delete(bus);
  }

  function attach(ctx, { frames = false } = {}) {
    clearTimeout(disposeTimer);
    const c = { fns: new Set(), frameFns: new Set(), suspended: !!ctx.suspended, missed: false, report: (err) => ctx.reportError?.(err) ?? console.error(err) };
    consumers.add(c);
    followFields();
    ctx.onSuspend?.((on) => {
      c.suspended = on;
      if (!on && c.missed) {
        c.missed = false;
        deliver(c, { all: true, structural: true, kinds: new Set(), keys: new Set() });
      }
      updateLoop();
    });
    ctx.addDisposer(() => {
      consumers.delete(c);
      updateLoop();
      if (!consumers.size) disposeTimer = setTimeout(dispose, GRACE_MS);
    });
    return {
      model,
      ready: store.ready,
      get mirrorState() {
        return { ready: mirrorReady, built: !!mirror?.built, error: mirrorError };
      },
      /** fn(change) after each batch of show changes; released with the panel. */
      on(fn) {
        c.fns.add(fn);
        return () => c.fns.delete(fn);
      },
      /** fn() once per tick (~30 Hz) while this panel is visible. */
      onFrame(fn) {
        if (!frames) throw new Error('useShow(ctx, { frames: true }) to draw frames');
        c.frameFns.add(fn);
        updateLoop();
        return () => {
          c.frameFns.delete(fn);
          updateLoop();
        };
      },
      wire: (u) => (mirror?.built ? mirror.wire(u) : null),
      /** A row of an effect for drawing (mirror.js effectLook), or null. */
      effectLook: (id, row) => (mirror?.built ? mirror.effectLook(id, row) : null),
      colors: (id) => painted.get(id)?.rgb ?? null,
      followed: (id, field, row = null) => (row ? follows.get(followTarget(id, field, row)) : undefined) ?? follows.get(followTarget(id, field)),
      groupIds: (id) => pack(model, groupParts(id)).ids,
      groupSelection: (id) => pack(model, groupParts(id)),
      index: () => (derive().index ??= channelIndex(model)),
      maps: () => (derive().maps ??= universeMaps(model)),
      universes: () => (derive().universes ??= universesOf(model)),
      get goTarget() {
        return store.goTarget;
      },
      set goTarget(id) {
        store.goTarget = id;
      },
      history: store.history,
    };
  }

  return store;
}
