/**
 * Shared by the Rundown panels: the per-page cue selection (the OGraf pattern — a deliberate module-level
 * exception so a cue picked in the Rundown panel shows up in the Cue panel), styles, and the KV list API.
 *
 * The model is deliberately dumb: a cue is a flat list of writes. A write is an address plus a value —
 * a bus subject, or `$KV.<bucket>.<key>` for a KV put; the address decides the channel. The legacy
 * `{ subject }` / `{ key }` forms are still read. Presentation comes from the cue item an extension
 * registers in KV (or the generic kind icon); the engine knows nothing about either.
 */
import { apiFetch } from '@studio/http';
import { localized } from '@studio/i18n';
import { isValidSubject, matchSubject } from '@studio/subject';

export const KIND_ICON = { note: '✎', kv: '▤', bus: '⌁' };

/** A NATS KV address is `$KV.<bucket>.<key>`; everything else in the Address field is a bus subject. */
export const isKvAddress = (address) => typeof address === 'string' && address.startsWith('$KV.');

/** The key part of `$KV.<bucket>.<key>` (dots inside the key stay). */
export const kvKeyOf = (address) => (isKvAddress(address) ? address.split('.').slice(2).join('.') : '');

// ── runtime cue items: extension backends register them in KV cues.<ext>.<id> (like actions) ──
const CUE_ORDER = 100;
const validAddress = (address) => (isKvAddress(address) ? !!(address.split('.')[1] && kvKeyOf(address)) : isValidSubject(address));
const validMatch = (pattern) => (isKvAddress(pattern) ? validAddress(pattern) : isValidSubject(pattern, true));

/**
 * Normalize the records under `cues.>` into the items the Add menu and the cue lookups use.
 * The key is the identity (`cues.<ext>.<id>`); the value is
 * `{ title?, i18n?, icon?, address, match?, value?, order? }`.
 */
export function cueItemsFrom(records) {
  const out = [];
  const seen = new Set();
  for (const [key, rec] of records) {
    const rest = String(key).startsWith('cues.') ? String(key).slice('cues.'.length) : '';
    const dot = rest.indexOf('.');
    const extension = dot > 0 ? rest.slice(0, dot) : '';
    const id = dot > 0 ? rest.slice(dot + 1) : '';
    if (!extension || !id || !rec || typeof rec !== 'object') continue;
    const address = typeof rec.address === 'string' ? rec.address.trim() : '';
    if (!validAddress(address) || seen.has(address)) continue;
    const match = typeof rec.match === 'string' && rec.match.trim() ? rec.match.trim() : address;
    if (!validMatch(match)) continue;
    seen.add(address);
    out.push({
      id: `${extension}.${id}`,
      extension,
      title: String(localized(rec, 'title') ?? rec.title ?? id),
      icon: typeof rec.icon === 'string' && rec.icon ? rec.icon : '⌁',
      address,
      match,
      value: rec.value,
      order: rec.order != null && Number.isFinite(Number(rec.order)) ? Number(rec.order) : CUE_ORDER,
    });
  }
  out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  return out;
}

/** The registered cue item whose match covers a bus subject, or null. */
export function cueItemForSubject(subject, items) {
  const s = String(subject ?? '').trim();
  if (!s) return null;
  return (items ?? []).find((item) => !isKvAddress(item.match) && matchSubject(item.match, s)) ?? null;
}

/** The bus subject of an effect: the legacy `subject`, or a non-KV address. */
export const subjectOfFx = (fx) => {
  if (typeof fx?.subject === 'string' && fx.subject) return fx.subject;
  return typeof fx?.address === 'string' && !isKvAddress(fx.address) ? fx.address : '';
};

/** The Address field value: the new `address`, or a legacy `$KV.<bucket>.<key>` / subject. */
export const addressOfFx = (fx, kvPrefix) => {
  if (typeof fx?.address === 'string') return fx.address;
  if (typeof fx?.key === 'string') return kvPrefix + fx.key;
  return typeof fx?.subject === 'string' ? fx.subject : '';
};

/** Presentation kind of one effect. 'note' = an empty effect (or none). */
export function kindOfFx(fx) {
  if (fx?.key || isKvAddress(fx?.address)) return 'kv';
  return subjectOfFx(fx).trim() ? 'bus' : 'note';
}

/** The icon of a cue: the first effect's registered cue item, else the generic kind icon. */
export function iconOf(item, items) {
  const fx = (item?.effects ?? []).find((x) => x && (x.address || x.subject || x.key));
  return (fx && cueItemForSubject(subjectOfFx(fx), items)?.icon) ?? KIND_ICON[fx ? kindOfFx(fx) : 'note'];
}

const brief = (v) => {
  if (v == null) return '';
  if (typeof v === 'string') return v.length > 26 ? `…${v.slice(-24)}` : v;
  if (typeof v === 'object') return '{…}';
  return String(v);
};

/** The nested path/ref/graphic of an effect, tolerating the plain-string form the bus also accepts. */
const inner = (fx, field) => (typeof fx?.value === 'string' ? fx.value : fx?.value?.[field]) ?? '';

/**
 * Human-readable one-liner for a list row: what the cue puts on screen, not the subject names.
 * The technical subject/key lines stay available in the row's tooltip (`summaryOf`) and in the Cue panel.
 */
export function detailOf(item, t, items) {
  const parts = (item?.effects ?? [])
    .map((fx) => {
      if (!fx) return '';
      if (fx.key) return `${t('cue.kindKv')} ${fx.key}${fx.value != null ? ` = ${brief(fx.value)}` : ''}`;
      if (isKvAddress(fx.address)) {
        const key = kvKeyOf(fx.address);
        return `${t('cue.kindKv')} ${key}${fx.value != null ? ` = ${brief(fx.value)}` : ''}`;
      }
      const s = subjectOfFx(fx);
      if (!s) return '';
      const title = cueItemForSubject(s, items)?.title ?? s;
      if (s === 'lyrics.cmd.load') {
        const p = String(inner(fx, 'path') ?? '');
        const leaf = p.split('/').pop().replace(/\.[^.]+$/, '');
        // The imported cue title is usually the song name; don't repeat the path in that case.
        const repeats = leaf && String(item?.title ?? '').toLowerCase().includes(leaf.toLowerCase());
        return p && !repeats ? `${title}: ${p}` : title;
      }
      if (s === 'bible.cmd.ref') {
        const q = inner(fx, 'q');
        return q ? `${title}: ${q}` : title;
      }
      if (s === 'ograf.cmd.play') {
        const graphic = inner(fx, 'graphic');
        return graphic ? `${title}: ${graphic}` : title;
      }
      const pct = Math.round(Math.min(1, Math.max(0, Number(fx.value) || 0)) * 100);
      const fader = /^dmx\.fader\.(\d+)$/.exec(s);
      if (fader) return `${title} ${fader[1]} · ${pct}%`;
      if (s === 'dmx.master') return `${title}: ${pct}%`;
      return `${s}${fx.value != null ? ` ${brief(fx.value)}` : ''}`;
    })
    .filter(Boolean);
  return parts.length > 2 ? `${parts.slice(0, 2).join(' · ')} +${parts.length - 2}` : parts.join(' · ');
}

/** Technical lines for tooltips: every subject/key with its value. */
export function summaryOf(item) {
  return (item?.effects ?? [])
    .map((fx) =>
      typeof fx?.address === 'string' && fx.address
        ? `${fx.address}${fx.value != null ? ` ${brief(fx.value)}` : ''}`
        : fx?.subject
          ? `${fx.subject}${fx.value != null ? ` ${brief(fx.value)}` : ''}`
          : fx?.key
            ? `${fx.key}${fx.value != null ? ` = ${brief(fx.value)}` : ''}`
            : '',
    )
    .filter(Boolean)
    .join('\n');
}

/**
 * A cue effect that cannot do anything yet: no subject/key, a song without a path, a verse without
 * a reference, a graphic without an id, a KV write without a key. Shown as a warning in both panels so
 * a half-built cue is not mistaken for a working one.
 */
export function isFxIncomplete(fx) {
  if (!fx) return true;
  if (typeof fx.key === 'string') return !fx.key.trim();
  if (isKvAddress(fx.address)) return !kvKeyOf(fx.address).trim();
  const s = subjectOfFx(fx).trim();
  if (!s) return true;
  if (s === 'lyrics.cmd.load') return !String(inner(fx, 'path') ?? '').trim();
  if (s === 'bible.cmd.ref') return !String(inner(fx, 'q') ?? '').trim();
  if (s === 'ograf.cmd.play') return !String(inner(fx, 'graphic') ?? '').trim();
  return false;
}

export const cueIncomplete = (item) => (item?.effects ?? []).some(isFxIncomplete);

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
  // Reads and the liveness probe over HTTP. Cross-extension calls (lyrics, OGraf) go to those
  // extensions' mounts, exactly as the old request/reply did — just on HTTP now. A rejection with no
  // `.code` means offline; with `.code` it is the backend's HTTP error status.
  const request = (subject, data) => {
    if (subject === 'rundown.info') return apiFetch('/rundown/v1/info');
    if (subject === 'lyrics.search') return apiFetch('/lyrics/v1/search', { query: { q: data?.q, limit: data?.limit } });
    if (subject === 'lyrics.lists') return apiFetch('/lyrics/v1/lists');
    if (subject === 'ograf.api') {
      const { op, ...rest } = data ?? {};
      if (op === 'graphics') return apiFetch('/ograf/v1/panel/graphics');
      if (op === 'graphic') return apiFetch(`/ograf/v1/panel/graphic/${encodeURIComponent(rest.graphicId ?? '')}`);
      return apiFetch(`/ograf/v1/panel/${encodeURIComponent(op)}`, { method: 'POST', body: rest });
    }
    return Promise.reject(new Error(`no HTTP route for "${subject}"`));
  };
  // The NATS address prefix of a KV key; read lazily so a panel mounted before /api/info still gets the bucket.
  const kvPrefix = () => `$KV.${ctx.bus.server?.nats?.bucket ?? 'studio'}.`;
  // Runtime cue items (cues.<ext>.<id>). The cache follows the watch; both panels share the bus
  // client's per-pattern consumer, so one registration updates every open Cue panel.
  const cueRecords = new Map();
  const cueVersion = ctx.van.state(0);
  const cueSubs = new Set();
  let cueCache = null;
  ctx.addDisposer(
    ctx.kv.watch('cues.>', (key, value) => {
      if (value === undefined) cueRecords.delete(key);
      else cueRecords.set(key, value);
      cueCache = null;
      cueVersion.val++;
      for (const fn of cueSubs) fn();
    }),
  );
  const cues = {
    list: () => (cueCache ??= cueItemsFrom(cueRecords)),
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
  return { request, mutate, kvPrefix, cues };
}

export const CSS = `
.rd-panel { display:flex; flex-direction:column; height:100%; min-height:0; outline:none; container-type:inline-size; }
.pane-toolbar-slot.compact .rd-count-hdr { display:none; }
.rd-scroll { flex:1; min-height:0; overflow:auto; }
.rd-hint { padding:14px 12px; font-size:12px; color:var(--text-faint); }
.rd-alert { display:flex; align-items:center; gap:6px; padding:5px 10px; font-size:11px; color:#fca5a5;
  background:color-mix(in srgb, var(--err) 14%, transparent); border-bottom:1px solid color-mix(in srgb, var(--err) 28%, transparent); }
.rd-alert[hidden] { display:none; }

/* rows: number · kind · title/detail · follow or warning; actions overlay only on hover/focus */
.rd-cue { position:relative; display:grid; grid-template-columns:18px 15px minmax(0,1fr) auto; align-items:center; column-gap:6px;
  padding:3px 8px; min-height:32px; border-bottom:1px solid rgba(255,255,255,.035); cursor:pointer; user-select:none; outline:none; background:var(--panel); }
.rd-cue:hover { background:var(--panel-2); }
.rd-cue:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.rd-cue.sel { background:var(--select); }
.rd-cue.onair { box-shadow:inset 4px 0 0 var(--tally); background:color-mix(in srgb, var(--tally) 12%, var(--panel)); }
.rd-cue.up { box-shadow:inset 4px 0 0 color-mix(in srgb, var(--ok) 65%, transparent); }
.rd-cue.onair .rd-n { color:#fca5a5; }
.rd-cue.up .rd-n { color:var(--ok); }
.rd-cue.off .rd-main, .rd-cue.off .rd-flags { opacity:.45; }
.rd-cue.drop-before::after, .rd-cue.drop-after::after { content:''; position:absolute; left:0; right:0; height:2px; background:var(--accent); pointer-events:none; }
.rd-cue.drop-before::after { top:-1px; }
.rd-cue.drop-after::after { bottom:-1px; }
.rd-cue.dragging { opacity:.4; }
.rd-rows > .rd-cue { view-transition-name: match-element; content-visibility: auto; contain-intrinsic-size: auto 32px; scroll-margin-block: 6px; }
@media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none; } }
.rd-n { font:9.5px/1 var(--mono); color:var(--text-faint); text-align:right; font-variant-numeric:tabular-nums; }
.rd-ico { width:15px; text-align:center; color:var(--text-dim); font-size:12px; }
.rd-main { min-width:0; }
.rd-t { font-size:12.5px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-s { font-size:10.5px; color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-flags { display:flex; align-items:center; gap:3px; font:9.5px/1 var(--mono); color:var(--text-faint); }
.rd-follow { white-space:nowrap; }
.rd-warn { color:var(--warn); font-size:11px; }
.rd-acts { position:absolute; top:0; right:4px; bottom:0; display:flex; align-items:center; gap:2px; padding-left:14px;
  border-radius:3px; background:inherit; opacity:0; pointer-events:none; }
.rd-cue:hover .rd-acts, .rd-cue:focus-within .rd-acts, .rd-cue:focus .rd-acts { opacity:1; pointer-events:auto; }
.rd-act { all:unset; width:20px; height:20px; display:grid; place-items:center; border-radius:3px; color:var(--text-dim); cursor:pointer; font-size:12px; }
.rd-act:hover { background:var(--header-2); color:var(--text); }
.rd-act.del:hover { background:color-mix(in srgb, var(--err) 30%, transparent); color:#fff; }
.rd-act:disabled { opacity:.3; cursor:default; }

/* the promoted transport: GO is the control this panel exists for */
.rd-foot { display:flex; gap:4px; padding:6px 6px 7px; border-top:1px solid var(--border); background:var(--panel); }
.rd-foot > button { all:unset; box-sizing:border-box; display:flex; align-items:center; justify-content:center; gap:10px;
  height:48px; padding:0 14px; border-radius:4px; cursor:pointer; font:700 13px/1 var(--sans); letter-spacing:.1em; }
.rd-foot > button:focus-visible { outline:2px solid #fff; outline-offset:2px; }
/* scoped past the all:unset base above (like the lyrics footer's button.lyr-next), so the accents stick */
.rd-foot > .rd-go { flex:1; min-width:0; background:var(--accent); color:#fff; }
.rd-foot > .rd-go:hover { filter:brightness(1.12); }
.rd-foot > .rd-go .rd-go-next { flex:1; min-width:0; text-align:left; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; letter-spacing:0; }
.rd-foot > .rd-go .kbd { flex:none; color:#fff; border-color:rgba(255,255,255,.45); background:rgba(0,0,0,.28); }
.rd-foot > .rd-side { flex:none; width:48px; color:var(--text-dim); box-shadow: inset 0 0 0 1px var(--border); }
.rd-foot > .rd-side:hover { background:var(--panel-2); color:var(--text); }
.rd-foot > button:disabled { opacity:.4; cursor:default; filter:none; }

/* cue editor */
.rd-sec { padding:8px 10px 10px; border-bottom:1px solid var(--border); }
.rd-meta { display:flex; align-items:center; gap:8px; margin:0 0 7px; font-size:10.5px; color:var(--text-faint); }
.rd-meta-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-meta-pos { flex:none; font:10px var(--mono); font-variant-numeric:tabular-nums; }
.rd-sec-h { display:flex; align-items:center; gap:8px; font:700 9px/1 var(--sans); letter-spacing:.14em; text-transform:uppercase; color:var(--text-faint); margin-bottom:8px; }
.rd-row { display:flex; align-items:center; gap:8px; margin-bottom:8px; }
.rd-row:last-child { margin-bottom:0; }
.rd-row > .sf-in { flex:1; min-width:0; }
.rd-row > .rd-auto { flex:1; min-width:0; max-width:240px; }
.rd-title-in { font-weight:600; }
.rd-label { display:flex; align-items:center; gap:6px; font-size:11px; color:var(--text-dim); white-space:nowrap; }
.rd-label b { font-weight:600; color:var(--text); }
.rd-grow { flex:1; min-width:0; }
.rd-inline { display:flex; gap:4px; align-items:center; }
.rd-fx { border:1px solid var(--border); border-radius:5px; background:var(--panel-2); margin-bottom:8px; }
.rd-fx-h { display:flex; align-items:center; gap:4px; padding:3px 6px; border-bottom:1px solid var(--border); }
.rd-fx-kind { font:600 10.5px/1.4 var(--sans); color:var(--text-dim); white-space:nowrap; }
.rd-fx-subj { flex:0 1 auto; min-width:0; font:10px/1.4 var(--mono); color:var(--text-faint); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.rd-fx-warn { flex:none; color:var(--warn); font-size:11px; }
.rd-fx-b { padding:6px 8px 7px; }
.rd-fx-empty { padding:2px 0 1px; }
.rd-field { display:grid; grid-template-columns:clamp(58px, 30%, 130px) minmax(0,1fr); gap:4px 8px; margin-bottom:6px; align-items:center; }
.rd-field:last-child { margin-bottom:0; }
.rd-field > .rd-label { margin:0; min-width:0; white-space:normal; overflow-wrap:anywhere; }
.rd-field > input:not([type=checkbox]):not([type=radio]), .rd-field > select, .rd-field > textarea, .rd-field > .sf-inline, .rd-field > div { width:100%; min-width:0; }
.rd-check { display:flex; align-items:center; gap:6px; font-size:11px; color:var(--text-dim); }
.rd-empty { padding:2px 0 6px; font-size:11px; color:var(--text-faint); }
.rd-add-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(96px, 1fr)); gap:4px; margin-top:6px; }
.rd-add-opt { all:unset; display:flex; align-items:center; gap:6px; padding:4px 7px; border-radius:4px; border:1px solid var(--border);
  color:var(--text-dim); font-size:11px; cursor:pointer; }
.rd-add-opt:hover, .rd-add-opt:focus-visible { color:var(--text); border-color:var(--border-strong); background:var(--header-2); }
.rd-add-opt:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
.rd-gfx { font-weight:600; font-size:12px; }

/* Narrow panels: hide redundant technical subjects, then stack field labels above their controls. */
@container (max-width: 340px) {
  .rd-fx-subj.rd-tech { display:none; }
}
@container (max-width: 280px) {
  .rd-field { grid-template-columns:1fr; gap:2px; }
  .rd-field > .rd-label { margin-bottom:1px; }
  .rd-row { flex-wrap:wrap; }
  .rd-row > .rd-auto { max-width:none; }
  .rd-foot > .rd-side { width:44px; }
  .rd-foot .rd-go-next { display:none; }
}
`;
