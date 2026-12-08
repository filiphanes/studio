/**
 * What the DMX panels share on top of the show store: the fixture selection, playback and programmer writes, the
 * command-line api and its input, reference selects for schema forms and tables, images, thumbnails and the
 * extension's CSS. Every function takes the panel's ctx; nothing here keeps state of its own.
 */
import { deref, emptyValue, isReadOnly } from '@studio/schema-registry';
import { schemaFor, schemaT } from '@studio/schemas';
import { executeCommand, suggest } from './command.js';
import { channelsOf, cueKey, fmtCue, get, list, progKey, recordKey } from './model.js';
import { currentOf, nextCueId, prevCueId } from './sequencer.js';
import { paint } from './thumbs.js';

// ───────────────────────── styles ─────────────────────────

const CSS = `
.dmx-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.dmx-mono { font-family:var(--mono); font-variant-numeric:tabular-nums; }
.dmx-dim { color:var(--text-dim); }
.dmx-faint { color:var(--text-faint); }
/* command line */
.dmx-cmd { display:flex; flex-direction:column; border-bottom:1px solid var(--border); }
.dmx-cmd-row { display:flex; gap:1px; align-items:stretch; }
.dmx-cmd-wrap { position:relative; flex:1; min-width:0; display:flex; }
.dmx-cmd-in { flex:1; min-width:0; font-family:var(--mono); font-size:13px; height:30px; background:var(--bg-deep); border:0; border-radius:0; color:var(--text); padding:0 8px; }
.dmx-cmd-in:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-cmd-ghost { position:absolute; inset:0; padding:0 8px; display:flex; align-items:center; pointer-events:none; font-family:var(--mono); font-size:13px; white-space:pre; overflow:hidden; }
.dmx-cmd-ghost .typed { visibility:hidden; }
.dmx-cmd-ghost .hint { color:var(--text-faint); }
.dmx-cmd-msg { font:11px/1.35 var(--mono); padding:3px 8px; white-space:pre-wrap; color:var(--text-dim); }
.dmx-cmd-msg:empty { display:none; }
.dmx-cmd-msg.err { color:var(--err-text, var(--err)); }
/* object views (lib/objects.js): tiles and tables from the kit (.sc-tiles, .sc-tbl row states); sections run edge to edge */
.dmx-objs { flex:1; min-height:0; display:flex; flex-direction:column; }
.dmx-objs > .sc-tbl.fill { flex:1; height:auto; }
.dmx-objs .sc-tiles.swipe .sc-tile { touch-action:none; }
.dmx-objs .sc-sec { padding:0; }
.dmx-objs .sc-sec > .sc-sec-h { margin:0; padding:4px 6px; }
.dmx-objs .sc-sec > .sc-empty { padding:4px 6px; }
.dmx-objs .sc-scroll > .sc-tbl + .sc-sec, .dmx-objs .sc-scroll > .sc-empty + .sc-sec { border-top:1px solid var(--border); }
.dmx-thumb-cell { display:block; width:100%; height:18px; }
.dmx-warn { color:var(--warn); }
.dmx-fader-cell { display:block; width:100%; }
.dmx-fader-cell sc-fader { height:24px; }
.dmx-fader-cell.bare sc-fader::part(readout) { display:none; }
/* image field */
.dmx-img { display:flex; align-items:center; gap:1px; min-width:0; }
.dmx-img-prev { width:44px; height:44px; flex:none; background:var(--bg-deep); object-fit:contain; border:1px solid var(--border); }
.dmx-img-prev:not([src]), .dmx-img-prev[src=""] { display:none; }
.dmx-img-name { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font:11px var(--mono); color:var(--text-dim); padding:0 6px; }
`;

export const injectStyles = (ctx) => ctx.ui.injectCss('dmx-kit', CSS);

// ───────────────────────── small helpers ─────────────────────────

export const pct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;

/** The translated name of a record kind (`kinds.<kind>`). */
export const kindTitle = (t, kind) => t(`kinds.${kind}`);

/** Replace a header select's options only when they changed (a re-render must not close an open dropdown). */
export function setOptions(select, options) {
  const key = JSON.stringify(options);
  if (select._dmxOptions === key) return;
  select._dmxOptions = key;
  const value = select.value;
  select.setOptions(options);
  if (options.some((o) => o.value === value)) select.value = value;
}

/** `<id> · <name>` of a record (the id alone when unnamed). */
export function label(model, kind, id) {
  const r = model.rec[kind]?.get(Number(id));
  return r?.name ? `${id} · ${r.name}` : String(id ?? '—');
}

/** A canvas with a thumbnail spec painted in it (or null when there is no spec). */
export function thumbCanvas(spec, { w = 64, h = 40, cls = 'dmx-thumb' } = {}) {
  if (!spec) return null;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  cv.className = cls;
  paint(cv, spec);
  return cv;
}

/** The URL of an image field: `/files/…` and absolute URLs as they are, the engine's `/media/x` and bare names in files/dmx/. */
export function imageUrl(ctx, v) {
  if (typeof v !== 'string' || !v) return '';
  if (/^(https?:|data:|blob:)/.test(v) || v.startsWith('/files/')) return v;
  if (v.startsWith('/media/')) return ctx.files.url(v.slice(1));
  if (v.startsWith('/')) return v;
  return ctx.files.url(v);
}

/** Pick a file with the browser's picker (resolves the File or null). */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept });
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/** Upload an image into files/dmx/media/ and resolve its URL (what an `image` field holds). */
export async function uploadImage(ctx) {
  const file = await pickFile('image/*');
  if (!file) return null;
  await ctx.files.upload(file, 'media');
  return ctx.files.url(`media/${file.name}`);
}

/** Upload a GDTF file into files/dmx/gdtf/ and ask the backend to import it: resolves { fixtureTypes } or null. */
export async function importGdtf(ctx) {
  const file = await pickFile('.gdtf');
  if (!file) return null;
  await ctx.files.upload(file, 'gdtf');
  return ctx.bus.request('dmx/import', { file: file.name }, { timeout: 30000 });
}

// ───────────────────────── selection ─────────────────────────

/**
 * The DMX view of the layout's selection. Fixtures are one item `{ kind: 'dmx.fixture', id, ids, address }` (the
 * programmer's selection); every other object is `{ kind: 'dmx.<kind>', id, address }` (a cue: id
 * `<cuelist>/<cue>`, with `cuelist` and `cue`). While another DMX object is selected the programmer keeps the
 * last fixture selection (the page's show store remembers it).
 */
export function dmxSelection(ctx, show) {
  const current = () => ctx.selection.get('dmx');
  const fixtures = () => {
    const s = current();
    if (s.kind === 'dmx.fixture') return Array.isArray(s.ids) && s.ids.length ? [...s.ids] : s.id != null ? [Number(s.id)] : [];
    return [...show.fixtureSel];
  };
  /** `fresh`: ids just written (their records may not have come back from the hub yet). */
  const selectFixtures = (ids, { fresh = false } = {}) => {
    const list = [...new Set(ids.map(Number).filter((id) => fresh || show.model.rec.fixture.has(id)))];
    show.fixtureSel = list;
    if (!list.length) {
      if (current().kind === 'dmx.fixture') ctx.selection.clear('dmx');
      return;
    }
    ctx.selection.set({ kind: 'dmx.fixture', id: list[0], ids: list, address: recordKey('fixture', list[0]) });
  };
  return {
    current,
    fixtures,
    selectFixtures,
    /** Click semantics: replace, or add/remove with a modifier. */
    toggleFixture(id, { add = false } = {}) {
      const cur = fixtures();
      if (!add) return selectFixtures(cur.length === 1 && cur[0] === id ? [] : [id]);
      selectFixtures(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
    },
    /** Select one show object for the Inspector. */
    pick(kind, id, extra = {}) {
      if (kind === 'fixture') return selectFixtures([id]);
      if (kind === 'cue') return ctx.selection.set({ kind: 'dmx.cue', id: `${extra.cuelist}/${fmtCue(id)}`, cuelist: extra.cuelist, cue: id, address: cueKey(extra.cuelist, id) });
      ctx.selection.set({ kind: `dmx.${kind}`, id, address: recordKey(kind, id) });
    },
    isPicked(kind, id, cuelist = null) {
      const s = current();
      if (s.kind !== `dmx.${kind}`) return false;
      return kind === 'cue' ? s.cuelist === cuelist && s.cue === id : s.id === id;
    },
    /** fn() when the DMX selection changes; also remembers the fixture selection for the page. */
    on(fn) {
      return ctx.selection.on((cur, { ext }) => {
        if (ext !== 'dmx') return;
        if (cur.kind === 'dmx.fixture') show.fixtureSel = Array.isArray(cur.ids) ? [...cur.ids] : [Number(cur.id)];
        fn(cur);
      });
    },
  };
}

// ───────────────────────── writes ─────────────────────────

/**
 * Playback: GO, BACK and OFF are the backend's commands (relative: the backend knows the sequence). With no backend
 * running they fall back to writing `current` (an absolute take), so the mirror still previews the show.
 */
export function playback(ctx, show) {
  const take = (cl, cue) => ctx.kv.write(`dmx/cuelist/${cl}/current`, cue);
  const run = (id, arg) => ctx.backend.online && ctx.commands.run(id, arg);
  return {
    take,
    go(cl) {
      if (run('dmx.go', { cuelist: cl })) return;
      const next = nextCueId(show.model, cl);
      if (next != null) take(cl, next);
    },
    back(cl) {
      if (run('dmx.back', { cuelist: cl })) return;
      take(cl, prevCueId(show.model, cl) ?? 0);
    },
    off(cl) {
      if (run('dmx.off', { cuelist: cl })) return;
      take(cl, 0);
    },
    /** Clear the whole programmer. */
    release() {
      if (run('dmx.release')) return;
      for (const k of show.model.live.programmer.keys()) ctx.kv.write(`dmx/programmer/${k}`, undefined);
    },
    blackout(on) {
      ctx.kv.write('dmx/blackout', !!on);
    },
  };
}

/** Programmer values: a fast parameter per fixture/sub/channel type (latest wins); deleting releases. */
export const progSet = (ctx, f, s, ct, v) => ctx.kv.write(progKey(f, s, ct), Math.min(1, Math.max(0, v)), { latest: true });
export const progRelease = (ctx, f, s, ct) => ctx.kv.write(progKey(f, s, ct), undefined);

/** Write a whole record with a revision check against what this client last saw. */
export function putRecord(ctx, key, value) {
  const entry = ctx.kv.entry(key);
  return ctx.kv.write(key, value, { expect: entry?.revision ?? '0', message: (err) => ctx.t('write.failed', { key, error: err.message }) });
}

/** Merge fields into a record (revision CAS; one retry against the freshest cache). */
export async function patchRecord(ctx, key, patch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = ctx.kv.entry(key);
    if (!cur?.value) return;
    try {
      await ctx.bus.kv.put(key, { ...cur.value, ...patch }, { expect: cur.revision });
      return;
    } catch (err) {
      if (attempt || ctx.kv.entry(key)?.revision === cur.revision) return ctx.toast?.(ctx.t('write.failed', { key, error: err.message }), 'error');
    }
  }
}

// ───────────────────────── command line ─────────────────────────

/** The api command.js executes against (see its header). */
export function commandApi(ctx, show, sel) {
  const pb = playback(ctx, show);
  return {
    show: show.model,
    selection: () => sel.fixtures(),
    select: (ids) => sel.selectFixtures(ids),
    groupIds: (id) => show.groupIds(id),
    wire: (u) => show.wire(u),
    goTarget: () => show.goTarget,
    setGoTarget: (id) => (show.goTarget = id),
    set: (key, value) => ctx.kv.write(key, value, { latest: true }),
    put: (key, value) => ctx.kv.write(key, value),
    remove: (key) => ctx.kv.write(key, undefined),
    go: pb.go,
    back: pb.back,
    off: pb.off,
    take: pb.take,
    release: pb.release,
  };
}

/** A command result as text in the panel's language. */
export function commandText(t, res) {
  const code = res.ok ? res.code : res.error.code;
  const params = { ...(res.ok ? res.params : res.error.params) };
  if (params.kind) params.kind = kindTitle(t, params.kind);
  if (params.what) params.what = kindTitle(t, params.what);
  return t(`cmd.${code}`, params);
}

/**
 * The command-line input both the Programmer and the Keypad show: Enter runs, Tab completes (the faint ghost text
 * previews the top suggestion), ↑/↓ walk the page's history, Escape leaves. A failed line stays for fixing with the
 * failing word marked; an executed one joins the history.
 */
export function commandLine(ctx, show, sel, { placeholder = '' } = {}) {
  const { h } = ctx.ui;
  const t = ctx.t;
  const api = commandApi(ctx, show, sel);
  const input = h('input', { class: 'dmx-cmd-in', type: 'text', spellcheck: false, autocomplete: 'off', placeholder, 'aria-label': t('cmd.label') });
  const typed = h('span', { class: 'typed' });
  const hint = h('span', { class: 'hint' });
  const ghost = h('div', { class: 'dmx-cmd-ghost', 'aria-hidden': 'true' }, typed, hint);
  const msg = h('div', { class: 'dmx-cmd-msg', role: 'status' });
  let cursor = show.history.length;
  const refreshGhost = () => {
    const text = input.value;
    const sg = suggest(api, text);
    const top = sg.items[0];
    typed.textContent = text;
    hint.textContent = top ? (sg.replaceLen ? top.slice(sg.replaceLen) : `${text && !/\s$/.test(text) ? ' ' : ''}${top}`) : '';
  };
  const say = (text, error = false) => {
    msg.textContent = text;
    msg.classList.toggle('err', error);
  };
  const run = () => {
    const text = input.value.trim();
    if (!text) return;
    const res = executeCommand(api, text);
    if (res.ok) {
      if (show.history.at(-1) !== text) show.history.push(text);
      if (show.history.length > 200) show.history.splice(0, show.history.length - 200);
      cursor = show.history.length;
      input.value = '';
      say(commandText(t, res));
    } else {
      const pos = res.error.pos;
      say(Number.isFinite(pos) ? `${text}\n${' '.repeat(pos)}^ ${commandText(t, res)}` : commandText(t, res), true);
    }
    refreshGhost();
  };
  const complete = () => {
    const sg = suggest(api, input.value);
    if (!sg.items.length) return;
    if (sg.items.length === 1 || sg.replaceLen) {
      const v = input.value;
      input.value = sg.replaceLen ? v.slice(0, v.length - sg.replaceLen) + sg.items[0] : v + (v && !/\s$/.test(v) ? ' ' : '') + sg.items[0];
      input.value += ' ';
    } else say(sg.items.join('  '));
    refreshGhost();
  };
  const nav = (dir) => {
    const hist = show.history;
    cursor = Math.max(0, Math.min(hist.length, cursor + dir));
    input.value = hist[cursor] ?? '';
    refreshGhost();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keys typed here are text, never panel shortcuts
    if (e.key === 'Enter') {
      e.preventDefault();
      run();
    } else if (e.key === 'Tab' && input.value.trim()) {
      e.preventDefault();
      complete();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nav(-1);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      nav(1);
    } else if (e.key === 'Escape') {
      say('');
      input.blur();
    }
  });
  input.addEventListener('input', refreshGhost);
  input.addEventListener('scroll', () => (ghost.scrollLeft = input.scrollLeft));
  const el = h('div', { class: 'dmx-cmd' }, h('div', { class: 'dmx-cmd-row' }, h('div', { class: 'dmx-cmd-wrap' }, input, ghost)), msg);
  return {
    el,
    input,
    run,
    nav,
    say,
    /** Append a word (keypad keys): a space before it unless the line ends in one. */
    type(word) {
      const v = input.value;
      input.value = `${v && !/\s$/.test(v) ? `${v} ` : v}${word} `;
      refreshGhost();
    },
    /** Append characters to the current word (digits). */
    chars(s) {
      input.value += s;
      refreshGhost();
    },
    backspace() {
      const v = input.value.replace(/\s+$/, '');
      const m = v.match(/[A-Za-z]+$/);
      input.value = (m ? v.slice(0, m.index) : v.slice(0, -1)).replace(/\s+$/, '');
      if (input.value) input.value += m ? ' ' : '';
      refreshGhost();
    },
    clear() {
      input.value = '';
      say('');
      refreshGhost();
    },
  };
}

// ───────────────────────── references in schema forms ─────────────────────────

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/**
 * A schema in which every field declaring `x-ui.ref: "<kind>"` (a fixture, a channel type, a group…) is a select
 * of that kind's records, labelled `<id> · <name>`. Returns { schema, t }: the translator resolves the generated
 * labels and falls back to the schema owner's catalog. Works on whole roots ($defs included) and single fields.
 */
export function withRefs(schema, model, baseT) {
  const names = new Map();
  const map = (node) => {
    if (Array.isArray(node)) return node.map(map);
    if (!isObj(node)) return node;
    const ref = node['x-ui']?.ref;
    if (typeof ref === 'string' && model.rec[ref]) {
      const ids = [...model.rec[ref].keys()].sort((a, b) => a - b);
      const labels = {};
      for (const id of ids) {
        const k = `dmx.ref.${ref}.${id}`;
        names.set(k, label(model, ref, id));
        labels[id] = k;
      }
      return { ...node, enum: ids, 'x-ui': { ...node['x-ui'], widget: 'select', labels } };
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, map(v)]));
  };
  return { schema: map(schema), t: (key, params) => names.get(key) ?? baseT(key, params) };
}

/** The declared schema of a key as a form root (its $defs kept), refs resolved. null when undeclared. */
export function formSchema(key, model) {
  const hit = schemaFor(key);
  if (!hit) return null;
  const base = deref(hit.schema, hit.root);
  // A field that is only a `$ref` (a cue's `values`) takes the definition's title: the form labels it with that.
  const properties = base.properties && Object.fromEntries(Object.entries(base.properties).map(([k, v]) => [k, v?.$ref ? (({ $ref: _r, ...own }) => ({ ...deref(v, hit.root), ...own }))(v) : v]));
  const root = { ...base, ...(properties ? { properties } : {}), $defs: hit.root.$defs };
  const r = withRefs(root, model, schemaT(hit.extId));
  return { schema: r.schema, root: r.schema, t: r.t, readOnly: isReadOnly(hit.schema) };
}

/**
 * The table `edit` descriptor of one field of a record (refs as selects), merged back with a revision CAS.
 * null when the field is not declared or is read-only.
 */
export function fieldEdit(ctx, model, key, record, prop, { widgets } = {}) {
  if (!record) return null;
  const f = formSchema(key, model);
  const raw = f?.schema?.properties?.[prop];
  if (!raw || f.readOnly) return null;
  const schema = deref(raw, f.root);
  if (isReadOnly(schema)) return null;
  return { schema, root: f.root, value: record[prop], t: f.t, widgets, onCommit: (value) => patchRecord(ctx, key, { [prop]: value }) };
}

/** A declared field's value as cell text: refs as `<id> · <name>`, enums by their label, lists by their length. */
export function fieldText(t, model, schema, root, value) {
  const s = deref(schema, root);
  if (value == null || value === '') return '';
  if (s['x-ui']?.ref) return label(model, s['x-ui'].ref, value);
  if (Array.isArray(s.enum)) return s['x-ui']?.labels?.[value] ? t(s['x-ui'].labels[value]) : s.titleKey ? t(`${s.titleKey}.${value}`) : String(value);
  if (s.type === 'boolean') return value ? '✓' : '';
  if (s.type === 'array') return String(value.length ?? 0);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** The table `edit` descriptor of a standalone parameter (a group master, a bpm). */
export function valueEdit(ctx, key, value) {
  const hit = schemaFor(key);
  if (!hit || isReadOnly(hit.schema)) return null;
  return { schema: hit.schema, root: hit.root, value, t: schemaT(hit.extId), onCommit: (v) => ctx.kv.write(key, v) };
}

/** The `dmxImage` form widget: the picture, its file name, upload and clear. */
export function imageWidget(ctx) {
  const { h } = ctx.ui;
  const t = ctx.t;
  return ({ value, emit, readOnly }) => {
    const img = h('img', { class: 'dmx-img-prev', alt: '' });
    const name = h('span', { class: 'dmx-img-name' });
    const set = (v) => {
      const url = imageUrl(ctx, v);
      if (url) img.src = url;
      else img.removeAttribute('src');
      name.textContent = v ? String(v).split('/').pop() : t('image.none');
      name.title = v ?? '';
    };
    const upload = ctx.ui.IconBtn({
      icon: 'upload',
      title: t('image.upload'),
      disabled: readOnly,
      onClick: async () => {
        try {
          const url = await uploadImage(ctx);
          if (url) {
            set(url);
            emit(url);
          }
        } catch (err) {
          ctx.toast(t('image.failed', { error: err.message }), 'error');
        }
      },
    });
    const clear = ctx.ui.IconBtn({
      icon: 'close',
      title: t('image.clear'),
      disabled: readOnly,
      onClick: () => {
        set('');
        emit('');
      },
    });
    set(value);
    return { el: h('div', { class: 'dmx-img' }, img, name, upload, clear), set };
  };
}

// ───────────────────────── records ─────────────────────────

/** Default record of a kind for "add" (the manifest's defaults plus what the kind needs to be valid). */
export function newRecord(model, kind, id, t) {
  const name = `${kindTitle(t, kind)} ${id}`;
  switch (kind) {
    case 'family':
      return { name, blend: 'htp', reactGm: true };
    case 'channel-type':
      return { name, family: list(model, 'family')[0]?.id ?? 1, blend: 'htp', reactGm: true, defaultValue: 0 };
    case 'fixture-type':
      return { name, image: '', gobos: [], channels: [] };
    case 'group':
      return { name, lines: [] };
    case 'preset':
      return { name, scope: 'subfixture', values: [] };
    case 'cuelist':
      return { name, mode: 'normal', tracking: 'none', fadeSec: 1, offFadeSec: 1, tcEnabled: false, tcOffset: 0 };
    case 'effect':
      return { name, speedHz: 1, rows: [] };
    case 'speed-master':
    case 'universe':
      return { name };
    case 'interface':
      return { name, enabled: false, protocol: 'artnet', host: '2.255.255.255', port: 6454, net: 0, subnet: 0, artUniverse: Math.max(0, id - 1) % 16, universe: id };
  }
  return { name };
}

/** A cue record from a cuelist's defaults. */
export const newCue = (model, cl, values = [], name = '') => ({ name, fadeSec: get(model, 'cuelist', cl)?.fadeSec ?? 1, delaySec: 0, autoFollowSec: 0, timeSec: 0, values });

export { currentOf, nextCueId, prevCueId };

/**
 * A new item of a record's list, ready to be written: the schema's defaults plus a real reference in every
 * `x-ui.ref` field (the lowest-numbered record of that kind), since a reference has no static default and an item
 * without one is refused. A fixture type's channel takes the next free DMX channel; a preset or cue value takes the
 * first fixture and one of its channels. `{ item }`, or `{ missing: <kind> }` when no record of a needed kind exists.
 */
export function newListItem(model, listKey, itemSchema, root, current = []) {
  const item = emptyValue(itemSchema, root);
  const props = deref(itemSchema, root)?.properties ?? {};
  for (const [k, raw] of Object.entries(props)) {
    const kind = deref(raw, root)?.['x-ui']?.ref;
    if (!kind) continue;
    const first = list(model, kind)[0];
    if (!first) return { missing: kind };
    item[k] = first.id;
  }
  if (listKey === 'channels' && 'dmxChannel' in props) {
    const end = current.reduce((m, c) => Math.max(m, (Number(c?.dmxChannel) || 0) + (c?.res === '16bit' ? 1 : 0)), 0);
    item.dmxChannel = Math.min(512, end + 1);
  }
  if (listKey === 'values' && 'fixtureId' in props) {
    const ch = channelsOf(model, item.fixtureId)[0];
    if (ch) Object.assign(item, { channelType: ch.channelType, subId: ch.subId ?? 0 });
  }
  return { item };
}
