/**
 * Shared by the OGraf panels (browser, sources, compositor, preview) and the Inspector's source editor
 * (inspect/source.js): API client, the selection, field keys, declared live-record link suggestions and
 * styles. The selected source is the layout's selection (`ctx.selection`, kind `ograf.source`, channel = its
 * renderer), so a source picked in Sources or the Compositor opens in the Inspector of the same layout.
 */
import { linkRecords, linkTargets, onSchemasChange } from '@studio/schemas';
import { parseLink } from '@studio/link';
import { dataKey, linkKey, paramKey, watchRenderers, watchRendererState } from './state.js';

export const RENDERER_PAGE = '/ext/ograf/renderer.html';

/** Sources of a renderer state, sorted bottom → top by their layer number (state.js assembleRenderer). */
export const sourcesOf = (state) => state?.layers ?? [];

// The renderer new graphics load onto while no source is selected: a view preference of this browser (the
// one persisted bit), never the layout's selection, so an automatic fix-up cannot take the Inspector away.
// It is not panel state: nothing is kept at module scope, every panel reads the browser's value and follows
// the same event when another panel changes it.
const RENDERER_PREF_KEY = 'ograf.renderer';
const RENDERER_PREF_EVENT = 'ograf:renderer-pref';

function readRendererPref() {
  if (typeof localStorage === 'undefined') return 'main';
  try {
    return localStorage.getItem(RENDERER_PREF_KEY) || 'main';
  } catch {
    return 'main';
  }
}

function writeRendererPref(id) {
  try {
    localStorage.setItem(RENDERER_PREF_KEY, id);
  } catch {
    /* private mode */
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(RENDERER_PREF_EVENT, { detail: id }));
}

export const SOURCE_KIND = 'ograf.source';

/**
 * The OGraf view of a panel's layout selection: `get()` → `{ renderer, instanceId, graphicId }`, `set(patch)`
 * (merged; a patch with an instanceId selects that source, one that clears it drops the OGraf selection),
 * `on(fn)` after any OGraf selection or renderer change (released with the panel).
 */
export function ografSelection(ctx) {
  let pref = readRendererPref(); // this panel's view of the browser preference, kept in step by the event
  const get = () => {
    const s = ctx.selection.get('ograf');
    return s.kind === SOURCE_KIND ? { renderer: s.channel ?? pref, instanceId: s.id ?? null, graphicId: s.graphicId ?? null } : { renderer: pref, instanceId: null, graphicId: null };
  };
  return {
    get,
    set(patch = {}) {
      const next = { ...get(), ...patch };
      if (patch.renderer && patch.renderer !== pref) {
        pref = next.renderer;
        writeRendererPref(pref);
      }
      if (next.instanceId) ctx.selection.set({ kind: SOURCE_KIND, channel: next.renderer, id: next.instanceId, graphicId: next.graphicId ?? null });
      else if ('instanceId' in patch && ctx.selection.get('ograf').kind === SOURCE_KIND) ctx.selection.clear('ograf');
    },
    on(fn) {
      const offSel = ctx.selection.on((_cur, { ext }) => ext === 'ograf' && fn(get()));
      const onPref = (e) => {
        pref = e?.detail ?? readRendererPref();
        fn(get());
      };
      if (typeof window !== 'undefined') window.addEventListener(RENDERER_PREF_EVENT, onPref);
      const off = () => {
        offSel();
        if (typeof window !== 'undefined') window.removeEventListener(RENDERER_PREF_EVENT, onPref);
      };
      ctx.addDisposer?.(off);
      return off;
    },
  };
}

/** The parameter key of one graphic field: anything written there (KV) updates the field. */
export const fieldAddress = (renderer, source, key) => dataKey(renderer, source, key);

export function ograf(ctx) {
  ctx.ui.injectCss('ograf-panels', CSS);
  const selection = ografSelection(ctx);
  // Owner operations are requests to the backend's endpoints `ograf/<op>`. A rejection carries the
  // service error code in `.code` (400, 404, …); with no `.code` the backend is down or the bus offline.
  const api = (op, data = {}, timeout = 10_000) => ctx.bus.request(`ograf/${op}`, data, { timeout });
  const fail = (err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error');

  // graphics list (cached per panel, refreshed when the backend rescans)
  let graphics = null;
  const graphicSubs = new Set();
  const loadGraphics = async () => {
    try {
      graphics = await api('graphics');
      for (const fn of graphicSubs) fn(graphics);
    } catch (err) {
      graphics = graphics ?? [];
      for (const fn of graphicSubs) fn(graphics, err);
    }
  };
  ctx.bus.subscribe('event/ograf/graphics', () => {
    full.clear();
    loadGraphics();
  });
  ctx.bus.on?.('status', (s) => s === 'online' && loadGraphics());
  const full = new Map();

  // presets: factory (manifest) + user (KV), served by the backend as one list with resolved thumbnails
  let presets = null;
  const presetSubs = new Set();
  const loadPresets = async () => {
    try {
      presets = await api('presets');
      for (const fn of presetSubs) fn(presets);
    } catch (err) {
      presets = presets ?? [];
      for (const fn of presetSubs) fn(presets, err);
    }
  };
  ctx.bus.subscribe('event/ograf/presets', () => loadPresets());
  ctx.bus.on?.('status', (s) => s === 'online' && loadPresets());

  // Link suggestions come from the read-only records extensions declare; public/schemas.js resolves them to
  // concrete keys (a wildcard record such as media/*/live is one per channel), so a new presenter needs only
  // its own manifest and catalog, never an OGraf change.
  const sourceSubs = new Set();
  const notifySources = () => {
    for (const fn of sourceSubs) fn();
  };
  const allPresenters = () => linkTargets(ctx.kv);
  const recordWatches = new Set();
  const syncRecordWatches = () => {
    for (const rec of linkRecords()) {
      if (!rec.pattern.includes('*')) continue;
      for (const pattern of [rec.pattern, `channel/${rec.extId}/*`]) {
        if (recordWatches.has(pattern)) continue;
        recordWatches.add(pattern);
        ctx.kv.watch(pattern, notifySources);
      }
    }
  };
  syncRecordWatches();
  ctx.addDisposer?.(onSchemasChange(() => (syncRecordWatches(), notifySources())));
  /** Write one parameter (a plain value change: the backend applies it). */
  const put = (key, value) => (value === undefined ? ctx.kv.delete(key) : ctx.kv.put(key, value)).catch((err) => (fail(err), null));

  return {
    presenters: allPresenters,
    selection,

    api,
    fail,
    run: (op, data) => api(op, { renderer: selection.get().renderer, ...data }).catch((err) => (fail(err), null)),
    graphics: () => graphics,
    onGraphics(fn) {
      graphicSubs.add(fn);
      if (graphics) fn(graphics);
      else if (graphicSubs.size === 1) loadGraphics();
      return () => graphicSubs.delete(fn);
    },
    presets: () => presets ?? [],
    onPresets(fn) {
      presetSubs.add(fn);
      if (presets) fn(presets);
      else if (presetSubs.size === 1) loadPresets();
      return () => presetSubs.delete(fn);
    },
    presetSave: (data) => api('presetSave', data),
    presetDelete: (data) => api('presetDelete', data),
    graphicRename: (graphicId, name) => api('graphicRename', { graphicId, name }),
    graphicDelete: (graphicId) => api('graphicDelete', { graphicId }),
    /** Full manifest + URLs for one graphic (cached). */
    graphic(id) {
      if (!full.has(id)) full.set(id, api('graphic', { graphicId: id }).catch((err) => (full.delete(id), Promise.reject(err))));
      return full.get(id);
    },
    /** Live channel definitions: fn([{ id, name, width, height, frameRate, renderType }]) from the renderer
     *  instances (channel/ograf/<id>; the watch replays them, so no separate initial fetch is needed). The
     *  selection's renderer is kept valid: it names the channel that owns the selected source. */
    onRenderers: (fn) =>
      watchRenderers(ctx.kv, (list) => {
        if (list.length && !list.some((c) => c.id === selection.get().renderer)) selection.set({ renderer: list[0].id });
        fn(list);
      }),
    /** Add or edit a channel (an instance record), or remove it (cfg null). */
    putRenderer: (id, cfg) => put(`channel/ograf/${id}`, cfg ?? undefined),
    /** Live state of a renderer: (state) => … on every change (assembled from its keys, see ./state.js). */
    watchRenderer(rid, fn) {
      return watchRendererState(ctx.kv, rid, fn);
    },
    /** Write one source parameter: graphic, layer, playing, visible, label, transform. */
    set: (renderer, key, param, value) => put(paramKey(renderer, key, param), value),
    /** Write graphic data fields (one key each). */
    setData: (renderer, key, data) => Promise.all(Object.entries(data ?? {}).map(([field, value]) => put(dataKey(renderer, key, field), value))),
    /** Merge a transform patch into the source's transform and write it (null fits the frame). */
    setTransform(renderer, l, patch) {
      const value = patch === null ? null : { ...(l.transform ?? {}), ...patch, crop: { ...(l.transform?.crop ?? {}), ...(patch.crop ?? {}) } };
      // A drag writes many times a second: latest-wins (one write in flight per key).
      return (ctx.kv.set ?? ctx.kv.put)(paramKey(renderer, l.key, 'transform'), value).catch((err) => (fail(err), null));
    },
    /** The link string feeding one source field ("<key>" or "<key>#<path>"), or null. */
    linkOf(state, key, field) {
      return state?.links?.[key]?.[field] ?? null;
    },
    onLinks(fn) {
      sourceSubs.add(fn);
      // Links are source keys (ograf/<r>/<s>/link/<field>); declared live records add suggestions.
      const offLinks = ctx.kv.watch('ograf/*/*/link/*', () => sourceSubs.forEach((f) => f()));
      return () => {
        sourceSubs.delete(fn);
        offLinks();
      };
    },
    /** Feed one source field from a KV key: link "<key>#<path>" (null unlinks), a parameter write. */
    link(renderer, key, field, link) {
      return put(linkKey(renderer, key, field), link || undefined);
    },
    parseLink,
    /** Next free layer number above the highest one. */
    nextLayer: (state) => (sourcesOf(state).length ? Math.max(...sourcesOf(state).map((l) => l.layer)) + 1 : 1),
  };
}

/**
 * Thumbnail for a graphic or preset: its explicit thumbnail, or a lazily loaded live render with
 * `data` (a preset's params; omitted for a plain graphic, which uses the schema defaults).
 */
export function thumbnail(g, data = null, doc = document) {
  const box = doc.createElement('div');
  box.className = 'og-thumb';
  const live = () => {
    const q = new URLSearchParams({ thumb: g.id, main: g.mainUrl ?? '' });
    if (data && typeof data === 'object' && Object.keys(data).length) q.set('data', JSON.stringify(data));
    const f = doc.createElement('iframe');
    f.src = `${RENDERER_PAGE}?${q}`;
    f.loading = 'lazy';
    f.tabIndex = -1;
    f.title = '';
    f.setAttribute('aria-hidden', 'true');
    f.setAttribute('scrolling', 'no');
    return f;
  };
  if (g.thumbnailUrl) {
    const img = doc.createElement('img');
    img.src = g.thumbnailUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    // A stale/removed preset thumbnail falls back to the live render instead of an empty card.
    img.addEventListener('error', () => {
      img.remove();
      if (!box.childElementCount) box.append(live());
    }, { once: true });
    box.append(img);
  } else {
    box.append(live());
  }
  return box;
}

/** A Browser drag, whether it carries a plain graphic id or a preset payload. */
export const hasGraphicDrop = (e) =>
  ['application/x-ograf-preset', 'application/x-ograf-graphic'].some((type) => e.dataTransfer?.types?.includes(type));

/** Resolve a Browser drag into `{ graphic, data?, label? }`; null for anything else. */
export function draggedGraphic(e) {
  const raw = e.dataTransfer?.getData('application/x-ograf-preset');
  if (raw) {
    try {
      const p = JSON.parse(raw);
      if (p && typeof p.graphic === 'string' && p.graphic) {
        return {
          graphic: p.graphic,
          data: p.data && typeof p.data === 'object' ? p.data : {},
          ...(typeof p.name === 'string' && p.name ? { label: p.name } : {}),
        };
      }
    } catch {
      /* a malformed drag falls back to the graphic type below */
    }
  }
  const id = e.dataTransfer?.getData('application/x-ograf-graphic');
  return id ? { graphic: id } : null;
}

/** Copy text, with a toast. No dialog: a refused clipboard API falls back to a selected textarea. */
export async function copy(ctx, text) {
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast?.(ctx.t('copied', { text }), 'info');
    return;
  } catch {
    /* not allowed (insecure context, permission): fall through */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  ctx.toast?.(ok ? ctx.t('copied', { text }) : ctx.t('copyFailed', { text }), ok ? 'info' : 'warn');
}

export const CSS = `
/* Panel roots are .sc-view and bodies .sc-scroll (styles.css kit); these are OGraf's own modifiers on top. */
.og-panel { --field-label: clamp(58px, 30%, 120px); outline: none; }
.og-form-acts { display: flex; gap: 1px; }
.og-badge { font: 700 10px/1 var(--sans); letter-spacing: .08em; text-transform: uppercase; padding: 3px 5px; background: var(--bg-deep); color: var(--text-faint); white-space: nowrap; }
.og-badge.preset { background: color-mix(in srgb, var(--accent) 24%, var(--bg-deep)); color: var(--text); }
/* Icon-only buttons inside rows and cards: transparent until hovered, so the row or card is the hit area. */
.og-act { background: transparent; color: var(--text-dim); }
.og-act:hover, .og-act:focus-visible { background: var(--header-2); color: var(--text); }
.og-act.on { color: var(--tally); }
/* Destructive hold action: out of the way until its row or card is hovered, but focusable by keyboard. */
.og-act.del { opacity: 0; transition: opacity .12s; }
.og-row:hover .og-act.del, .og-row:focus-visible .og-act.del,
.og-card:hover .og-act.del, .og-card:focus-visible .og-act.del, .og-act.del:focus-visible { opacity: 1; }
@media (hover: none) { .og-act.del { opacity: 1; } }
.og-act.del:hover { background: color-mix(in srgb, var(--err) 30%, transparent); color: var(--text); }
.og-mini .sc-ico { width: 11px; height: 11px; }
.og-mini.linked { color: var(--text); background: color-mix(in srgb, var(--ok) 15%, transparent); }
.og-drop { margin: 4px; padding: 8px; border: 1px dashed var(--border-strong); text-align: center; font-size: 12.5px; color: var(--text-faint); }
.og-drop.over { border-color: var(--accent); color: var(--text); }

/* transparency checkerboard: the keyed graphic has no background, so the indicator is two neutral greys */
.og-thumb, .og-frame { background-image: conic-gradient(var(--header) 25%, var(--panel) 0 50%, var(--header) 0 75%, var(--panel) 0); }

/* browser */
.og-grid { padding: 4px; }
/* Rows view: one graphic per row, small thumbnail left, name + badge + actions right. */
.og-grid.rows { grid-template-columns: 1fr; gap: 0; }
.og-grid.rows .og-card { flex-direction: row; align-items: center; contain-intrinsic-size: auto 64px; }
.og-grid.rows .og-thumb { flex: none; width: 96px; }
.og-grid.rows .og-meta { flex: 1; min-width: 0; }
.og-card { cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 140px; outline: none; user-select: none; -webkit-user-select: none; }
.og-card:hover { border-color: var(--border-strong); }
.og-card:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.og-card.sel { border-color: var(--accent); }
/* Filtering keeps the card nodes (and their live thumbnail iframes); it only hides the non-matches.
   .sc-card is a flex box, so its own display would beat the [hidden] attribute without this rule. */
.og-card[hidden] { display: none; }
.og-name { flex: 1; min-width: 0; }
.og-thumb { position: relative; aspect-ratio: 16/9; overflow: hidden; container-type: inline-size; background-size: 16px 16px; }
.og-thumb.missing { display: grid; place-items: center; padding: 8px; background: var(--bg-deep); color: var(--text-faint); font-size: 11.5px; text-align: center; }
.og-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
  /* The card is the drag source, not the picture: without this, Safari starts a native image drag
     (or a text selection) instead of the card's HTML5 dragstart. */
  pointer-events: none; -webkit-user-drag: none; user-select: none; }
.og-thumb iframe { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; border: 0; transform-origin: 0 0; transform: scale(var(--og-s, .08)); pointer-events: none; }
/* the renderer document is light; a dark (or "normal" under a dark page) iframe would get an opaque white backdrop */
.og-thumb iframe, .og-canvas iframe, .og-frame iframe { color-scheme: light; }

/* sources */
.og-row { gap: 1px; padding: 0 0 0 2px; }
.og-row > :not(.og-progress) { position: relative; z-index: 1; }
.og-row.drop-same { outline: 2px solid var(--accent); outline-offset: -2px; }
.og-row.drop-add { outline: 2px dashed var(--accent); outline-offset: -2px; }
.og-row.dragging { opacity: .4; }
.og-row.grouped .og-layer-n { color: var(--text-dim); }
.og-row.is-live .og-layer-n { color: var(--tally); }
.og-layer-n { position: relative; flex: none; width: 28px; cursor: text; display: flex; align-items: center; justify-content: flex-end; padding: 0 4px; font: 10.5px/1 var(--mono); color: var(--text-faint); text-align: right; font-variant-numeric: tabular-nums; }
.og-layer-n .inline-edit { position: absolute; left: 0; top: 50%; transform: translateY(-50%); width: 36px; height: 18px; min-width: 0; padding: 0 3px; font: 10.5px/16px var(--mono); text-align: right; z-index: 3; }
.og-row-t { display: flex; align-items: center; gap: 4px; min-width: 0; }
.og-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.og-warn { flex: none; display: grid; place-items: center; color: var(--warn); font-size: 12px; cursor: help; }
.og-warn .sc-ico { width: 11px; height: 11px; }
/* Static action-duration progress behind the row content. */
.og-progress { position: absolute; inset: 0; z-index: 0; pointer-events: none; transform-origin: left;
  background: color-mix(in srgb, var(--accent) 16%, transparent); animation: og-action-progress linear forwards; }
@keyframes og-action-progress { from { transform: scaleX(1); } to { transform: scaleX(0); } }

/* inspector */
.og-sec-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--warn); }
.og-sec-dot[hidden] { display: none; }
.og-sub { margin: 8px 0 4px; }
.og-chev { display: grid; place-items: center; transition: transform .12s; }
/* Transform/Crop is a native disclosure: closed for a full-frame source, open when it has been moved/cropped
   or the operator opened it; the dot marks a non-default transform at a glance. */
.og-collapsible > summary.sc-sec-h { margin-bottom: 0; padding: 2px 0 4px; cursor: pointer; list-style: none; }
.og-collapsible > summary::-webkit-details-marker { display: none; }
.og-collapsible[open] > summary.sc-sec-h { margin-bottom: 6px; }
.sc-inspector .og-collapsible[open] > summary.sc-sec-h { margin-bottom: 0; }
.og-collapsible[open] > summary .og-chev { transform: rotate(90deg); }
.og-collapsible > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

/* compositor and preview */
.og-comp { position: relative; flex: 1; min-height: 0; overflow: hidden; background: var(--bg-deep); outline: none; }
.og-preview { height: 100%; min-height: 0; background: var(--panel-2); display: flex; align-items: center; justify-content: center; overflow: hidden; }
/* The frame holds a full-resolution iframe scaled to fit. Theme font sizes are vw-based, so the iframe must
   stay at the renderer's real size. Solid mode and the canvas are the output's own black, not chrome. */
.og-frame { position: relative; flex: none; transform-origin: center center; background-size: 24px 24px; outline: 1px solid var(--border); }
.og-frame iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
.og-preview.solid .og-frame { background: black; }
.og-canvas { position: absolute; transform-origin: 0 0; outline: 1px solid var(--border-strong); background: black; }
.og-canvas iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; pointer-events: none; }
.og-overlay { position: absolute; inset: 0; }
.og-overlay.dropping { outline: 2px solid var(--accent); outline-offset: -2px; cursor: copy; }
.og-box { position: absolute; box-sizing: border-box; transform-origin: 50% 50%; outline: 1px dashed color-mix(in srgb, var(--text) 18%, transparent); cursor: move; }
.og-box.hidden { outline-color: color-mix(in srgb, var(--text) 7%, transparent); }
.og-box.sel { outline: calc(2px / var(--s)) solid var(--accent); z-index: 1000 !important; }
.og-box .og-tag { position: absolute; left: 0; top: 0; transform: scale(calc(1 / var(--s))); transform-origin: 0 0; font: 600 12px var(--sans); background: color-mix(in srgb, var(--bg-deep) 70%, transparent); color: var(--text); padding: 1px 5px; white-space: nowrap; pointer-events: none; display: none; }
.og-box.sel .og-tag, .og-comp:hover .og-box:hover .og-tag { display: block; }
.og-h { position: absolute; width: calc(10px / var(--s)); height: calc(10px / var(--s)); background: var(--accent); border: calc(1px / var(--s)) solid var(--text); box-sizing: border-box; display: none; }
.og-box.sel .og-h { display: block; }
.og-h[data-h=nw] { left: 0; top: 0; translate: -50% -50%; cursor: nwse-resize; } .og-h[data-h=n] { left: 50%; top: 0; translate: -50% -50%; cursor: ns-resize; }
.og-h[data-h=ne] { left: 100%; top: 0; translate: -50% -50%; cursor: nesw-resize; } .og-h[data-h=e] { left: 100%; top: 50%; translate: -50% -50%; cursor: ew-resize; }
.og-h[data-h=se] { left: 100%; top: 100%; translate: -50% -50%; cursor: nwse-resize; } .og-h[data-h=s] { left: 50%; top: 100%; translate: -50% -50%; cursor: ns-resize; }
.og-h[data-h=sw] { left: 0; top: 100%; translate: -50% -50%; cursor: nesw-resize; } .og-h[data-h=w] { left: 0; top: 50%; translate: -50% -50%; cursor: ew-resize; }
.og-h[data-h=rot] { left: 50%; top: calc(-28px / var(--s)); translate: -50% -50%; border-radius: 0; cursor: grab; }
.og-rotline { position: absolute; left: 50%; top: calc(-28px / var(--s)); height: calc(28px / var(--s)); width: calc(1px / var(--s)); background: var(--accent); display: none; }
.og-box.sel .og-rotline { display: block; }
.og-guide { position: absolute; background: var(--accent); pointer-events: none; }
.og-safe { position: absolute; border: calc(1px / var(--s)) dashed color-mix(in srgb, var(--warn) 45%, transparent); pointer-events: none; }
.og-dims { position: absolute; right: 8px; bottom: 6px; font: 11.5px var(--mono); color: var(--text-faint); pointer-events: none; }
`;

