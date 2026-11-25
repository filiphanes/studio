/**
 * Renderers and their sources: the in-memory composition, its KV keys (one per parameter, ./state.js), the
 * exclusive layer slots, the renderer pages (exec over the bus) and the operations every interface shares
 * (load, update, play, stop, custom, clear, transform, move, rename, visibility, links).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ApiError, notFound, badRequest } from '../../../public/ext-http.js';
import { slugify, uniqueKey } from '../keys.js';
import { isStateKey, linkEntries, parseLink, RESERVED_RENDERERS, sourceEntries } from '../state.js';
import { sameValue } from './library.js';

export function createComposition(ctx, og) {
  const { bus, kv, log, warn } = ctx;
  const { actionDuration, adoptResult, defaults, getGraphic, graphics } = og;
  // links.js is created after this module (the two call each other), so its functions are bound late.
  const applyAllLinks = (...args) => og.applyAllLinks(...args);
  const applySourceLinks = (...args) => og.applySourceLinks(...args);
  const syncLinkWatches = (...args) => og.syncLinkWatches(...args);

  // ───────────────────────── renderers and sources ─────────────────────────

  // Renderers are instances (KV channel.ograf.<id>, persisted; managed live from the panels' Channels menu).
  // normalizeDefs checks one or several definitions ({ id, …config }).
  const normalizeDefs = (list) => {
    const seen = new Set();
    const out = [];
    const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
    for (const r of Array.isArray(list) ? list : []) {
      const id = String(r?.id ?? '').trim();
      const name = String(r?.name ?? id).trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id) || RESERVED_RENDERERS.has(id) || !name || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name,
        description: String(r?.description ?? ''),
        width: clamp(r?.width, 16, 7680, 1920),
        height: clamp(r?.height, 16, 7680, 1080),
        frameRate: clamp(r?.frameRate, 1, 120, 50),
        renderType: r?.renderType === 'non-realtime' ? 'non-realtime' : 'realtime',
      });
    }
    return out;
  };
  /** rid → { …def, layers: [...], links: { sourceKey: { field: "<kv key>#<path>" } } } */
  const renderers = new Map();

  // Renderers are channels created and removed at runtime, so the backend registers each one as an
  // output record (`output.ograf.<id>`) the Displays panel and the Web ★ menu can pick. Unlike the
  // static manifest outputs, these follow `channel.ograf.*` live; titles are user-defined, so
  // they travel in the record instead of a locale key.
  const outputRecords = new Map(); // rid → record we wrote (so we never delete someone else's)
  const outputKey = (rid) => `output.ograf.${rid}`;
  async function syncRendererOutput(r) {
    const record = { url: `renderer.html?renderer=${r.id}`, title: r.name };
    if (sameValue(outputRecords.get(r.id), record)) return;
    await kv.put(outputKey(r.id), record);
    outputRecords.set(r.id, record);
  }
  async function dropRendererOutput(rid) {
    if (!outputRecords.has(rid)) return;
    await kv.delete(outputKey(rid));
    outputRecords.delete(rid);
  }

  /** Keep the well-formed link strings of a { sourceKey: { field: link } } map. */
  const validLinks = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [key, fields] of Object.entries(value)) {
      if (!key || !fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
      const row = {};
      for (const [field, link] of Object.entries(fields)) if (field && parseLink(link)) row[field] = link;
      if (Object.keys(row).length) out[key] = row;
    }
    return out;
  };

  const fullTransform = (r) => ({ x: 0, y: 0, w: r.width, h: r.height, rotation: 0, opacity: 1, crop: { l: 0, t: 0, r: 0, b: 0 } });
  const getRenderer = (rid) => {
    const r = renderers.get(String(rid));
    if (!r) throw notFound(`Renderer "${rid}"`);
    return r;
  };
  const layerNo = (renderTarget) => {
    let t = renderTarget;
    if (typeof t === 'string') {
      try {
        t = JSON.parse(t);
      } catch {
        throw badRequest('renderTarget must be a JSON object like {"layer":1}');
      }
    }
    const n = Number(t?.layer);
    if (!Number.isInteger(n) || n < 0 || n > 999) throw badRequest('renderTarget.layer must be an integer 0…999');
    return n;
  };
  const selectorKey = (sel = {}) => {
    const raw = typeof sel.key === 'string' && sel.key ? sel.key : sel.renderTarget && typeof sel.renderTarget === 'object' && typeof sel.renderTarget.key === 'string' ? sel.renderTarget.key : null;
    return raw ? slugify(raw) : null;
  };
  const sourcesAt = (r, n) => r.layers.filter((l) => l.layer === n);
  /** The active source in a layer slot: visible, playing before idle, newest activation first. */
  const activeSourceAt = (r, n) => {
    const group = sourcesAt(r, n);
    const ranked = (list) => [...list].sort((a, b) => Number(!!b.playing) - Number(!!a.playing) || (Number(b.activeAt) || 0) - (Number(a.activeAt) || 0) || (Number(b.loadedAt) || 0) - (Number(a.loadedAt) || 0));
    const visible = group.filter((l) => l.visible !== false);
    if (visible.length) return ranked(visible)[0];
    const playing = group.filter((l) => l.playing);
    if (playing.length) return ranked(playing)[0];
    return ranked(group)[0] ?? null;
  };
  const findSource = (r, { renderTarget, graphicInstanceId, layer, key } = {}) => {
    if (graphicInstanceId) {
      const l = r.layers.find((x) => x.instanceId === graphicInstanceId);
      if (!l) throw notFound(`GraphicInstance "${graphicInstanceId}"`);
      return l;
    }
    const k = key ?? (renderTarget && typeof renderTarget === 'object' ? renderTarget.key : null);
    if (k) {
      const l = r.layers.find((x) => x.key === k) ?? r.layers.find((x) => x.key === slugify(k));
      if (!l) throw notFound(`Source "${k}"`);
      return l;
    }
    const n = renderTarget != null ? layerNo(renderTarget) : layer != null ? Number(layer) : null;
    const l = activeSourceAt(r, n);
    if (!l || (n != null && l.layer !== n)) throw notFound(`Layer ${n}`);
    return l;
  };
  const nextLayerNo = (r) => (r.layers.length ? Math.max(...r.layers.map((l) => l.layer)) + 1 : 1);

  /** Whether the source's graphic actually has that data field (unknown graphics are left alone). */
  const sourceHasField = (l, field) => {
    const props = graphics.get(l.graphicId)?.manifest?.schema?.properties;
    return !props || Object.prototype.hasOwnProperty.call(props, field);
  };
  // ── the composition in KV: one key per parameter (./state.js) ──
  // `written` mirrors what KV holds under ograf.<r>.<s>.…: the startup replay fills it, and every write (ours
  // and the clients') updates it, so publish() writes only what changed. Parameters go through ctx.params.set
  // (the echo is recognized as our own and not applied again); the read-only state goes through kv.put.
  const written = new Map();
  const jsonOf = (v) => JSON.stringify(v ?? null);
  // Our parameter writes not yet seen back. A client write that arrives while one of ours is in flight is
  // older in KV order, so ours lands after it: `written` keeps our value, and the publish that follows the
  // client's write writes only what really differs (no redundant same-value writes to confuse echoes).
  const inflight = new Map(); // key → count
  const bump = (key, d) => {
    const n = (inflight.get(key) ?? 0) + d;
    if (n > 0) inflight.set(key, n);
    else inflight.delete(key);
  };
  function writeKey(key, value) {
    const output = isStateKey(key);
    if (value === undefined) {
      if (!written.has(key)) return;
      written.delete(key);
      if (!output) bump(key, 1);
      Promise.resolve(output ? kv.delete(key) : ctx.params.delete(key)).catch((err) => {
        if (!output) bump(key, -1);
        warn(`${key}: ${err.message}`);
      });
      return;
    }
    const json = jsonOf(value);
    if (written.get(key) === json) return;
    written.set(key, json);
    if (!output) bump(key, 1);
    Promise.resolve(output ? kv.put(key, value) : ctx.params.set(key, value)).catch((err) => {
      if (!output) bump(key, -1);
      warn(`${key}: ${err.message}`);
    });
  }
  /** Bring the renderer's keys in line with its in-memory composition. */
  const publish = (r) => {
    const prefix = `ograf.${r.id}.`;
    const want = new Map();
    for (const l of [...r.layers].sort((x, y) => x.layer - y.layer)) for (const [k, v] of sourceEntries(r.id, l, r.links?.[l.key])) want.set(k, v);
    for (const [k, v] of linkEntries(r.id, r.links)) if (!want.has(k)) want.set(k, v); // links of a cleared key stay
    for (const k of [...written.keys()]) if (k.startsWith(prefix) && !want.has(k)) writeKey(k, undefined);
    for (const [k, v] of want) writeKey(k, v);
    syncLinkWatches();
  };
  /** Normalize restored sources: valid layer numbers, unique keys, the instance id in `v_epochID`. */
  const validSources = (rows) => {
    const used = new Set();
    return rows
      .filter((l) => Number.isInteger(l?.layer) && l.layer >= 0 && l.layer <= 999 && l.instanceId && l.graphicId)
      .sort((a, b) => a.layer - b.layer)
      .map((l) => {
        const graphicId = l.graphicId;
        const key = uniqueKey(l.key || l.label || l.name || graphicId, used);
        used.add(key);
        // The media graphics report playback facts with this id; it must survive a restart.
        const next = { ...l, graphicId, key, data: { ...(l.data ?? {}), v_epochID: l.instanceId } };
        delete next.action; // a progress animation does not survive a restart
        return next;
      });
  };

  /** Leave one visible source per layer number; returns the sources it hid (state only). */
  const settleSlots = (r) => {
    const losers = [];
    const groups = new Map();
    for (const l of r.layers) {
      if (!groups.has(l.layer)) groups.set(l.layer, []);
      groups.get(l.layer).push(l);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const visible = group.filter((l) => l.visible !== false);
      if (!visible.length) continue;
      visible.sort((a, b) => Number(!!b.playing) - Number(!!a.playing) || (Number(b.activeAt) || 0) - (Number(a.activeAt) || 0) || (Number(b.loadedAt) || 0) - (Number(a.loadedAt) || 0));
      const owner = visible[0];
      for (const l of group) {
        if (l === owner || (l.visible === false && !l.playing && l.step == null)) continue;
        l.visible = false;
        l.playing = false;
        l.step = null;
        l.activeAt = 0;
        losers.push(l);
      }
    }
    return losers;
  };

  /** Normalize a restored composition: at most one visible/playing source per layer number. */
  const settleExclusive = (r) => {
    let changed = settleSlots(r).length > 0;
    const groups = new Map();
    for (const l of r.layers) {
      if (!groups.has(l.layer)) groups.set(l.layer, []);
      groups.get(l.layer).push(l);
    }
    for (const group of groups.values()) {
      if (group.length < 2 || group.some((l) => l.visible !== false)) continue;
      for (const l of group) {
        if (l.playing || l.step != null) {
          l.playing = false;
          l.step = null;
          l.activeAt = 0;
          changed = true;
        }
      }
    }
    return changed;
  };

  /** The instance record of a renderer (what channel.ograf.<id> holds). */
  const instanceConfig = (d, order) => ({
    name: d.name,
    ...(d.description ? { description: d.description } : {}),
    width: d.width,
    height: d.height,
    frameRate: d.frameRate,
    renderType: d.renderType,
    ...(Number.isFinite(order) ? { order } : {}),
  });
  const rendererDef = (id, cfg) => normalizeDefs([{ ...(cfg && typeof cfg === 'object' ? cfg : {}), id }])[0] ?? null;

  async function addRenderer(def, cfg, { layers = [], links = {} } = {}) {
    const r = { ...def, instance: cfg ?? null, layers, links };
    settleExclusive(r);
    renderers.set(def.id, r);
    publish(r);
    await syncRendererOutput(r);
    return r;
  }

  /** Apply one channel.ograf.<id> change live: a new channel appears, an edit applies, an empty one goes.
   *  A channel still holding sources is put back, so it never becomes unreachable. */
  async function applyInstance(id, cfg) {
    const r = renderers.get(id);
    if (cfg === undefined) {
      if (!r) return;
      if (r.layers.length) {
        ctx.events.warn('error', `renderer "${id}" still has ${r.layers.length} source(s); clear them before removing the channel`, { code: 'renderer-in-use', address: `channel.ograf.${id}` });
        await ctx.channels.put(id, r.instance ?? instanceConfig(r)).catch((err) => warn(`channel.ograf.${id}: ${err.message}`));
        return;
      }
      r.links = {};
      publish(r); // removes its remaining keys (links of cleared sources)
      renderers.delete(id);
      await dropRendererOutput(id);
      log(`renderer ${id} removed`);
      return;
    }
    const def = rendererDef(id, cfg);
    if (!def) {
      ctx.events.warn('error', `channel.ograf.${id} is not a valid renderer`, { code: 'invalid', address: `channel.ograf.${id}` });
      return;
    }
    if (!r) {
      await addRenderer(def, cfg);
      log(`renderer ${id} added (${def.width}×${def.height})`);
      // A channel added while sources may already link to it gets its links applied right away.
      await applyAllLinks().catch((err) => warn(`links: ${err.message}`));
      return;
    }
    Object.assign(r, def, { instance: cfg });
    await syncRendererOutput(r);
  }

  // Renderer presence: pages say hello when they connect and answer pings; without one, commands only
  // update the state (pages catch up from it) instead of waiting for a timeout.
  const lastSeen = new Map(); // rid → ms
  async function present(r) {
    if (Date.now() - (lastSeen.get(r.id) ?? 0) < 15_000) return true;
    if ((await rendererPages(r)) > 0) return lastSeen.set(r.id, Date.now()), true;
    return false;
  }
  /** Run a Graphic method on the renderer pages; the first page to answer wins. null = no renderer page. */
  async function exec(r, l, method, params = {}) {
    if (!(await present(r))) return null;
    try {
      const res = await bus.request(`ograf.renderer.${r.id}.exec`, { instanceId: l.instanceId, method, params }, { timeout: method === 'load' ? 8000 : 4000 });
      lastSeen.set(r.id, Date.now());
      return res;
    } catch {
      lastSeen.delete(r.id);
      return null;
    }
  }
  const resultOf = (r, l, res, extra = {}) => {
    if (res?.thrown) throw new ApiError(550, res.error ?? 'the graphic threw an error', 'Graphic Error');
    return {
      graphicInstanceId: l.instanceId,
      statusCode: res?.statusCode ?? 200,
      ...(res?.statusMessage ? { statusMessage: res.statusMessage } : res ? {} : { statusMessage: `No renderer page connected for "${r.id}"; it will catch up when one opens` }),
      ...(res?.result !== undefined ? { result: res.result } : {}),
      ...extra,
    };
  };

  /** How many renderer pages answer for a renderer (they reply to a ping on the exec subject). */
  async function rendererPages(r) {
    try {
      const res = await bus.request(`ograf.renderer.${r.id}.exec`, { method: 'ping' }, { timeout: 600 });
      return res?.pages ?? 1;
    } catch {
      return 0;
    }
  }

  // ── operations (shared by the Server API, the bus API and the field subjects) ──

  /** Make `active` own its layer number: every other source in the slot is hidden and stopped. */
  const takeSlot = (r, active) => {
    if (!active || active.visible === false) return [];
    active.activeAt = Date.now();
    const losers = r.layers.filter((l) => l !== active && l.layer === active.layer && (l.visible !== false || l.playing || l.step != null));
    for (const l of losers) {
      l.visible = false;
      l.playing = false;
      l.step = null;
      l.activeAt = 0;
    }
    return losers;
  };
  /** Stop the graphics that just lost their slot; the state is already hidden, so never block the take. */
  function stopSources(r, list) {
    for (const l of list) exec(r, l, 'stopAction', { skipAnimation: true }).catch((err) => warn(`ograf.${r.id}.${l.key}: ${err.message}`));
  }

  async function load(rid, sel, graphicId, params = {}) {
    const r = getRenderer(rid);
    const g = getGraphic(graphicId);
    const explicitKey = selectorKey(sel);
    let prev = null;
    if (sel?.graphicInstanceId) prev = findSource(r, sel);
    else if (explicitKey) prev = r.layers.find((x) => x.key === explicitKey) ?? null;
    else if (sel?.renderTarget != null || sel?.layer != null) {
      const n = sel.renderTarget != null ? layerNo(sel.renderTarget) : Number(sel.layer);
      prev = activeSourceAt(r, n);
    }
    if (explicitKey) {
      const other = r.layers.find((x) => x.key === explicitKey && x !== prev);
      if (other) throw badRequest(`source key "${explicitKey}" is already used by another source`);
    }
    const n =
      sel?.renderTarget?.layer != null || sel?.layer != null
        ? layerNo(sel.renderTarget?.layer != null ? sel.renderTarget : { layer: sel.layer })
        : prev?.layer ?? nextLayerNo(r);
    if (!Number.isInteger(n) || n < 0 || n > 999) throw badRequest('renderer is full (layer numbers 0…999)');
    const key = explicitKey ?? prev?.key ?? uniqueKey(params.label ?? g.manifest.name ?? g.manifest.id, r.layers.map((x) => x.key));
    const l = {
      key,
      layer: n,
      instanceId: `gi-${randomUUID().slice(0, 8)}`,
      graphicId: g.manifest.id,
      name: g.manifest.name ?? g.manifest.id,
      data: { ...defaults(g.manifest.schema), ...(params.data && typeof params.data === 'object' ? params.data : {}) },
      playing: false,
      step: null,
      action: null,
      label: params.label != null ? String(params.label).trim().slice(0, 80) || undefined : prev?.label,
      visible: prev?.visible ?? true,
      activeAt: (prev?.visible ?? true) ? Date.now() : 0,
      transform: prev?.transform ?? fullTransform(r),
      loadedAt: Date.now(),
    };
    l.data.v_epochID = l.instanceId;
    r.links ??= {};
    r.layers = [...r.layers.filter((x) => x !== prev && x.key !== key), l].sort((a, b) => a.layer - b.layer);
    const losers = l.visible !== false ? takeSlot(r, l) : [];
    publish(r);
    stopSources(r, losers);
    const result = resultOf(r, l, await exec(r, l, 'load', { data: l.data }));
    applySourceLinks(r, l).catch((err) => warn(`links ${l.key}: ${err.message}`));
    return result;
  }

  async function update(rid, sel, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (params.data == null || typeof params.data !== 'object') throw badRequest('params.data must be an object');
    l.data = { ...l.data, ...params.data };
    const duration = params.skipAnimation ? 0 : actionDuration(graphics.get(l.graphicId)?.manifest, 'updateAction');
    l.action = duration > 0 ? { type: 'updateAction', at: Date.now(), duration } : null;
    publish(r);
    return resultOf(r, l, await exec(r, l, 'updateAction', { data: l.data, ...(params.skipAnimation ? { skipAnimation: true } : {}) }));
  }

  async function play(rid, sel, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const manifest = graphics.get(l.graphicId)?.manifest;
    const stepCount = manifest?.stepCount ?? 1;
    const hasGoto = Number.isInteger(params.goto) && params.goto >= 0;
    const delta = Number.isFinite(params.delta) ? params.delta : 1;
    // The specification's target-step rule: an explicit goto wins; otherwise the current step
    // (undefined/start = -1) plus delta. When stepCount is non-negative and target >= stepCount,
    // the graphic transitions to the end. `stepCount: 0` is a play-once graphic: it has no step,
    // but it is on air until stopped, and its currentStep is always undefined.
    const target = hasGoto ? params.goto : (l.step == null ? -1 : l.step) + delta;
    const zeroStep = stepCount === 0;
    const toEnd = stepCount > 0 && target >= stepCount;
    l.playing = !toEnd;
    l.step = toEnd || zeroStep ? null : Math.max(0, target);
    if (l.playing) l.visible = true;
    const duration = params.skipAnimation ? 0 : actionDuration(manifest, 'playAction', { step: target });
    l.action = duration > 0 ? { type: 'playAction', at: Date.now(), duration } : null;
    const losers = l.playing ? takeSlot(r, l) : [];
    publish(r);
    stopSources(r, losers);
    const res = await exec(r, l, 'playAction', { ...(hasGoto ? { goto: params.goto } : { delta }), ...(params.skipAnimation ? { skipAnimation: true } : {}) });
    // A dynamic stepCount (-1) can only be known from the graphic's own answer.
    const dataChanged = adoptResult(manifest, l, res);
    let stepChanged = false;
    // A stop (or another take) may have run while the renderer answered: only a still-playing source adopts it.
    if (!toEnd && !zeroStep && l.playing && r.layers.includes(l) && Number.isInteger(res?.currentStep) && res.currentStep !== l.step) {
      l.step = res.currentStep;
      stepChanged = true;
    }
    if (dataChanged || stepChanged) publish(r);
    return resultOf(r, l, res, !toEnd && !zeroStep && l.step != null ? { currentStep: l.step } : {});
  }

  async function stop(rid, sel, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    l.playing = false;
    l.step = null;
    l.activeAt = 0;
    const duration = params.skipAnimation ? 0 : actionDuration(graphics.get(l.graphicId)?.manifest, 'stopAction');
    l.action = duration > 0 ? { type: 'stopAction', at: Date.now(), duration } : null;
    publish(r);
    let res;
    try {
      res = await exec(r, l, 'stopAction', params.skipAnimation ? { skipAnimation: true } : {});
    } finally {
      // The exit animation has finished (or failed): the slot is empty until another source is shown.
      if (!l.playing) {
        l.visible = false;
        publish(r);
      }
    }
    return resultOf(r, l, res);
  }

  async function custom(rid, sel, actionId, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const manifest = graphics.get(l.graphicId)?.manifest;
    const actions = manifest?.customActions ?? [];
    if (!actions.some((a) => a.id === actionId)) throw notFound(`CustomAction "${actionId}" of "${l.graphicId}"`);
    const duration = params.skipAnimation ? 0 : actionDuration(manifest, 'customAction', { customActionId: actionId });
    l.action = duration > 0 ? { type: 'customAction', at: Date.now(), duration, id: actionId } : null;
    publish(r);
    const res = await exec(r, l, 'customAction', { id: actionId, payload: params.payload ?? {}, ...(params.skipAnimation ? { skipAnimation: true } : {}) });
    if (adoptResult(manifest, l, res)) publish(r);
    return resultOf(r, l, res);
  }

  async function goToTime(rid, sel, timestamp) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (!Number.isFinite(timestamp) || timestamp < 0) throw badRequest('"timestamp" must be a non-negative number of milliseconds');
    if (r.renderType !== 'non-realtime') throw badRequest(`Renderer "${rid}" is not in non-realtime mode`);
    const manifest = graphics.get(l.graphicId)?.manifest;
    if (manifest?.supportsNonRealTime !== true) throw badRequest(`Graphic "${l.graphicId}" does not support non-realtime rendering`);
    return resultOf(r, l, await exec(r, l, 'goToTime', { timestamp }));
  }

  async function schedule(rid, sel, list) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (!Array.isArray(list)) throw badRequest('"schedule" must be an array');
    if (r.renderType !== 'non-realtime') throw badRequest(`Renderer "${rid}" is not in non-realtime mode`);
    const manifest = graphics.get(l.graphicId)?.manifest;
    if (manifest?.supportsNonRealTime !== true) throw badRequest(`Graphic "${l.graphicId}" does not support non-realtime rendering`);
    return resultOf(r, l, await exec(r, l, 'setActionsSchedule', { schedule: list }));
  }

  async function clear(rid, filters = []) {
    const r = getRenderer(rid);
    // A filter matches only when every property it declares matches (OGraf Server API). An empty
    // filter object matches every instance; a filter list is an OR across its entries.
    const matches = (l, f) => {
      if (f == null) return false;
      if (f.graphicInstanceId != null && f.graphicInstanceId !== l.instanceId) return false;
      if (f.key != null && slugify(f.key) !== l.key) return false;
      if (f.renderTarget != null) {
        const rt = f.renderTarget;
        if (typeof rt === 'object' && rt.key != null && slugify(rt.key) !== l.key) return false;
        if (typeof rt === 'object' && rt.layer != null && activeSourceAt(r, layerNo(rt)) !== l) return false;
        if (typeof rt !== 'object' || (rt.key == null && rt.layer == null)) {
          if (activeSourceAt(r, layerNo(rt)) !== l) return false;
        }
      }
      if (f.layer != null && activeSourceAt(r, Number(f.layer)) !== l) return false;
      if (f.graphicId != null && f.graphicId !== l.graphicId) return false;
      return true; // an empty filter object matches every instance
    };
    const match = (l) => !filters.length || filters.some((f) => matches(l, f));
    const gone = r.layers.filter(match);
    r.layers = r.layers.filter((l) => !match(l));
    if (gone.length) publish(r);
    return {
      graphicInstances: gone.map((l) => ({ renderTarget: { layer: l.layer }, key: l.key, graphicInstanceId: l.instanceId })),
    };
  }

  function setTransform(rid, sel, patch = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const t = patch === null ? fullTransform(r) : { ...l.transform, ...patch, crop: { ...l.transform.crop, ...(patch.crop ?? {}) } };
    for (const k of ['x', 'y', 'w', 'h', 'rotation', 'opacity']) if (!Number.isFinite(t[k])) t[k] = fullTransform(r)[k];
    t.w = Math.max(1, t.w);
    t.h = Math.max(1, t.h);
    t.opacity = Math.min(1, Math.max(0, t.opacity));
    l.transform = t;
    publish(r);
    return { graphicInstanceId: l.instanceId, transform: t };
  }

  /** Put a source at a layer number. Reusing an existing number creates an exclusive slot; with `swap`,
   *  the whole slot exchanges numbers with the moved source, so a z-order change never merges two slots. */
  async function move(rid, sel, to, { swap = false } = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const n = layerNo({ layer: to });
    const from = l.layer;
    const target = swap && n !== from ? r.layers.filter((x) => x !== l && x.layer === n) : [];
    for (const x of target) x.layer = from;
    l.layer = n;
    r.layers.sort((a, b) => a.layer - b.layer);
    const losers = target.length ? settleSlots(r) : l.visible !== false ? takeSlot(r, l) : [];
    publish(r);
    stopSources(r, losers);
    return { graphicInstanceId: l.instanceId, key: l.key, layer: l.layer };
  }

  /** Rename a source: the display label and its slugified key. Links follow a changed key. */
  async function rename(rid, sel, label) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const clean = String(label ?? '').trim().slice(0, 80) || undefined;
    const oldKey = l.key;
    const key = uniqueKey(clean ?? l.name ?? l.graphicId, r.layers.filter((x) => x !== l).map((x) => x.key));
    l.label = clean;
    if (key !== oldKey) {
      l.key = key;
      if (r.links?.[oldKey]) {
        r.links[key] = r.links[oldKey];
        delete r.links[oldKey];
      }
    }
    publish(r);
    return { graphicInstanceId: l.instanceId, key };
  }

  /** Show/hide a source. Showing takes the slot and hides/stops its same-number siblings. */
  async function setVisible(rid, sel, visible) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    l.visible = !!visible;
    if (!l.visible) l.activeAt = 0;
    const losers = l.visible ? takeSlot(r, l) : [];
    publish(r);
    stopSources(r, losers);
    return { graphicInstanceId: l.instanceId, key: l.key, layer: l.layer, visible: l.visible };
  }

  /** Set or clear one source field's link: a KV key string ("lyrics.live#text"), or null to unlink. */
  async function setSourceLink(rid, sel, field, link) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (!field) throw badRequest('"field" is required');
    if (link == null || link === '') {
      if (r.links?.[l.key]?.[field]) {
        delete r.links[l.key][field];
        if (!Object.keys(r.links[l.key]).length) delete r.links[l.key];
        publish(r);
      }
      return { graphicInstanceId: l.instanceId, key: l.key, links: r.links?.[l.key] ?? {} };
    }
    if (!parseLink(link)) throw badRequest(`"${link}" is not a link: use "<kv key>" or "<kv key>#<path>"`);
    if (field !== '$visible' && !sourceHasField(l, field)) throw badRequest(`Source "${l.key}" has no field "${field}"`);
    ((r.links ??= {})[l.key] ??= {})[field] = link;
    publish(r);
    await applySourceLinks(r, l);
    return { graphicInstanceId: l.instanceId, key: l.key, links: r.links[l.key] };
  }


  return {
    renderers,
    normalizeDefs,
    instanceConfig,
    rendererDef,
    validLinks,
    validSources,
    addRenderer,
    applyInstance,
    dropRendererOutput,
    outputRecords,
    getRenderer,
    layerNo,
    activeSourceAt,
    findSource,
    sourceHasField,
    written,
    jsonOf,
    inflight,
    bump,
    publish,
    lastSeen,
    exec,
    resultOf,
    rendererPages,
    load,
    update,
    play,
    stop,
    custom,
    goToTime,
    schedule,
    clear,
    setTransform,
    move,
    rename,
    setVisible,
    setSourceLink,
  };
}
