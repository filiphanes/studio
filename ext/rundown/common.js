/**
 * Shared by the Rundown panel and its Inspector editor (inspect/cue.js): the cue selection (the layout's
 * `ctx.selection`, kind `rundown.cue`), styles, and the KV list API.
 *
 * The model is deliberately dumb: a cue is a flat list of actions, each an address plus a value in the grammar
 * every extension shares (address.js): a plain key writes that parameter, `$command.<ext>.<id>` runs a command,
 * `$bus.<subject>` publishes. Presentation comes from the cue items extensions contribute in their manifests
 * (`"contributes": { "rundown.cue": … }`, or the generic kind icon); the engine knows nothing about either.
 */
import { contributions, onExtensionsChange } from '@studio/extensions';
import { ownText } from '@studio/i18n';
import { isValidSubject, matchSubject } from '@studio/subject';
import { addressKind, makeAddressCheck, targetOf } from './address.js';

export { addressKind, targetOf };
export const isValidAddress = makeAddressCheck(isValidSubject);

export const KIND_ICON = { note: 'edit', param: 'media', command: 'actions', bus: 'actions' };

// ── cue items: what extensions contribute to the cue editor's Add menu (manifest "contributes" → "rundown.cue") ──
const CUE_ORDER = 100;

const actionOf = (e) => {
  const address = typeof e?.address === 'string' ? e.address.trim() : '';
  if (!isValidAddress(address)) return null;
  return Object.hasOwn(e, 'value') ? { address, value: e.value } : { address };
};

/**
 * How an action's value names its cue, as the contributor declares it on the action: `show` is
 * `value` (the value itself: a verse reference, a graphic id), `file` (the file name of a path or URL),
 * `leaf` (the file name without its extension: a song) or `percent` (a 0…1 level); `required: true` marks an
 * action that does nothing until its value is set. `pattern` is the addresses the hint covers: the action's
 * own `match`, else its address with `{channel}` as a wildcard.
 */
const SHOWS = new Set(['value', 'file', 'leaf', 'percent']);
function hintOf(action) {
  const show = SHOWS.has(action?.show) ? action.show : null;
  const required = action?.required === true;
  if (!show && !required) return null;
  const raw = typeof action?.match === 'string' && action.match.trim() ? action.match.trim() : String(action?.address ?? '').trim();
  const pattern = raw.replaceAll('{channel}', '*');
  return pattern && isValidSubject(pattern, true) ? { pattern, show, required } : null;
}

/**
 * Contributed cue items ([{ extension, id, icon?, address, value? | actions: [{ address, value, match?, show?,
 * required? }], match?, order? }]) → the items the Add menu and the cue lookups use. `{channel}` in an address is the contributor's first channel
 * (channelOf(ext)); an item whose extension has no channel yet is left out. The title is the contributor's locale
 * key `contributes.rundown.cue.<id>` in its own catalog (titleOf), else the id. `template` keeps the unfilled
 * actions, so a cue dropped from another panel can fill `{channel}` with the channel it was dragged from.
 */
export function cueItemsFrom(entries, { channelOf = () => null, titleOf = () => null } = {}) {
  const out = [];
  for (const e of entries) {
    const { extension, id } = e ?? {};
    if (!extension || !id) continue;
    const channel = channelOf(extension);
    const fill = (a) => (typeof a !== 'string' || !a.includes('{channel}') ? a : channel ? a.replaceAll('{channel}', channel) : null);
    const declared = Array.isArray(e.actions) ? e.actions : [e];
    const raw = declared.map((action) => {
      const address = typeof action?.address === 'string' ? action.address.trim() : '';
      return Object.hasOwn(action ?? {}, 'value') ? { address, value: action.value } : { address };
    });
    // A single-address item declares its hint on itself, next to `address`; its own `match` covers the item.
    const hints = (Array.isArray(e.actions) ? declared : [{ ...e, match: undefined }]).map(hintOf).filter(Boolean);
    const actions = raw.map((action) => actionOf({ ...action, address: fill(action.address) }));
    if (!actions.length || actions.some((action) => !action)) continue;
    const match = typeof e.match === 'string' && e.match.trim() ? fill(e.match.trim()) : actions[0].address;
    if (!match || !isValidSubject(match, true)) continue;
    out.push({
      id: `${extension}.${id}`,
      extension,
      title: String(titleOf(e) ?? id),
      icon: typeof e.icon === 'string' && e.icon ? e.icon : 'actions',
      address: actions[0].address,
      actions,
      template: raw,
      hints,
      match,
      order: e.order != null && Number.isFinite(Number(e.order)) ? Number(e.order) : CUE_ORDER,
    });
  }
  out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return out;
}

/**
 * The cue a drag & drop payload names (`{ item, channel?, value?, title?, actions? }`, see ui-kit's
 * `cueDrag`): the contributed cue item's actions, filled from the drop. `value` fills the item's first
 * action; `actions` replaces them verbatim. `{channel}` fills with the payload's channel (the one the
 * operator dragged from) or else the contributor's first channel, like the item's own addresses.
 * Null when the payload names no known item or nothing can be filled.
 */
export function cueFromDrop(payload, { items, channelOf = () => null } = {}) {
  const item = (items ?? []).find((x) => x.id === payload?.item) ?? null;
  if (!item) return null;
  const channel = String(payload?.channel ?? '').trim() || channelOf(item.extension);
  const fill = (a) => (typeof a !== 'string' || !a.includes('{channel}') ? a : channel ? a.replaceAll('{channel}', channel) : null);
  const build = (a) => actionOf({ ...a, address: fill(addressOfAction(a)) });
  const actions = (
    Array.isArray(payload?.actions) && payload.actions.length
      ? payload.actions.map(build)
      : (Array.isArray(item.template) && item.template.length ? item.template : item.actions).map((a, i) => {
          const built = build(a);
          return built && i === 0 && payload?.value != null ? { ...built, value: payload.value } : built;
        })
  ).filter(Boolean); // one that cannot be filled is left out
  if (!actions.length) return null;
  const title = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 80) : '';
  return { ...(title ? { title } : {}), actions };
}

/** The address of an action ('' for a fresh action). */
export const addressOfAction = (action) => (typeof action?.address === 'string' ? action.address.trim() : '');

/** The registered cue item whose match covers an address (the most specific match), or null. */
export function cueItemFor(address, items) {
  const a = String(address ?? '').trim();
  if (!a) return null;
  const hits = (items ?? []).filter((item) => matchSubject(item.match, a));
  // an exact address beats a pattern; otherwise the first in menu order
  return hits.find((item) => item.actions.some((e) => e.address === a)) ?? hits[0] ?? null;
}

/** The naming hint that covers an address (see hintOf), from any contributed item, or null. */
export function hintFor(address, items) {
  const a = String(address ?? '').trim();
  if (!a) return null;
  for (const item of items ?? []) for (const h of item.hints ?? []) if (matchSubject(h.pattern, a)) return h;
  return null;
}

/** Presentation kind of one action: 'note' (no address yet) | 'param' | 'command' | 'bus'. */
export const kindOfAction = (action) => addressKind(addressOfAction(action));

/** The icon of a cue: the first action's registered cue item, else the generic kind icon. */
export function iconOf(item, items) {
  const action = (item?.actions ?? []).find((x) => addressOfAction(x));
  return (action && cueItemFor(addressOfAction(action), items)?.icon) ?? KIND_ICON[action ? kindOfAction(action) : 'note'];
}

const brief = (v) => {
  if (v == null) return '';
  if (typeof v === 'string') return v.length > 26 ? `…${v.slice(-24)}` : v;
  if (typeof v === 'object') return '{…}';
  return String(v);
};
const pct = (v) => `${Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 100)}%`;

const leafName = (path) => String(path ?? '').split('/').pop().replace(/\.[^.]+$/, '').trim();
const fileName = (path) => String(path ?? '').split('/').pop().trim();

/** A one-liner for one action: what it puts on screen, not the address (the contributor's hint decides). */
function actionDetail(action, item, title, hint) {
  const a = addressOfAction(action);
  const v = action?.value;
  const name = title ?? a;
  if (hint?.show === 'leaf') {
    const p = String(v ?? '');
    const leaf = leafName(p);
    // An imported cue's title is usually the song name; don't repeat the path in that case.
    const repeats = leaf && String(item?.title ?? '').toLowerCase().includes(leaf.toLowerCase());
    return p && !repeats ? `${name}: ${p}` : name;
  }
  if (hint?.show === 'file') return v ? `${name}: ${fileName(v)}` : name;
  if (hint?.show === 'value') return v != null && v !== '' ? `${name}: ${brief(v)}` : name;
  if (hint?.show === 'percent') return `${name}: ${pct(v)}`;
  const kind = addressKind(a);
  if (kind === 'param') return `${a}${v !== undefined ? ` = ${brief(v)}` : ''}`;
  return `${targetOf(a)}${v != null ? ` ${brief(v)}` : ''}`;
}

/**
 * Human-readable one-liner for a list row: what the cue puts on screen, not the addresses. Consecutive actions
 * of one cue item (a song: lyrics.song + lyrics.index) are named once. The technical lines stay available in
 * the row's tooltip (`summaryOf`) and in the Inspector's cue editor.
 */
export function detailOf(item, t, items) {
  const parts = [];
  let prev = null;
  for (const action of item?.actions ?? []) {
    const a = addressOfAction(action);
    if (!a) continue;
    const cue = cueItemFor(a, items);
    if (cue && cue === prev) continue;
    prev = cue;
    parts.push(actionDetail(action, item, cue?.title ?? null, hintFor(a, items)));
  }
  return parts.length > 2 ? `${parts.slice(0, 2).join(' · ')} +${parts.length - 2}` : parts.join(' · ');
}

/** Technical lines for tooltips: every address with its value. */
export function summaryOf(item) {
  return (item?.actions ?? [])
    .map((action) => {
      const a = addressOfAction(action);
      if (!a) return '';
      return addressKind(a) === 'param' ? `${a} = ${brief(action.value ?? null)}` : `${a}${action.value != null ? ` ${brief(action.value)}` : ''}`;
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * The name of a cue in the list, GO's tooltip and announcements: its own title, or one derived from its
 * first action — the song, verse, graphic or media file it puts on air. A cue may have no title at all;
 * the list still has to name it. The content wins over the contributed item's generic title ("Song").
 */
export function nameOf(item, t, items) {
  const title = String(item?.title ?? '').trim();
  if (title) return title;
  const action = (item?.actions ?? []).find((x) => addressOfAction(x));
  if (!action) return t('cue.newDefault');
  const a = addressOfAction(action);
  const cue = cueItemFor(a, items);
  const hint = hintFor(a, items);
  const v = action.value;
  const text = typeof v === 'string' ? v.trim() : '';
  if (hint?.show === 'leaf') return leafName(v) || cue?.title || a;
  // A file cue is named by its file name, extension included — the library and the transport show it the same way.
  if (hint?.show === 'file') return fileName(v) || cue?.title || a;
  if (hint?.show === 'value') return text || cue?.title || a;
  if (hint?.show === 'percent') return cue?.title ?? a;
  if (addressKind(a) === 'param' && text) return text;
  const target = targetOf(a);
  return cue?.title ?? (target.startsWith('command.') ? target.slice('command.'.length) : target);
}

/**
 * A cue action that cannot do anything yet: no address or an invalid one, or an action its contributor marks
 * `required` whose value is still empty (a song without a path, a graphic without an id). Shown as a warning
 * in both panels so a half-built cue is not mistaken for a working one.
 */
export function isActionIncomplete(action, items = []) {
  if (!action) return true;
  const a = addressOfAction(action);
  if (!isValidAddress(a)) return true;
  if (hintFor(a, items)?.required) return !String(action.value ?? '').trim();
  return false;
}

export const cueIncomplete = (item, items = []) => (item?.actions ?? []).some((action) => isActionIncomplete(action, items));

/** A fresh cue id, unique within `items`. */
export function newCueId(items = []) {
  const ids = new Set(items.map((x) => x?.id));
  let id;
  do id = `c-${Math.random().toString(36).slice(2, 8)}`;
  while (ids.has(id));
  return id;
}

/**
 * The cue selection of the panel's layout (`ctx.selection`, kind `rundown.cue`) in the shape the Rundown panels
 * use: `get()` → `{ cueId }`, `set({ cueId })` (null clears), `on(fn)` (released with the panel). Selecting a
 * cue makes it the layout's current item, so the Inspector opens it.
 */
export const CUE_KIND = 'rundown.cue';
export function cueSelection(ctx) {
  const read = () => {
    const s = ctx.selection.get('rundown');
    return { cueId: s.kind === CUE_KIND ? s.id : null };
  };
  return {
    get: read,
    set: ({ cueId } = {}) => (cueId ? ctx.selection.set({ kind: CUE_KIND, id: cueId }) : ctx.selection.clear('rundown')),
    on: (fn) => ctx.selection.on((_current, { ext }) => ext === 'rundown' && fn(read())),
  };
}

export function rundown(ctx) {
  ctx.ui.injectCss('rundown-panels', CSS);
  // Reads from other extensions (a dynamic schema, an import) are requests to the endpoints they declare.
  const request = (subject, data) => ctx.bus.request(subject, data);
  // Cue items are contributions in the extensions' manifests (`"contributes": { "rundown.cue": … }`): they follow
  // the extensions (enabled, manifest revision), their channels (for `{channel}`) and their catalogs (titles).
  const cueVersion = ctx.van.state(0);
  const cueSubs = new Set();
  let cueCache = null;
  const cuesChanged = () => {
    cueCache = null;
    cueVersion.val++;
    for (const fn of cueSubs) fn();
  };
  const channels = new Map(); // channel.<ext>.<id> → record
  ctx.kv.watch('channel.>', (key, value) => {
    if (value === undefined) channels.delete(key);
    else channels.set(key, value);
    cuesChanged();
  });
  const channelOf = (ext) => {
    const prefix = `channel.${ext}.`;
    const order = (v) => (Number.isFinite(Number(v?.order)) ? Number(v.order) : Number.MAX_SAFE_INTEGER);
    const ids = [...channels].filter(([k]) => k.startsWith(prefix)).sort(([a, x], [b, y]) => order(x) - order(y) || a.localeCompare(b));
    return ids[0]?.[0].slice(prefix.length) ?? null;
  };
  const titleOf = (e) => {
    return ownText(`contributes.rundown.cue.${e.id}`, e.extension) ?? (typeof e.title === 'string' && e.title ? e.title : null);
  };
  // Contributors' catalogs load with their manifests (public/extensions.js), which reports it as a change.
  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && cuesChanged()));
  const cues = {
    list: () => (cueCache ??= cueItemsFrom(contributions('rundown.cue'), { channelOf, titleOf })),
    /** What extensions offer to import as whole lists (`"contributes": { "rundown.import": … }`). */
    imports: () =>
      contributions('rundown.import')
        .filter((e) => typeof e.request === 'string' && e.request)
        .map((e) => ({ ...e, title: ownText(`contributes.rundown.import.${e.id}`, e.extension) ?? e.id })),
    version: cueVersion,
    on(fn) {
      cueSubs.add(fn);
      return () => cueSubs.delete(fn);
    },
  };
  // Read-modify-write one list through a queue, always from the bucket (not the watch cache):
  // two quick saves — or two stations — must not overwrite each other with an older copy.
  let queue = Promise.resolve();
  const mutate = (id, fn) => {
    queue = queue
      .then(async () => {
        if (typeof id !== 'string' || !id) return;
        const key = `rundown.list.${id}`;
        const rec = (await ctx.kv.fetch(key).catch(() => null)) ?? { id, name: String(id), items: [] };
        const out = fn(rec);
        if (out) await ctx.kv.put(key, out);
      })
      .catch((err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error'));
    return queue;
  };
  return {
    request,
    mutate,
    cues,
    /** The cue a dropped payload names (ui-kit's `cueDrop`), or null when it names no cue item. */
    cueFrom: (payload) => cueFromDrop(payload, { items: cues.list(), channelOf }),
  };
}

export const CSS = `
.rd-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.rd-scroll { flex:1; min-height:0; overflow:auto; }
.rd-alert { display:flex; align-items:center; gap:6px; padding:5px 10px; font-size:12px; color:var(--err-text);
  background:color-mix(in srgb, var(--err) 14%, transparent); border-bottom:1px solid color-mix(in srgb, var(--err) 28%, transparent); }
.rd-alert .sc-ico { width:12px; height:12px; }
.rd-alert[hidden] { display:none; }

/* rows: number · kind · title/detail · follow or warning · the row's buttons (always visible) */
.rd-cue { position:relative; display:grid; grid-template-columns:18px 15px minmax(0,1fr) auto auto; align-items:center; column-gap:5px;
  padding:0 0 0 6px; min-height:28px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; outline:none; background:var(--panel); }
.rd-cue:hover { background:var(--panel-2); }
.rd-cue:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-cue.sel { background:var(--select); }
.rd-cue.onair { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.rd-cue.onair::before, .rd-cue.up::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; z-index:2; pointer-events:none; }
.rd-cue.onair::before { background:var(--tally); }
.rd-cue.up::before { background:color-mix(in srgb, var(--ok) 65%, transparent); }
/* Auto-continue countdown behind the on-air row: the sweep's width is time left before the next cue fires. */
.rd-cue > :not(.rd-progress) { position:relative; z-index:1; }
.rd-progress { position:absolute; inset:0; z-index:0; pointer-events:none; transform-origin:left;
  background:color-mix(in srgb, var(--tally) 16%, transparent); animation:rd-follow-progress linear forwards; }
@keyframes rd-follow-progress { from { transform:scaleX(1); } to { transform:scaleX(0); } }
@media (prefers-reduced-motion: reduce) { .rd-progress { animation:none; } }
.rd-cue.onair .rd-n { color:var(--err-text); }
.rd-cue.up .rd-n { color:var(--ok); }
.rd-cue.off .rd-main, .rd-cue.off .rd-flags { opacity:.45; }
.rd-cue.drop-before::after, .rd-cue.drop-after::after { content:''; position:absolute; left:0; right:0; height:2px; background:var(--accent); pointer-events:none; }
.rd-cue.drop-before::after { top:-1px; }
.rd-cue.drop-after::after { bottom:-1px; }
.rd-cue.dragging { opacity:.4; }
.rd-rows > .rd-cue { view-transition-name: match-element; content-visibility: auto; contain-intrinsic-size: auto 28px; scroll-margin-block: 6px; }
/* The list's own last row: add a cue at the end, in the list rather than in the pane header. */
.rd-add { box-sizing:border-box; display:flex; align-items:center; gap:7px; width:100%; min-height:28px; padding:0 8px;
  border:0; border-bottom:1px solid rgba(255,255,255,.035); background:transparent; color:var(--text-faint); cursor:pointer;
  font:600 12px var(--sans); text-align:left; }
.rd-add:hover, .rd-add:focus-visible { background:var(--panel-2); color:var(--text); }
.rd-add:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-add .sc-ico { width:12px; height:12px; }
@media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none; } }
.rd-n { font:10.5px/1 var(--mono); color:var(--text-faint); text-align:right; font-variant-numeric:tabular-nums; }
.rd-ico { width:15px; height:15px; display:grid; place-items:center; color:var(--text-dim); font-size:13px; }
.rd-ico .sc-ico { width:12px; height:12px; }
.rd-main { min-width:0; padding:2px 0; }
.rd-t { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-s { font-size:11px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-flags { display:flex; align-items:center; gap:3px; font:10.5px/1 var(--mono); color:var(--text-faint); }
.rd-follow { white-space:nowrap; }
.rd-warn { display:grid; place-items:center; color:var(--warn); font-size:12px; }
.rd-warn .sc-ico, .rd-action-warn .sc-ico { width:11px; height:11px; }
.rd-acts { display:flex; align-items:stretch; align-self:stretch; gap:1px; }
.rd-act { width:22px; height:100%; color:var(--text-dim); background:transparent; }
.rd-act .sc-ico { width:12px; height:12px; }
.rd-act:hover { background:var(--header-2); color:var(--text); }
.rd-act.on { color:var(--accent); background:color-mix(in srgb, var(--accent) 14%, transparent); }
.rd-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.rd-act:disabled { opacity:.3; cursor:default; }

/* the promoted transport lives in the pane header: GO is the control this panel exists for */
.tb-select.rd-picker { flex:0 1 150px; min-width:56px; max-width:150px; }
.tb-btn.rd-go-hdr { letter-spacing:.12em; }
.tb-btn.rd-go-hdr:disabled, .tb-btn.rd-go-hdr:disabled:hover { background:var(--panel-2); color:var(--text-faint); }

/* cue editor */
.rd-sec { padding:4px 6px 6px; border-bottom:1px solid var(--border); --field-label: clamp(58px, 30%, 130px); }
.rd-meta { display:flex; align-items:center; gap:7px; margin:0 0 6px; font-size:11px; color:var(--text-faint); }
.rd-meta-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-meta-pos { flex:none; font:11px var(--mono); font-variant-numeric:tabular-nums; }
.rd-sec-h { display:flex; align-items:center; gap:7px; font:700 9.5px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text-faint); margin-bottom:6px; }
.rd-row { display:flex; align-items:center; gap:7px; margin-bottom:6px; }
.rd-row:last-child { margin-bottom:0; }
.rd-row > .sc-input { flex:1; min-width:0; }
.rd-row > .sf-mini { align-self:stretch; min-height:24px; padding:0 8px; }
.rd-row > .rd-auto { flex:1; min-width:0; max-width:240px; }
.rd-title-in { font-weight:600; }
.rd-label { display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-dim); white-space:nowrap; }
.rd-label b { font-weight:600; color:var(--text); }
.rd-grow { flex:1; min-width:0; }
.rd-action { border:1px solid var(--border); border-radius:0; background:var(--panel-2); margin-bottom:6px; }
.rd-action-h { display:flex; align-items:center; gap:4px; padding:3px 5px; border-bottom:1px solid var(--border); }
.rd-action-kind { font:600 11px/1.4 var(--sans); color:var(--text-dim); white-space:nowrap; }
.rd-action-subj { flex:0 1 auto; min-width:0; font:11px/1.4 var(--mono); color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-action-warn { flex:none; color:var(--warn); font-size:12px; }
.rd-action-b { padding:4px 6px 5px; }
.rd-action-empty { padding:2px 0 1px; }
.rd-check { display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-dim); }
.rd-empty { padding:2px 0 6px; font-size:12px; color:var(--text-faint); }
.rd-add-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(96px, 1fr)); gap:1px; margin-top:4px; }
.rd-add-opt { color:var(--text-dim); font-size:11.5px; }
.rd-add-opt:hover, .rd-add-opt:focus-visible { color:var(--text); background:var(--header-2); }
.rd-add-opt:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
.rd-gfx { font-weight:600; font-size:13px; }

/* Narrow panels: hide redundant technical subjects, then stack field labels above their controls. */
@container (max-width: 340px) {
  .rd-action-subj.rd-tech { display:none; }
}
@container (max-width: 280px) {
  .rd-row { flex-wrap:wrap; }
  .rd-row > .rd-auto { max-width:none; }
}
`;
