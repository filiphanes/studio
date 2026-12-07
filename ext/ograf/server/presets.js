/**
 * Graphic presets: factory presets from a graphic's manifest (`v_presets`, read-only) and user presets in KV
 * `ograf/presets/<key>`, shared by every station.
 */
import { ApiError, notFound, badRequest } from '../../../sdk/node/ext-http.js';
import { uniqueKey } from '../keys.js';
import { decodeToken } from '../state.js';

export function createPresets(ctx, og) {
  const { kv, warn } = ctx;
  const { absUrl, actionDuration, applySourceLinks, exec, findSource, getRenderer, graphics, hidden, presetData, publish, resultOf, visibleGraphics } = og;

  const PRESET_PREFIX = 'ograf/presets/';
  /** user preset key → { key, name, graphic, data, thumbnail, updated, revision } */
  let userPresets = new Map();
  /** Normalize a KV preset into the in-memory form; ignore malformed records. */
  function userPreset(key, value, meta) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const name = typeof value.name === 'string' ? value.name.trim().slice(0, 80) : '';
    const graphic = typeof value.graphic === 'string' ? value.graphic : '';
    if (!name || !graphic) return null;
    return {
      key,
      name,
      graphic,
      data: value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data : {},
      thumbnail: typeof value.thumbnail === 'string' && value.thumbnail.trim() ? value.thumbnail.trim() : null,
      updated: Number.isFinite(value.updated) ? value.updated : null,
      revision: meta?.revision,
    };
  }

  // ───────────────────────── presets ─────────────────────────
  // A preset is a named set of a graphic's schema-declared data fields. Factory presets come from the
  // graphic package (`v_presets`, read-only); user presets live in KV `ograf/presets/<key>` and are
  // shared by every station. Both carry an optional thumbnail; without one the Browser renders a live
  // thumbnail with the preset's data.

  function presetInfo(preset, graphicId, factory) {
    const g = graphics.get(graphicId);
    const available = !!g && !hidden.has(g.manifest.id);
    return {
      id: factory ? `manifest:${graphicId}:${preset.id}` : `user:${preset.key}`,
      key: factory ? null : preset.key,
      factoryId: factory ? preset.id : null,
      name: preset.name,
      graphic: g?.manifest.id ?? graphicId,
      graphicName: g ? og.nameOf(g) : graphicId,
      description: preset.description ?? '',
      data: presetData(g?.manifest, preset.data),
      thumbnailUrl: factory ? (g && preset.thumbnail ? absUrl(g, preset.thumbnail) : null) : (preset.thumbnail ?? null),
      mainUrl: g && available ? absUrl(g, g.manifest.main) : null,
      factory: !!factory,
      available,
      updated: factory ? null : (preset.updated ?? null),
    };
  }

  function presetsList() {
    const out = [];
    for (const g of visibleGraphics()) for (const p of g.presets ?? []) out.push(presetInfo(p, g.manifest.id, true));
    for (const p of userPresets.values()) out.push(presetInfo(p, p.graphic, false));
    return out;
  }

  function resolvePreset(d = {}) {
    if (d.presetKey != null && d.presetKey !== '') {
      const p = userPresets.get(String(d.presetKey));
      if (!p) throw notFound(`Preset "${d.presetKey}"`);
      return { ...p, factory: false };
    }
    const factoryId = d.factoryId ?? d.presetId;
    if (factoryId != null && d.graphic != null) {
      const g = graphics.get(String(d.graphic));
      const p = g?.presets?.find((x) => x.id === String(factoryId));
      if (!p) throw notFound(`Preset "${factoryId}"`);
      return { ...p, graphic: g.manifest.id, factory: true };
    }
    throw badRequest('"presetKey" or "graphic" + "factoryId" is required');
  }

  async function savePreset(d = {}) {
    const existing = d.presetKey != null && d.presetKey !== '' ? userPresets.get(String(d.presetKey)) : null;
    if (d.presetKey != null && d.presetKey !== '' && !existing) throw notFound(`Preset "${d.presetKey}"`);
    const fromSource = !!(d.graphicInstanceId || d.renderTarget != null || (d.renderer && (d.key != null || d.layer != null)));
    let graphic = existing?.graphic ?? (d.graphic != null ? String(d.graphic) : '');
    let g = graphic ? graphics.get(graphic) : null;
    let data = null;

    if (fromSource) {
      const r = getRenderer(d.renderer);
      const l = findSource(r, d);
      g = graphics.get(l.graphicId);
      if (!g) throw notFound(`Graphic "${l.graphicId}"`);
      graphic = g.manifest.id;
      let linked = null;
      if (d.includeLinked !== true) {
        linked = { ...(r.links?.[l.key] ?? {}) };
        // The stored links are the truth: a link written just before this request can still be on its way to
        // the watch (a KV write and a request travel separately).
        const prefix = `ograf/${d.renderer}/${l.key}/link/`;
        for (const key of await kv.keys(`${prefix}*`).catch(() => [])) linked[decodeToken(key.slice(prefix.length))] ??= true;
      }
      data = presetData(g.manifest, l.data, linked);
    } else {
      if (!g) throw notFound(`Graphic "${graphic}"`);
      if (d.data !== undefined) data = presetData(g.manifest, d.data);
    }
    if (existing && d.graphic != null && String(d.graphic) !== existing.graphic) throw badRequest('a preset cannot change its graphic');
    if (existing && g.manifest.id !== existing.graphic) throw badRequest(`this preset is for "${existing.graphic}", not "${g.manifest.id}"`);
    if (!g) throw notFound(`Graphic "${graphic}"`);

    const name = typeof d.name === 'string' ? d.name.trim().slice(0, 80) : (existing?.name ?? '');
    if (!name) throw badRequest('"name" is required');
    let thumbnail = existing?.thumbnail ?? null;
    if (Object.hasOwn(d, 'thumbnail')) thumbnail = typeof d.thumbnail === 'string' && d.thumbnail.trim() ? d.thumbnail.trim() : null;
    const record = {
      name,
      graphic: existing?.graphic ?? g.manifest.id,
      data: data ?? existing?.data ?? {},
      thumbnail,
      updated: Date.now(),
    };
    const key = existing?.key ?? uniqueKey(name, new Set(userPresets.keys()));
    let put;
    try {
      // Create with revision 0 so two stations cannot claim the same key; update with the watched revision.
      put = await kv.put(`${PRESET_PREFIX}${key}`, record, { expect: existing?.revision ?? 0 });
    } catch (err) {
      if (/revision mismatch|key exists/i.test(err.message)) throw new ApiError(409, 'the preset changed on another station; reload and try again', 'Conflict');
      throw err;
    }
    const rec = { ...record, key, revision: put.revision };
    userPresets.set(key, rec);
    ctx.events.emit('presets');
    return { key, preset: presetInfo(rec, rec.graphic, false) };
  }

  async function deletePreset(d = {}) {
    const key = typeof d.presetKey === 'string' && d.presetKey ? d.presetKey : '';
    if (!key) throw badRequest('"presetKey" is required');
    const existing = userPresets.get(key);
    if (!existing) throw notFound(`Preset "${key}"`);
    await kv.delete(`${PRESET_PREFIX}${key}`);
    userPresets.delete(key);
    ctx.events.emit('presets');
    return { key, deleted: true, name: existing.name };
  }

  async function applyPreset(d = {}) {
    const preset = resolvePreset(d);
    const r = getRenderer(d.renderer);
    const l = findSource(r, d);
    const g = graphics.get(l.graphicId);
    if (!g) throw notFound(`Graphic "${l.graphicId}"`);
    if (preset.graphic !== g.manifest.id) throw badRequest(`Preset is for "${preset.graphic}", not "${l.graphicId}"`);
    const data = presetData(g.manifest, preset.data);
    l.data = { ...l.data, ...data };
    const duration = d.skipAnimation === true ? 0 : actionDuration(g.manifest, 'updateAction');
    l.action = duration > 0 ? { type: 'updateAction', at: Date.now(), duration } : null;
    publish(r);
    const res = await exec(r, l, 'updateAction', { data: l.data, ...(d.skipAnimation === true ? { skipAnimation: true } : {}) });
    // Linked fields are owned by their presenters; put their live values back after the preset data.
    await applySourceLinks(r, l).catch((err) => warn(`preset links ${l.key}: ${err.message}`));
    return resultOf(r, l, res);
  }

  // User presets are ordinary KV records under the extension's own prefix: the hub persists them,
  // every station sees them, and the backend is the only writer (revision CAS on edit).
  const presetWatch = kv.watch('ograf/presets/*', (key, value, meta) => {
    const id = key.slice(PRESET_PREFIX.length);
    const rec = userPreset(id, value, meta);
    if (rec) userPresets.set(id, rec);
    else userPresets.delete(id);
    if (!meta?.initial) ctx.events.emit('presets');
  });


  return {
    presetsList,
    savePreset,
    deletePreset,
    applyPreset,
    presetWatch,
  };
}
