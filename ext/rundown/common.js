/**
 * Shared by the Rundown panels: the per-page cue selection (the OGraf pattern — a deliberate module-level
 * exception so a cue picked in the Rundown panel shows up in the Cue panel), styles, and the KV list API.
 *
 * The model is deliberately dumb: a cue is a flat list of actions, each an address plus a value in the grammar
 * every extension shares (address.js): a plain key writes that parameter, `$command.<ext>.<id>` runs a command,
 * `$bus.<subject>` publishes. Presentation comes from the cue items extensions contribute in their manifests
 * (`"contributes": { "rundown.cue": … }`, or the generic kind icon); the engine knows nothing about either.
 */
import { contributions, extensionInfo, onExtensionsChange } from '@studio/extensions';
import { loadCatalogs, t as translate } from '@studio/i18n';
import { isValidSubject, matchSubject } from '@studio/subject';
import { addressKind, makeAddressCheck, targetOf } from './address.js';

export { addressKind, targetOf };
export const isValidAddress = makeAddressCheck(isValidSubject);

export const KIND_ICON = { note: 'edit', param: 'media', command: 'actions', bus: 'actions' };

// ── cue items: what extensions contribute to the Cue panel's Add menu (manifest "contributes" → "rundown.cue") ──
const CUE_ORDER = 100;

const actionOf = (e) => {
  const address = typeof e?.address === 'string' ? e.address.trim() : '';
  if (!isValidAddress(address)) return null;
  return Object.hasOwn(e, 'value') ? { address, value: e.value } : { address };
};

/**
 * Contributed cue items ([{ extension, id, icon?, address, value? | actions: [{ address, value }], match?, order? }])
 * → the items the Add menu and the cue lookups use. `{channel}` in an address is the contributor's first channel
 * (channelOf(ext)); an item whose extension has no channel yet is left out. The title is the contributor's locale
 * key `rundown.cue.<id>` (titleOf), else the id.
 */
export function cueItemsFrom(entries, { channelOf = () => null, titleOf = () => null } = {}) {
  const out = [];
  for (const e of entries) {
    const { extension, id } = e ?? {};
    if (!extension || !id) continue;
    const channel = channelOf(extension);
    const fill = (a) => (typeof a !== 'string' || !a.includes('{channel}') ? a : channel ? a.replaceAll('{channel}', channel) : null);
    const actions = (Array.isArray(e.actions) ? e.actions : [e]).map((action) => actionOf({ ...action, address: fill(action?.address) }));
    if (!actions.length || actions.some((action) => !action)) continue;
    const match = typeof e.match === 'string' && e.match.trim() ? fill(e.match.trim()) : actions[0].address;
    if (!match || !isValidSubject(match, true)) continue;
    out.push({
      id: `${extension}.${id}`,
      extension,
      title: String(titleOf(e) ?? id),
      icon: typeof e.icon === 'string' && e.icon ? e.icon : '⌁',
      address: actions[0].address,
      actions,
      match,
      order: e.order != null && Number.isFinite(Number(e.order)) ? Number(e.order) : CUE_ORDER,
    });
  }
  out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return out;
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

/** A one-liner for one action: what it puts on screen, not the address. */
function actionDetail(action, item, title) {
  const a = addressOfAction(action);
  const v = action?.value;
  let m;
  if (a === 'lyrics.song') {
    const p = String(v ?? '');
    const leaf = p.split('/').pop().replace(/\.[^.]+$/, '');
    // The imported cue title is usually the song name; don't repeat the path in that case.
    const repeats = leaf && String(item?.title ?? '').toLowerCase().includes(leaf.toLowerCase());
    return p && !repeats ? `${title ?? a}: ${p}` : (title ?? a);
  }
  if (a === 'bible.ref') return v ? `${title ?? a}: ${v}` : (title ?? a);
  if (/^ograf\.[^.]+\.[^.]+\.graphic$/.test(a)) return v ? `${title ?? a}: ${v}` : (title ?? a);
  if (/^media\.[^.]+\.file$/.test(a)) return v ? `${title ?? a}: ${String(v).split('/').pop()}` : (title ?? a);
  if ((m = /^dmx\.[^.]+\.ch\.(\d+)$/.exec(a))) return `${title ?? 'dmx'} ${m[1]} · ${pct(v)}`;
  if (/^dmx\.[^.]+\.master$/.test(a)) return `${title ?? a}: ${pct(v)}`;
  const kind = addressKind(a);
  if (kind === 'param') return `${a}${v !== undefined ? ` = ${brief(v)}` : ''}`;
  return `${targetOf(a)}${v != null ? ` ${brief(v)}` : ''}`;
}

/**
 * Human-readable one-liner for a list row: what the cue puts on screen, not the addresses. Consecutive actions
 * of one cue item (a song: lyrics.song + lyrics.index) are named once. The technical lines stay available in
 * the row's tooltip (`summaryOf`) and in the Cue panel.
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
    parts.push(actionDetail(action, item, cue?.title ?? null));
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

/** Actions whose value names what goes on air: empty means the action does nothing useful yet. */
const NEEDS_VALUE = [/^lyrics\.song$/, /^bible\.ref$/, /^ograf\.[^.]+\.[^.]+\.graphic$/, /^media\.[^.]+\.file$/];

/**
 * A cue action that cannot do anything yet: no address or an invalid one, a song without a path, a verse without
 * a reference, a graphic without an id. Shown as a warning in both panels so a half-built cue is not mistaken
 * for a working one.
 */
export function isActionIncomplete(action) {
  if (!action) return true;
  const a = addressOfAction(action);
  if (!isValidAddress(a)) return true;
  if (NEEDS_VALUE.some((re) => re.test(a))) return !String(action.value ?? '').trim();
  return false;
}

export const cueIncomplete = (item) => (item?.actions ?? []).some(isActionIncomplete);

/** A fresh cue id, unique within `items`. */
export function newCueId(items = []) {
  const ids = new Set(items.map((x) => x?.id));
  let id;
  do id = `c-${Math.random().toString(36).slice(2, 8)}`;
  while (ids.has(id));
  return id;
}

/** A list id from a name (NATS subject token: letters, digits, dashes). */
export const slugOf = (name) =>
  String(name ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'rundown';

// ── selection shared by the Rundown and Cue panels of this page (view state, never KV) ──
const sel = { cueId: null };
const selSubs = new Set();
export const selection = {
  get: () => ({ ...sel }),
  set(patch) {
    Object.assign(sel, patch);
    for (const fn of selSubs) fn({ ...sel });
  },
  on(fn) {
    selSubs.add(fn);
    return () => selSubs.delete(fn);
  },
};

export function rundown(ctx) {
  ctx.presenter.injectCss('rundown-panels', CSS);
  // Cross-extension reads (lyrics, OGraf) are requests to those backends' NATS endpoints.
  const request = (subject, data) => ctx.bus.request(subject, data);
  // The engine is up while its status record says so (the hub updates it when the process starts or dies).
  const onEngine = (fn) => ctx.kv.watch('ext.rundown', (_k, v) => fn(v?.status === 'running'));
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
    const key = `rundown.cue.${e.id}`;
    const v = translate(key, null, e.extension);
    return v === key ? (typeof e.title === 'string' && e.title ? e.title : null) : v;
  };
  const loadTitles = () => {
    for (const id of new Set(contributions('rundown.cue').map((e) => e.extension))) {
      const ext = extensionInfo(id);
      if (ext?.locales?.length) loadCatalogs(id, ext.baseUrl, ext.locales, { rev: ext.rev }).then(cuesChanged, () => {});
    }
  };
  ctx.addDisposer(
    onExtensionsChange(() => {
      loadTitles();
      cuesChanged();
    }),
  );
  loadTitles();
  const cues = {
    list: () => (cueCache ??= cueItemsFrom(contributions('rundown.cue'), { channelOf, titleOf })),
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
  return { request, onEngine, mutate, cues };
}

export const CSS = `
.rd-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.pane-toolbar-slot.compact .rd-count-hdr { display:none; }
.rd-scroll { flex:1; min-height:0; overflow:auto; }
.rd-hint { padding:10px 8px; font-size:13px; color:var(--text-faint); }
.rd-alert { display:flex; align-items:center; gap:6px; padding:5px 10px; font-size:12px; color:var(--err-text);
  background:color-mix(in srgb, var(--err) 14%, transparent); border-bottom:1px solid color-mix(in srgb, var(--err) 28%, transparent); }
.rd-alert .sc-ico { width:12px; height:12px; }
.rd-alert[hidden] { display:none; }

/* rows: number · kind · title/detail · follow or warning; actions overlay only on hover/focus */
.rd-cue { position:relative; display:grid; grid-template-columns:18px 15px minmax(0,1fr) auto; align-items:center; column-gap:5px;
  padding:0 0 0 6px; min-height:28px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; outline:none; background:var(--panel); }
.rd-cue:hover { background:var(--panel-2); }
.rd-cue:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-cue.sel { background:var(--select); }
.rd-cue.onair { background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.rd-cue.onair::before, .rd-cue.up::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; pointer-events:none; }
.rd-cue.onair::before { background:var(--tally); }
.rd-cue.up::before { background:color-mix(in srgb, var(--ok) 65%, transparent); }
.rd-cue.onair .rd-n { color:var(--err-text); }
.rd-cue.up .rd-n { color:var(--ok); }
.rd-cue.off .rd-main, .rd-cue.off .rd-flags { opacity:.45; }
.rd-cue.drop-before::after, .rd-cue.drop-after::after { content:''; position:absolute; left:0; right:0; height:2px; background:var(--accent); pointer-events:none; }
.rd-cue.drop-before::after { top:-1px; }
.rd-cue.drop-after::after { bottom:-1px; }
.rd-cue.dragging { opacity:.4; }
.rd-rows > .rd-cue { view-transition-name: match-element; content-visibility: auto; contain-intrinsic-size: auto 28px; scroll-margin-block: 6px; }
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
.rd-acts { position:absolute; top:0; right:0; bottom:0; display:flex; align-items:stretch; gap:1px; padding-left:14px;
  border-radius:0; background:inherit; opacity:0; pointer-events:none; }
.rd-cue:hover .rd-acts, .rd-cue:focus-within .rd-acts, .rd-cue:focus .rd-acts { opacity:1; pointer-events:auto; }
.rd-act { width:22px; height:100%; color:var(--text-dim); background:transparent; }
.rd-act .sc-ico { width:12px; height:12px; }
.rd-act:hover { background:var(--header-2); color:var(--text); }
.rd-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.rd-act:disabled { opacity:.3; cursor:default; }

/* the promoted transport: GO is the control this panel exists for */
.rd-foot { display:flex; gap:1px; padding:4px 4px 5px; border-top:1px solid var(--border); background:var(--panel); }
.rd-foot > button { box-sizing:border-box; display:flex; align-items:center; justify-content:center; gap:9px;
  height:46px; padding:0 12px; border-radius:0; cursor:pointer; font:700 13px/1 var(--sans); letter-spacing:.1em; }
.rd-foot > button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
/* scoped past the all:unset base above (like the lyrics footer's button.lyr-next), so the accents stick */
.rd-foot > .rd-go { flex:1; min-width:0; background:var(--accent); color:#fff; }
.rd-foot > .rd-go:hover { background:color-mix(in srgb, var(--accent) 80%, #fff); }
.rd-foot > .rd-go .rd-go-next { flex:1; min-width:0; text-align:left; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; letter-spacing:0; }
.rd-foot > .rd-go .kbd { flex:none; color:#fff; border-color:rgba(255,255,255,.45); background:rgba(0,0,0,.28); }
.rd-foot > .rd-side { flex:none; width:46px; color:var(--text-dim); background:transparent; }
.rd-foot > .rd-side:hover { background:var(--panel-2); color:var(--text); }
.rd-foot > button:disabled { opacity:.4; cursor:default; background:var(--panel-2); }

/* cue editor */
.rd-sec { padding:4px 6px 6px; border-bottom:1px solid var(--border); }
.rd-meta { display:flex; align-items:center; gap:7px; margin:0 0 6px; font-size:11px; color:var(--text-faint); }
.rd-meta-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-meta-pos { flex:none; font:11px var(--mono); font-variant-numeric:tabular-nums; }
.rd-sec-h { display:flex; align-items:center; gap:7px; font:700 9.5px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text-faint); margin-bottom:6px; }
.rd-row { display:flex; align-items:center; gap:7px; margin-bottom:6px; }
.rd-row:last-child { margin-bottom:0; }
.rd-row > .sf-in { flex:1; min-width:0; }
.rd-row > .sf-mini { align-self:stretch; min-height:24px; padding:0 8px; }
.rd-row > .rd-auto { flex:1; min-width:0; max-width:240px; }
.rd-title-in { font-weight:600; }
.rd-label { display:flex; align-items:center; gap:6px; font-size:12px; color:var(--text-dim); white-space:nowrap; }
.rd-label b { font-weight:600; color:var(--text); }
.rd-grow { flex:1; min-width:0; }
.rd-inline { display:flex; gap:4px; align-items:center; }
.rd-action { border:1px solid var(--border); border-radius:0; background:var(--panel-2); margin-bottom:6px; }
.rd-action-h { display:flex; align-items:center; gap:4px; padding:3px 5px; border-bottom:1px solid var(--border); }
.rd-action-kind { font:600 11px/1.4 var(--sans); color:var(--text-dim); white-space:nowrap; }
.rd-action-subj { flex:0 1 auto; min-width:0; font:11px/1.4 var(--mono); color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-action-warn { flex:none; color:var(--warn); font-size:12px; }
.rd-action-b { padding:4px 6px 5px; }
.rd-action-empty { padding:2px 0 1px; }
.rd-field { display:grid; grid-template-columns:clamp(58px, 30%, 130px) minmax(0,1fr); }
.rd-field > .rd-label { margin:0; min-width:0; justify-content:flex-end; padding-right:5px; text-align:right; white-space:normal; overflow-wrap:anywhere; }
.rd-field > input:not([type=checkbox]):not([type=radio]), .rd-field > select, .rd-field > textarea, .rd-field > .sf-inline, .rd-field > div { width:100%; min-width:0; }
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
  .rd-field { grid-template-columns:1fr; gap:0; }
  .rd-field > .rd-label { margin-bottom:0; padding-right:0; justify-content:flex-start; text-align:left; }
  .rd-row { flex-wrap:wrap; }
  .rd-row > .rd-auto { max-width:none; }
  .rd-foot > .rd-side { width:42px; }
  .rd-foot .rd-go-next { display:none; }
}
`;
