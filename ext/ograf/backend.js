/**
 * OGraf server: EBU OGraf graphics (https://ograf.ebu.io) on layered renderers, controlled by parameter writes
 * (KV), by any OGraf Controller over the standard Server API, and by the panels.
 *
 * Graphics   every *.ograf.json under files/ograf/graphics and files/ograf/paper-shaders (ordinary stored files,
 *            served under /files/ograf/; the ones that ship with Studio Hub are seeded there, and uploads and manual
 *            copies land beside them).
 * Renderers  instances: KV channel.ograf.<r> = { name, description?, width, height, frameRate, renderType, order? }
 *            — any client adds, edits or removes a channel by writing that key (the Sources panel's Channels menu
 *            does); the manifest's config.renderers seeds `main` once, and an old config.ograf.renderers list is
 *            migrated. A renderer is drawn by renderer.html?renderer=<r> (OBS/vMix browser source). Its
 *            RenderTargets are sources: each has a stable `key` (the slugified name) and a numeric `layer` draw
 *            order (higher on top), one GraphicInstance per source. The OGraf Server API keeps using
 *            renderTarget = { "layer": <integer> } as the specification requires.
 *
 * Parameters (KV, one key per thing an operator changes; layout and encoding in ./state.js)
 *   ograf.<r>.<s>.graphic         graphic id: loads it on source <s> (a new key creates the source; deleting clears it)
 *   ograf.<r>.<s>.layer           draw order 0…999        ograf.<r>.<s>.playing   true plays (a take), false stops
 *   ograf.<r>.<s>.visible         show / hide             ograf.<r>.<s>.label     display name
 *   ograf.<r>.<s>.transform       { x, y, w, h, rotation, opacity, crop } (null fits the frame)
 *   ograf.<r>.<s>.data.<field>    one graphic field (updateAction; writes in one burst become one update)
 *   ograf.<r>.<s>.link.<field>    "<kv key>[#<path>]": the field follows that key's value ("lyrics.live#text",
 *                                 "media.program.live#file", "dmx.main.master"); `$visible` shows/hides the source
 * Outputs (read-only)
 *   ograf.<r>.<s>.state           { graphicId, instanceId, name, step, action, loadedAt, activeAt }
 *   ograf.presets.<id>            user presets: { name, graphic, data, thumbnail?, updated }; factory presets are
 *                                 read-only `v_presets` entries in a graphic's manifest
 * Actions   action.ograf.stopAll | clearAll ("renderer id"?), playSelected | nextStep ({ renderer, key })
 * Events    event.ograf.graphics (the graphics list changed) · event.ograf.presets · event.ograf.error
 * Panel API /ograf/v1/panel/<op> (HTTP): graphics, graphic, presets, presetSave, presetDelete, presetApply, load,
 *           update, play, stop, custom, clear, transform, move, rename, visible, link, rescan, repairLinks —
 *           owner-executed operations that write the same keys.
 *
 * Server API (EBU OGraf Server API v1, mounted by the hub at /ograf/v1)
 *   GET  /                          GET /graphics            GET|DELETE /graphics/{id}
 *   GET  /graphics/{id}/thumbnail?file=…                     GET /renderers   GET /renderers/{id}
 *   GET  /renderers/{id}/target?renderTarget={"layer":1}     POST /renderers/{id}/customActions/{action}
 *   PUT  /renderers/{id}/target/graphicInstance/clear        POST …/graphicInstance/load
 *   POST …/graphicInstance/updateAction | playAction | stopAction | customActions/{action}
 *
 *   Sources with the same layer number form an exclusive slot: playing or showing one hides and stops
 *   the others; stopping/hiding it leaves the slot empty (no automatic fallback). The backend keeps
 *   this invariant (it writes the losers' playing/visible keys); renderer pages only display the state.
 *   Numeric RenderTargets select the active source in a slot; keyed selectors address one variant.
 *   request ograf.renderer.<r>.exec { instanceId, method, params }   answered by renderer pages
 *
 * Source links (`ograf.<r>.<s>.link.<field>`) name any KV key, not a bus address. They follow a renamed
 * source and survive a clear/reload under the same key; the backend watches each linked key once and applies
 * its values and visibility (a record's derived `visible` clears linked text; a media channel's live record
 * drives playback). Old `{ presenter, value }` links are converted once at startup.
 *
 * Every `ograf.` key is persisted by the hub, so compositions survive restarts: the startup replay of the
 * parameters is the composition (an old `ograf.renderers.<r>` record is migrated into keys once).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { handle, ApiError, notFound, badRequest } from '../../public/ext-http.js';
import { slugify, uniqueKey } from './keys.js';
import { mediaItemKind, mediaKindOfGraphic, mediaVisible } from '../../public/media-channel.js';
import {
  assembleRenderer,
  decodeToken,
  isStateKey,
  legacyLink,
  linkEntries,
  linkKey,
  mediaChannelOfLink,
  parseLink,
  RESERVED_RENDERERS,
  resolveLink,
  sourceEntries,
  sourcePrefix,
} from './state.js';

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
  // Two roots: the general graphics library (with its category folders) and the Paper Shaders collection.
  // `file` is relative to files/ograf, so DELETE and the file watcher use one path shape.
  const GRAPHICS_ROOTS = ['graphics', 'paper-shaders'].map((root) => ({
    root,
    dir: files.path(root),
    url: files.url(root).replace(/\/$/, ''),
  }));
  const inGraphicsRoot = (p) => {
    const rel = String(p ?? '');
    return GRAPHICS_ROOTS.some((root) => rel === root.root || rel.startsWith(`${root.root}/`));
  };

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
    for (const root of GRAPHICS_ROOTS) {
      for (const f of await walk(root.dir, '', [])) {
        const file = `${root.root}/${f.rel}`;
        try {
          const manifest = JSON.parse(await fsp.readFile(f.abs, 'utf8'));
          if (typeof manifest.id !== 'string' || !manifest.id || typeof manifest.main !== 'string') throw new Error('"id" and "main" are required');
          if (next.has(manifest.id)) {
            warn(`graphic id "${manifest.id}" in ${file} is already used by ${next.get(manifest.id).file}; skipped`);
            continue;
          }
          const relDir = path.posix.dirname(f.rel);
          const st = await fsp.stat(f.abs);
          next.set(manifest.id, {
            manifest,
            presets: graphicPresets(manifest),
            file,
            abs: f.abs,
            baseUrl: `${root.url}/${relDir === '.' ? '' : `${relDir.split('/').map(encodeURIComponent).join('/')}/`}`,
            mtime: st.mtime,
            birthtime: st.birthtime,
          });
        } catch (err) {
          warn(`graphic ${file}: ${err.message}`);
        }
      }
    }
    graphics = next;
    log(`${graphics.size} OGraf graphics in ${GRAPHICS_ROOTS.map((root) => root.root).join(', ')}`);
    ctx.events.emit('graphics');
    ctx.events.emit('presets'); // factory presets are part of the scan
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
  /** Resolve a bus subject token: the source key, or a layer number (its active source). */
  const sourceByToken = (r, token) => r.layers.find((l) => l.key === token) ?? (/^\d+$/.test(token) ? activeSourceAt(r, Number(token)) : null);
  const nextLayerNo = (r) => (r.layers.length ? Math.max(...r.layers.map((l) => l.layer)) + 1 : 1);

  // Presenter targets address fields by source key (`ograf.<r>.<key>.data.<field>`), so links stay
  // attached when a source changes layer. Renaming a key rewrites those subjects; clearing removes them.
  // (Legacy: the presenter target lists `config.<presenter>.targets` of older versions. Their fields are
  // repaired and then converted into source links once, by migrateTargetsToLinks.)
  const PRESENTER_IDS = ['lyrics', 'bible'];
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
  // A link lives on the source key (`r.links[key][field] = "<kv key>#<path>"`, ./state.js) and names any KV
  // key: a presenter's live record (`lyrics.live#text`), a media channel (`media.program.live#file`) or a plain
  // value (`dmx.main.master`). The backend watches every linked key once, applies the resolved values to the
  // linked fields and drives visibility; the key's owner knows nothing about its consumers. Nothing has to be
  // rewritten when a source is renamed or moved.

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

  const linkValues = new Map(); // watched KV key → its current value (absent until known)
  const linkWatches = new Map(); // KV key → watch off
  let linksLive = false; // watches start once the composition is restored and migrated

  /** Whether a record says it is on air: a presenter's derived `visible` (records without one count as on). */
  const recordOn = (value) => !(value && typeof value === 'object' && !Array.isArray(value) && value.visible === false);

  /**
   * Apply every link of one source from the current values of the linked keys. Text from a record that is off
   * air is cleared, unless the source has a `$visible` link (then the graphic animates out with its last text).
   * A link to a media channel's file keeps the field ready, follows the channel's visibility and pause, and only
   * shows the source when its graphic can play the item's kind.
   */
  async function applySourceLinks(r, l) {
    const links = r.links?.[l.key];
    if (!links) return;
    const visLink = parseLink(links.$visible);
    const patch = {};
    let show = null;
    let fileLive = null;
    let fileOk = true;

    for (const [field, link] of Object.entries(links)) {
      if (field === '$visible') continue;
      const p = parseLink(link);
      if (!p || !linkValues.has(p.key)) continue;
      const rec = linkValues.get(p.key);
      let next = resolveLink(rec, p.path);
      if (mediaChannelOfLink(p) && p.path === 'file') {
        const itemKind = mediaItemKind(rec);
        const sourceKind = mediaKindOfGraphic(l.graphicId);
        fileLive = rec;
        fileOk = sourceKind === 'any' || !itemKind || sourceKind === itemKind;
        if (!fileOk) continue;
        next ??= '';
      } else if (!mediaChannelOfLink(p) && !recordOn(rec)) {
        if (visLink) continue; // keep the last text so the graphic can animate out
        next = '';
      }
      if (next === undefined) continue;
      if (!sameValue(l.data?.[field], next)) patch[field] = next;
    }

    if (fileLive) {
      show = fileOk && mediaVisible(fileLive);
      // Pause is playback control owned by the channel, not a linkable field: a source fed by its file follows it.
      const paused = fileLive.paused === true;
      if (!sameValue(l.data?.paused, paused)) patch.paused = paused;
    }
    if (visLink && linkValues.has(visLink.key)) {
      const on = !!resolveLink(linkValues.get(visLink.key), visLink.path);
      show = fileLive ? show && on : on;
    }

    if (Object.keys(patch).length) {
      await update(r.id, { key: l.key }, { data: patch, skipAnimation: true }).catch((err) => warn(`links ${l.key}: ${err.message}`));
    }
    if (show === true) await showSource(r, l);
    else if (show === false) await hideSource(r, l);
  }

  /** The loaded sources with a link that reads `key` (null: every linked source). */
  function* linkedSources(key = null) {
    for (const r of renderers.values()) {
      for (const l of [...r.layers]) {
        const links = r.links?.[l.key];
        if (links && (key == null || Object.values(links).some((link) => parseLink(link)?.key === key))) yield [r, l];
      }
    }
  }

  async function applyAllLinks() {
    for (const [r, l] of linkedSources()) await applySourceLinks(r, l);
  }

  // Changes of one key are applied in order; different keys do not wait for each other.
  const linkChains = new Map();
  function onLinkedKey(key, value) {
    const gone = value === undefined;
    if (gone) linkValues.delete(key);
    else linkValues.set(key, value);
    const run = async () => {
      for (const [r, l] of linkedSources(key)) {
        // A removed media channel deletes its live record: take its sources off air rather than leave a picture
        // running with no surface (the links reattach if the channel comes back).
        if (gone && mediaChannelOfLink(parseLink(key))) await hideSource(r, l);
        else await applySourceLinks(r, l);
      }
    };
    const next = (linkChains.get(key) ?? Promise.resolve()).then(run).catch((err) => warn(`links ${key}: ${err.message}`));
    linkChains.set(key, next);
  }

  /** Watch exactly the keys some link reads (called after every composition change). */
  function syncLinkWatches() {
    if (!linksLive) return;
    const wanted = new Set();
    for (const r of renderers.values()) for (const row of Object.values(r.links ?? {})) for (const link of Object.values(row)) {
      const p = parseLink(link);
      if (p) wanted.add(p.key);
    }
    for (const [key, off] of linkWatches) {
      if (wanted.has(key)) continue;
      off();
      linkWatches.delete(key);
      linkValues.delete(key);
    }
    for (const key of wanted) if (!linkWatches.has(key)) linkWatches.set(key, kv.watch(key, (_k, value) => onLinkedKey(key, value)));
  }

  /**
   * One-time conversion of the old presenter target lists (`config.<presenter>.targets`) into source links.
   * The lists address fields by `ograf.<r>.<token>.data.<field>` (a key or a layer number); they are deleted.
   */
  async function migrateTargetsToLinks() {
    let migrated = 0;
    for (const presenter of PRESENTER_IDS) {
      const list = await kv.get(`config.${presenter}.targets`).catch(() => null);
      if (!Array.isArray(list)) continue;
      const changed = new Set();
      for (const t of list) {
        if (typeof t?.subject !== 'string') continue;
        const data = /^ograf\.([^.]+)\.([^.]+)\.data\.([^.]+)$/.exec(t.subject);
        const vis = /^ograf\.([^.]+)\.([^.]+)\.visible$/.exec(t.subject);
        const m = data ?? (t.value === '$visible' ? vis : null);
        const r = m && renderers.get(m[1]);
        const l = r && sourceByToken(r, m[2]);
        const field = data ? m[3] : '$visible';
        const link = l && legacyLink({ presenter, value: data ? t.value : null }, field);
        if (!link) continue;
        ((r.links ??= {})[l.key] ??= {})[field] = link;
        changed.add(r);
        migrated++;
      }
      for (const r of changed) publish(r);
      await kv.delete(`config.${presenter}.targets`).catch(() => {});
    }
    if (migrated) log(`migrated ${migrated} presenter target${migrated === 1 ? '' : 's'} into source links`);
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
    await applySourceLinks(r, l).catch((err) => warn(`preset links ${l.key}: ${err.message}`));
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
    const result = resultOf(r, l, await exec(r, l, 'load', { data: l.data }));
    applySourceLinks(r, l).catch((err) => warn(`links ${l.key}: ${err.message}`));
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

  // ───────────────────────── bus API (panels) ─────────────────────────

  const ops = {
    graphics: () => visibleGraphics().map((g) => clientInfo(g)),
    graphic: (d) => clientInfo(getGraphic(d.graphicId), { full: true }),
    presets: () => presetsList(),
    presetSave: (d) => savePreset(d),
    presetDelete: (d) => deletePreset(d),
    presetApply: (d) => applyPreset(d),
    renderers: () => [...renderers.values()].map(({ layers, links, instance, ...r }) => ({ ...r, layers: layers.length })),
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
    // `link` is the KV key string; an old `{ presenter, value }` call is still understood.
    link: (d) => setSourceLink(d.renderer, d, d.field, d.link !== undefined ? d.link : d.presenter ? legacyLink({ presenter: d.presenter, value: d.value }, d.field) : null),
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
    if (!meta?.initial) ctx.events.emit('presets');
  });
  unsubs.push(presetWatch);
  await presetWatch.ready;

  // ───────────────────────── actions ─────────────────────────
  // Named state changes an operator triggers; each runs the operations, which write the parameters.
  const renderersFor = (value) => (typeof value === 'string' && renderers.has(value) ? [renderers.get(value)] : [...renderers.values()]);
  const report = (what) => (err) => {
    warn(`${what}: ${err.message}`);
    ctx.events.error('error', err);
  };
  /** The source a selection-taking action addresses ({ renderer, key | layer | graphicInstanceId }). */
  const selected = (arg) => {
    if (!arg?.renderer) throw badRequest('select a source first');
    const r = getRenderer(arg.renderer);
    return { r, l: findSource(r, { key: arg.key, layer: arg.layer, graphicInstanceId: arg.graphicInstanceId }) };
  };
  const actionRuns = {
    stopAll: (arg) => {
      let n = 0;
      for (const r of renderersFor(typeof arg === 'string' ? arg : arg?.renderer)) {
        for (const l of r.layers.filter((x) => x.playing)) {
          n++;
          stop(r.id, { key: l.key }).catch(report('stopAll'));
        }
      }
      return { stopped: n };
    },
    clearAll: async (arg) => {
      let n = 0;
      for (const r of renderersFor(typeof arg === 'string' ? arg : arg?.renderer)) n += (await clear(r.id, [])).graphicInstances.length;
      return { cleared: n };
    },
    playSelected: (arg) => {
      const { r, l } = selected(arg);
      (l.playing ? stop(r.id, { key: l.key }) : play(r.id, { key: l.key })).catch(report('playSelected'));
      return { key: l.key, playing: !l.playing };
    },
    nextStep: (arg) => {
      const { r, l } = selected(arg);
      play(r.id, { key: l.key }, { delta: 1 }).catch(report('nextStep'));
      return { key: l.key };
    },
  };
  await ctx.actions.registerAll(actionRuns); // inputs and outputs: the manifest's "actions"

  // ───────────────────────── parameters (KV writes from any client) ─────────────────────────
  // A write is a take: graphic loads, playing true plays from the first step, data fields update the graphic.
  // Our own writes (publish) come back as `own` and are not applied again; the startup replay is the
  // composition and only restores it.
  let bootedResolve;
  const booted = new Promise((resolve) => (bootedResolve = resolve));
  const restored = new Map(); // key → value from the startup replay

  const pendingData = new Map(); // "r\0key" → { rid, key, data }: field writes of one burst become one updateAction
  let dataTimer = null;
  const flushData = () => {
    clearTimeout(dataTimer);
    dataTimer = null;
    const batch = [...pendingData.values()];
    pendingData.clear();
    for (const { rid, key, data } of batch) {
      update(rid, { key }, { data }).catch((err) => {
        warn(`${sourcePrefix(rid, key)}data: ${err.message}`);
        ctx.events.error('error', err, { address: `${sourcePrefix(rid, key)}data` });
        const r = renderers.get(rid);
        if (r) publish(r);
      });
    }
  };
  const queueData = (rid, key, field, value) => {
    const id = `${rid}\0${key}`;
    const entry = pendingData.get(id) ?? { rid, key, data: {} };
    entry.data[field] = value;
    pendingData.set(id, entry);
    dataTimer ??= setTimeout(flushData, 0);
  };
  const takePendingData = (rid, key) => {
    const id = `${rid}\0${key}`;
    const entry = pendingData.get(id);
    pendingData.delete(id);
    return entry?.data;
  };

  function applyParam(key, value) {
    const [, rid, s, kind, ...rest] = key.split('.');
    const fail = (err) => {
      warn(`${key}: ${err.message}`);
      ctx.events.error('error', err, { address: key });
      const r = renderers.get(rid);
      if (r) publish(r); // put the truth back
    };
    const attempt = (fn) => {
      try {
        Promise.resolve(fn()).catch(fail);
      } catch (err) {
        fail(err);
      }
    };
    const r = renderers.get(rid);
    if (!r) return fail(notFound(`Renderer "${rid}"`));
    const l = r.layers.find((x) => x.key === s);
    if (kind === 'data') {
      if (rest.length !== 1 || value === undefined) return;
      if (!l) return fail(notFound(`Source "${s}"`));
      return queueData(rid, s, decodeToken(rest[0]), value);
    }
    if (kind === 'graphic') {
      const data = takePendingData(rid, s);
      flushData();
      if (value === undefined) return l ? attempt(() => clear(rid, [{ key: s }])) : undefined;
      return attempt(() => load(rid, { key: s }, String(value), { data }));
    }
    flushData(); // field writes of the same burst reach the graphic before it plays or moves
    if (kind === 'link') {
      if (rest.length !== 1) return;
      const field = decodeToken(rest[0]);
      if (!l) {
        // A link on a cleared key is kept: it reattaches when a graphic is loaded under that key again.
        if (value !== undefined && !parseLink(value)) return fail(badRequest(`"${value}" is not a link`));
        r.links ??= {};
        if (value === undefined) {
          delete r.links[s]?.[field];
          if (r.links[s] && !Object.keys(r.links[s]).length) delete r.links[s];
        } else (r.links[s] ??= {})[field] = value;
        syncLinkWatches();
        return;
      }
      return attempt(() => setSourceLink(rid, { key: s }, field, value ?? null));
    }
    if (!l) return fail(notFound(`Source "${s}"`));
    switch (kind) {
      case 'playing':
        return attempt(() => (value === true ? play(rid, { key: s }, { goto: 0 }) : stop(rid, { key: s })));
      case 'visible':
        return attempt(() => setVisible(rid, { key: s }, value !== false));
      case 'layer':
        return attempt(() => move(rid, { key: s }, value));
      case 'label':
        l.label = typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : undefined;
        return publish(r);
      case 'transform':
        return attempt(() => setTransform(rid, { key: s }, value ?? null));
      default:
        return fail(badRequest(`unknown OGraf parameter "${kind}"`));
    }
  }

  ctx.params.on('ograf.*.*.>', async (value, meta) => {
    const { key } = meta;
    if (meta.initial) {
      if (value !== undefined) {
        restored.set(key, value);
        written.set(key, jsonOf(value));
      }
      return;
    }
    if (meta.own) return bump(key, -1);
    const json = value === undefined ? undefined : jsonOf(value);
    if (isStateKey(key)) {
      // An output: our own state writes echo here (kv.put); anything else is put back.
      if (written.get(key) === json) return;
      await booted;
      if (json === undefined) written.delete(key);
      else written.set(key, json);
      const r = renderers.get(key.split('.')[1]);
      if (r) publish(r);
      return;
    }
    if (inflight.has(key)) {
      /* ours lands after it: written already holds our value */
    } else if (json === undefined) written.delete(key);
    else written.set(key, json);
    await booted;
    applyParam(key, value);
  });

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
          await files.remove(g.file).catch((err) => {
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
      ctx.events.emit('graphics');
      ctx.events.emit('presets'); // a hidden graphic's factory presets leave the list
    }),
  );
  await scan();

  // ── renderers: channel.ograf.<id> (an old config.ograf.renderers list is migrated; the manifest seeds) ──
  await ctx.channels.ready();
  let instanceList = ctx.channels.list(); // [[id, config]]
  const legacyList = await kv.get('config.ograf.renderers').catch(() => null);
  if (Array.isArray(legacyList)) {
    if (!instanceList.length) {
      const defs = normalizeDefs(legacyList);
      instanceList = defs.map((d, i) => [d.id, instanceConfig(d, i)]);
      for (const [id, cfg] of instanceList) await ctx.channels.put(id, cfg).catch((err) => warn(`channel.ograf.${id}: ${err.message}`));
      log(`migrated ${defs.length} renderer(s) from config.ograf.renderers to channel.ograf.*`);
    }
    await kv.delete('config.ograf.renderers').catch(() => {});
  }
  if (!instanceList.length) {
    const seeded = normalizeDefs(Array.isArray(config.renderers) && config.renderers.length ? config.renderers : [{ id: 'main', name: 'Program' }]);
    instanceList = seeded.map((d, i) => [d.id, instanceConfig(d, i)]);
    for (const [id, cfg] of instanceList) await ctx.channels.put(id, cfg).catch((err) => warn(`channel.ograf.${id}: ${err.message}`));
  }
  // Old single-record compositions (ograf.renderers.<id>) are migrated into keys once.
  const legacyState = new Map();
  for (const [id] of instanceList) {
    const old = await kv.get(`ograf.renderers.${id}`).catch(() => null);
    if (old && typeof old === 'object') legacyState.set(id, old);
  }

  // The parameter replay is the composition: restore it, then apply every write.
  await ctx.params.start();
  // Source keys of a renderer that no longer exists (left by an older version, which removed renderers without
  // their sources) are stale: delete them. Presets are the only other persisted namespace under ograf.
  const rendererIds = new Set(instanceList.map(([id]) => id));
  let staleKeys = 0;
  for (const key of [...restored.keys()]) {
    const t = key.split('.');
    if (t.length < 4 || t[1] === 'presets' || rendererIds.has(t[1])) continue;
    restored.delete(key);
    staleKeys++;
    await kv.delete(key).catch((err) => warn(`${key}: ${err.message}`));
  }
  if (staleKeys) log(`removed ${staleKeys} key${staleKeys === 1 ? '' : 's'} of renderers that no longer exist`);
  // Links used to be `ograf.<r>.<s>.links.<field>` = { presenter, value }: they become `link.<field>` strings.
  // The old keys stay in `written`, so the first publish deletes them.
  let convertedLinks = 0;
  for (const [key, value] of [...restored]) {
    const m = /^ograf\.([^.]+)\.([^.]+)\.links\.([^.]+)$/.exec(key);
    if (!m) continue;
    restored.delete(key);
    const link = legacyLink(value, decodeToken(m[3]));
    const next = linkKey(m[1], m[2], decodeToken(m[3]));
    if (link && !restored.has(next)) restored.set(next, link), convertedLinks++;
  }
  if (convertedLinks) log(`converted ${convertedLinks} source link${convertedLinks === 1 ? '' : 's'} into KV-key links`);
  const legacyLinks = (links) =>
    Object.fromEntries(Object.entries(links ?? {}).map(([key, row]) => [key, Object.fromEntries(Object.entries(row ?? {}).map(([f, v]) => [f, legacyLink(v, f)]))]));
  const pendingLoads = [];
  for (const [id, cfg] of instanceList) {
    const def = rendererDef(id, cfg);
    if (!def) continue;
    const old = legacyState.get(id);
    let layers;
    let links;
    if (old) {
      layers = validSources(old);
      links = validLinks(legacyLinks(old.links));
    } else {
      const st = assembleRenderer(id, restored, def);
      layers = validSources(st.layers);
      links = validLinks(st.links);
      for (const p of st.pending) pendingLoads.push({ rid: id, ...p });
    }
    await addRenderer(def, cfg, { layers, links });
    if (old) {
      await kv.delete(`ograf.renderers.${id}`).catch(() => {});
      log(`migrated ograf.renderers.${id} into ograf.${id}.* keys`);
    }
  }
  restored.clear();
  bootedResolve();
  // A graphic written while the backend was down (no loaded state yet) is taken now.
  for (const p of pendingLoads) load(p.rid, { key: p.key }, p.graphic, { data: p.data }).catch(report(`load ${p.rid}/${p.key}`));
  await migrateSourceTargets();
  await repairSourceTargets();
  await migrateTargetsToLinks();

  // Links feed source fields from any KV key: watch the linked keys (their current values apply at once).
  linksLive = true;
  syncLinkWatches();
  unsubs.push(() => {
    for (const off of linkWatches.values()) off();
    linkWatches.clear();
  });

  // Channels follow their instance records live (the Sources panel's Channels menu, or any client).
  let instanceChain = Promise.resolve();
  unsubs.push(
    ctx.channels.watch((id, cfg, meta) => {
      if (meta?.initial) return;
      instanceChain = instanceChain.then(() => applyInstance(id, cfg)).catch(report(`channel.ograf.${id}`));
    }),
  );
  await ctx.cues.register({
    id: 'graphic',
    title: 'Graphic',
    i18n: { sk: { title: 'Grafika' } },
    icon: 'grid',
    // Load a graphic on a source and play it: two parameter writes (fields can be added between them).
    effects: [
      { address: `ograf.${instanceList[0]?.[0] ?? 'main'}.cue.graphic`, value: '' },
      { address: `ograf.${instanceList[0]?.[0] ?? 'main'}.cue.playing`, value: true },
    ],
    match: 'ograf.>',
    order: 30,
  });

  unsubs.push(bus.subscribe('ograf.renderer.*.hello', (_d, subject) => lastSeen.set(subject.split('.')[2], Date.now())));

  // Rescan when graphics change: uploads and API writes (file events), or files copied in by hand (fs watch).
  let rescanTimer = null;
  const rescanSoon = () => {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(scan, 500);
  };
  unsubs.push(ctx.files.onChange((e) => inGraphicsRoot(e?.path) && rescanSoon()));
  for (const root of GRAPHICS_ROOTS) {
    try {
      await fsp.mkdir(root.dir, { recursive: true });
      const watcher = fs.watch(root.dir, { recursive: true }, (_ev, name) => name && !String(name).split(/[\\/]/).some((s) => s.startsWith('.')) && rescanSoon());
      watcher.on('error', () => {});
      unsubs.push(() => watcher.close());
    } catch {
      /* recursive watching unavailable: the Rescan button still works */
    }
  }

  log(`OGraf Server API at /ograf/v1 · renderers: ${[...renderers.keys()].join(', ')}`);
  return async () => {
    for (const off of unsubs) off?.();
    clearTimeout(rescanTimer);
    for (const rid of [...outputRecords.keys()]) await dropRendererOutput(rid);
  };
}
