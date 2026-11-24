/**
 * Shared by the OGraf panels (browser, sources, inspector, compositor): API client, the shared selection,
 * field subjects, lyrics/Bible links and styles. Panels of one page share this module instance, so a
 * source picked in Sources or the Compositor shows up in the Inspector right away.
 */
import { mediaPresenterSource } from '@studio/media-channel';
import { apiFetch } from '@studio/http';
import { PRESENTERS } from './presenters.js';

export const RENDERER_PAGE = '/ext/ograf/renderer.html';

/** Sources of a renderer state, sorted bottom → top by their layer number. Accepts the keyed `sources` map and the legacy array. */
export const sourcesOf = (state) => {
  const rows = Array.isArray(state?.layers) ? state.layers : Object.values(state?.sources ?? state?.layers ?? {});
  return [...rows].sort((a, b) => a.layer - b.layer);
};

// ── selection shared by all OGraf panels on this page ──
const sel = { renderer: readPref('ograf.renderer') ?? 'main', instanceId: null, graphicId: null };
const selSubs = new Set();
function readPref(k) {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
export const selection = {
  get: () => ({ ...sel }),
  set(patch) {
    Object.assign(sel, patch);
    if ('renderer' in patch) {
      try {
        localStorage.setItem('ograf.renderer', sel.renderer);
      } catch {
        /* private mode */
      }
    }
    for (const fn of selSubs) fn({ ...sel });
  },
  on(fn) {
    selSubs.add(fn);
    return () => selSubs.delete(fn);
  },
};

/** Subject of one graphic field: anything published there (a plain value) updates the field. */
export const fieldSubject = (renderer, source, key) => `ograf.${renderer}.${source}.data.${String(key).replace(/[^\w-]/g, '_')}`;

/** Presenter descriptors whose values a source field can take (the OGraf backend applies them). */
export { PRESENTERS };

export function ograf(ctx) {
  ctx.presenter?.injectCss?.('ograf-panels', CSS);
  // The panel op-dispatch over HTTP at /ograf/v1/panel/*: reads (graphics, graphic) are GET, commands
  // (load/play/transform/…) are POST with the op's data as the JSON body. Response shapes are unchanged
  // from the old request/reply. Errors carry the HTTP status in `.code`/`.status` (see @studio/http).
  const api = async (op, data = {}, timeout = 10_000) => {
    const base = '/ograf/v1/panel';
    if (op === 'graphic') return apiFetch(`${base}/graphic/${encodeURIComponent(data.graphicId ?? '')}`, { timeout });
    if (op === 'graphics') return apiFetch(`${base}/graphics`, { timeout });
    if (op === 'presets') return apiFetch(`${base}/presets`, { timeout });
    return apiFetch(`${base}/${encodeURIComponent(op)}`, { method: 'POST', body: data, timeout });
  };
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
  ctx.bus.subscribe('ograf.graphics.changed', () => {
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
  ctx.bus.subscribe('ograf.presets.changed', () => loadPresets());
  ctx.bus.on?.('status', (s) => s === 'online' && loadPresets());

  // Media channels are presenters owned by the media extension; the Inspector lists them with
  // Lyrics and the Bible. Source links are stored on the renderer state, not in presenter lists.
  let mediaChannels = [];
  const sourceSubs = new Set();
  const allPresenters = () => [...PRESENTERS, ...mediaChannels.map(mediaPresenterSource)];
  ctx.kv.watch('config.media.channels', (_k, v) => {
    mediaChannels = (Array.isArray(v) ? v : [])
      .filter((c) => c && typeof c.id === 'string' && c.id)
      .map((c) => ({ id: c.id, name: c.name ?? c.id, kind: c.kind ?? 'any' }));
    for (const fn of sourceSubs) fn();
  });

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
    /** Live channel definitions: fn([{ id, name, width, height, frameRate }]) on every config change
     *  (the watch replays the current value, so no separate initial fetch is needed). The selection's
     *  renderer is kept valid: it names the channel that owns the selected source, not a per-panel view. */
    onRenderers: (fn) =>
      ctx.kv.watch('config.ograf.renderers', (_k, v) => {
        const list = Array.isArray(v) ? v : [];
        if (list.length && !list.some((c) => c.id === sel.renderer)) selection.set({ renderer: list[0].id });
        fn(list);
      }),
    /** Live state of a renderer: (state) => … on every change. */
    watchRenderer(rid, fn) {
      return ctx.kv.watch(`ograf.renderers.${rid}`, (_k, v) => fn(v ?? null));
    },
    /** { source, value } feeding one source field, or null. */
    linkOf(state, key, field) {
      const l = state?.links?.[key]?.[field];
      return l ? { source: l.presenter, value: l.value } : null;
    },
    onLinks(fn) {
      sourceSubs.add(fn);
      // Links live on the renderer state and the media channel list names the available presenters.
      const offRenderers = ctx.kv.watch('ograf.renderers.>', () => sourceSubs.forEach((f) => f()));
      return () => {
        sourceSubs.delete(fn);
        offRenderers();
      };
    },
    /** Feed one source field from presenter.value (null presenter unlinks). */
    link(renderer, key, field, presenter, value) {
      return api('link', { renderer, key, field, presenter, value }).catch((err) => (fail(err), null));
    },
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
    prompt(ctx.t('copyPrompt'), text);
  }
}

export const CSS = `
.og-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.og-scroll { flex:1; min-height:0; overflow:auto; }
.og-hint { padding:14px 12px; font-size:12px; color:var(--text-faint); }
.og-badge { font:700 9px/1 var(--sans); letter-spacing:.08em; text-transform:uppercase; padding:3px 5px; border-radius:3px; background:var(--bg-deep); color:var(--text-faint); white-space:nowrap; }
.og-badge.live { background:var(--tally); color:#fff; }
.og-badge.preset { background:color-mix(in srgb, var(--accent) 24%, var(--bg-deep)); color:var(--text); }

/* browser */
.og-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:8px; padding:8px; }
/* Rows view: one graphic per row, small thumbnail left, name + badge + add right. */
.og-grid.rows { grid-template-columns:1fr; gap:4px; }
.og-grid.rows .og-card { flex-direction:row; align-items:center; contain-intrinsic-size:auto 64px; }
.og-grid.rows .og-thumb { flex:none; width:96px; }
.og-grid.rows .og-meta { flex:1; min-width:0; }
.og-card { display:flex; flex-direction:column; border:1px solid var(--border); border-radius:5px; background:var(--panel-2); cursor:pointer; overflow:hidden;
  content-visibility:auto; contain-intrinsic-size:auto 140px; outline:none; user-select:none; -webkit-user-select:none; }
.og-card:hover { border-color:var(--border-strong); }
.og-card:focus-visible { box-shadow:0 0 0 2px var(--accent); }
.og-card.sel { border-color:var(--accent); box-shadow:0 0 0 1px var(--accent); }
.og-thumb { position:relative; aspect-ratio:16/9; overflow:hidden; background:repeating-conic-gradient(#1b1d22 0 25%, #23262c 0 50%) 0 0/16px 16px; container-type:inline-size; }
.og-thumb.missing { display:grid; place-items:center; padding:8px; background:var(--bg-deep); color:var(--text-faint); font-size:10.5px; text-align:center; }
.og-thumb img { position:absolute; inset:0; width:100%; height:100%; object-fit:contain;
  /* The card is the drag source, not the picture: without this, Safari starts a native image drag
     (or a text selection) instead of the card's HTML5 dragstart. */
  pointer-events:none; -webkit-user-drag:none; user-select:none; }
.og-thumb iframe { position:absolute; left:0; top:0; width:1920px; height:1080px; border:0; transform-origin:0 0; transform:scale(var(--og-s, .08)); pointer-events:none; }
/* the renderer document is light; a dark (or "normal" under a dark page) iframe would get an opaque white backdrop */
.og-thumb iframe, .og-canvas iframe { color-scheme:light; }
.og-meta { display:flex; align-items:center; gap:6px; padding:5px 7px; min-width:0; }
.og-name { flex:1; min-width:0; font-size:11.5px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* sources */
.og-row { position:relative; overflow:hidden; display:grid; grid-template-columns:18px auto auto 1fr auto; align-items:center; gap:6px; padding:5px 8px 5px 2px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; outline:none; user-select:none; }
.og-row > :not(.og-progress) { position:relative; z-index:1; }
.og-row:hover { background:var(--panel-2); }
.og-row.sel { background:var(--select); }
.og-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.og-row.playing { box-shadow:inset 4px 0 0 var(--tally); background:color-mix(in srgb, var(--tally) 10%, transparent); }
.og-row.hidden .og-row-main, .og-row.hidden .og-layer-n { opacity:.45; }
/* Static action-duration progress behind the row content. */
.og-progress { position:absolute; inset:0; z-index:0; pointer-events:none; transform-origin:left;
  background:color-mix(in srgb, var(--accent) 16%, transparent); animation:og-action-progress linear forwards; }
@keyframes og-action-progress { from { transform:scaleX(1); } to { transform:scaleX(0); } }
.og-row.drop-same { outline:2px solid var(--accent); outline-offset:-2px; }
.og-row.drop-add { outline:2px dashed var(--accent); outline-offset:-2px; }
.og-row.dragging { opacity:.4; }
.og-layer-n { position:relative; cursor:text; font:9.5px/1 var(--mono); color:var(--text-faint); text-align:right; font-variant-numeric:tabular-nums; }
.og-layer-n .inline-edit { position:absolute; left:0; top:50%; transform:translateY(-50%); width:36px; height:18px; min-width:0; padding:0 3px; font:9.5px/16px var(--mono); text-align:right; z-index:3; }
.og-row.grouped .og-layer-n { color:var(--text-dim); }
.og-row.playing .og-layer-n { color:var(--tally); }
.og-row-main { min-width:0; }
.og-row-t { display:flex; align-items:center; gap:4px; min-width:0; font-size:12.5px; font-weight:600; white-space:nowrap; }
.og-row-name { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.og-warn { flex:none; color:var(--warn); font-size:11px; cursor:help; }
.og-row-s { font-size:10.5px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.og-acts { display:flex; gap:2px; }
.og-act { all:unset; width:22px; height:22px; display:grid; place-items:center; border-radius:3px; color:var(--text-dim); cursor:pointer; font-size:12px; }
.og-act:hover, .og-act:focus-visible { background:var(--header-2); color:var(--text); }
.og-act.on { color:var(--tally); }
/* Destructive row action: out of the way until the row is hovered, but focusable by keyboard. */
.og-act.del { opacity:0; transition:opacity .12s; }
.og-row:hover .og-act.del, .og-row:focus-visible .og-act.del, .og-act.del:focus-visible { opacity:1; }
@media (hover:none) { .og-act.del { opacity:1; } }
.og-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.og-drop { margin:8px; padding:14px; border:1px dashed var(--border-strong); border-radius:5px; text-align:center; font-size:11.5px; color:var(--text-faint); }
.og-drop.over { border-color:var(--accent); color:var(--text); }

/* inspector */
.og-sec { padding:8px 10px 10px; border-bottom:1px solid var(--border); }
.og-sec-h { display:flex; align-items:center; gap:8px; font:700 9px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text-faint); margin-bottom:8px; }
/* Data fields use the cue editor's compact label + control rows; the ⓘ carries the long schema text. */
.og-field { display:grid; grid-template-columns:clamp(58px, 30%, 120px) minmax(0,1fr) auto; gap:4px 6px; margin-bottom:6px; align-items:center; }
.og-field > .og-label { grid-column:auto; margin:0; min-width:0; white-space:normal; overflow-wrap:anywhere; }
.og-field > input, .og-field > select, .og-field > textarea, .og-field > .og-inline, .og-field > div:not(.picker) { width:100%; min-width:0; }
.og-label { display:flex; align-items:center; gap:4px; font-size:11px; color:var(--text-dim); }
.og-label b { font-weight:600; color:var(--text); }
@container (max-width: 300px) {
  .og-field { grid-template-columns:minmax(0,1fr) auto; gap:2px 6px; }
  .og-field > .og-label { grid-column:1 / -1; margin-bottom:1px; }
}
.og-in { box-sizing:border-box; width:100%; min-height:24px; padding:3px 6px; border-radius:3px; border:1px solid var(--border); background:var(--bg-deep); color:var(--text); font:12px var(--sans); }
.og-in:focus { outline:none; border-color:var(--accent); }
textarea.og-in { min-height:56px; resize:vertical; font-family:var(--sans); }
.og-in.color { padding:0 2px; width:44px; }
.og-inline { display:flex; gap:4px; align-items:center; }
.og-addr { display:flex; align-items:center; gap:4px; min-width:0; }
.og-addr code { flex:1; min-width:0; font:10px var(--mono); color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.og-mini { all:unset; font:10px var(--sans); padding:1px 5px; border-radius:3px; color:var(--text-faint); border:1px solid var(--border); cursor:pointer; white-space:nowrap; }
.og-mini:hover, .og-mini:focus-visible { color:var(--text); border-color:var(--border-strong); }
.og-dialog { width:min(420px, calc(100vw - 32px)); max-height:calc(100vh - 48px); padding:0; border:1px solid var(--border-strong); border-radius:6px;
  background:var(--panel); color:var(--text); box-shadow:0 18px 60px #000a; }
.og-dialog::backdrop { background:#0008; }
.og-dialog-head { display:flex; align-items:baseline; gap:8px; padding:12px 14px 6px; }
.og-dialog-head h2 { margin:0; font-size:14px; }
.og-dialog-head span { color:var(--text-faint); font-size:11px; }
.og-dialog-body { max-height:60vh; overflow:auto; padding:6px 14px 10px; }
.og-dialog-actions { display:flex; justify-content:flex-end; gap:8px; padding:10px 14px 12px; border-top:1px solid var(--border); }
.og-dialog-actions button { min-height:26px; padding:3px 10px; border-radius:4px; border:1px solid var(--border-strong); background:var(--panel-2); color:var(--text); cursor:pointer; }
.og-dialog-actions button.primary { border-color:var(--accent); background:var(--accent); color:#fff; }
.og-mini.linked { color:#bfe9cf; border-color:color-mix(in srgb, var(--ok) 60%, transparent); background:color-mix(in srgb, var(--ok) 15%, transparent); }
.og-grid2 { display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; }
.og-grid2 label { display:grid; gap:2px; font-size:10px; color:var(--text-faint); }

/* compositor */
.og-comp { position:relative; flex:1; min-height:0; overflow:hidden; background:#0b0c0e; outline:none; }
.og-preview { height:100%; min-height:0; background:var(--panel-2); display:flex; align-items:center; justify-content:center; overflow:hidden; }
/* The frame is a checkerboard — the classic "this is transparent" indicator — and holds a full-resolution
   iframe scaled to fit. Theme font sizes are vw-based, so the iframe must stay at the renderer's real size. */
.og-frame { position:relative; flex:none; transform-origin:center center;
  background:repeating-conic-gradient(#1b1d22 0 25%, #23262c 0 50%) 0 0/24px 24px; box-shadow:0 0 0 1px var(--border); }
.og-frame iframe { position:absolute; inset:0; width:100%; height:100%; border:0; }
.og-frame iframe { color-scheme:light; } /* the renderer document is light; keep the iframe backdrop transparent */
.og-preview.solid .og-frame { background:#000; }
.og-canvas { position:absolute; transform-origin:0 0; box-shadow:0 0 0 1px #2c2f36; background:#000; }
.og-canvas iframe { position:absolute; inset:0; width:100%; height:100%; border:0; pointer-events:none; }
.og-overlay { position:absolute; inset:0; }
.og-overlay.dropping { box-shadow: inset 0 0 0 2px var(--accent); cursor: copy; }
.og-box { position:absolute; box-sizing:border-box; transform-origin:50% 50%; outline:1px dashed rgba(255,255,255,.18); cursor:move; }
.og-box.hidden { outline-color:rgba(255,255,255,.07); }
.og-box.sel { outline:calc(2px / var(--s)) solid #e33; z-index:1000 !important; }
.og-box .og-tag { position:absolute; left:0; top:0; transform:scale(calc(1 / var(--s))); transform-origin:0 0; font:600 11px var(--sans); background:rgba(0,0,0,.6); color:#fff; padding:1px 5px; white-space:nowrap; pointer-events:none; display:none; }
.og-box.sel .og-tag, .og-comp:hover .og-box:hover .og-tag { display:block; }
.og-h { position:absolute; width:calc(10px / var(--s)); height:calc(10px / var(--s)); background:#e33; border:calc(1px / var(--s)) solid #fff; box-sizing:border-box; display:none; }
.og-box.sel .og-h { display:block; }
.og-h[data-h=nw] { left:0; top:0; translate:-50% -50%; cursor:nwse-resize; } .og-h[data-h=n] { left:50%; top:0; translate:-50% -50%; cursor:ns-resize; }
.og-h[data-h=ne] { left:100%; top:0; translate:-50% -50%; cursor:nesw-resize; } .og-h[data-h=e] { left:100%; top:50%; translate:-50% -50%; cursor:ew-resize; }
.og-h[data-h=se] { left:100%; top:100%; translate:-50% -50%; cursor:nwse-resize; } .og-h[data-h=s] { left:50%; top:100%; translate:-50% -50%; cursor:ns-resize; }
.og-h[data-h=sw] { left:0; top:100%; translate:-50% -50%; cursor:nesw-resize; } .og-h[data-h=w] { left:0; top:50%; translate:-50% -50%; cursor:ew-resize; }
.og-h[data-h=rot] { left:50%; top:calc(-28px / var(--s)); translate:-50% -50%; border-radius:50%; cursor:grab; }
.og-rotline { position:absolute; left:50%; top:calc(-28px / var(--s)); height:calc(28px / var(--s)); width:calc(1px / var(--s)); background:#e33; display:none; }
.og-box.sel .og-rotline { display:block; }
.og-guide { position:absolute; background:#36c3ff; pointer-events:none; }
.og-safe { position:absolute; border:calc(1px / var(--s)) dashed rgba(255,214,10,.45); pointer-events:none; }
.og-dims { position:absolute; right:8px; bottom:6px; font:10.5px var(--mono); color:var(--text-faint); pointer-events:none; }
`;
