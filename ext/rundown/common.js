/**
 * Shared by the Rundown panel and its Inspector editor (inspect/cue.js): the cue selection (the layout's
 * `ctx.selection`, kind `rundown.cue`), styles, and the KV list API.
 *
 * The model is deliberately dumb: a cue is a flat list of actions, each a Zenoh operation (`{ op, key, value }`)
 * in the grammar every extension shares (address.js): a state key writes that parameter, `<ext>/@command/…` runs a
 * command, a stream key (an `@` chunk) publishes. Presentation comes from the cue items extensions contribute in their manifests
 * (`"contributes": { "rundown.cue": … }`, or the generic kind icon); the engine knows nothing about either.
 */
import { contributions, onExtensionsChange } from '@studio/extensions';
import { ownText } from '@studio/i18n';
import { commandIdOf, matchKey } from '@studio/keyexpr';
import { formatDuration as formatTime, parseDuration as parseTime } from '@studio/schema-form';
import { addressKind, isValidAddress, normalizeAction, normalizeList, opOf } from './address.js';
import { addressOfAction, cueFromDrop, cueItemsFrom, firstChannel, hintFor, isActionIncomplete, mediaOfCue, newCueId } from './cues.js';
import { assemble, cueKey, cueOf, cueValue, LIST, listKey, listOf, orderAt, patchOf, renumber, same, split } from './store.js';

// Cue items (what extensions contribute to the Add menu), cue building and naming hints: cues.js, shared with the backend.
export { addressKind, addressOfAction, cueFromDrop, cueItemsFrom, hintFor, isActionIncomplete, isValidAddress, mediaOfCue, newCueId, opOf };

export const KIND_ICON = { note: 'edit', param: 'media', command: 'actions', bus: 'actions' };

/** The registered cue item whose match covers an address (the most specific match), or null. */
export function cueItemFor(address, items) {
  const a = String(address ?? '').trim();
  if (!a) return null;
  const hits = (items ?? []).filter((item) => matchKey(item.match, a));
  // An exact address beats a pattern; then the pattern with more literal chunks (`ograf/*/playlist/**` before
  // `ograf/**`); then the first in menu order.
  const literal = (item) => item.match.split('/').filter((x) => x !== '*' && x !== '**').length;
  return hits.find((item) => item.actions.some((e) => e.key === a)) ?? hits.reduce((best, item) => (!best || literal(item) > literal(best) ? item : best), null);
}

// ── cue duration: the cue's own `duration` (seconds), else the length of the media file it plays ──

/** The duration the cue sets itself (seconds), or 0. */
export const ownDuration = (item) => (Number(item?.duration) > 0 ? Number(item.duration) : 0);

/** A cue's time in the shared notation (`@studio/schema-form`), whole seconds: 4332 → "1h12m12s", 3600 → "1h"; 0 → "". */
export const formatDuration = (seconds) => formatTime(Math.round(Number(seconds) || 0));

/** The time left to a planned cue (ms) → "4:05", "1:02:09"; a day and more in days and hours. */
export function formatCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}` : Math.floor(s / 60)}:${two(s % 60)}`;
}

/** A follow cue's wait (`postWait`, milliseconds) in the same notation, to the millisecond: 1500 → "1.5s", 250 → "250ms"; 0 → "". */
export const formatWait = (ms) => formatTime(Math.max(0, Number(ms) || 0) / 1000);

/**
 * What an operator types for a duration → seconds, as every duration field reads it ("1h2m3s", "2m", "90s",
 * "1:30", a bare number of seconds…). Empty → 0 (no duration of its own). NaN when it cannot be read.
 */
export function parseDuration(text) {
  if (!String(text ?? '').trim()) return 0;
  return parseTime(text) ?? NaN;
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
  return `${a}${v != null ? ` ${brief(v)}` : ''}`;
}

/**
 * Human-readable one-liner for a list row: what the cue puts on screen, not the addresses. Consecutive actions
 * of one cue item (a song: lyrics/song + lyrics/index) are named once, by the action the item declares a naming
 * hint for (a playlist: its file, not the graphic it loads first). The technical lines stay available in the
 * row's tooltip (`summaryOf`) and in the Inspector's cue editor.
 */
export function detailOf(item, t, items) {
  const groups = []; // [{ cue, actions }] runs of one cue item
  for (const action of item?.actions ?? []) {
    const a = addressOfAction(action);
    if (!a) continue;
    const cue = cueItemFor(a, items);
    const last = groups.at(-1);
    if (cue && last?.cue === cue) last.actions.push(action);
    else groups.push({ cue, actions: [action] });
  }
  const parts = groups.map(({ cue, actions }) => {
    const own = (action) => cue?.hints?.find((h) => h.show && matchKey(h.pattern, addressOfAction(action)));
    const named = actions.find(own);
    const action = named ?? actions[0];
    return actionDetail(action, item, cue?.title ?? null, named ? own(named) : hintFor(addressOfAction(action), items));
  });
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
  return cue?.title ?? (addressKind(a) === 'command' ? commandIdOf(a) : a);
}

export const cueIncomplete = (item, items = []) => (item?.actions ?? []).some((action) => isActionIncomplete(action, items));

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

/**
 * Every rundown as one record, from its keys (store.js): `fn(lists)` with [{ id, name, …, items: [{ id, order, …cue }] }]
 * by name, whenever a list changes (one watch of `rundown/list/**`). A change that leaves a list as it was (an edit of this station echoing back,
 * already made to the record in place) is not reported, so the rows keep their nodes (focus, scroll). Returns off(),
 * with `ready` once both watches have replayed.
 */
export function watchRundowns(ctx, fn) {
  const fields = new Map(); // list id → its own fields
  const cues = new Map(); // list id → Map(cue id → value)
  const built = new Map(); // list id → the record last reported
  const dirty = new Set();
  const byName = (a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id), undefined, { numeric: true });
  const report = () => {
    let changed = false;
    for (const id of dirty) {
      const next = fields.has(id) ? normalizeList(assemble(id, fields.get(id), cues.get(id) ?? [])) : null; // actions in the current shape
      const cur = built.get(id);
      if (next ? cur && same(cur, next) : !cur) continue;
      if (next) built.set(id, next);
      else built.delete(id);
      changed = true;
    }
    dirty.clear();
    if (changed) fn([...built.values()].sort(byName));
  };
  const onKey = (key, value) => {
    const list = listOf(key);
    const cue = list ? null : cueOf(key);
    const id = list ?? cue?.list;
    if (!id) return;
    if (list) value == null ? fields.delete(id) : fields.set(id, value);
    else {
      const map = cues.get(id) ?? cues.set(id, new Map()).get(id);
      if (value == null) map.delete(cue.cue);
      else map.set(cue.cue, value);
    }
    if (!dirty.size) queueMicrotask(report);
    dirty.add(id);
  };
  const watch = ctx.kv.watch(`${LIST}**`, onKey); // the lists and their cues
  const off = () => watch();
  off.ready = watch.ready.then(report);
  return off;
}

export function rundown(ctx) {
  ctx.ui.injectCss('rundown-panels', CSS);
  // Reads from other extensions (a dynamic schema, an import) are requests to the endpoints they declare.
  const request = (key, data) => ctx.bus.request(key, data);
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
  const channels = new Map(); // channel/<ext>/<id> → record
  ctx.kv.watch('channel/**', (key, value) => {
    if (value === undefined) channels.delete(key);
    else channels.set(key, value);
    cuesChanged();
  });
  const channelOf = (ext) => firstChannel(channels, ext);
  const titleOf = (e) => {
    return ownText(`contributes.rundown.cue.${e.id}`, e.extension) ?? (typeof e.title === 'string' && e.title ? e.title : null);
  };
  // Contributors' catalogs load with their manifests (public/extensions.js), which reports it as a change.
  ctx.addDisposer(onExtensionsChange((_id, change) => (change.manifest || change.state) && cuesChanged()));
  const cueItems = {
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
  // Every edit is a write of the keys it changes (store.js): a cue's fields as a merge, a move its `order` alone.
  // A read-modify-write of one cue goes through a queue, from the storage (not the watch cache), so two quick edits
  // from this station never overwrite each other with an older copy.
  const failed = (err) => ctx.toast?.(ctx.t('error', { error: err.message }), 'error');
  let queue = Promise.resolve();
  const queued = (fn) => (queue = queue.then(fn).catch(failed));
  const write = (key, value, opts) => (value === undefined ? ctx.kv.delete(key) : ctx.kv.put(key, value, opts)).catch(failed);
  const cues = {
    /** Merge `patch` into one cue (a field set to null is removed). */
    patch: (list, id, patch) => write(cueKey(list, id), patch, { merge: true }),
    /** `fn(cue)` → the cue as it should be (or null to leave it): only the fields it changes are written. */
    edit: (list, id, fn) =>
      queued(async () => {
        const key = cueKey(list, id);
        const before = (await ctx.kv.fetchEntry(key).catch(() => null))?.value;
        if (!before) return; // the cue was removed elsewhere
        const cue = structuredClone(before);
        if (Array.isArray(cue.actions)) cue.actions = cue.actions.map(normalizeAction); // an older action shape is written in the current one
        const after = fn(cue);
        const patch = after && patchOf(before, after);
        if (patch) await ctx.kv.put(key, patch, { merge: true });
      }),
    remove: (list, id) => write(cueKey(list, id), undefined),
    /**
     * Insert `cue` (with its id) at index `at` of `items` (the list's cues in order, without it; −1 appends). When no
     * `order` fits between its neighbours any more, the list is numbered again first. The cue goes into `items` at
     * once, so a second insert before the echo places itself after it.
     */
    insert: (list, items, cue, at = -1) => {
      const i = at < 0 ? items.length : Math.min(at, items.length);
      const done = place(list, items.slice(), cue, i, { create: true });
      items.splice(i, 0, cue);
      return done;
    },
    /** Move the cue at index `at` of `items` (the list's cues in their new order): its `order` alone is written. */
    move: (list, items, at) => place(list, items.filter((_, i) => i !== at), items[at], at, { merge: true }),
  };
  async function place(list, others, cue, at, opts) {
    let order = orderAt(others, at);
    if (order == null) {
      const numbered = renumber(others);
      const moved = others.filter((c, i) => c.order !== numbered[i].order);
      others.forEach((c, i) => (c.order = numbered[i].order)); // the local copies too
      await Promise.all(moved.map((c) => write(cueKey(list, c.id), { order: c.order }, { merge: true })));
      order = orderAt(others, at);
    }
    cue.order = order; // the local copy too, so the echo leaves the rows as they are
    return write(cueKey(list, cue.id), opts.merge ? { order } : { ...cueValue(cue), order }, opts);
  }
  const lists = {
    /** Merge `patch` into a list's own fields (name, loop, transition…). */
    patch: (list, patch) => write(listKey(list), patch, { merge: true }),
    /** A new list of `items` (cues with ids): its key, then its cues'. */
    create: async (id, name, items = []) => {
      const [[key, value], ...rest] = split({ id, name, items });
      await ctx.kv.put(key, value, { create: true });
      await Promise.all(rest.map(([k, v]) => ctx.kv.put(k, v, { create: true })));
    },
    /** Delete a list: its owner deletes its cues along. */
    remove: (list) => write(listKey(list), undefined),
  };
  return {
    request,
    cue: cues,
    list: lists,
    watch: (fn) => watchRundowns(ctx, fn),
    cues: cueItems,
    /** The cue a dropped payload names (ui-kit's `cueDrop`), or null when it names no cue item. */
    cueFrom: (payload) => cueFromDrop(payload, { items: cueItems.list(), channelOf }),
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
.rd-cue { position:relative; display:grid; grid-template-columns:15px 22px minmax(0,1fr) auto auto; align-items:center; column-gap:5px;
  padding:0 0 0 6px; min-height:28px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; -webkit-user-select:none; outline:none; background:var(--panel); }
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
/* a note (a cue without actions) only marks the list: its name reads as a comment */
.rd-cue.note .rd-t { font-weight:500; font-style:italic; color:var(--text-dim); }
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
.rd-n { font:10.5px/1 var(--mono); color:var(--text-faint); text-align:left; font-variant-numeric:tabular-nums; }
.rd-ico { width:15px; height:15px; display:grid; place-items:center; color:var(--text-dim); font-size:13px; }
.rd-ico .sc-ico { width:12px; height:12px; }
.rd-main { min-width:0; padding:2px 0; }
.rd-t { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-sub { display:flex; align-items:baseline; gap:6px; min-width:0; font-size:11px; color:var(--text-faint); }
.rd-sub[hidden] { display:none; }
.rd-s { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-flags { display:flex; align-items:center; gap:3px; font:10.5px/1 var(--mono); color:var(--text-faint); }
.rd-follow { white-space:nowrap; }
/* The planned time: bright on the one the clock fires next, struck out while they are held. */
.rd-plan { white-space:nowrap; font-variant-numeric:tabular-nums; }
.rd-cue.timed .rd-plan { color:var(--text); font-weight:700; }
.rd-plan.held { text-decoration:line-through; }
.rd-plan-hdr .tb-label { font-family:var(--mono); font-variant-numeric:tabular-nums; }
.rd-plan-hdr.active { background:var(--warn); color:var(--on-warn); }
.rd-dur { flex:none; margin-left:auto; white-space:nowrap; font:10.5px var(--mono); color:var(--text-dim); }
.rd-dur.auto { color:var(--text-faint); }
.rd-dur.missing { color:var(--warn); font-family:var(--sans); font-weight:600; }
.rd-dur:empty { display:none; }
.rd-warn { display:grid; place-items:center; color:var(--warn); font-size:12px; }
.rd-warn .sc-ico { width:11px; height:11px; }
.rd-acts { display:flex; align-items:stretch; align-self:stretch; gap:1px; }
.rd-act { width:22px; height:100%; color:var(--text-dim); background:transparent; }
/* play: a square as tall as the row (min-height 28px), the row's main target after the row itself */
.rd-act.fire { width:auto; min-width:28px; aspect-ratio:1; color:var(--text); }
.rd-act.fire .sc-ico { width:14px; height:14px; }
.rd-act .sc-ico { width:12px; height:12px; }
.rd-act:hover { background:var(--header-2); color:var(--text); }
.rd-act.on { color:var(--accent); background:color-mix(in srgb, var(--accent) 14%, transparent); }
.rd-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.rd-act:disabled { opacity:.3; cursor:default; }

/* the promoted transport lives in the pane header: GO is the control this panel exists for */
.tb-select.rd-picker { flex:0 1 150px; min-width:96px; max-width:150px; }
.tb-btn.rd-go-hdr { letter-spacing:.12em; }
.tb-btn.rd-go-hdr:disabled, .tb-btn.rd-go-hdr:disabled:hover { background:var(--panel-2); color:var(--text-faint); }

/* cue editor: the generated form of the cue's schema (its actions are the form's generic list) */
.rd-cue-form { --field-label: clamp(58px, 30%, 130px); }
`;
