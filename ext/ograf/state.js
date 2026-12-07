/**
 * OGraf state in KV: one key per thing an operator changes (the studio's state model, AGENTS.md). Pure ES module
 * shared by the backend, the renderer pages and the panels, so the key layout exists once.
 *
 *   channel/ograf/<r>                 renderer (channel) config { name, description?, width, height, frameRate,
 *                                       renderType, order? } — clients add/rename/remove channels by writing it
 *   ograf/<r>/<s>/graphic               graphic id; writing it loads that graphic on source <s> (a new key creates
 *                                       the source, a repeated write reloads it), deleting it clears the source
 *   ograf/<r>/<s>/layer                 integer draw order 0…999 (same number = exclusive slot)
 *   ograf/<r>/<s>/playing               true plays from the first step (a take), false stops
 *   ograf/<r>/<s>/visible               show/hide without stopping
 *   ograf/<r>/<s>/label                 display name (renaming that changes the key is the panel API's `rename`)
 *   ograf/<r>/<s>/transform             { x, y, w, h, rotation, opacity, crop }; null fits the frame
 *   ograf/<r>/<s>/data/<field>          one graphic data field (updateAction)
 *   ograf/<r>/<s>/link/<field>          a link: the KV key whose value feeds the field, as a string
 *                                       "<key>" or "<key>#<path>" ("lyrics/live#text", "media/program/live#file",
 *                                       "media/program/volume"); `$visible` shows/hides the source by the value's
 *                                       truthiness ("lyrics/live#visible"). A link survives clearing the source
 *   ograf/<r>/<s>/state                 OUTPUT (read-only): { graphicId, instanceId, name, step, stepAt, action,
 *                                       loadedAt, activeAt } — what is loaded, written by the backend only;
 *                                       stepAt is the hub time (ms) the step began
 *
 * <s> is the source key (a slug). Field names that are not key-safe are encoded: every character outside
 * [A-Za-z0-9_-] becomes `=` + its UTF-8 bytes in hex (`$visible` → `=24visible`).
 */
export const PARAMS = ['graphic', 'layer', 'playing', 'visible', 'label', 'transform'];

/** Renderer ids that would collide with other `ograf/<token>` keys. */
export const RESERVED_RENDERERS = new Set(['presets', 'renderers']);

const te = new TextEncoder();

export const encodeToken = (name) =>
  String(name).replace(/[^A-Za-z0-9_-]/g, (c) => [...te.encode(c)].map((b) => `=${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));

export function decodeToken(token) {
  try {
    return decodeURIComponent(String(token).replace(/=([0-9A-F]{2})/gi, '%$1'));
  } catch {
    return String(token);
  }
}

export const sourcePrefix = (rid, key) => `ograf/${rid}/${key}/`;
export const paramKey = (rid, key, param) => `ograf/${rid}/${key}/${param}`;
export const dataKey = (rid, key, field) => `ograf/${rid}/${key}/data/${encodeToken(field)}`;
export const linkKey = (rid, key, field) => `ograf/${rid}/${key}/link/${encodeToken(field)}`;

// ── links: "<kv key>" or "<kv key>#<path>" ──
const LINK_KEY_RE = /^[-_=.A-Za-z0-9]+(\/[-_=.A-Za-z0-9]+)*$/;
const LINK_PATH_RE = /^[^.#]+(\.[^.#]+)*$/;
// The same handful of link strings is parsed on every assembly and every renderer frame; the parse is pure
// and the result is never mutated, so it is cached (bounded, cleared when an operator edits many links).
const linkCache = new Map();

/** A link string → { key, path } (path '' = the whole value), or null when it is not one. */
export function parseLink(link) {
  if (typeof link !== 'string') return null;
  if (linkCache.has(link)) return linkCache.get(link);
  const at = link.indexOf('#');
  const key = (at < 0 ? link : link.slice(0, at)).trim();
  const path = at < 0 ? '' : link.slice(at + 1).trim();
  const parsed = !LINK_KEY_RE.test(key) || (at >= 0 && !LINK_PATH_RE.test(path)) ? null : { key, path };
  if (linkCache.size >= 512) linkCache.clear();
  linkCache.set(link, parsed);
  return parsed;
}

export const formatLink = (key, path = '') => (path ? `${key}#${path}` : key);

/** The value a link takes from its key's value: the whole value, or the dot path into a record (undefined if absent). */
export function resolveLink(value, path = '') {
  if (!path) return value;
  let v = value;
  for (const part of path.split('.')) {
    if (v == null || typeof v !== 'object') return undefined;
    v = v[part];
  }
  return v;
}

/**
 * The channel whose live record a link reads (`<ext>/<channel>/live…`, e.g. `media/program/live#file`),
 * or null. The extension id is deliberately not checked: any channel's live record is a timed
 * transport when its shape says so (`isMediaTransport` in public/media-channel.js).
 */
export function liveChannelOfLink(link) {
  const p = typeof link === 'string' ? parseLink(link) : link;
  const m = p && /^[^/]+\/([^/]+)\/live$/.exec(p.key);
  return m ? m[1] : null;
}

/**
 * The KV entries of one source, in write order (the read-only state last, so a reader that sees a new
 * instance id sees its graphic, data and layer with it).
 * @param {string} rid  @param {object} l  backend source record  @param {object} [links] field → link string
 */
export function sourceEntries(rid, l, links = null) {
  const out = [];
  const p = (param, value) => out.push([paramKey(rid, l.key, param), value]);
  p('graphic', l.graphicId);
  p('layer', l.layer);
  if (l.label) p('label', l.label);
  if (l.transform) p('transform', l.transform);
  for (const [field, value] of Object.entries(l.data ?? {})) {
    if (field === 'v_epochID' || value === undefined) continue; // runtime: the instance id
    out.push([dataKey(rid, l.key, field), value]);
  }
  for (const [field, link] of Object.entries(links ?? {})) out.push([linkKey(rid, l.key, field), link]);
  p('visible', l.visible !== false);
  p('playing', !!l.playing);
  p('state', {
    graphicId: l.graphicId,
    instanceId: l.instanceId,
    name: l.name ?? l.graphicId,
    step: l.step ?? null,
    stepAt: l.step == null ? null : (l.stepAt ?? null),
    action: l.action ?? null,
    loadedAt: l.loadedAt ?? 0,
    activeAt: l.activeAt ?? 0,
  });
  return out;
}

/** The entries of every link, including links of a key whose source was cleared. */
export function linkEntries(rid, links) {
  const out = [];
  for (const [key, row] of Object.entries(links ?? {})) for (const [field, link] of Object.entries(row ?? {})) out.push([linkKey(rid, key, field), link]);
  return out;
}

/**
 * Incremental assembler for one renderer: `update(key, value)` feeds one KV entry (undefined = deleted) and
 * `build(config)` produces the same view `assembleRenderer` did from a full entry map. A flush touches only the
 * rows whose keys changed — the key is split and its field decoded once per delivery, not per flush per consumer
 * (a renderer page and each panel watching it used to re-scan every key 60 times a second).
 *
 * The `data` object of an unchanged source stays the same reference, so a consumer can compare by identity; the
 * assembled state itself is cached until an entry or the config changes.
 */
export function createRendererAssembler(rid) {
  const prefix = `ograf/${rid}/`;
  const rows = new Map(); // source key → { key, fields: Map<kind, value>, data: Map<field, value>, dataVersion }
  const links = new Map(); // source key → { fields: Map<field, link string>, version, obj }
  let dirty = true;
  let lastConfig;
  let state = null;

  function update(key, value) {
    if (!key.startsWith(prefix)) return;
    const [s, kind, ...rest] = key.slice(prefix.length).split('/');
    if (!s || !kind) return;
    if (kind === 'link') {
      if (rest.length !== 1) return;
      if (value !== undefined && !parseLink(value)) return; // an invalid link is not part of the view
      const field = decodeToken(rest[0]);
      let row = links.get(s);
      if (value === undefined) {
        if (!row || !row.fields.delete(field)) return;
        row.version++;
        if (!row.fields.size) links.delete(s);
      } else {
        if (!row) links.set(s, (row = { fields: new Map(), version: 0 }));
        if (row.fields.get(field) === value) return;
        row.fields.set(field, value);
        row.version++;
      }
      dirty = true;
      return;
    }
    const isData = kind === 'data';
    if (isData ? rest.length !== 1 : rest.length !== 0) return;
    const field = isData ? decodeToken(rest[0]) : kind;
    let row = rows.get(s);
    if (value === undefined) {
      if (!row) return;
      const map = isData ? row.data : row.fields;
      if (!map.delete(field)) return;
      if (isData) row.dataVersion++;
      if (!row.fields.size && !row.data.size) rows.delete(s);
    } else {
      if (!row) rows.set(s, (row = { key: s, fields: new Map(), data: new Map(), dataVersion: 0 }));
      const map = isData ? row.data : row.fields;
      if (map.get(field) === value) return;
      map.set(field, value);
      if (isData) row.dataVersion++;
    }
    dirty = true;
  }

  /** The source's data object, reused while its fields and instance id are unchanged. */
  function dataOf(row, instanceId) {
    if (row.dataObj !== undefined && row.dataBuilt === row.dataVersion && row.dataInstance === instanceId) return row.dataObj;
    const data = {};
    for (const [field, value] of row.data) data[field] = value;
    data.v_epochID = instanceId; // the per-instance runtime id, as before
    row.dataObj = data;
    row.dataBuilt = row.dataVersion;
    row.dataInstance = instanceId;
    return data;
  }

  function build(config = null) {
    // Nothing delivered that affects the view: hand back a fresh container (consumers may sort `layers` in
    // place) but keep the assembled sources and the data objects they reference.
    if (!dirty && config === lastConfig) return state && { ...state, layers: [...state.layers] };
    const sources = {};
    const pending = [];
    for (const row of rows.values()) {
      const st = row.fields.get('state');
      const stateRecord = st && typeof st === 'object' ? st : null;
      if (!stateRecord?.instanceId) {
        const graphic = row.fields.get('graphic');
        if (typeof graphic === 'string' && graphic) {
          const data = {};
          for (const [field, value] of row.data) data[field] = value;
          pending.push({ key: row.key, graphic, data });
        }
        continue;
      }
      const layer = row.fields.get('layer');
      const graphicId = row.fields.get('graphic');
      const label = row.fields.get('label');
      const transform = row.fields.get('transform');
      sources[row.key] = {
        key: row.key,
        layer: Number.isInteger(layer) ? layer : 0,
        instanceId: stateRecord.instanceId,
        graphicId: stateRecord.graphicId ?? graphicId,
        name: stateRecord.name ?? stateRecord.graphicId ?? graphicId,
        data: dataOf(row, stateRecord.instanceId),
        playing: row.fields.get('playing') === true,
        step: stateRecord.step ?? null,
        stepAt: stateRecord.stepAt ?? null,
        action: stateRecord.action ?? null,
        ...(label ? { label } : {}),
        visible: row.fields.get('visible') !== false,
        activeAt: stateRecord.activeAt ?? 0,
        loadedAt: stateRecord.loadedAt ?? 0,
        ...(transform ? { transform } : {}),
      };
    }
    const linkView = {};
    for (const [s, row] of links) {
      // Same identity while unchanged, so a consumer can skip per-frame link work (renderer: media transport).
      if (row.built !== row.version) {
        const obj = {};
        for (const [field, link] of row.fields) obj[field] = link;
        row.obj = obj;
        row.built = row.version;
      }
      linkView[s] = row.obj;
    }
    lastConfig = config;
    dirty = false;
    state = {
      id: rid,
      name: config?.name ?? rid,
      ...(config?.description ? { description: config.description } : {}),
      width: config?.width ?? 1920,
      height: config?.height ?? 1080,
      frameRate: config?.frameRate ?? 50,
      renderType: config?.renderType === 'non-realtime' ? 'non-realtime' : 'realtime',
      layers: Object.values(sources).sort((a, b) => a.layer - b.layer),
      sources,
      links: linkView,
      pending,
    };
    return state;
  }

  return { update, build };
}

/**
 * Rebuild a renderer's state from its KV entries: `{ id, name, …config, layers, sources, links, pending }`.
 * `layers` is the ordered list (bottom → top) of loaded sources, `sources` the same keyed by source key,
 * `links` maps source key → field → link string, and `pending` lists keys that have parameters but nothing loaded
 * (a graphic written while the backend was down).
 * @param {string} rid  @param {Map<string, any>|Iterable} entries  key → value (keys under ograf/<rid>/)
 * @param {object|null} config  the instance record
 */
export function assembleRenderer(rid, entries, config = null) {
  const assembler = createRendererAssembler(rid);
  for (const [key, value] of entries) assembler.update(key, value);
  return assembler.build(config);
}

/**
 * Follow one renderer: fn(state | null) with the assembled state (null while the renderer does not exist).
 * Writes arriving together (a take writes several keys) are coalesced into one call. Assembly is incremental:
 * only the keys a delivery touched are re-read, so a fast linked value costs one row update per flush.
 * @param {{ watch(pattern, fn): () => void }} kv
 */
export function watchRendererState(kv, rid, fn, { delay = 16 } = {}) {
  const assembler = createRendererAssembler(rid);
  let config;
  let timer = 0;
  const flush = () => {
    timer = 0;
    fn(config ? assembler.build(config) : null);
  };
  const kick = () => {
    if (!timer) timer = setTimeout(flush, delay);
  };
  const offs = [
    kv.watch(`ograf/${rid}/**`, (key, value) => {
      assembler.update(key, value);
      kick();
    }),
    kv.watch(`channel/ograf/${rid}`, (_key, value) => {
      config = value ?? null;
      kick();
    }),
  ];
  return () => {
    clearTimeout(timer);
    for (const off of offs) off();
  };
}

/** The renderer list [{ id, …config }], ordered by `order`, then id. */
export const rendererList = (map) => [...map].map(([id, c]) => ({ ...c, id }));

/** Follow every renderer: fn([{ id, …config }]) (coalesced). */
export function watchRenderers(kv, fn, { delay = 0 } = {}) {
  const map = new Map();
  let timer = 0;
  const off = kv.watch('channel/ograf/*', (key, value) => {
    const id = key.slice('channel/ograf/'.length);
    if (value === undefined) map.delete(id);
    else map.set(id, value);
    if (!timer) timer = setTimeout(() => ((timer = 0), fn(rendererList(map))), delay);
  });
  return () => {
    clearTimeout(timer);
    off();
  };
}
