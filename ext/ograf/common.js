/**
 * Shared by the OGraf panels (browser, sources, inspector, compositor): API client, the shared selection,
 * field subjects, declared live-record link suggestions and styles. Panels of one page share this module
 * instance, so a source picked in Sources or the Compositor shows up in the Inspector right away.
 */
import { extensionTitle } from '@studio/extensions';
import { createStore, promptDialog } from '@studio/ui-kit';
import { linkRecords, onSchemasChange, schemaT } from '@studio/schemas';
import { dataKey, formatLink, linkKey, paramKey, parseLink, watchRenderers, watchRendererState } from './state.js';

export const RENDERER_PAGE = '/ext/ograf/renderer.html';

/** Sources of a renderer state, sorted bottom → top by their layer number (state.js assembleRenderer). */
export const sourcesOf = (state) => state?.layers ?? [];

function readPref(k) {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
// Selection shared by all OGraf panels on this page; the renderer preference is the one persisted bit.
export const selection = createStore(
  { renderer: readPref('ograf.renderer') ?? 'main', instanceId: null, graphicId: null },
  {
    onSet(value, patch) {
      if (!('renderer' in patch)) return;
      try {
        localStorage.setItem('ograf.renderer', value.renderer);
      } catch {
        /* private mode */
      }
    },
  },
);

/** The parameter key of one graphic field: anything written there (KV) updates the field. */
export const fieldAddress = (renderer, source, key) => dataKey(renderer, source, key);

export function ograf(ctx) {
  ctx.ui.injectCss('ograf-panels', CSS);
  // Owner operations are requests to the backend's NATS endpoints `ograf.<op>`. A rejection carries the
  // service error code in `.code` (400, 404, …); with no `.code` the backend is down or the bus offline.
  const api = (op, data = {}, timeout = 10_000) => ctx.bus.request(`ograf.${op}`, data, { timeout });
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
  ctx.bus.subscribe('event.ograf.graphics', () => {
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
  ctx.bus.subscribe('event.ograf.presets', () => loadPresets());
  ctx.bus.on?.('status', (s) => s === 'online' && loadPresets());

  // Link suggestions come from the read-only records extensions declare (public/schemas.js). A wildcard
  // record such as media.*.live is one per channel.<ext>.<id> record, and the live key follows that id;
  // a new presenter needs only its own manifest and catalog, never an OGraf change.
  const sourceSubs = new Set();
  const notifySources = () => {
    for (const fn of sourceSubs) fn();
  };
  const recordKeys = (rec) => {
    if (!rec.pattern.includes('*')) return [{ key: rec.pattern }];
    const keys = new Map(); // live key → the channel record that names it (null for a bare live key)
    const tokens = rec.pattern.split('.');
    if (tokens.length === 3 && tokens[1] === '*') {
      for (const { key: channelKey, value } of ctx.kv.entries(`channel.${rec.extId}.*`)) {
        const id = channelKey.slice(`channel.${rec.extId}.`.length);
        keys.set(`${tokens[0]}.${id}.${tokens[2]}`, value);
      }
    }
    for (const { key } of ctx.kv.entries(rec.pattern)) if (!keys.has(key)) keys.set(key, null);
    return [...keys].map(([key, channel]) => ({ key, channel }));
  };
  const allPresenters = () =>
    linkRecords().flatMap((rec) => {
      const translate = schemaT(rec.extId);
      const title = extensionTitle(rec.extId);
      return recordKeys(rec).map(({ key, channel }) => ({
        id: key,
        liveKey: key,
        label: rec.pattern.includes('*') && channel?.name ? `${title} · ${channel.name}` : title,
        fields: rec.fields.map((f) => ({ path: f.path, label: f.titleKey ? translate(f.titleKey) : f.title ?? f.path })),
        visibility: rec.visibility,
      }));
    });
  const recordWatches = new Set();
  const syncRecordWatches = () => {
    for (const rec of linkRecords()) {
      if (!rec.pattern.includes('*')) continue;
      for (const pattern of [rec.pattern, `channel.${rec.extId}.*`]) {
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
    /** Full manifest + URLs for one graphic (cached). */
    graphic(id) {
      if (!full.has(id)) full.set(id, api('graphic', { graphicId: id }).catch((err) => (full.delete(id), Promise.reject(err))));
      return full.get(id);
    },
    /** Live channel definitions: fn([{ id, name, width, height, frameRate, renderType }]) from the renderer
     *  instances (channel.ograf.<id>; the watch replays them, so no separate initial fetch is needed). The
     *  selection's renderer is kept valid: it names the channel that owns the selected source. */
    onRenderers: (fn) =>
      watchRenderers(ctx.kv, (list) => {
        if (list.length && !list.some((c) => c.id === selection.get().renderer)) selection.set({ renderer: list[0].id });
        fn(list);
      }),
    /** Add or edit a channel (an instance record), or remove it (cfg null). */
    putRenderer: (id, cfg) => put(`channel.ograf.${id}`, cfg ?? undefined),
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
    /** { link, key, path, presenter?, value? } feeding one source field, or null: `presenter`/`value` name the
     *  suggestion the link matches (`<liveKey>#<value>`), when it matches one. */
    linkOf(state, key, field) {
      const link = state?.links?.[key]?.[field];
      const p = parseLink(link);
      if (!p) return null;
      const s = allPresenters().find((x) => x.liveKey === p.key);
      return { link, ...p, ...(s ? { presenter: s, value: p.path } : {}) };
    },
    onLinks(fn) {
      sourceSubs.add(fn);
      // Links are source keys (ograf.<r>.<s>.link.<field>); declared live records add suggestions.
      const offLinks = ctx.kv.watch('ograf.*.*.link.*', () => sourceSubs.forEach((f) => f()));
      return () => {
        sourceSubs.delete(fn);
        offLinks();
      };
    },
    /** Feed one source field from a KV key: link "<key>#<path>" (null unlinks), a parameter write. */
    link(renderer, key, field, link) {
      return put(linkKey(renderer, key, field), link || undefined);
    },
    formatLink,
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

/** Copy text, with a toast. */
export async function copy(ctx, text) {
  try {
    await navigator.clipboard.writeText(text);
    ctx.toast?.(ctx.t('copied', { text }), 'info');
  } catch {
    await promptDialog({
      title: ctx.t('copyPrompt'),
      value: text,
      okLabel: ctx.t('common.ok'),
      cancelLabel: ctx.t('common.cancel'),
    });
  }
}

export const CSS = `
.og-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.og-scroll { flex:1; min-height:0; overflow:auto; }
.og-hint { padding:10px 8px; font-size:13px; color:var(--text-faint); }
.og-badge { font:700 10px/1 var(--sans); letter-spacing:.08em; text-transform:uppercase; padding:3px 5px; border-radius:0; background:var(--bg-deep); color:var(--text-faint); white-space:nowrap; }
.og-badge.live { background:var(--tally); color:#fff; }
.og-badge.preset { background:color-mix(in srgb, var(--accent) 24%, var(--bg-deep)); color:var(--text); }

/* browser */
.og-grid { --sc-min:150px; padding:4px; }
/* Rows view: one graphic per row, small thumbnail left, name + badge + add right. */
.og-grid.rows { grid-template-columns:1fr; gap:0; }
.og-grid.rows .og-card { flex-direction:row; align-items:center; contain-intrinsic-size:auto 64px; }
.og-grid.rows .og-thumb { flex:none; width:96px; }
.og-grid.rows .og-meta { flex:1; min-width:0; }
.og-card { cursor:pointer; content-visibility:auto; contain-intrinsic-size:auto 140px; outline:none; user-select:none; -webkit-user-select:none; }
.og-card:hover { border-color:var(--border-strong); }
.og-card:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.og-card.sel { border-color:var(--accent); }
/* Filtering keeps the card nodes (and their live thumbnail iframes); it only hides the non-matches. */
.og-card[hidden] { display:none; }
.og-thumb { position:relative; aspect-ratio:16/9; overflow:hidden; container-type:inline-size; background-color:#1b1d22;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Cpath fill='%2323262c' d='M0 0h8v8H0zM8 8h8v8H8z'/%3E%3C/svg%3E");
  background-size:16px 16px; }
.og-thumb.missing { display:grid; place-items:center; padding:8px; background:var(--bg-deep); color:var(--text-faint); font-size:11.5px; text-align:center; }
.og-thumb img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain;
  /* The card is the drag source, not the picture: without this, Safari starts a native image drag
     (or a text selection) instead of the card's HTML5 dragstart. */
  pointer-events:none; -webkit-user-drag:none; user-select:none; }
.og-thumb iframe { position:absolute; left:0; top:0; width:1920px; height:1080px; border:0; transform-origin:0 0; transform:scale(var(--og-s, .08)); pointer-events:none; }
/* the renderer document is light; a dark (or "normal" under a dark page) iframe would get an opaque white backdrop */
.og-thumb iframe, .og-canvas iframe { color-scheme:light; }
.og-meta { display:flex; align-items:center; gap:5px; padding:3px 5px; min-width:0; }
.og-name { flex:1; min-width:0; font-size:12px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* sources */
.og-row { position:relative; overflow:hidden; display:grid; grid-template-columns:28px auto auto 1fr auto; align-items:stretch; gap:1px; padding:0 0 0 2px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; outline:none; user-select:none; }
.og-row > :not(.og-progress) { position:relative; z-index:1; }
.og-row:hover { background:var(--panel-2); }
.og-row.sel { background:var(--select); }
.og-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.og-row.playing { background:color-mix(in srgb, var(--tally) 10%, transparent); }
.og-row.playing::after { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; background:var(--tally); z-index:2; pointer-events:none; }
.og-row.hidden .og-row-main, .og-row.hidden .og-layer-n { opacity:.45; }
/* Static action-duration progress behind the row content. */
.og-progress { position:absolute; inset:0; z-index:0; pointer-events:none; transform-origin:left;
  background:color-mix(in srgb, var(--accent) 16%, transparent); animation:og-action-progress linear forwards; }
@keyframes og-action-progress { from { transform:scaleX(1); } to { transform:scaleX(0); } }
.og-row.drop-same { outline:2px solid var(--accent); outline-offset:-2px; }
.og-row.drop-add { outline:2px dashed var(--accent); outline-offset:-2px; }
.og-row.dragging { opacity:.4; }
.og-layer-n { position:relative; cursor:text; display:flex; align-items:center; justify-content:flex-end; padding:0 4px; font:10.5px/1 var(--mono); color:var(--text-faint); text-align:right; font-variant-numeric:tabular-nums; }
.og-layer-n .inline-edit { position:absolute; left:0; top:50%; transform:translateY(-50%); width:36px; height:18px; min-width:0; padding:0 3px; font:10.5px/16px var(--mono); text-align:right; z-index:3; }
.og-row.grouped .og-layer-n { color:var(--text-dim); }
.og-row.playing .og-layer-n { color:var(--tally); }
.og-row-main { display:flex; flex-direction:column; justify-content:center; min-width:0; padding:3px 6px 3px 4px; }
.og-row-t { display:flex; align-items:center; gap:4px; min-width:0; font-size:13px; font-weight:600; white-space:nowrap; }
.og-row-name { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.og-warn { flex:none; display:grid; place-items:center; color:var(--warn); font-size:12px; cursor:help; }
.og-warn .sc-ico { width:11px; height:11px; }
.og-row-s { font-size:11.5px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.og-acts { display:flex; gap:1px; }
.og-act { width:24px; color:var(--text-dim); background:transparent; }
.og-row .sc-btn { height:auto; align-self:stretch; }
.og-act .sc-ico { width:13px; height:13px; }
.og-act:hover, .og-act:focus-visible { background:var(--header-2); color:var(--text); }
.og-act.on { color:var(--tally); }
/* Destructive row action: out of the way until the row is hovered, but focusable by keyboard. */
.og-act.del { opacity:0; transition:opacity .12s; }
.og-row:hover .og-act.del, .og-row:focus-visible .og-act.del, .og-act.del:focus-visible { opacity:1; }
@media (hover:none) { .og-act.del { opacity:1; } }
.og-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.og-drop { margin:4px; padding:8px; border:1px dashed var(--border-strong); border-radius:0; text-align:center; font-size:12.5px; color:var(--text-faint); }
.og-drop.over { border-color:var(--accent); color:var(--text); }

/* inspector */
.og-panel { --field-label: clamp(58px, 30%, 120px); }
.og-sec { padding:4px 6px 6px; border-bottom:1px solid var(--border); }
.og-sec-h { display:flex; align-items:center; gap:7px; font:700 9.5px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text-faint); margin-bottom:6px; }
/* Data fields use the shared compact label + control rows; the ⓘ carries the long schema text. */
.og-label { display:flex; align-items:center; gap:4px; font-size:12px; color:var(--text-dim); }
.og-label b { font-weight:600; color:var(--text); }
.og-addr { display:flex; align-items:stretch; gap:1px; min-width:0; }
.og-addr > .og-label { align-self:center; padding-right:5px; }
.og-addr > .og-mini { align-self:stretch; min-height:24px; padding:0 8px; }
.og-addr code { flex:1; min-width:0; font:11px var(--mono); color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.og-mini .sc-ico { width:11px; height:11px; }
.og-dialog { width:min(420px, calc(100vw - 32px)); max-height:calc(100vh - 48px); padding:0; border:1px solid var(--border-strong); border-radius:0;
  background:var(--panel); color:var(--text); }
.og-dialog::backdrop { background:#0008; }
.og-dialog-head { display:flex; align-items:baseline; gap:7px; padding:9px 10px 4px; }
.og-dialog-head h2 { margin:0; font-size:14px; }
.og-dialog-head span { color:var(--text-faint); font-size:12px; }
.og-dialog-body { max-height:60vh; overflow:auto; padding:4px 10px 8px; --field-label: clamp(58px, 30%, 120px); }
.og-dialog-actions { display:flex; justify-content:flex-end; gap:1px; padding:8px 10px 9px; border-top:1px solid var(--border); }
.og-mini.linked { color:var(--text); background:color-mix(in srgb, var(--ok) 15%, transparent); }
/* Linked data fields: the control cell stacks the manual control over the live-link badge, and the control
   dims and goes read-only while the owner keeps overwriting it. */
.og-field-control { display:flex; flex-direction:column; justify-content:center; min-width:0; }
.og-field-control.linked > :not(.og-link-badge) { opacity:.55; }
.og-link-badge { min-width:0; margin-top:1px; padding:1px 5px; border:0; border-top:1px solid var(--border); border-radius:0;
  background:color-mix(in srgb, var(--ok) 12%, transparent); color:var(--text); font:11px/1.45 var(--sans);
  text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:pointer; }
.og-link-badge[hidden] { display:none; }
.og-link-badge:hover, .og-link-badge:focus-visible { background:color-mix(in srgb, var(--ok) 24%, transparent); outline:none; }
/* Transform/Crop is a native disclosure: closed for a full-frame source, open when it has been moved/cropped
   or the operator opened it; the dot marks a non-default transform at a glance. */
.og-sec.og-collapsible > summary.og-sec-h { margin-bottom:0; padding:2px 0 4px; cursor:pointer; list-style:none; }
.og-sec.og-collapsible > summary.og-sec-h::-webkit-details-marker { display:none; }
.og-sec.og-collapsible > summary.og-sec-h::before { content:'▸'; font-size:10px; line-height:1; }
.og-sec.og-collapsible[open] > summary.og-sec-h::before { content:'▾'; }
.og-sec.og-collapsible[open] > summary.og-sec-h { margin-bottom:6px; }
.og-sec.og-collapsible > summary.og-sec-h:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.og-sec-dot { flex:none; width:5px; height:5px; border-radius:50%; background:var(--warn); }
.og-sec-dot[hidden] { display:none; }

/* compositor */
.og-comp { position:relative; flex:1; min-height:0; overflow:hidden; background:#0b0c0e; outline:none; }
.og-preview { height:100%; min-height:0; background:var(--panel-2); display:flex; align-items:center; justify-content:center; overflow:hidden; }
/* The frame is a checkerboard — the classic "this is transparent" indicator — and holds a full-resolution
   iframe scaled to fit. Theme font sizes are vw-based, so the iframe must stay at the renderer's real size. */
.og-frame { position:relative; flex:none; transform-origin:center center;
  background-color:#1b1d22;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24'%3E%3Cpath fill='%2323262c' d='M0 0h12v12H0zM12 12h12v12H12z'/%3E%3C/svg%3E");
  background-size:24px 24px; outline:1px solid var(--border); }
.og-frame iframe { position:absolute; inset:0; width:100%; height:100%; border:0; }
.og-frame iframe { color-scheme:light; } /* the renderer document is light; keep the iframe backdrop transparent */
.og-preview.solid .og-frame { background:#000; }
.og-canvas { position:absolute; transform-origin:0 0; outline:1px solid var(--border-strong); background:#000; }
.og-canvas iframe { position:absolute; inset:0; width:100%; height:100%; border:0; pointer-events:none; }
.og-overlay { position:absolute; inset:0; }
.og-overlay.dropping { outline:2px solid var(--accent); outline-offset:-2px; cursor: copy; }
.og-box { position:absolute; box-sizing:border-box; transform-origin:50% 50%; outline:1px dashed rgba(255,255,255,.18); cursor:move; }
.og-box.hidden { outline-color:rgba(255,255,255,.07); }
.og-box.sel { outline:calc(2px / var(--s)) solid var(--accent); z-index:1000 !important; }
.og-box .og-tag { position:absolute; left:0; top:0; transform:scale(calc(1 / var(--s))); transform-origin:0 0; font:600 12px var(--sans); background:rgba(0,0,0,.6); color:#fff; padding:1px 5px; white-space:nowrap; pointer-events:none; display:none; }
.og-box.sel .og-tag, .og-comp:hover .og-box:hover .og-tag { display:block; }
.og-h { position:absolute; width:calc(10px / var(--s)); height:calc(10px / var(--s)); background:var(--accent); border:calc(1px / var(--s)) solid #fff; box-sizing:border-box; display:none; }
.og-box.sel .og-h { display:block; }
.og-h[data-h=nw] { left:0; top:0; translate:-50% -50%; cursor:nwse-resize; } .og-h[data-h=n] { left:50%; top:0; translate:-50% -50%; cursor:ns-resize; }
.og-h[data-h=ne] { left:100%; top:0; translate:-50% -50%; cursor:nesw-resize; } .og-h[data-h=e] { left:100%; top:50%; translate:-50% -50%; cursor:ew-resize; }
.og-h[data-h=se] { left:100%; top:100%; translate:-50% -50%; cursor:nwse-resize; } .og-h[data-h=s] { left:50%; top:100%; translate:-50% -50%; cursor:ns-resize; }
.og-h[data-h=sw] { left:0; top:100%; translate:-50% -50%; cursor:nesw-resize; } .og-h[data-h=w] { left:0; top:50%; translate:-50% -50%; cursor:ew-resize; }
.og-h[data-h=rot] { left:50%; top:calc(-28px / var(--s)); translate:-50% -50%; border-radius:0; cursor:grab; }
.og-rotline { position:absolute; left:50%; top:calc(-28px / var(--s)); height:calc(28px / var(--s)); width:calc(1px / var(--s)); background:var(--accent); display:none; }
.og-box.sel .og-rotline { display:block; }
.og-guide { position:absolute; background:var(--accent); pointer-events:none; }
.og-safe { position:absolute; border:calc(1px / var(--s)) dashed rgba(255,214,10,.45); pointer-events:none; }
.og-dims { position:absolute; right:8px; bottom:6px; font:11.5px var(--mono); color:var(--text-faint); pointer-events:none; }
`;
