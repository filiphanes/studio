/**
 * OGraf server: EBU OGraf graphics (https://ograf.ebu.io) on layered renderers, controlled by the panels,
 * by any OGraf Controller over the standard Server API, and by plain bus messages.
 *
 * Graphics   every *.ograf.json under files/ograf/graphics (ordinary stored files, served at /files/ograf/graphics/;
 *            the ones that ship with Studio Hub are seeded there, and uploads and manual copies land beside them).
 * Renderers  KV config.ograf.renderers ([{ id, name, width, height, frameRate }]) — managed live from the
 *            Sources panel's Channels menu; the manifest's config.renderers seeds the key once. A renderer is drawn by
 *            renderer.html?renderer=<id> (OBS/vMix browser source). Its RenderTargets are sources: each has a stable
 *            `key` (the slugified name) and a numeric `layer` draw order (higher on top), one GraphicInstance per source.
 *            The OGraf Server API keeps using renderTarget = { "layer": <integer> } as the specification requires.
 *
 * Server API (EBU OGraf Server API v1, mounted by the hub at /ograf/v1)
 *   GET  /                          GET /graphics            GET|DELETE /graphics/{id}
 *   GET  /graphics/{id}/thumbnail?file=…                     GET /renderers   GET /renderers/{id}
 *   GET  /renderers/{id}/target?renderTarget={"layer":1}     POST /renderers/{id}/customActions/{action}
 *   PUT  /renderers/{id}/target/graphicInstance/clear        POST …/graphicInstance/load
 *   POST …/graphicInstance/updateAction | playAction | stopAction | customActions/{action}
 *
 * Bus (plain values; <r> = renderer id, <s> = source key or legacy layer number)
 *   ograf.<r>.<s>.data.<field>   value      set one field of the graphic on that source (updateAction)
 *   ograf.<r>.<s>.data           { … }      merge several fields
 *   ograf.<r>.<s>.visible        true/false play / stop (a $visible source link uses this)
 *   ograf.<r>.<s>.play | .stop | .clear      (no payload)
 *   ograf.cmd.stopAll | clearAll  ["renderer id"]   every renderer, or just the one named (actions "Stop all" / "Clear all")
 *   ograf.cmd.play   { renderer?, graphic, data?, label?, key?, layer?, goto?, skipAnimation? }   one take:
 *                    load the graphic on a named or a fresh source and play it — what a rundown cue fires
 *                    (a plain "graphic id" string picks the first renderer and a fresh source)
 *   ograf.cmd.stop   { renderer?, key?, layer?, graphicInstanceId? }   or a plain "key" string
 *   request ograf.api { op, … }   used by the panels: graphics, graphic, presets, presetSave, presetDelete,
 *                                 presetApply, load, update, play, stop, custom, clear, transform, move,
 *                                 rename, visible, link, rescan, repairLinks
 *   KV ograf.renderers.<r>        renderer state: `sources` keyed by key (layer number is a property),
 *                                 plus `layers` as the ordered compatibility view, watched by renderer pages
 *   KV ograf.presets.<id>         user presets: { name, graphic, data, thumbnail?, updated }; factory
 *                                 presets are read-only `v_presets` entries in a graphic's manifest
 *
 *   Sources with the same layer number form an exclusive slot: playing or showing one hides and stops
 *   the others; stopping/hiding it leaves the slot empty (no automatic fallback). The backend keeps
 *   this invariant; renderer pages only display the state. Numeric RenderTargets select the active
 *   source in a slot; keyed subjects address one variant.
 *   request ograf.renderer.<r>.exec { instanceId, method, params }   answered by renderer pages
 *
 * Source links (`ograf.renderers.<r>.links`, written by the Inspector) store a field's
 * `{ presenter, value }` input by source key. They follow a moved/renamed source and survive a clear/reload
 * under the same key; the backend watches presenter live records and applies their values and visibility.
 *
 * KV ograf.renderers.<r> is persisted by the hub (keys under "ograf." are saved by default), so compositions
 * survive restarts.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { actions as actionDefs } from './actions.js';
import { handle, ApiError, notFound, badRequest } from '../../public/ext-http.js';
import { slugify, uniqueKey } from './keys.js';
import { PRESENTERS as PRESENTER_DEFS } from './presenters.js';
import { MEDIA_CHANNEL_KINDS, mediaItemKind, mediaKindOfGraphic, mediaPresenterSource } from '../../public/media-channel.js';
import { PRESENTER_VIEWS } from '../../public/presenter-views.js';

// The descriptors the backend applies: link-menu metadata plus the owners' live-record derivations
// (fields/visible, public/presenter-views.js), so each derivation exists once per presenter.
const PRESENTERS = PRESENTER_DEFS.map((d) => ({ ...d, ...(PRESENTER_VIEWS[d.id] ?? {}) }));

const SERVER_INFO = {
  name: 'Studio Hub OGraf Server',
  description: 'OGraf graphics on layered renderers (OBS/vMix browser sources), part of Studio Hub',
  author: { name: 'Studio Hub' },
  version: '1.0.0',
};
const RENDER_TARGET_SCHEMA = {
  type: 'object',
  properties: { layer: { type: 'integer', title: 'Layer', description: 'Layer number; higher layers are drawn on top', minimum: 0, maximum: 999 } },
  required: ['layer'],
};
const RENDERER_ACTIONS = [
  { id: 'stopAll', name: 'Stop all', description: 'Call stopAction() on every source' },
  { id: 'clearAll', name: 'Clear all', description: 'Remove every GraphicInstance' },
];

export async function activate(ctx) {
  const { bus, kv, files, config, log, warn } = ctx;
  for (const def of actionDefs) await ctx.actions.register(def);
  await ctx.cues.register({
    id: 'graphic',
    title: 'Graphic',
    i18n: { sk: { title: 'Grafika' } },
    icon: '▦',
    address: 'ograf.cmd.play',
    value: { graphic: '' },
    order: 30,
  });
  const GRAPHICS_DIR = files.path('graphics');

  // Graphic ids used to carry the `ograf-` and `media-` prefixes. Saved sources and rundown cues
  // may still name them; resolve those to the current ids so a rename never blanks a show.
  const LEGACY_GRAPHIC_IDS = { 'ograf-audio': 'audio-url', 'ograf-video': 'video-url', 'ograf-image': 'image-url' };
  const canonicalGraphicId = (id) =>
    typeof id !== 'string' ? id : LEGACY_GRAPHIC_IDS[id] ?? (id.startsWith('ograf-') ? id.slice('ograf-'.length).replace(/^media-/, '') : id);

  // ───────────────────────── graphics registry ─────────────────────────

  /** id → { manifest, presets, baseUrl, file, abs, mtime, birthtime } */
  let graphics = new Map();
  let hidden = new Set();

  const PRESET_PREFIX = 'ograf.presets.';
  /** user preset key → { key, name, graphic, data, thumbnail, updated, revision } */
  let userPresets = new Map();

  /**
   * Factory presets are read-only entries in a graphic's manifest:
   *   "v_presets": [{ id?, name, data?, thumbnail?, description? }]
   * `id` is derived from the name and made unique within the graphic; `thumbnail` is a package file
   * or an absolute URL, resolved when the preset is listed.
   */
  function graphicPresets(manifest) {
    const rows = Array.isArray(manifest?.v_presets) ? manifest.v_presets : [];
    const used = new Set();
    const out = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const rawName = typeof row.name === 'string' ? row.name.trim() : '';
      const rawId = typeof row.id === 'string' ? row.id.trim() : '';
      const name = (rawName || rawId).slice(0, 80);
      if (!name) continue;
      const id = uniqueKey(rawId || name, used);
      used.add(id);
      const thumbnail = typeof row.thumbnail === 'string' ? row.thumbnail.trim() : typeof row.thumbnail?.file === 'string' ? row.thumbnail.file.trim() : '';
      out.push({
        id,
        name,
        ...(typeof row.description === 'string' ? { description: row.description } : {}),
        data: row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {},
        thumbnail: thumbnail || null,
      });
    }
    return out;
  }

  /** Keep only the fields the graphic's schema declares, so a preset cannot inject stale/runtime data. */
  function presetData(manifest, raw, linked = null) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const props = manifest?.schema?.properties;
    const keys = props && typeof props === 'object' ? Object.keys(props) : Object.keys(raw);
    const out = {};
    for (const key of keys) {
      if (key === 'v_epochID' || key === 'epochID') continue; // per-instance runtime
      if (linked && Object.hasOwn(linked, key)) continue;
      if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
      out[key] = structuredClone(raw[key]);
    }
    return out;
  }

  /** Normalize a KV preset into the in-memory form; ignore malformed records. */
  function userPreset(key, value, meta) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const name = typeof value.name === 'string' ? value.name.trim().slice(0, 80) : '';
    const graphic = typeof value.graphic === 'string' ? canonicalGraphicId(value.graphic) : '';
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

  async function walk(dir, rel, out) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(abs, r, out);
      else if (e.isFile() && e.name.endsWith('.ograf.json')) out.push({ abs, rel: r });
    }
    return out;
  }

  async function scan() {
    const next = new Map();
    {
      const urlBase = files.url('graphics').replace(/\/$/, '');
      for (const f of await walk(GRAPHICS_DIR, '', [])) {
        try {
          const manifest = JSON.parse(await fsp.readFile(f.abs, 'utf8'));
          if (typeof manifest.id !== 'string' || !manifest.id || typeof manifest.main !== 'string') throw new Error('"id" and "main" are required');
          if (next.has(manifest.id)) {
            warn(`graphic id "${manifest.id}" in ${f.rel} is already used by ${next.get(manifest.id).file}; skipped`);
            continue;
          }
          const relDir = path.posix.dirname(f.rel);
          const st = await fsp.stat(f.abs);
          next.set(manifest.id, {
            manifest,
            presets: graphicPresets(manifest),
            file: f.rel,
            abs: f.abs,
            baseUrl: `${urlBase}/${relDir === '.' ? '' : `${relDir.split('/').map(encodeURIComponent).join('/')}/`}`,
            mtime: st.mtime,
            birthtime: st.birthtime,
          });
        } catch (err) {
          warn(`graphic ${f.rel}: ${err.message}`);
        }
      }
    }
    graphics = next;
    log(`${graphics.size} OGraf graphics in ${GRAPHICS_DIR}`);
    bus.publish('ograf.graphics.changed');
    bus.publish('ograf.presets.changed'); // factory presets are part of the scan
  }

  const unlisted = (g) => g.manifest.v_unlisted === true || g.manifest.unlisted === true; // legacy `unlisted` kept for saved manifests
  const visibleGraphics = () => [...graphics.values()].filter((g) => !hidden.has(g.manifest.id) && !unlisted(g));
  const getGraphic = (id) => {
    const gid = canonicalGraphicId(id);
    const g = graphics.get(gid);
    if (!g || hidden.has(gid)) throw notFound(`Graphic "${id}"`);
    return g;
  };
  const absUrl = (g, file) => (/^(https?:)?\/\//.test(file) || file.startsWith('/') ? file : g.baseUrl + file.replace(/^\.\//, ''));
  const listInfo = (g) => ({
    id: g.manifest.id,
    name: g.manifest.name ?? g.manifest.id,
    ...(g.manifest.description ? { description: g.manifest.description } : {}),
    ...(Array.isArray(g.manifest.thumbnails) ? { thumbnails: g.manifest.thumbnails } : {}),
  });
  /** What the panels and renderer pages need besides the manifest. */
  const clientInfo = (g, { full = false } = {}) => ({
    ...listInfo(g),
    version: g.manifest.version ?? null,
    stepCount: g.manifest.stepCount ?? 1,
    file: g.file,
    baseUrl: g.baseUrl,
    mainUrl: absUrl(g, g.manifest.main),
    thumbnailUrl: g.manifest.thumbnails?.[0]?.file ? absUrl(g, g.manifest.thumbnails[0].file) : null,
    customActions: g.manifest.customActions ?? [],
    actionDurations: g.manifest.actionDurations ?? [],
    renderRequirements: g.manifest.renderRequirements ?? [],
    supportsRealTime: g.manifest.supportsRealTime !== false,
    supportsNonRealTime: g.manifest.supportsNonRealTime === true,
    ...(full ? { manifest: g.manifest } : {}),
  });

  /** Default data from the manifest schema. */
  function defaults(schema) {
    const out = {};
    for (const [k, p] of Object.entries(schema?.properties ?? {})) {
      if (p && 'default' in p) out[k] = structuredClone(p.default);
      else if (p?.type === 'object' && p.properties) out[k] = defaults(p);
    }
    return out;
  }

  /**
   * Static animation duration for an action, from the manifest's `actionDurations`.
   * Following the graphics specification: an exact `playAction` step wins, then a step duration
   * without a `step`, then the action-level duration. 0 and -1 both mean "no progress".
   */
  /**
   * Adopt the state a custom action returns. The OGraf `ReturnPayload.result` is opaque; Studio's
   * convention is `result.v_data` for an explicit patch, otherwise schema-declared fields in
   * `result` are adopted. Only fields the graphic's own schema declares are copied, so a scoreboard
   * returning `{ homeScore, awayScore, step }` updates the first two and ignores `step`.
   */
  function adoptResult(manifest, l, res) {
    const result = res?.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
    const props = manifest?.schema?.properties;
    if (!props) return false;
    const patch = result.v_data && typeof result.v_data === 'object' && !Array.isArray(result.v_data) ? result.v_data : result;
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
      if (sameValue(l.data?.[k], v)) continue;
      l.data[k] = v;
      changed = true;
    }
    return changed;
  }

  function actionDuration(manifest, type, { step = null, customActionId = null } = {}) {
    const list = Array.isArray(manifest?.actionDurations) ? manifest.actionDurations : [];
    const entry = type === 'customAction' ? list.find((a) => a?.type === 'customAction' && a.customActionId === customActionId) : list.find((a) => a?.type === type);
    const ms = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
    if (!entry) return 0;
    if (type === 'playAction' && Array.isArray(entry.steps) && step != null) {
      const exact = entry.steps.find((s) => Number.isInteger(s?.step) && s.step === step);
      const fallback = entry.steps.find((s) => s?.step == null);
      const chosen = exact ?? fallback;
      if (chosen) return ms(chosen.duration);
    }
    return ms(entry.duration);
  }

  // ───────────────────────── renderers and sources ─────────────────────────

  // Renderers live in KV `config.ograf.renderers` (persisted; managed live from the panels' Channels menu).
  // The manifest's config.renderers seeds the key once, so existing studios keep their channels unchanged.
  const normalizeDefs = (list) => {
    const seen = new Set();
    const out = [];
    const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
    for (const r of Array.isArray(list) ? list : []) {
      const id = String(r?.id ?? '').trim();
      const name = String(r?.name ?? id).trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id) || !name || seen.has(id)) continue;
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
  /** rid → { …def, layers: [...], links: { sourceKey: { field: { presenter, value } } } } */
  const renderers = new Map();

  // Renderers are channels created and removed at runtime, so the backend registers each one as an
  // output record (`outputs.ograf.<id>`) the Displays panel and the Web ★ menu can pick. Unlike the
  // static manifest outputs, these follow `config.ograf.renderers` live; titles are user-defined, so
  // they travel in the record instead of a locale key.
  const outputRecords = new Map(); // rid → record we wrote (so we never delete someone else's)
  const outputKey = (rid) => `outputs.ograf.${rid}`;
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

  // Media channels are presenters owned by the media extension. OGraf reads their live records and
  // applies them to source links; it never publishes to them, so the channel does not know its consumers.
  let mediaChannels = [];
  const presenterLive = new Map(); // presenter id → live record
  const liveUnsubs = new Map(); // presenter id → KV watch off
  const mediaDescriptors = () => mediaChannels.map(mediaPresenterSource);
  const allPresenters = () => [...PRESENTERS, ...mediaDescriptors()];
  const presenterById = (id) => allPresenters().find((p) => p.id === id) ?? null;

  const normalizeChannels = (list) => {
    const seen = new Set();
    const out = [];
    for (const c of Array.isArray(list) ? list : []) {
      const name = String(c?.name ?? '').trim().slice(0, 60);
      const id = slugify(c?.id || name);
      if (!id || seen.has(id)) continue;
      const kind = MEDIA_CHANNEL_KINDS.includes(c?.kind) ? c.kind : 'any';
      seen.add(id);
      out.push({ id, name: name || id, kind });
    }
    return out;
  };

  const validLinks = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [key, fields] of Object.entries(value)) {
      if (!key || !fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
      const row = {};
      for (const [field, link] of Object.entries(fields)) {
        if (!field || !link || typeof link.presenter !== 'string' || !link.presenter) continue;
        row[field] = link.value == null ? { presenter: link.presenter } : { presenter: link.presenter, value: String(link.value) };
      }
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
  /** Resolve a bus subject token: the source key, or a layer number (its active source). */
  const sourceByToken = (r, token) => r.layers.find((l) => l.key === token) ?? (/^\d+$/.test(token) ? activeSourceAt(r, Number(token)) : null);
  const nextLayerNo = (r) => (r.layers.length ? Math.max(...r.layers.map((l) => l.layer)) + 1 : 1);

  // Presenter targets address fields by source key (`ograf.<r>.<key>.data.<field>`), so links stay
  // attached when a source changes layer. Renaming a key rewrites those subjects; clearing removes them.
  const PRESENTER_IDS = PRESENTERS.map((s) => s.id);
  const SOURCE_BY_ID = new Map(PRESENTERS.map((s) => [s.id, s]));
  const targetKey = (id) => `config.${id}.targets`;
  async function editTargets(edit) {
    for (const id of PRESENTER_IDS) {
      let list;
      try {
        list = await kv.get(targetKey(id));
      } catch {
        continue;
      }
      if (!Array.isArray(list)) continue;
      const next = edit(list);
      if (next === list) continue;
      try {
        await kv.put(targetKey(id), next);
      } catch (err) {
        warn(`targets ${id}: ${err.message}`);
      }
    }
  }
  function renameSourceTargets(rid, from, to, layer) {
    if (from === to) return Promise.resolve();
    const a = `ograf.${rid}.${from}.`;
    const legacy = layer == null ? null : `ograf.${rid}.${layer}.`;
    return editTargets((list) => {
      let changed = false;
      const next = list.map((t) => {
        if (typeof t?.subject !== 'string') return t;
        const prefix = t.subject.startsWith(a) ? a : legacy && t.subject.startsWith(legacy) ? legacy : null;
        if (!prefix) return t;
        changed = true;
        return { ...t, subject: `ograf.${rid}.${to}.` + t.subject.slice(prefix.length) };
      });
      return changed ? next : list;
    });
  }
  function dropSourceTargets(rid, keys = [], layers = []) {
    const gone = [...keys.map((k) => `ograf.${rid}.${k}.`), ...layers.map((n) => `ograf.${rid}.${n}.`)];
    return editTargets((list) => {
      const next = list.filter((t) => typeof t?.subject !== 'string' || !gone.some((p) => t.subject.startsWith(p)));
      return next.length === list.length ? list : next;
    });
  }
  /** One-time migration: old numeric subjects (`ograf.main.2.data.text`) become keyed subjects. */
  async function migrateSourceTargets() {
    let migrated = 0;
    await editTargets((list) => {
      let changed = false;
      const next = list.map((t) => {
        if (typeof t?.subject !== 'string') return t;
        const m = /^ograf\.([^.]+)\.(\d+)\.(.+)$/.exec(t.subject);
        if (!m) return t;
        const r = renderers.get(m[1]);
        const l = r && activeSourceAt(r, Number(m[2]));
        if (!l) return t;
        changed = true;
        migrated++;
        return { ...t, subject: `ograf.${r.id}.${l.key}.${m[3]}` };
      });
      return changed ? next : list;
    });
    if (migrated) log(`migrated ${migrated} presenter link${migrated === 1 ? '' : 's'} to source keys`);
  }

  /** A data target: { rid, token, field } from `ograf.<rid>.<token>.data.<field>`. */
  const dataTarget = (t) => {
    if (typeof t?.subject !== 'string') return null;
    const m = /^ograf\.([^.]+)\.([^.]+)\.data\.([^.]+)$/.exec(t.subject);
    return m ? { rid: m[1], token: m[2], field: m[3] } : null;
  };
  /** Whether the source's graphic actually has that data field (unknown graphics are left alone). */
  const sourceHasField = (l, field) => {
    const props = graphics.get(l.graphicId)?.manifest?.schema?.properties;
    return !props || Object.prototype.hasOwnProperty.call(props, field);
  };
  /**
   * Repair links left on the wrong source by older versions (or by a source that was moved before
   * keys existed): a target whose source is gone, or whose graphic has no such field, is moved when
   * exactly one source has the field and is not already fed by another presenter. Ambiguous links are
   * left untouched. Returns the number repaired.
   */
  async function repairSourceTargets() {
    const lists = new Map();
    for (const id of PRESENTER_IDS) {
      try {
        const v = await kv.get(targetKey(id));
        if (Array.isArray(v)) lists.set(id, v);
      } catch {
        /* no list */
      }
    }
    if (!lists.size) return 0;
    const claims = new Set(); // `${rid}\0${key}\0${field}` → presenter ids
    const claimKey = (rid, key, field) => `${rid}\0${key}\0${field}`;
    const addClaim = (rid, key, field, id) => claims.add(`${claimKey(rid, key, field)}\0${id}`);
    const claimedByOther = (rid, key, field, id) => PRESENTER_IDS.some((other) => other !== id && claims.has(`${claimKey(rid, key, field)}\0${other}`));
    for (const [id, list] of lists) {
      for (const t of list) {
        const p = dataTarget(t);
        const r = p && renderers.get(p.rid);
        const l = r && sourceByToken(r, p.token);
        if (l && sourceHasField(l, p.field)) addClaim(p.rid, l.key, p.field, id);
      }
    }
    let repaired = 0;
    const changed = new Map();
    for (const [id, list] of lists) {
      let dirty = false;
      const seen = new Set();
      const next = [];
      for (const t of list) {
        let out = t;
        const p = dataTarget(t);
        if (p) {
          const r = renderers.get(p.rid);
          const l = r && sourceByToken(r, p.token);
          if (r && (!l || !sourceHasField(l, p.field))) {
            const candidates = r.layers.filter((c) => sourceHasField(c, p.field) && !claimedByOther(p.rid, c.key, p.field, id));
            if (candidates.length === 1) {
              out = { ...t, subject: `ograf.${r.id}.${candidates[0].key}.data.${p.field}` };
              addClaim(p.rid, candidates[0].key, p.field, id);
              repaired++;
              dirty = true;
            }
          }
        }
        const sig = `${out.subject}\0${JSON.stringify(out.value)}`;
        if (seen.has(sig)) {
          dirty = true;
          continue;
        }
        seen.add(sig);
        next.push(out);
      }
      if (dirty) changed.set(id, next);
    }

    // Visibility links with no layer follow the presenter's only data-linked source in that renderer.
    const effective = new Map([...lists].map(([id, list]) => [id, changed.get(id) ?? list]));
    const linked = new Map(); // `${presenterId}\0${rid}` → Set(keys)
    for (const [id, list] of effective) {
      for (const t of list) {
        const p = dataTarget(t);
        const r = p && renderers.get(p.rid);
        const l = r && sourceByToken(r, p.token);
        if (!l || !sourceHasField(l, p.field)) continue;
        const k = `${id}\0${p.rid}`;
        if (!linked.has(k)) linked.set(k, new Set());
        linked.get(k).add(l.key);
      }
    }
    const visibleTarget = (t) => {
      if (typeof t?.subject !== 'string') return null;
      const m = /^ograf\.([^.]+)\.([^.]+)\.visible$/.exec(t.subject);
      return m ? { rid: m[1], token: m[2] } : null;
    };
    for (const [id, list] of effective) {
      let dirty = false;
      const seen = new Set();
      const next = [];
      for (const t of list) {
        let out = t;
        const v = visibleTarget(t);
        if (v && renderers.get(v.rid) && !sourceByToken(renderers.get(v.rid), v.token)) {
          const keys = linked.get(`${id}\0${v.rid}`);
          if (keys?.size === 1) {
            out = { ...t, subject: `ograf.${v.rid}.${[...keys][0]}.visible` };
            repaired++;
            dirty = true;
          }
        }
        const sig = `${out.subject}\0${JSON.stringify(out.value)}`;
        if (seen.has(sig)) {
          dirty = true;
          continue;
        }
        seen.add(sig);
        next.push(out);
      }
      if (dirty) changed.set(id, next);
    }

    for (const [id, next] of changed) {
      try {
        await kv.put(targetKey(id), next);
      } catch (err) {
        warn(`targets ${id}: ${err.message}`);
      }
    }
    if (repaired) log(`repaired ${repaired} presenter link${repaired === 1 ? '' : 's'} left by an older source layout`);
    return repaired;
  }

  // The renderer state lives in KV `ograf.renderers.<id>` (panels and renderer pages watch it). Keys under
  // "ograf." are persisted by the hub, so compositions survive restarts and are restored before this starts.
  const publish = (r) => {
    const layers = [...r.layers].sort((a, b) => a.layer - b.layer);
    const sources = Object.fromEntries(layers.map((l) => [l.key, l]));
    // `layers` stays the ordered view for renderer pages and existing clients; `sources` is the keyed one.
    // `links` stores each source's inputs, keyed by the source key, so a source owns its bindings without
    // the presenter/channel keeping a consumer list.
    kv.put(`ograf.renderers.${r.id}`, {
      id: r.id,
      name: r.name,
      width: r.width,
      height: r.height,
      frameRate: r.frameRate,
      renderType: r.renderType ?? 'realtime',
      layers,
      sources,
      links: r.links ?? {},
    }).catch(() => {});
  };
  /** Normalize persisted/imported sources (array or keyed map), assigning stable keys to old entries. */
  const validSources = (state) => {
    const rows = Array.isArray(state) ? state : Array.isArray(state?.layers) ? state.layers : Object.values(state?.sources ?? state?.layers ?? {});
    const used = new Set();
    return rows
      .filter((l) => Number.isInteger(l?.layer) && l.layer >= 0 && l.layer <= 999 && l.instanceId && l.graphicId)
      .sort((a, b) => a.layer - b.layer)
      .map((l) => {
        const graphicId = canonicalGraphicId(l.graphicId);
        const key = uniqueKey(l.key || l.label || l.name || graphicId, used);
        used.add(key);
        // The media graphics report playback facts with this id; it must survive a restart.
        // `v_` is the OGraf vendor-field prefix; the old undeclared `epochID` is migrated away.
        const data = { ...(l.data ?? {}) };
        delete data.epochID;
        delete data.v_epochID;
        const next = { ...l, graphicId, key, data: { ...data, v_epochID: l.instanceId } };
        delete next.action; // a progress animation does not survive a restart
        return next;
      });
  };

  // ── source-owned links ───────────────────────────────────────────────
  // A link lives on the source key (`r.links[key][field] = { presenter, value }`) and names a
  // presenter/value, not a bus address. The presenter only owns its live record; this backend applies
  // the values to the linked fields and drives visibility. Nothing has to be rewritten when a source
  // is renamed or moved.

  const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

  async function showSource(r, l) {
    if (l.visible !== false && l.playing) return;
    if (l.playing) return setVisible(r.id, { key: l.key }, true);
    return play(r.id, { key: l.key }, { skipAnimation: true });
  }

  async function hideSource(r, l) {
    if (l.visible === false && !l.playing) return;
    return stop(r.id, { key: l.key }, { skipAnimation: true });
  }

  /** Apply one presenter's live record to one linked source. */
  async function applySourcePresenter(r, l, desc, live) {
    const links = r.links?.[l.key];
    if (!links) return;
    const fields = desc.fields?.(live) ?? {};
    const on = !!desc.visible?.(live);
    const media = !!desc.media;
    const itemKind = media ? (desc.itemKind?.(live) ?? mediaItemKind(live)) : null;
    const sourceKind = media ? mediaKindOfGraphic(l.graphicId) : null;
    const compatible = media ? sourceKind === 'any' || !itemKind || sourceKind === itemKind : true;
    const hasVisibilityLink = links.$visible?.presenter === desc.id;
    const hasFileLink = media && Object.entries(links).some(([field, link]) => field !== '$visible' && link?.presenter === desc.id && link.value === 'file');
    const patch = {};
    let show = null;

    for (const [field, link] of Object.entries(links)) {
      if (field === '$visible' || link?.presenter !== desc.id) continue;
      const value = link.value;
      if (!(value in fields)) continue;
      let next = fields[value];
      if (media) {
        if (value === 'file') {
          if (!compatible) {
            show = false;
            continue;
          }
          // Keep the source's media field ready even while it is off air; visibility follows `blank`.
          show = on;
        }
      } else if (!on) {
        if (hasVisibilityLink) continue; // keep the last text so the graphic can animate out
        next = '';
      }
      if (!sameValue(l.data?.[field], next)) patch[field] = next;
    }

    if (hasVisibilityLink) show = on;
    if (hasFileLink && (!on || !compatible)) show = false;

    // Pause is playback control owned by the channel, not a linkable source field: a source fed by
    // the channel's file follows it.
    if (hasFileLink) {
      const paused = live?.paused === true;
      if (!sameValue(l.data?.paused, paused)) patch.paused = paused;
    }

    if (Object.keys(patch).length) {
      await update(r.id, { key: l.key }, { data: patch, skipAnimation: true }).catch((err) => warn(`links ${desc.id}/${l.key}: ${err.message}`));
    }
    if (show === true) await showSource(r, l);
    else if (show === false) await hideSource(r, l);
  }

  async function applySourceAll(r, l) {
    for (const desc of allPresenters()) {
      const live = presenterLive.get(desc.id);
      if (live !== undefined) await applySourcePresenter(r, l, desc, live);
    }
  }

  async function applyPresenter(id) {
    const desc = presenterById(id);
    const live = presenterLive.get(id);
    if (!desc || live === undefined) return;
    for (const r of renderers.values()) {
      for (const l of [...r.layers]) {
        if (r.links?.[l.key]) await applySourcePresenter(r, l, desc, live);
      }
    }
  }

  async function applyAllLinks() {
    for (const r of renderers.values()) {
      for (const l of [...r.layers]) await applySourceAll(r, l);
    }
  }

  function watchPresenter(desc) {
    if (liveUnsubs.has(desc.id)) return;
    const off = kv.watch(desc.liveKey, (_k, value) => {
      if (value === undefined) presenterLive.delete(desc.id);
      else presenterLive.set(desc.id, value);
      applyPresenter(desc.id).catch((err) => warn(`links ${desc.id}: ${err.message}`));
    });
    liveUnsubs.set(desc.id, off);
  }

  function unwatchPresenter(id) {
    const off = liveUnsubs.get(id);
    if (off) {
      try {
        off();
      } catch {
        /* already gone */
      }
      liveUnsubs.delete(id);
    }
    presenterLive.delete(id);
  }

  async function syncMediaChannels(list) {
    const next = normalizeChannels(list);
    const nextIds = new Set(next.map((c) => `media.${c.id}`));
    const removed = [];
    for (const id of [...liveUnsubs.keys()]) {
      if (!id.startsWith('media.')) continue;
      if (!nextIds.has(id)) {
        unwatchPresenter(id);
        removed.push(id);
      }
    }
    for (const id of removed) {
      // A removed channel no longer controls its sources; take them off air rather than leave a
      // picture running with no surface. The dangling links reattach if the channel id comes back.
      for (const r of renderers.values()) {
        for (const l of [...r.layers]) {
          const row = r.links?.[l.key];
          if (!row || !Object.values(row).some((link) => link?.presenter === id)) continue;
          await hideSource(r, l);
        }
      }
    }
    mediaChannels = next;
    for (const desc of mediaDescriptors()) watchPresenter(desc);
    // Channels appear/disappear while sources may already carry links; the live watches will
    // apply the new values, and the removed ones simply stop resolving.
    for (const desc of mediaDescriptors()) {
      const live = await kv.get(desc.liveKey).catch(() => undefined);
      if (live !== undefined) presenterLive.set(desc.id, live);
    }
  }

  /**
   * One-time conversion of the old presenter target lists into source-owned links. The old lists
   * address fields by `ograf.<r>.<key>.data.<field>`; the new maps key them by the source key.
   * The target lists are deleted afterwards, so presenters stop pushing.
   */
  async function migrateTargetsToLinks() {
    let migrated = 0;
    for (const desc of PRESENTERS) {
      const list = await kv.get(`config.${desc.id}.targets`).catch(() => null);
      if (!Array.isArray(list)) continue;
      if (list.length) {
        const changed = new Set();
        for (const t of list) {
          if (typeof t?.subject !== 'string') continue;
          let m = /^ograf\.([^.]+)\.([^.]+)\.data\.([^.]+)$/.exec(t.subject);
          if (m) {
            const r = renderers.get(m[1]);
            const l = r && sourceByToken(r, m[2]);
            const value = t.value;
            if (!l || typeof value !== 'string' || !value) continue;
            r.links ??= {};
            r.links[l.key] ??= {};
            r.links[l.key][m[3]] = { presenter: desc.id, value };
            changed.add(r);
            migrated++;
            continue;
          }
          m = /^ograf\.([^.]+)\.([^.]+)\.visible$/.exec(t.subject);
          if (m && t.value === '$visible') {
            const r = renderers.get(m[1]);
            const l = r && sourceByToken(r, m[2]);
            if (!l) continue;
            r.links ??= {};
            r.links[l.key] ??= {};
            r.links[l.key].$visible = { presenter: desc.id };
            changed.add(r);
            migrated++;
          }
        }
        for (const r of changed) publish(r);
      }
      await kv.delete(`config.${desc.id}.targets`).catch(() => {});
    }
    if (migrated) log(`migrated ${migrated} presenter link${migrated === 1 ? '' : 's'} into source-owned links`);
    return migrated;
  }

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

  /** Apply a renderer list (from KV) live: new channels appear, edits apply, empty ones can go. A channel
   *  still holding sources is kept and the config is corrected back, so it never becomes unreachable. */
  async function applyRenderers(list) {
    const defs = normalizeDefs(list);
    if (!defs.length) {
      warn('config.ograf.renderers has no valid channel; keeping the current ones');
      return;
    }
    for (const d of defs) {
      const r = renderers.get(d.id);
      if (!r) {
        const storedState = await kv.get(`ograf.renderers.${d.id}`).catch(() => null);
        const created = { ...d, layers: validSources(storedState), links: validLinks(storedState?.links) };
        settleExclusive(created);
        renderers.set(d.id, created);
        publish(created);
        await syncRendererOutput(created);
        log(`renderer ${d.id} added (${d.width}×${d.height})`);
        continue;
      }
      if (r.name !== d.name || r.description !== d.description || r.width !== d.width || r.height !== d.height || r.frameRate !== d.frameRate || r.renderType !== d.renderType) {
        Object.assign(r, d);
        publish(r);
      }
      await syncRendererOutput(r);
    }
    const kept = [];
    for (const r of [...renderers.values()]) {
      if (defs.some((d) => d.id === r.id)) continue;
      if (r.layers.length) {
        warn(`renderer "${r.id}" still has ${r.layers.length} source(s); clear them before deleting the channel`);
        kept.push({ id: r.id, name: r.name, width: r.width, height: r.height, frameRate: r.frameRate, renderType: r.renderType });
        continue;
      }
      renderers.delete(r.id);
      kv.delete(`ograf.renderers.${r.id}`).catch(() => {});
      await dropRendererOutput(r.id);
      log(`renderer ${r.id} removed`);
    }
    if (kept.length) {
      const corrected = [...defs.map(({ id, name, width, height, frameRate, renderType }) => ({ id, name, width, height, frameRate, renderType })), ...kept];
      if (JSON.stringify(corrected) !== JSON.stringify(list)) await kv.put('config.ograf.renderers', corrected).catch(() => {});
    }
    // A channel added with a saved composition must get its links applied without waiting for a
    // presenter to change. (At startup the live caches are filled and applyAllLinks runs below.)
    await applyAllLinks().catch((err) => warn(`links: ${err.message}`));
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

  // ───────────────────────── presets ─────────────────────────
  // A preset is a named set of a graphic's schema-declared data fields. Factory presets come from the
  // graphic package (`v_presets`, read-only); user presets live in KV `ograf.presets.<key>` and are
  // shared by every station. Both carry an optional thumbnail; without one the Browser renders a live
  // thumbnail with the preset's data.

  function presetInfo(preset, graphicId, factory) {
    const g = graphics.get(canonicalGraphicId(graphicId));
    // Unlisted graphics are retired aliases: still loadable by id, so a user preset may reference them.
    const available = !!g && !hidden.has(g.manifest.id);
    return {
      id: factory ? `manifest:${graphicId}:${preset.id}` : `user:${preset.key}`,
      key: factory ? null : preset.key,
      factoryId: factory ? preset.id : null,
      name: preset.name,
      graphic: g?.manifest.id ?? graphicId,
      graphicName: g?.manifest.name ?? graphicId,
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
      const g = graphics.get(canonicalGraphicId(String(d.graphic)));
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
    let graphic = existing?.graphic ?? (d.graphic != null ? canonicalGraphicId(String(d.graphic)) : '');
    let g = graphic ? graphics.get(graphic) : null;
    let data = null;

    if (fromSource) {
      const r = getRenderer(d.renderer);
      const l = findSource(r, d);
      g = graphics.get(canonicalGraphicId(l.graphicId));
      if (!g) throw notFound(`Graphic "${l.graphicId}"`);
      graphic = g.manifest.id;
      data = presetData(g.manifest, l.data, d.includeLinked === true ? null : (r.links?.[l.key] ?? null));
    } else {
      if (!g) throw notFound(`Graphic "${graphic}"`);
      if (d.data !== undefined) data = presetData(g.manifest, d.data);
    }
    if (existing && d.graphic != null && canonicalGraphicId(String(d.graphic)) !== existing.graphic) throw badRequest('a preset cannot change its graphic');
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
    bus.publish('ograf.presets.changed');
    return { key, preset: presetInfo(rec, rec.graphic, false) };
  }

  async function deletePreset(d = {}) {
    const key = typeof d.presetKey === 'string' && d.presetKey ? d.presetKey : '';
    if (!key) throw badRequest('"presetKey" is required');
    const existing = userPresets.get(key);
    if (!existing) throw notFound(`Preset "${key}"`);
    await kv.delete(`${PRESET_PREFIX}${key}`);
    userPresets.delete(key);
    bus.publish('ograf.presets.changed');
    return { key, deleted: true, name: existing.name };
  }

  async function applyPreset(d = {}) {
    const preset = resolvePreset(d);
    const r = getRenderer(d.renderer);
    const l = findSource(r, d);
    const g = graphics.get(canonicalGraphicId(l.graphicId));
    if (!g) throw notFound(`Graphic "${l.graphicId}"`);
    if (canonicalGraphicId(preset.graphic) !== g.manifest.id) throw badRequest(`Preset is for "${preset.graphic}", not "${l.graphicId}"`);
    const data = presetData(g.manifest, preset.data);
    l.data = { ...l.data, ...data };
    const duration = d.skipAnimation === true ? 0 : actionDuration(g.manifest, 'updateAction');
    l.action = duration > 0 ? { type: 'updateAction', at: Date.now(), duration } : null;
    publish(r);
    const res = await exec(r, l, 'updateAction', { data: l.data, ...(d.skipAnimation === true ? { skipAnimation: true } : {}) });
    // Linked fields are owned by their presenters; put their live values back after the preset data.
    await applySourceAll(r, l).catch((err) => warn(`preset links ${l.key}: ${err.message}`));
    return resultOf(r, l, res);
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
    const oldKey = prev?.key;
    const oldKeys = [oldKey].filter((k) => k && k !== key);
    const oldLayers = prev && (oldKey !== key || prev.layer !== n) ? [prev.layer] : [];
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
    delete l.data.epochID;
    delete l.data.v_epochID;
    l.data.v_epochID = l.instanceId;
    r.links ??= {};
    r.layers = [...r.layers.filter((x) => x !== prev && x.key !== key), l].sort((a, b) => a.layer - b.layer);
    const losers = l.visible !== false ? takeSlot(r, l) : [];
    publish(r);
    stopSources(r, losers);
    const remainingLayers = new Set(r.layers.map((x) => x.layer));
    const goneLayers = oldLayers.filter((n0) => !remainingLayers.has(n0));
    if (oldKeys.length || goneLayers.length) await dropSourceTargets(rid, oldKeys, goneLayers);
    const result = resultOf(r, l, await exec(r, l, 'load', { data: l.data }));
    applySourceAll(r, l).catch((err) => warn(`links ${l.key}: ${err.message}`));
    return result;
  }

  async function update(rid, sel, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (params.data == null || typeof params.data !== 'object') throw badRequest('params.data must be an object');
    l.data = { ...l.data, ...params.data };
    const duration = params.skipAnimation ? 0 : actionDuration(graphics.get(canonicalGraphicId(l.graphicId))?.manifest, 'updateAction');
    l.action = duration > 0 ? { type: 'updateAction', at: Date.now(), duration } : null;
    publish(r);
    return resultOf(r, l, await exec(r, l, 'updateAction', { data: l.data, ...(params.skipAnimation ? { skipAnimation: true } : {}) }));
  }

  async function play(rid, sel, params = {}) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    const manifest = graphics.get(canonicalGraphicId(l.graphicId))?.manifest;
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
    if (!toEnd && !zeroStep && Number.isInteger(res?.currentStep) && res.currentStep !== l.step) {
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
    const duration = params.skipAnimation ? 0 : actionDuration(graphics.get(canonicalGraphicId(l.graphicId))?.manifest, 'stopAction');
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
    const manifest = graphics.get(canonicalGraphicId(l.graphicId))?.manifest;
    if (manifest?.supportsNonRealTime !== true) throw badRequest(`Graphic "${l.graphicId}" does not support non-realtime rendering`);
    return resultOf(r, l, await exec(r, l, 'goToTime', { timestamp }));
  }

  async function schedule(rid, sel, list) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (!Array.isArray(list)) throw badRequest('"schedule" must be an array');
    if (r.renderType !== 'non-realtime') throw badRequest(`Renderer "${rid}" is not in non-realtime mode`);
    const manifest = graphics.get(canonicalGraphicId(l.graphicId))?.manifest;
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
      if (f.graphicId != null && canonicalGraphicId(f.graphicId) !== l.graphicId) return false;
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
    if (key !== oldKey) await renameSourceTargets(rid, oldKey, key, l.layer);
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

  /** Set or clear one source field's presenter link. */
  async function setSourceLink(rid, sel, field, presenter, value) {
    const r = getRenderer(rid);
    const l = findSource(r, sel);
    if (!field) throw badRequest('"field" is required');
    if (!presenter) {
      if (r.links?.[l.key]?.[field]) {
        delete r.links[l.key][field];
        if (!Object.keys(r.links[l.key]).length) delete r.links[l.key];
        publish(r);
      }
      return { graphicInstanceId: l.instanceId, key: l.key, links: r.links?.[l.key] ?? {} };
    }
    const desc = presenterById(presenter);
    if (!desc) throw notFound(`Presenter "${presenter}"`);
    if (field === '$visible') {
      // visibility links carry no value; the presenter's visible(live) drives play/stop
    } else {
      if (!sourceHasField(l, field)) throw badRequest(`Source "${l.key}" has no field "${field}"`);
      if (typeof value !== 'string' || !desc.values.includes(value)) throw badRequest(`Presenter "${presenter}" has no value "${value}"`);
    }
    r.links ??= {};
    r.links[l.key] ??= {};
    r.links[l.key][field] = field === '$visible' ? { presenter: desc.id } : { presenter: desc.id, value };
    publish(r);
    await applySourceAll(r, l);
    return { graphicInstanceId: l.instanceId, key: l.key, links: r.links[l.key] };
  }

  // ───────────────────────── bus API (panels) ─────────────────────────

  const ops = {
    graphics: () => visibleGraphics().map((g) => clientInfo(g)),
    graphic: (d) => clientInfo(getGraphic(d.graphicId), { full: true }),
    presets: () => presetsList(),
    presetSave: (d) => savePreset(d),
    presetDelete: (d) => deletePreset(d),
    presetApply: (d) => applyPreset(d),
    renderers: () => [...renderers.values()].map(({ layers, links, ...r }) => ({ ...r, layers: layers.length })),
    load: (d) => load(d.renderer, d, d.graphicId, { data: d.data, label: d.label }),
    update: (d) => update(d.renderer, d, { data: d.data, skipAnimation: d.skipAnimation }),
    play: (d) => play(d.renderer, d, d),
    stop: (d) => stop(d.renderer, d, d),
    custom: (d) => custom(d.renderer, d, d.actionId, d),
    goToTime: (d) => goToTime(d.renderer, d, d.timestamp),
    schedule: (d) => schedule(d.renderer, d, d.schedule),
    clear: (d) => clear(d.renderer, d.filters ?? (d.graphicInstanceId ? [{ graphicInstanceId: d.graphicInstanceId }] : d.key ? [{ key: d.key }] : d.layer != null ? [{ layer: d.layer }] : [])),
    transform: (d) => setTransform(d.renderer, d, d.transform),
    move: (d) => move(d.renderer, d, d.to, { swap: d.swap === true }),
    rename: (d) => rename(d.renderer, d, d.label),
    visible: (d) => setVisible(d.renderer, d, d.visible),
    link: (d) => setSourceLink(d.renderer, d, d.field, d.presenter, d.value),
    rescan: async () => (await scan(), { graphics: graphics.size }),
    repairLinks: async () => {
      const repaired = await repairSourceTargets();
      const migrated = await migrateTargetsToLinks();
      if (migrated) await applyAllLinks();
      return { repaired, migrated };
    },
  };
  const unsubs = [];

  // User presets are ordinary KV records under the extension's own prefix: the hub persists them,
  // every station sees them, and the backend is the only writer (revision CAS on edit).
  const presetWatch = kv.watch('ograf.presets.*', (key, value, meta) => {
    const id = key.slice(PRESET_PREFIX.length);
    const rec = userPreset(id, value, meta);
    if (rec) userPresets.set(id, rec);
    else userPresets.delete(id);
    if (!meta?.initial) bus.publish('ograf.presets.changed');
  });
  unsubs.push(presetWatch);
  await presetWatch.ready;

  // ── ograf.cmd.stopAll / clearAll: whole-composition actions that need no layer number ──
  const renderersFor = (value) => (typeof value === 'string' && renderers.has(value) ? [renderers.get(value)] : [...renderers.values()]);
  /** The renderer a cmd.play / cmd.stop targets: the named one, or the first configured. */
  const defaultRid = (named) => {
    const first = [...renderers.keys()][0];
    if (named != null && !renderers.has(String(named))) warn(`ograf.cmd: unknown renderer "${named}" (using "${first ?? 'none'}")`);
    return named == null ? first : renderers.has(String(named)) ? String(named) : first;
  };
  const stopAll = (value) => {
    for (const r of renderersFor(value)) for (const l of r.layers.filter((x) => x.playing)) stop(r.id, { key: l.key }).catch((err) => warn(`ograf.cmd.stopAll: ${err.message}`));
  };
  const clearAll = (value) => {
    for (const r of renderersFor(value)) clear(r.id, []).catch((err) => warn(`ograf.cmd.clearAll: ${err.message}`));
  };
  unsubs.push(
    bus.subscribe('ograf.cmd.stopAll', stopAll),
    bus.subscribe('ograf.cmd.clearAll', clearAll),
    // Operator actions: the panel sends the selection with playSelected/nextStep; no panel needed otherwise.
    bus.subscribe('actions.ograf.*', (d, subject) => {
      const id = subject.slice('actions.ograf.'.length);
      if (id === 'stopAll') return stopAll(d);
      if (id === 'clearAll') return clearAll(d);
      if (!d?.renderer) return;
      const sel = { key: d.key, layer: d.layer, graphicInstanceId: d.graphicInstanceId };
      if (id === 'playSelected') {
        const job = d.playing ? stop(d.renderer, sel) : play(d.renderer, sel);
        job.catch((err) => warn(`actions.ograf.${id}: ${err.message}`));
      } else if (id === 'nextStep') {
        play(d.renderer, sel, { delta: 1 }).catch((err) => warn(`actions.ograf.${id}: ${err.message}`));
      }
    }),
    // One cue-sized take with no layer bookkeeping: what a rundown cue (or another client) fires.
    // A named-but-unknown renderer falls back to the first one, like an omitted renderer name.
    bus.subscribe('ograf.cmd.play', async (value) => {
      const d = typeof value === 'string' ? { graphic: value } : value ?? {};
      const rid = defaultRid(d.renderer);
      if (rid == null) return warn('ograf.cmd.play: no renderer configured');
      if (!d.graphic) return warn('ograf.cmd.play: a graphic id is required');
      try {
        const res = await load(rid, { key: d.key, layer: d.layer }, String(d.graphic), { data: d.data, label: d.label });
        await play(rid, { graphicInstanceId: res.graphicInstanceId }, { goto: d.goto, skipAnimation: d.skipAnimation });
      } catch (err) {
        warn(`ograf.cmd.play: ${err.message}`);
      }
    }),
    bus.subscribe('ograf.cmd.stop', async (value) => {
      const d = typeof value === 'string' ? { key: value } : value ?? {};
      const rid = defaultRid(d.renderer);
      if (rid == null) return warn('ograf.cmd.stop: no renderer configured');
      if (d.key == null && d.layer == null && d.graphicInstanceId == null) return warn('ograf.cmd.stop: a key, layer or graphicInstanceId is required');
      try {
        await stop(rid, { key: d.key, layer: d.layer, graphicInstanceId: d.graphicInstanceId }, { skipAnimation: d.skipAnimation });
      } catch (err) {
        warn(`ograf.cmd.stop: ${err.message}`);
      }
    }),
  );

  // ── field subjects: ograf.<r>.<source>.data.<field> / .data / .visible / .play / .stop / .clear ──
  const pendingData = new Map(); // "r/key" → { r, key, data } (writes in the same tick become one updateAction)
  const flushData = () => {
    const batch = [...pendingData.values()];
    pendingData.clear();
    for (const { r, key, data } of batch) update(r, { key }, { data }).catch((err) => warn(`ograf.${r}.${key}.data: ${err.message}`));
  };
  unsubs.push(
    bus.subscribe('ograf.*.*.>', (value, subject) => {
      const [, rid, source, kind, field, ...rest] = subject.split('.');
      if (!renderers.has(rid) || rest.length) return;
      const r = renderers.get(rid);
      const l = sourceByToken(r, source);
      if (!l) return;
      const run = (p) => p.catch((err) => warn(`${subject}: ${err.message}`));
      if (kind === 'data') {
        const key = `${rid}/${l.key}`;
        if (!pendingData.size) queueMicrotask(flushData);
        const entry = pendingData.get(key) ?? { r: rid, key: l.key, data: {} };
        if (field) entry.data[field] = value;
        else if (value && typeof value === 'object') Object.assign(entry.data, value);
        pendingData.set(key, entry);
      } else if (field) return;
      else if (kind === 'visible') run(value === false || value === 'false' || value === 0 ? stop(rid, { key: l.key }) : play(rid, { key: l.key }, { goto: 0 }));
      else if (kind === 'play') run(play(rid, { key: l.key }, value && typeof value === 'object' ? value : {}));
      else if (kind === 'stop') run(stop(rid, { key: l.key }));
      else if (kind === 'clear') run(clear(rid, [{ key: l.key }]));
    }),
  );

  // ───────────────────────── OGraf Server API (HTTP) ─────────────────────────

  const routes = [
    ['GET', /^\/$/, () => SERVER_INFO],
    ['GET', /^\/graphics$/, () => ({ graphics: visibleGraphics().map(listInfo) })],
    [
      'GET',
      /^\/graphics\/([^/]+)$/,
      ([id]) => {
        const g = getGraphic(id);
        return { graphic: g.manifest, metadata: { createdAt: g.birthtime.toISOString(), updatedAt: g.mtime.toISOString() } };
      },
    ],
    [
      'DELETE',
      /^\/graphics\/([^/]+)$/,
      async ([id], req) => {
        const g = getGraphic(id);
        hidden.add(g.manifest.id); // unlisted right away; on-air instances keep working
        await kv.put('config.ograf.hidden', [...hidden]);
        if (req.query.force === 'true' || req.query.force === '1') {
          // Delete through the hub's /files API (like every write): the rules live in one place and
          // watchers get files.ograf.changed. Already gone is fine (force).
          await files.remove(`graphics/${g.file}`).catch((err) => {
            if (err?.status !== 404) throw err;
          });
          hidden.delete(g.manifest.id);
          await kv.put('config.ograf.hidden', [...hidden]);
          await scan();
        }
        return {};
      },
    ],
    [
      'GET',
      /^\/graphics\/([^/]+)\/thumbnail$/,
      async ([id], req) => {
        const g = getGraphic(id);
        const file = req.query.file;
        if (!file) throw badRequest('the "file" query parameter is required');
        if (!(g.manifest.thumbnails ?? []).some((t) => t.file === file)) throw notFound(`Thumbnail "${file}"`);
        // A local file is served as the image itself (the Server API says 200 + image bytes).
        // Absolute URLs stay redirects: they are outside the graphic package.
        if (/^(https?:)?\/\//.test(file) || file.startsWith('/')) return { redirect: absUrl(g, file) };
        const base = path.resolve(path.dirname(g.abs));
        const abs = path.resolve(base, file);
        if (!abs.startsWith(base + path.sep)) throw notFound(`Thumbnail "${file}"`);
        let buf;
        try {
          buf = await fsp.readFile(abs);
        } catch {
          throw notFound(`Thumbnail "${file}"`);
        }
        const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
        return { status: 200, headers: { 'content-type': type, 'cache-control': 'public, max-age=3600' }, bodyBase64: buf.toString('base64') };
      },
    ],
    ['GET', /^\/renderers$/, () => ({ renderers: [...renderers.values()].map((r) => ({ id: r.id, name: r.name, ...(r.description ? { description: r.description } : {}) })) })],
    [
      'GET',
      /^\/renderers\/([^/]+)$/,
      async ([rid]) => {
        const r = getRenderer(rid);
        const pages = await rendererPages(r);
        return {
          renderer: {
            id: r.id,
            name: r.name,
            ...(r.description ? { description: r.description } : {}),
            renderType: r.renderType ?? 'realtime',
            customActions: RENDERER_ACTIONS,
            renderCharacteristics: { resolution: { width: r.width, height: r.height }, frameRate: r.frameRate, accessToPublicInternet: true },
            renderTargetSchema: RENDER_TARGET_SCHEMA,
            status: pages ? { status: 'OK', message: `${pages} renderer page${pages === 1 ? '' : 's'} connected` } : { status: 'WARNING', message: `No renderer page open (open /ext/ograf/renderer.html?renderer=${r.id})` },
            renderTargets: r.layers.map((l) => targetInfo(l)),
          },
        };
      },
    ],
    [
      'GET',
      /^\/renderers\/([^/]+)\/target$/,
      ([rid], req) => {
        const r = getRenderer(rid);
        let t = req.query.renderTarget;
        if (typeof t === 'string') {
          try {
            t = JSON.parse(t);
          } catch {
            /* layerNo() reports the parse error below */
          }
        }
        const key = req.query.key ?? (t && typeof t === 'object' ? t.key : null);
        if (key) {
          const l = r.layers.find((x) => x.key === key) ?? r.layers.find((x) => x.key === slugify(key));
          return l ? targetInfo(l) : { key, name: key, graphicInstances: [] };
        }
        const n = layerNo(t);
        const l = activeSourceAt(r, n);
        return l ? targetInfo(l) : { renderTarget: { layer: n }, name: `Layer ${n}`, graphicInstances: [] };
      },
    ],
    [
      'POST',
      /^\/renderers\/([^/]+)\/customActions\/([^/]+)$/,
      async ([rid, action], req) => {
        const r = getRenderer(rid);
        if (action === 'clearAll') return { result: await clear(rid, []) };
        if (action === 'stopAll') return { result: await Promise.all(r.layers.filter((l) => l.playing).map((l) => stop(rid, { key: l.key }, req.body ?? {}))) };
        throw notFound(`CustomAction "${action}"`);
      },
    ],
    ['PUT', /^\/renderers\/([^/]+)\/target\/graphicInstance\/clear$/, ([rid], req) => clear(rid, Array.isArray(req.body?.filters) ? req.body.filters : [])],
    [
      'POST',
      /^\/renderers\/([^/]+)\/target\/graphicInstance\/load$/,
      ([rid], req) => {
        const b = req.body ?? {};
        if (!b.graphicId) throw badRequest('"graphicId" is required');
        if (b.renderTarget == null && b.key == null && b.layer == null) throw badRequest('"renderTarget" or "key" is required');
        return load(rid, { renderTarget: b.renderTarget, key: b.key, layer: b.layer }, b.graphicId, b.params ?? {});
      },
    ],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/updateAction$/, ([rid], req) => update(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/playAction$/, ([rid], req) => play(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/stopAction$/, ([rid], req) => stop(rid, instanceSel(req.body), req.body.params ?? {})],
    ['POST', /^\/renderers\/([^/]+)\/target\/graphicInstance\/customActions\/([^/]+)$/, ([rid, action], req) => custom(rid, instanceSel(req.body), action, req.body.params ?? {})],
    // ── panel op-dispatch (/ograf/v1/panel/<op>): the ops the panels used to fetch over request/reply.
    // Reads are GET, commands POST; response shapes are unchanged. `link` stays a command: it has a
    // backend side effect (applySourceAll pushes the presenter's live value into the graphic), so it is
    // not a bare KV write.
    ['GET', /^\/panel\/graphics$/, () => ops.graphics()],
    ['GET', /^\/panel\/presets$/, () => ops.presets()],
    ['GET', /^\/panel\/graphic\/([^/]+)$/, ([id]) => ops.graphic({ graphicId: id })],
    [
      'POST',
      /^\/panel\/([^/]+)$/,
      ([op], req) => {
        const fn = ops[op];
        if (!fn) throw notFound(`op "${op}"`);
        return fn({ ...req.body, op });
      },
    ],
  ];
  function instanceSel(body) {
    if (!body?.graphicInstanceId) throw badRequest('"graphicInstanceId" is required');
    if (body.renderTarget == null && body.key == null) throw badRequest('"renderTarget" or "key" is required');
    return { renderTarget: body.renderTarget, key: body.key, graphicInstanceId: body.graphicInstanceId };
  }
  function targetInfo(l) {
    const g = graphics.get(l.graphicId);
    return {
      key: l.key,
      renderTarget: { layer: l.layer },
      name: l.label ?? l.name ?? `Layer ${l.layer}`,
      graphicInstances: [{ graphicInstanceId: l.instanceId, graphic: g ? listInfo(g) : { id: l.graphicId, name: l.name } }],
    };
  }
  /** How many renderer pages answer for a renderer (they reply to a ping on the exec subject). */
  async function rendererPages(r) {
    try {
      const res = await bus.request(`ograf.renderer.${r.id}.exec`, { method: 'ping' }, { timeout: 600 });
      return res?.pages ?? 1;
    } catch {
      return 0;
    }
  }

  unsubs.push(
    bus.serve(
      `ext.${ctx.extension.id}.http`,
      handle(routes, (err, req) => {
        if (!(err instanceof ApiError)) warn(`Server API ${req.method} ${req.path}: ${err.message}`);
      }),
    ),
  );

  // ───────────────────────── start ─────────────────────────

  // Hidden graphics: `hidden` is the API-delete state (unlisted *and*
  // unloadable). A graphic that carries `v_unlisted: true` in its manifest is
  // an alias kept for saved compositions: it stays loadable by id but is
  // left out of the Browser and the graphics list.
  unsubs.push(
    kv.watch('config.ograf.hidden', (_k, v) => {
      const list = Array.isArray(v) ? v : [];
      const next = list.map(canonicalGraphicId);
      hidden = new Set(next);
      if (next.some((id, i) => id !== list[i])) kv.put('config.ograf.hidden', next).catch(() => {});
      bus.publish('ograf.graphics.changed');
      bus.publish('ograf.presets.changed'); // a hidden graphic's factory presets leave the list
    }),
  );
  await scan();
  // Channels: seed `config.ograf.renderers` once from the manifest, then follow the key live (the Channels
  // menu in the Sources panel writes it; any NATS client can too).
  const seeded = normalizeDefs(Array.isArray(config.renderers) && config.renderers.length ? config.renderers : [{ id: 'main', name: 'Program' }]);
  const stored = await kv.get('config.ograf.renderers').catch(() => null);
  await applyRenderers(Array.isArray(stored) && stored.length ? stored : seeded);
  if (!Array.isArray(stored) || !stored.length) await kv.put('config.ograf.renderers', seeded.map(({ id, name, width, height, frameRate, renderType }) => ({ id, name, width, height, frameRate, renderType }))).catch(() => {});
  for (const r of renderers.values()) if (settleExclusive(r)) publish(r);
  await migrateSourceTargets();
  await repairSourceTargets();
  await migrateTargetsToLinks();

  // Presenter live records feed source links. Lyrics and the Bible already have live records; media
  // channels are presenters owned by the media extension and listed in config.media.channels.
  for (const desc of PRESENTERS) {
    watchPresenter(desc);
    const live = await kv.get(desc.liveKey).catch(() => undefined);
    if (live !== undefined) presenterLive.set(desc.id, live);
  }
  await syncMediaChannels(await kv.get('config.media.channels').catch(() => null));
  await applyAllLinks();
  unsubs.push(
    kv.watch('config.ograf.renderers', (_k, v) => {
      if (Array.isArray(v)) applyRenderers(v).catch((err) => warn(`renderers: ${err.message}`));
    }),
    kv.watch('config.media.channels', (_k, v) => {
      syncMediaChannels(v)
        .then(applyAllLinks)
        .catch((err) => warn(`media channels: ${err.message}`));
    }),
  );

  unsubs.push(bus.subscribe('ograf.renderer.*.hello', (_d, subject) => lastSeen.set(subject.split('.')[2], Date.now())));

  // Rescan when graphics change: uploads and API writes (file events), or files copied in by hand (fs watch).
  let rescanTimer = null;
  const rescanSoon = () => {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(scan, 500);
  };
  unsubs.push(bus.subscribe(`files.${ctx.extension.id}.changed`, (e) => String(e?.path ?? '').startsWith('graphics/') && rescanSoon()));
  try {
    await fsp.mkdir(GRAPHICS_DIR, { recursive: true });
    const watcher = fs.watch(GRAPHICS_DIR, { recursive: true }, (_ev, name) => name && !String(name).split(/[\\/]/).some((s) => s.startsWith('.')) && rescanSoon());
    watcher.on('error', () => {});
    unsubs.push(() => watcher.close());
  } catch {
    /* recursive watching unavailable: the Rescan button still works */
  }

  log(`OGraf Server API at /ograf/v1 · renderers: ${[...renderers.keys()].join(', ')}`);
  return async () => {
    for (const off of unsubs) off?.();
    clearTimeout(rescanTimer);
    for (const rid of [...outputRecords.keys()]) await dropRendererOutput(rid);
  };
}
