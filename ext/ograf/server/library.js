/**
 * The graphics library: every *.ograf.json under the graphics roots (files/ograf/graphics and
 * files/ograf/paper-shaders), rescanned when files change, plus the manifest helpers the operations need
 * (defaults, action durations, adopting a returned state). `hidden` is the Server API's DELETE state (the parameter
 * ograf/hidden; Delete in the Library); `names` the operator's names for graphics (the parameter ograf/names, Rename
 * there). The manifest stays what its file says; `nameOf(g)` is the name to show everywhere.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { notFound } from '@studio/node/ext-http';
import { uniqueKey } from '../keys.js';

/** Deep equality of JSON values (key order matters, as it does for the KV records compared here). */
export const sameValue = (a, b) => {
  if (a === b) return true; // the common case: strings, numbers, booleans, the same record object
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

export function createLibrary(ctx, og) {
  const { kv, files, log, warn } = ctx;

  // Two roots: the general graphics library (with its category folders) and the Paper Shaders collection.
  // `file` is relative to files/ograf, so DELETE and the file watcher use one path shape.
  const GRAPHICS_ROOTS = ['graphics', 'paper-shaders'].map((root) => ({
    root,
    dir: files.path(root),
    url: files.url(root).replace(/\/$/, ''),
  }));
  const inGraphicsRoot = (p) => {
    const rel = p ?? '';
    return GRAPHICS_ROOTS.some((root) => rel === root.root || rel.startsWith(`${root.root}/`));
  };

  /** id → { manifest, presets, baseUrl, file, abs, mtime, birthtime } */
  const graphics = new Map();
  const hidden = new Set(); // graphics deleted through the Server API: hidden and unloadable
  const names = new Map(); // id → the name the operator gave it (ograf/names)
  /** The name a graphic shows: the operator's, else its manifest's, else its id. */
  const nameOf = (g) => names.get(g.manifest.id) || g.manifest.name || g.manifest.id;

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
      if (key === 'v_epochID') continue; // per-instance runtime
      if (linked && Object.hasOwn(linked, key)) continue;
      if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
      out[key] = structuredClone(raw[key]);
    }
    return out;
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
    graphics.clear();
    for (const [id, g] of next) graphics.set(id, g);
    log(`${graphics.size} OGraf graphics in ${GRAPHICS_ROOTS.map((root) => root.root).join(', ')}`);
    ctx.events.emit('graphics');
    ctx.events.emit('presets'); // factory presets are part of the scan
  }

  const visibleGraphics = () => [...graphics.values()].filter((g) => !hidden.has(g.manifest.id));
  const getGraphic = (id) => {
    const g = graphics.get(id);
    if (!g || hidden.has(id)) throw notFound(`Graphic "${id}"`);
    return g;
  };
  const absUrl = (g, file) => (/^(https?:)?\/\//.test(file) || file.startsWith('/') ? file : g.baseUrl + file.replace(/^\.\//, ''));
  const listInfo = (g) => ({
    id: g.manifest.id,
    name: nameOf(g),
    ...(g.manifest.description ? { description: g.manifest.description } : {}),
    ...(Array.isArray(g.manifest.thumbnails) ? { thumbnails: g.manifest.thumbnails } : {}),
  });
  /** What the panels and renderer pages need besides the manifest. */
  const clientInfo = (g, { full = false } = {}) => ({
    ...listInfo(g),
    version: g.manifest.version ?? null,
    stepCount: g.manifest.stepCount ?? 1,
    file: g.file,
    // Its folder in the Library: the manifest may name one, else the folder under the graphics root
    // (`graphics/<category>/…`) or the paper-shaders root. Never derived a second time in a panel.
    category: g.manifest.v_category || (g.file.startsWith('paper-shaders/') ? 'paper-shaders' : g.file.split('/')[1] || 'other'),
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

  /**
   * Static animation duration for an action, from the manifest's `actionDurations`.
   * Following the graphics specification: an exact `playAction` step wins, then a step duration
   * without a `step`, then the action-level duration. 0 and -1 both mean "no progress".
   */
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


  // `hidden` and `names` follow their parameters (ograf/hidden, ograf/names); the library is rescanned when graphics change: uploads and API writes
  // (file events), or files copied in by hand (fs watch). Only a manifest or a folder can change the library; writing a
  // script, a thumbnail or another asset does not rescan every manifest.
  const isManifest = (p) => String(p ?? '').replaceAll('\\', '/').endsWith('.ograf.json');
  /** `name` is what the watcher of `dir` reports. A path that is gone may have been a folder of graphics. */
  const mayChangeLibrary = (dir, name) => {
    const rel = String(name);
    if (rel.split(/[\\/]/).some((part) => part.startsWith('.'))) return false;
    if (isManifest(rel)) return true;
    try {
      return !fs.lstatSync(path.join(dir, rel)).isFile();
    } catch {
      return true;
    }
  };
  const offs = [];
  let rescanTimer = null;
  const rescanSoon = () => {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(scan, 500);
  };
  async function startLibrary() {
    offs.push(
      kv.watch('ograf/hidden', (_k, v) => {
        hidden.clear();
        for (const id of Array.isArray(v) ? v : []) hidden.add(id);
        ctx.events.emit('graphics');
        ctx.events.emit('presets'); // a hidden graphic's factory presets leave the list
      }),
      kv.watch('ograf/names', (_k, v) => {
        names.clear();
        for (const [id, name] of Object.entries(v && typeof v === 'object' && !Array.isArray(v) ? v : {})) if (typeof name === 'string' && name.trim()) names.set(id, name.trim());
        ctx.events.emit('graphics');
        ctx.events.emit('presets'); // presets show their graphic's name
      }),
    );
    await scan();
    // A put of an asset is never a new or removed manifest; rename and delete may name a folder, so they always rescan.
    offs.push(ctx.files.onChange((e) => inGraphicsRoot(e?.path) && (e?.op === 'put' ? isManifest(e.path) : true) && rescanSoon()));
    for (const root of GRAPHICS_ROOTS) {
      try {
        await fsp.mkdir(root.dir, { recursive: true });
        const watcher = fs.watch(root.dir, { recursive: true }, (_ev, name) => name && mayChangeLibrary(root.dir, name) && rescanSoon());
        watcher.on('error', () => {});
        offs.push(() => watcher.close());
      } catch {
        /* recursive watching unavailable: the Rescan button still works */
      }
    }
  }
  function stopLibrary() {
    for (const off of offs) off?.();
    clearTimeout(rescanTimer);
  }

  return {
    graphics,
    hidden,
    names,
    nameOf,
    scan,
    visibleGraphics,
    getGraphic,
    absUrl,
    listInfo,
    clientInfo,
    defaults,
    presetData,
    adoptResult,
    actionDuration,
    startLibrary,
    stopLibrary,
  };
}
