/**
 * OGraf renderer page runtime (renderer.html). Draws one renderer's layers as OGraf Web Components.
 *
 *   renderer.html?renderer=main            program output: OBS / vMix browser source at the renderer's size
 *   renderer.html?renderer=main&preview=1  editor preview: executes and answers the backend's method
 *                                          requests like the program page (every page runs each method;
 *                                          the first reply wins), so panels and previews work with or
 *                                          without the OBS source connected
 *   renderer.html?thumb=<id>&main=<url>&data=<json>  one graphic for browser thumbnails (default data,
 *                                          or the preset's data when the query carries it)
 *
 * The layer list comes from the renderer's KV keys (`channel/ograf/<id>` and `ograf/<id>/<source>/…`, assembled by
 * ./state.js; reconnects and late joiners rebuild from them, and a burst of writes is applied once). Graphic
 * methods arrive as requests on `ograf/renderer/<id>/@exec` and are run in order per GraphicInstance, after
 * load() has resolved, as the OGraf spec requires. Removing a source removes the element and calls dispose().
 */
import { BusClient } from '/bus-client.js';
import { mediaKindOfFile } from '@studio/media-channel';
import { MediaFollower } from '@studio/media-follower';
import { playMedia } from '@studio/media-play';
import { liveChannelOfLink, watchRendererState } from './state.js';
import { parseLink } from '@studio/link';

const q = new URLSearchParams(location.search);
const thumbId = q.get('thumb');
const preview = q.has('preview');
const rid = q.get('renderer') || 'main';
const stage = document.getElementById('stage');
document.documentElement.classList.toggle('preview', preview);
document.documentElement.classList.toggle('thumb', !!thumbId);

// ── preview sound ──
// The Preview panel opens this page muted (?mute=1) and toggles only this page by postMessage, so a
// control-room preview never doubles the program audio. Media elements live inside a graphic's
// shadow root, hence the walk; the play() patch keeps elements created after the toggle silent too.
let previewMuted = preview && q.get('mute') === '1';

function eachMedia(root, fn) {
  for (const el of root.querySelectorAll?.('audio,video') ?? []) fn(el);
  for (const host of root.querySelectorAll?.('*') ?? []) if (host.shadowRoot) eachMedia(host.shadowRoot, fn);
}

function setPreviewMuted(muted) {
  previewMuted = !!muted;
  eachMedia(document, (el) => {
    el.muted = previewMuted;
  });
}

if (preview) {
  const nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (previewMuted) this.muted = true;
    return nativePlay.apply(this, args);
  };
  addEventListener('message', (e) => {
    if (e.origin !== location.origin || e.data?.type !== 'ograf.preview.mute') return;
    setPreviewMuted(e.data.muted);
  });
}

let W = Number(q.get('w')) || 1920;
let H = Number(q.get('h')) || 1080;
let frameRate = 60;
// The channel's rendering mode: realtime plays live; non-realtime graphics are loaded once and
// driven by goToTime()/setActionsSchedule() from the Inspector or a controller.
let renderType = 'realtime';
// The hub clock (bus.now) once the page is connected; a thumbnail render has none and keeps the graphic's own.
let hubClock = null;
let mediaFollows = null; // (inst, el) → whether this page starts that clip, in step with its media channel

/** Fit the stage into the window (1:1 when the browser source has the renderer's size). */
function fit() {
  stage.style.width = `${W}px`;
  stage.style.height = `${H}px`;
  const s = Math.min(innerWidth / W, innerHeight / H) || 1;
  stage.style.transform = `translate(${(innerWidth - W * s) / 2}px, ${(innerHeight - H * s) / 2}px) scale(${s})`;
}
addEventListener('resize', fit);
fit();

// ── Web Component classes: one custom element name per module URL ──
const tags = new Map(); // mainUrl → Promise<tag name>
let tagSeq = 0;
function tagFor(mainUrl) {
  if (!tags.has(mainUrl))
    tags.set(
      mainUrl,
      import(mainUrl).then((mod) => {
        const Base = typeof mod.default === 'function' ? mod.default : Object.values(mod).find((v) => typeof v === 'function' && v.prototype instanceof HTMLElement);
        if (!Base || !(Base.prototype instanceof HTMLElement)) throw new Error(`${mainUrl} does not export a Web Component class`);
        const tag = `ograf-graphic-${++tagSeq}`;
        customElements.define(tag, class extends Base {}); // a subclass, so a class can be registered more than once
        return tag;
      }),
    );
  return tags.get(mainUrl);
}

const asResult = (res) => (res && typeof res === 'object' ? res : { statusCode: 200 });
const thrown = (err) => ({ thrown: true, statusCode: 500, error: err?.message ?? String(err) });
const characteristics = () => ({ resolution: { width: W, height: H }, frameRate, accessToPublicInternet: true });
/** The sources of a renderer state, bottom → top (state.js assembleRenderer). */
const layerList = (state) => state?.layers ?? [];

/** id → { layer, wrap, inner, el, ready: Promise<load result>, chain: Promise } */
const instances = new Map();

function createInstance(l, info, { autoplay }) {
  const wrap = document.createElement('div');
  wrap.className = 'layer';
  wrap.dataset.instance = l.instanceId;
  wrap.dataset.graphic = l.graphicId;
  wrap.dataset.source = l.key ?? '';
  const inner = document.createElement('div');
  inner.className = 'inner';
  wrap.append(inner);
  stage.append(wrap);
  const inst = { id: l.instanceId, key: l.key, graphicId: l.graphicId, wrap, inner, el: null, chain: null, dataRef: l.data ?? {} };
  inst.ready = (async () => {
    try {
      const supported = renderType === 'non-realtime' ? info.supportsNonRealTime === true : info.supportsRealTime !== false;
      if (!supported) return { statusCode: 400, statusMessage: `Graphic "${l.graphicId}" does not support ${renderType} rendering` };
      const tag = await tagFor(info.mainUrl);
      if (!instances.has(inst.id) && !thumbId) return { statusCode: 410, statusMessage: 'removed while loading' };
      inst.el = document.createElement(tag);
      inst.el.style.cssText = 'position:absolute;inset:0;display:block;width:100%;height:100%';
      inner.append(inst.el);
      const res = asResult(await inst.el.load({ data: structuredClone(l.data ?? {}), renderType, renderCharacteristics: characteristics() }));
      // Graphics of this runtime read the hub clock, so a timed graphic counts from the same moment in every window.
      if (hubClock && typeof inst.el.clock === 'function') inst.el.clock = hubClock;
      if (mediaFollows && typeof inst.el.follows === 'function') inst.el.follows = (el) => mediaFollows(inst, el);
      // A page that opens late lands on the step and its origin (a timed graphic computes where it has got to since).
      const timing = l.stepAt ? { v_timing: { atEpoch: l.stepAt } } : {};
      if (autoplay && renderType === 'realtime' && l.playing) await inst.el.playAction(l.step == null ? { goto: 0, skipAnimation: true } : { goto: l.step, skipAnimation: true, ...timing });
      return res;
    } catch (err) {
      console.error(`[ograf] ${l.graphicId} load failed`, err);
      return thrown(err);
    }
  })();
  inst.chain = inst.ready.catch(() => {});
  instances.set(inst.id, inst);
  return inst;
}

async function removeInstance(inst) {
  instances.delete(inst.id);
  inst.wrap.remove();
  await inst.ready.catch(() => {});
  try {
    await inst.el?.dispose?.({});
  } catch (err) {
    console.warn('[ograf] dispose failed', err);
  }
}

function applyLayout(inst, l) {
  const t = l.transform ?? null;
  const visible = l.visible !== false;
  // Reconcile runs on every coalesced state change (16 ms); most of them do not touch this layer's layout. Only
  // a changed layer number, visibility, key, transform (a new object when the key was written) or renderer size
  // writes inline styles, which would otherwise invalidate style/layout for every layer every frame.
  if (inst.layoutLayer === l.layer && inst.layoutVisible === visible && inst.layoutKey === l.key && inst.layoutTransform === t && inst.layoutW === W && inst.layoutH === H) return;
  inst.layoutLayer = l.layer;
  inst.layoutVisible = visible;
  inst.layoutKey = l.key;
  inst.layoutTransform = t;
  inst.layoutW = W;
  inst.layoutH = H;
  const frame = t ?? { x: 0, y: 0, w: W, h: H, rotation: 0, opacity: 1, crop: {} };
  const c = { l: 0, t: 0, r: 0, b: 0, ...(frame.crop ?? {}) };
  const s = inst.wrap.style;
  s.left = `${frame.x}px`;
  s.top = `${frame.y}px`;
  s.width = `${frame.w}px`;
  s.height = `${frame.h}px`;
  s.transform = frame.rotation ? `rotate(${frame.rotation}deg)` : '';
  s.opacity = String(frame.opacity ?? 1);
  const layer = String(l.layer);
  s.zIndex = layer;
  inst.wrap.dataset.layer = layer;
  if (l.key) inst.wrap.dataset.source = l.key;
  s.display = visible ? '' : 'none';
  const srcW = Math.max(1, W - c.l - c.r);
  const srcH = Math.max(1, H - c.t - c.b);
  inst.inner.style.width = `${W}px`;
  inst.inner.style.height = `${H}px`;
  inst.inner.style.transform = `scale(${frame.w / srcW}, ${frame.h / srcH}) translate(${-c.l}px, ${-c.t}px)`;
}

// ── thumbnail mode: one graphic, default data, no bus ──
if (thumbId) {
  const mainUrl = q.get('main');
  fetch(`/ograf/v1/graphics/${encodeURIComponent(thumbId)}`)
    .then((r) => r.json())
    .then(({ graphic }) => {
      const data = {};
      for (const [k, p] of Object.entries(graphic?.schema?.properties ?? {})) if (p && 'default' in p) data[k] = p.default;
      try {
        const patch = JSON.parse(q.get('data') ?? '{}');
        if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
          for (const k of Object.keys(graphic?.schema?.properties ?? {})) if (Object.hasOwn(patch, k)) data[k] = patch[k];
        }
      } catch {
        /* an invalid preset payload leaves the defaults */
      }
      const inst = createInstance({ instanceId: 'thumb', graphicId: thumbId, data, playing: true, step: 0, layer: 0 }, { mainUrl, stepCount: graphic?.stepCount ?? 1 }, { autoplay: true });
      applyLayout(inst, { layer: 0 });
    })
    .catch((err) => console.warn('[ograf] thumbnail failed', err));
} else {
  const bus = new BusClient(null, { service: { name: 'ograf-renderer' } });
  hubClock = () => bus.now();
  const infos = new Map(); // graphicId → Promise<{ mainUrl, stepCount }>
  const info = (graphicId) => {
    if (!infos.has(graphicId)) infos.set(graphicId, bus.request('ograf/@graphic', { graphicId }, { timeout: 8000 }).catch((err) => (infos.delete(graphicId), Promise.reject(err))));
    return infos.get(graphicId);
  };
  let state = null;
  let stateWaiters = [];

  async function reconcile(next) {
    state = next;
    if (next) {
      const type = next.renderType === 'non-realtime' ? 'non-realtime' : 'realtime';
      if (type !== renderType) {
        // A mode switch changes load()'s contract, so rebuild every GraphicInstance.
        renderType = type;
        for (const inst of [...instances.values()]) await removeInstance(inst);
      }
      if (next.width && next.height && (next.width !== W || next.height !== H)) ((W = next.width), (H = next.height), fit());
      frameRate = next.frameRate ?? frameRate;
    }
    const layers = layerList(next); // the assembler's order (state.js: sorted by layer)
    const wanted = new Set(layers.map((l) => l.instanceId));
    for (const inst of [...instances.values()]) if (!wanted.has(inst.id)) removeInstance(inst);
    for (const l of layers) {
      let inst = instances.get(l.instanceId);
      if (!inst) {
        try {
          inst = createInstance(l, await info(l.graphicId), { autoplay: true });
        } catch (err) {
          console.error(`[ograf] graphic "${l.graphicId}" unavailable`, err);
          continue;
        }
      } else if (inst.dataRef !== l.data) {
        // The exec request (updateAction) may have been missed — a reconnect window, a backend restart.
        // KV is the truth: re-apply data on reconcile so the page converges by itself. The assembler keeps the
        // data object's identity while the source's fields are unchanged, so this is a reference compare.
        inst.dataRef = l.data ?? {};
        inst.chain = inst.chain
          .then(() => inst.el?.updateAction?.({ data: structuredClone(l.data ?? {}) }))
          .catch((err) => console.error(`[ograf] data reconcile failed`, err))
          .finally(() => requestSync());
      }
      // A source rename changes the key but keeps the instance; re-read the linked channel from the
      // current key so transport sync follows renames too.
      inst.key = l.key;
      const wasPlaying = inst.playing === true;
      inst.playing = !!l.playing;
      // Shown again after a stop/hide: its element is stale, so treat the next frame like a
      // freshly joined window, which seeks once.
      if (!wasPlaying && inst.playing) inst.follower?.reset();
      // The link row keeps its identity while the source's links are unchanged (state.js assembler).
      const linkRow = next?.links?.[l.key] ?? null;
      if (linkRow !== inst.linkRow) {
        inst.linkRow = linkRow;
        inst.liveKey = mediaLiveOf(linkRow);
        watchChannel(inst.liveKey);
      }
      applyLayout(inst, l);
    }
    const used = new Set([...instances.values()].map((i) => i.liveKey).filter(Boolean));
    for (const [liveKey, off] of liveOffs) {
      if (used.has(liveKey)) continue;
      off();
      liveOffs.delete(liveKey);
      mediaLive.delete(liveKey);
    }
    stateWaiters.splice(0).forEach((fn) => fn());
    requestSync();
  }

  /** The instance for an exec, waiting briefly for the state that introduces it. */
  async function instanceFor(id) {
    for (let tries = 0; tries < 20 && !instances.has(id); tries++) await new Promise((r) => (stateWaiters.push(r), setTimeout(r, 100)));
    return instances.get(id);
  }

  async function exec({ instanceId, method, params } = {}) {
    if (method === 'ping') return { pages: 1 };
    const inst = await instanceFor(instanceId);
    if (!inst) return { statusCode: 404, statusMessage: `GraphicInstance ${instanceId} is not on this renderer` };
    if (method === 'load') return inst.ready;
    if (!['updateAction', 'playAction', 'stopAction', 'customAction', 'goToTime', 'setActionsSchedule'].includes(method)) return { statusCode: 400, statusMessage: `unknown method ${method}` };
    const run = inst.chain.then(async () => {
      if (!inst.el) return { statusCode: 500, statusMessage: 'graphic failed to load' };
      try {
        return asResult(await inst.el[method](params ?? {}));
      } catch (err) {
        console.error(`[ograf] ${method} failed`, err);
        return thrown(err);
      } finally {
        requestSync(); // a file may have come or gone
      }
    });
    inst.chain = run.catch(() => {});
    return run;
  }

  // ── media transport sync ────────────────────────────────────────────
  // A timed transport stores the moment playback began, not a stream of elapsed reports. Every page
  // derives the same position from that origin and the hub clock, so two windows and a fresh page
  // converge without feedback. The per-element state machine lives in public/media-follower.js:
  // this loop only snapshots the element, steps its follower and applies the actions. It starts the
  // clips too, each cued on its frame and played ahead by what this browser needs to start one; a clip
  // that plays is left alone, never sped up or slowed down; a held item is frozen on its frame.
  const mediaLive = new Map(); // live record key → record
  const liveOffs = new Map(); // live record key → kv.watch unsubscribe
  let syncRaf = 0;
  let syncRetry = 0;
  // How long this browser takes from play() to a moving clip (ms): the middle one of its last starts, so that one slow
  // start does not spoil the next. Kept for the pages after this one.
  const LATENCY_KEY = 'ograf.mediaStartLatency';
  const STARTS_KEPT = 7;
  let starts = [];
  try {
    starts = (JSON.parse(localStorage.getItem(LATENCY_KEY)) ?? []).filter(Number.isFinite).slice(-STARTS_KEPT);
  } catch {
    /* no storage: learned again */
  }
  const startLatency = () => {
    const of = starts.length < 3 ? [...starts, 20] : [...starts]; // the first start of a page is often a slow one
    return of.sort((a, b) => a - b)[(of.length - 1) >> 1];
  };
  function learned(ms) {
    starts = [...starts, Math.round(ms * 10) / 10].slice(-STARTS_KEPT);
    try {
      localStorage.setItem(LATENCY_KEY, JSON.stringify(starts));
    } catch {
      /* no storage */
    }
  }
  const FOLLOW_WAIT = 1500; // ms a clip waits for its channel's record before it starts without it

  /** The live record whose file feeds a source (a `<ext>/<ch>/live#file` link), or null. */
  function mediaLiveOf(links) {
    for (const link of Object.values(links ?? {})) {
      const p = parseLink(link);
      if (p?.path === 'file' && liveChannelOfLink(p)) return p.key;
    }
    return null;
  }
  function watchChannel(liveKey) {
    if (!liveKey || liveOffs.has(liveKey)) return;
    liveOffs.set(liveKey, bus.kv.watch(liveKey, (_k, v) => {
      if (v === undefined) mediaLive.delete(liveKey);
      else mediaLive.set(liveKey, v);
      requestSync();
    }));
  }
  function mediaElement(inst) {
    // A graphic that says which element plays is asked every time: during a crossfade it has two.
    const own = inst.el?.mediaEl?.();
    if (own && typeof own.currentTime === 'number') return (inst.mediaEl = own);
    const cached = inst.mediaEl;
    if (cached?.isConnected) return cached;
    // A graphic without a media element (an image cue, a source that is still loading) must not be
    // walked every frame; recheck twice a second.
    const now = performance.now();
    if (!cached && inst.mediaChecked && now - inst.mediaChecked < 500) return null;
    inst.mediaChecked = now;
    let found = null; // graphics without mediaEl() still expose an element in a shadow root
    const walk = (root) => {
      if (found) return;
      found = root.querySelector?.('audio,video') ?? null;
      for (const host of root.querySelectorAll?.('*') ?? []) if (!found && host.shadowRoot) walk(host.shadowRoot);
    };
    if (inst.el) walk(inst.el);
    inst.mediaEl = found;
    return found;
  }
  function followerFor(inst, el) {
    if (inst.followerEl !== el) {
      inst.followerEl = el;
      inst.follower = new MediaFollower();
    }
    return inst.follower;
  }

  /** Whether an element plays the file of the channel's record: the two arrive one after the other. */
  function playsFile(inst, el, live) {
    const src = el.getAttribute('src') || el.src || '';
    const file = inst.el?.url?.(live.file) ?? live.file;
    return src === file || new URL(src, location.href).href === new URL(file, location.href).href;
  }
  const isImage = (live) => (live.itemKind ?? mediaKindOfFile(live.file)) === 'image';
  /** What a graphic asks before it starts a clip (`el`, or null: the one that comes): true, this page starts it. */
  mediaFollows = (inst, el) => {
    if (!inst.liveKey || document.hidden || renderType === 'non-realtime') return false; // a hidden page has no frames to follow with
    const live = mediaLive.get(inst.liveKey);
    if (live?.file && isImage(live) && (!el || playsFile(inst, el, live))) return false;
    if (!el) return !!live?.file;
    setTimeout(() => {
      const now = mediaLive.get(inst.liveKey);
      if (instances.get(inst.id) === inst && inst.playing && inst.el?.mediaEl?.() === el && el.paused && !(now?.file && playsFile(inst, el, now))) playMedia(el);
    }, FOLLOW_WAIT);
    requestSync();
    return true;
  };

  /** Snapshot the element, step its follower, apply the actions. */
  function syncFrame(inst, el, live, now) {
    const at = performance.now();
    const actions = followerFor(inst, el).step({
      live,
      now,
      at,
      frameRate,
      latency: startLatency(),
      media: {
        src: el.getAttribute('src') || el.src || '',
        currentTime: el.currentTime,
        duration: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0,
        paused: el.paused,
        seeking: el.seeking,
        readyState: el.readyState,
        playbackRate: el.playbackRate,
      },
    });
    if (actions.pause && !el.paused) {
      try { el.pause(); } catch { /* ignore */ }
    }
    if (actions.seek != null) {
      try { el.currentTime = actions.seek; } catch { /* not seekable yet */ }
    }
    if (actions.rate != null && Math.abs(el.playbackRate - actions.rate) >= 0.0005) {
      try { el.playbackRate = actions.rate; } catch { /* ignore */ }
    }
    if (actions.learned != null) learned(actions.learned);
    if (actions.play) {
      const { follower } = inst;
      const go = () => {
        if (inst.playing && inst.follower === follower && inst.followerEl === el && !follower.held && !follower.cue && el.paused) playMedia(el);
      };
      if (actions.playIn > 1) setTimeout(go, actions.playIn);
      else go();
    }
    if (actions.retry) requestSync(300);
    return actions.active;
  }

  /** One pass over every media-linked source; reports whether the rAF loop should continue. */
  function syncMedia() {
    const now = bus.now();
    let playing = false;
    let waiting = false;
    for (const inst of instances.values()) {
      if (!inst.liveKey || inst.playing !== true) continue;
      const live = mediaLive.get(inst.liveKey);
      if (!live?.file) continue;
      if (isImage(live)) continue;
      const el = mediaElement(inst);
      if (!el || el.readyState < 1) {
        // Metadata not in yet: soon, for a clip that is due.
        if (el && now - live.startedAt < 5000) playing = true;
        else waiting = true;
        continue;
      }
      if (!playsFile(inst, el, live)) {
        waiting = true;
        continue;
      }
      if (syncFrame(inst, el, live, now)) playing = true;
    }
    return { playing, waiting };
  }
  function requestSync(delay = 0) {
    if (delay) {
      if (syncRetry) return;
      syncRetry = setTimeout(() => {
        syncRetry = 0;
        requestSync();
      }, delay);
      return;
    }
    if (syncRaf || document.hidden) return;
    syncRaf = requestAnimationFrame(() => {
      syncRaf = 0;
      const { playing, waiting } = syncMedia();
      if (playing) requestSync();
      else if (waiting) requestSync(250);
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return requestSync();
    // No frames any more: a clip that waits for its start gets it now.
    for (const inst of instances.values()) {
      if (!inst.follower?.cue || !inst.playing) continue;
      inst.follower.cue = null;
      playMedia(inst.followerEl);
    }
  });

  let chain = Promise.resolve();
  watchRendererState(bus.kv, rid, (st) => (chain = chain.then(() => reconcile(st)).catch((err) => console.error(err))));
  // Every renderer page — the OBS output and the Preview/Compositor panels — executes and answers the
  // backend's method requests: the first reply wins, every page runs the method (each page is its own queryable),
  // and previews keep working when no output page is connected at all. Presence likewise: any page counts.
  bus.serve(`ograf/renderer/${rid}/@exec`, exec);
  bus.subscribe('event/ograf/graphics', () => infos.clear());
  bus.on('status', (st) => st === 'online' && bus.publish(`ograf/renderer/${rid}/@hello`)); // presence for the backend
  requestSync();
  bus.connect();
}
