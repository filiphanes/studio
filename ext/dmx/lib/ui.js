/**
 * What the DMX panels share on top of the show store: the fixture selection, playback and programmer writes, the
 * command-line api and its input, reference selects for schema forms and tables, thumbnails and the
 * extension's CSS. Every function takes the panel's ctx; nothing here keeps state of its own.
 */
import { contributions } from '@studio/extensions';
import { defaultsFor, deref, isReadOnly } from '@studio/schema-registry';
import * as schemas from '@studio/schemas';
import { RULE_PREFIX } from '@studio/link-rule';
import { executeCommand, suggest } from './command.js';
import { linksEffect } from './follow.js';
import { channelsOf, cueKey, fmtCue, get, list, parseKey, recordKey } from './model.js';
import { refKind } from './views.js';
import { nextCueId, prevCueId } from './sequencer.js';
import { incrementName } from './patch-math.js';
import { pickFile } from './pictures.js';
import { freeFor, lightsOf, selectedBy, typesOf } from './pixels.js';
import { pack, selectionCommand, unpack } from './selection.js';
import { paint } from './thumbs.js';
import { isObj } from '@studio/util';

// ───────────────────────── styles ─────────────────────────

const CSS = `
.dmx-body { flex:1; min-height:0; display:flex; flex-direction:column; }
.dmx-mono { font-family:var(--mono); font-variant-numeric:tabular-nums; }
.dmx-dim { color:var(--text-dim); }
.dmx-faint { color:var(--text-faint); }
/* command line */
.dmx-cmd { position:relative; display:flex; height:var(--cmd-h, 30px); }
.dmx-cmd:not(.pane-toolbar > *) { flex:none; border-bottom:1px solid var(--border); }
.pane-toolbar > .dmx-cmd { --cmd-h:var(--pane-h); flex:1; min-width:120px; }
.dmx-cmd-in { flex:1; min-width:0; font-family:var(--mono); font-size:13px; height:100%; background:var(--bg-deep); border:0; border-radius:0; color:var(--text); padding:0 8px; }
.dmx-cmd-in:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
.dmx-cmd-ghost { position:absolute; inset:0; padding:0 8px; display:flex; align-items:center; pointer-events:none; font-family:var(--mono); font-size:13px; white-space:pre; overflow:hidden; }
.dmx-cmd-ghost .typed { visibility:hidden; }
.dmx-cmd-ghost .hint { color:var(--text-faint); }
.dmx-cmd-done { position:absolute; inset:0; padding:0 8px; font:13px/var(--cmd-h, 30px) var(--mono); color:var(--text-dim); pointer-events:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dmx-cmd-in::placeholder { color:var(--text-dim); }
.dmx-cmd-in:placeholder-shown { text-overflow:ellipsis; }
.dmx-cmd-in:has(~ .dmx-cmd-done:not(:empty))::placeholder { color:transparent; }
.dmx-cmd-msg { font:11px/1.35 var(--mono); flex:none; padding:3px 8px; border-bottom:1px solid var(--border); white-space:pre-wrap; color:var(--text-dim); }
.dmx-cmd-msg:empty { display:none; }
.dmx-cmd-msg.err { color:var(--err-text, var(--err)); }
/* object views (lib/objects.js): tiles and tables from the kit (.sc-tiles, .sc-tbl row states) */
.dmx-objs { flex:1; min-height:0; display:flex; flex-direction:column; }
.dmx-objs > .sc-tbl.fill { flex:1; height:auto; }
.dmx-objs .sc-tiles.swipe .sc-tile { touch-action:none; }
.sc-tbl-body .sc-cell.dmx-look { padding:0; }
.sc-tbl-body > .sc-tbl-row:has(> .dmx-look) { contain-intrinsic-size:auto 30px; } /* its height before it is drawn: nothing under the table jumps */
.dmx-look :is(canvas, img, svg) { display:block; box-sizing:border-box; width:100%; height:30px; object-fit:cover; background:var(--bg-deep); }
.dmx-look svg { padding:4px; }
.dmx-warn { color:var(--warn); }
/* image fields (lib/pictures.js): the picture in a cell, the form's button, the picker */
.dmx-pic-cell { display:flex; align-items:center; justify-content:center; height:20px; }
.dmx-pic-cell > * { width:100%; height:100%; max-width:28px; object-fit:contain; }
.dmx-img { width:100%; min-width:0; justify-content:flex-start; }
.dmx-img > :is(svg, img) { width:20px; height:20px; flex:none; object-fit:contain; }
.dmx-img-name { min-width:0; line-height:1.5; font-weight:400; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dmx-pics { width:320px; overflow:hidden; }
.dmx-pics:popover-open { display:flex; flex-direction:column; }
.dmx-pics-bar { display:flex; gap:1px; }
.dmx-pics-bar .picker-search { flex:1; margin:0; }
.dmx-pics-body { flex:1; min-height:0; overflow:auto; }
.dmx-pics-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(max(34px, var(--target)), 1fr)); gap:1px; }
.dmx-pics-grid[hidden] { display:none; }
.dmx-pic { all:unset; box-sizing:border-box; aspect-ratio:1; padding:5px; display:grid; place-items:center; cursor:pointer; background:var(--panel); }
.dmx-pic[hidden] { display:none; }
.dmx-pic > * { width:100%; height:100%; min-width:0; min-height:0; object-fit:contain; }
.dmx-pic:hover { background:var(--bg-deep); }
.dmx-pic.active { background:var(--accent); }
.dmx-pic:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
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

/** The kinds an operator knows by name: nobody calls a type by its number. */
const NAMED = new Set(['fixture-type', 'channel-type', 'family']);

/** The name of a record, its id when it has none. */
export const nameOf = (model, kind, id) => model.rec[kind]?.get(Number(id))?.name || String(id ?? '—');

/** What a record is called: `<id> · <name>`, of a type only its name (the id alone when unnamed). */
export function label(model, kind, id) {
  const r = model.rec[kind]?.get(Number(id));
  if (!r?.name) return String(id ?? '—');
  return NAMED.has(kind) ? r.name : `${id} · ${r.name}`;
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

/** Upload a GDTF file into files/dmx/gdtf/ and ask the dmx.showFiles contribution to import it: resolves { fixtureTypes } or null. */
export async function importGdtf(ctx) {
  const service = contributions('dmx.showFiles').find((e) => typeof e.import === 'string' && e.import);
  if (!service) throw new Error(ctx.t('types.importUnavailable'));
  const file = await pickFile('.gdtf');
  if (!file) return null;
  await ctx.files.upload(file, 'gdtf');
  return ctx.bus.request(service.import, { file: file.name }, { timeout: 30000 });
}

// ───────────────────────── selection ─────────────────────────

/** Selected fixtures as an item of the layout's selection; `parts`: only these of some of them; `groups`: the groups picked to select them. */
const fixtureItem = (ids, parts, groups = []) => ({ kind: 'dmx.fixture', id: ids[0] ?? null, ids, ...(groups.length ? { groups } : {}), ...(Object.keys(parts).length ? { parts } : {}), ...(ids.length ? { address: recordKey('fixture', ids[0]) } : {}) });

/**
 * The DMX view of the layout's selection. Fixtures are one item `{ kind: 'dmx.fixture', id, ids, address }` (the
 * programmer's selection); every other object is `{ kind: 'dmx.<kind>', id, address }` (a cue: id
 * `<cuelist>/<cue>`, with `cuelist` and `cue`). While another DMX object is selected the programmer keeps the
 * last fixture selection; a group brings its own.
 */
export function dmxSelection(ctx, show) {
  const current = () => ctx.selection.get('dmx');
  const picked = () => ctx.selection.get('dmx.fixture');
  const fixtures = () => {
    const s = picked();
    return s.ids?.length ? [...s.ids] : s.id != null ? [Number(s.id)] : [];
  };
  /** The parts of the selected fixtures that are not selected as a whole: { [fixture]: [part, …] } (selection.js). */
  const parts = () => picked().parts ?? {};
  /** `fresh`: ids just written (their records may not have come back from the hub yet). `parts`: only these of some of them. */
  const selectFixtures = (ids, { fresh = false, parts: some = {}, groups = [] } = {}) => {
    const list = [...new Set(ids.map(Number).filter((id) => fresh || show.model.rec.fixture.has(id)))];
    const only = Object.fromEntries(Object.entries(some).filter(([id]) => list.includes(Number(id))));
    if (list.length) ctx.selection.set(fixtureItem(list, only, groups));
    else ctx.selection.clear('dmx.fixture');
  };
  /** Whether a group is marked as selected: it was picked, or nobody picked a group and it has exactly the selected fixtures (in any order). */
  const isGroupSelected = (id) => {
    const { groups } = picked();
    if (groups) return groups.includes(id);
    const own = show.groupSelection(id);
    const all = (ids, some) => String(unpack(show.model, ids, some).map(String).sort());
    return own.ids.length > 0 && own.ids.length === fixtures().length && all(own.ids, own.parts) === all(fixtures(), parts());
  };
  return {
    current,
    fixtures,
    parts,
    isGroupSelected,
    selectFixtures,
    /** What a group selects, instead of the selection or beside it. */
    selectGroup(id, { add = false } = {}) {
      const { model } = show;
      const own = show.groupSelection(id);
      if (!add) return selectFixtures(own.ids, { parts: own.parts, groups: [id] });
      const all = new Map([...unpack(model, fixtures(), parts()), ...unpack(model, own.ids, own.parts)].map((x) => [String(x), x]));
      const both = pack(model, [...all.values()]);
      const groups = list(model, 'group').map((g) => g.id).filter((g) => g === id || isGroupSelected(g));
      selectFixtures(both.ids, { parts: both.parts, groups });
    },
    /** The channels of a fixture that are selected: those of its selected parts. Every write to a selection goes by it. */
    channels(id) {
      const only = parts()[id];
      const all = channelsOf(show.model, id);
      return only ? all.filter((ch) => only.includes(ch.subId ?? 0)) : all;
    },
    /** The command that selects these fixtures: “Fixture 3 Thru 6 + 9.1 Thru 9.8”; '' for none. */
    command: () => selectionCommand(show.model, fixtures().filter((id) => show.model.rec.fixture.has(id)), parts()),
    /** Click semantics: replace, or add/remove with a modifier. */
    toggleFixture(id, { add = false } = {}) {
      const cur = fixtures();
      if (!add) return selectFixtures(cur.length === 1 && cur[0] === id ? [] : [id]);
      const { [id]: _, ...others } = parts();
      selectFixtures(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id], { parts: others });
    },
    /** Select one show object for the Inspector; a group with the fixtures it selects, which the programmer writes to. */
    pick(kind, id, extra = {}) {
      if (kind === 'fixture') return selectFixtures([id]);
      if (kind === 'cue') return ctx.selection.set({ kind: 'dmx.cue', id: `${extra.cuelist}/${fmtCue(id)}`, cuelist: extra.cuelist, cue: id, address: cueKey(extra.cuelist, id) });
      const own = kind === 'group' ? show.groupSelection(id) : null;
      ctx.selection.set({ kind: `dmx.${kind}`, id, address: recordKey(kind, id) }, own && fixtureItem(own.ids, own.parts, [id]));
    },
    isPicked(kind, id, cuelist = null) {
      const s = current();
      if (s.kind !== `dmx.${kind}`) return false;
      return kind === 'cue' ? s.cuelist === cuelist && s.cue === id : s.id === id;
    },
    /** fn() when the DMX selection changes. */
    on: (fn) => ctx.selection.on((cur, { ext }) => ext === 'dmx' && fn(cur)),
  };
}

/** Pick areas of an effect by their numbers: the Pixels panel and the Inspector mark them, the other panels their fixtures. */
export function pickAreas(ctx, show, id, areas, numbers) {
  const { model } = show;
  const { ids, parts } = pack(model, [...new Map(numbers.flatMap((i) => (areas[i] ? selectedBy(model, areas[i]) : [])).map((x) => [String(x), x])).values()]);
  ctx.selection.set({ kind: 'dmx.effect', id, address: recordKey('effect', id), areas: [...numbers].sort((a, b) => a - b) }, fixtureItem(ids, parts));
}

/** The group that selects exactly this in this order (what a tile of the Groups panel selects), or undefined. */
export function groupOf(show, ids, parts = {}) {
  const wanted = String(unpack(show.model, ids, parts));
  return list(show.model, 'group').find((g) => ((own) => String(unpack(show.model, own.ids, own.parts)) === wanted)(show.groupSelection(g.id)))?.id;
}

/**
 * What the selection would bring into a pixel map: the group that is selected, by itself or by what it selects, else each
 * whole fixture (an area is of a fixture or a group: parts of fixtures need a group).
 */
export function pixelTargets(show, sel) {
  const cur = sel.current();
  const [ids, parts] = [sel.fixtures(), sel.parts()];
  const group = cur.kind === 'dmx.group' ? cur.id : ids.length > 1 || parts[ids[0]] ? groupOf(show, ids, parts) : undefined;
  return group == null ? ids.filter((id) => !parts[id]).map((fixture) => ({ fixture })) : [{ group }];
}

/** What an area of a pixel map is of, by name. */
export const targetLabel = (model, area) => (area.group ? label(model, 'group', area.group) : label(model, 'fixture', area.fixture));

/**
 * The menu that brings fixtures into a pixel map (`map`: an effect, or null for a new one): the selected ones, a
 * group as a whole, or a single one. `onPick(targets)` gets those that can come in ({ group } or { fixture }).
 */
export function pixelItems(ctx, show, sel, map, onPick) {
  const { model } = show;
  const t = ctx.t;
  const countOf = (targets) => String(targets.reduce((n, to) => n + (to.group ? show.groupIds(to.group).length : 1), 0));
  const item = (to, name) => {
    const free = freeFor(model, map, [to]);
    const types = free.length ? null : typesOf(model, map, [to]);
    return { label: name, hint: free.length ? (to.group ? countOf(free) : '') : t(types && lightsOf(model, to, types) ? 'values.here' : 'pixels.noColor'), disabled: !free.length, onClick: () => onPick(free) };
  };
  const [groups, fixtures] = ['group', 'fixture'].map((kind) => list(model, kind).map(({ id }) => item({ [kind]: id }, label(model, kind, id))));
  const selected = freeFor(model, map, pixelTargets(show, sel));
  return [
    { label: t('pixels.selected'), title: Object.keys(sel.parts()).length && !selected.length ? t('pixels.partsHint') : '', hint: countOf(selected), disabled: !selected.length, onClick: () => onPick(selected) },
    ...(groups.length ? [{ group: t('panels.groups') }, ...groups] : []),
    ...(fixtures.length ? [{ group: t('panels.fixtures') }, ...fixtures.filter((i) => !i.disabled), ...fixtures.filter((i) => i.disabled)] : []),
  ];
}

// ───────────────────────── writes ─────────────────────────

/**
 * Playback: GO, BACK and OFF are the backend's commands (relative: the backend knows the sequence). With no backend
 * running they fall back to writing `current` (an absolute take), so the mirror still previews the show.
 */
export function playback(ctx, show) {
  const take = (cl, cue) => ctx.kv.write(`dmx/cuelist/${cl}/current`, cue);
  const run = (id, arg) => ctx.backend.online && ctx.commands.run(id, arg);
  const program = programmerWriter(ctx);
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
      program([...show.model.live.programmer.keys()].map((k) => [k, null]));
    },
    blackout(on) {
      ctx.kv.write('dmx/blackout', !!on);
    },
  };
}

/**
 * Programmer values, however many, as one request (dmx/@program): program([[progKey, 0..1 or null to release],
 * …]). While one is on its way the next ones gather, the newest value of a channel counting, so a
 * fader dragged over the whole rig has one request in flight. It is taken whole or refused whole, with one message.
 */
export function programmerWriter(ctx) {
  let waiting = new Map();
  let sending = false;
  return async (values) => {
    for (const [key, v] of values) waiting.set(key, v == null ? null : Math.min(1, Math.max(0, v)));
    if (sending) return;
    sending = true;
    try {
      while (waiting.size) {
        const batch = Object.fromEntries(waiting);
        waiting = new Map();
        await ctx.bus.request('dmx/@program', { values: batch });
      }
    } catch (err) {
      waiting = new Map();
      ctx.toast(ctx.t('programmer.failed', { error: err.message }), 'error');
    } finally {
      sending = false;
    }
  };
}

/**
 * The keys that are deleted with a record, for the undo (public/undo.js `along`): a cuelist's cues, by the engine; the links of an
 * effect's fields, by Logic (`logic.cleanup` in the manifest).
 */
function goesWith(key) {
  const k = parseKey(key);
  if (k?.type !== 'record') return undefined;
  if (k.kind === 'cuelist') return [`dmx/cue/${k.id}/*`];
  return k.kind === 'effect' ? [{ keys: `${RULE_PREFIX}*`, where: (rule) => linksEffect(rule, k.id) }] : undefined;
}

/** Write a whole record; a record this client has not seen yet is created (refused if it appeared meanwhile). */
export function putRecord(ctx, key, value) {
  const create = !ctx.kv.entry(key);
  return ctx.kv.write(key, value, { create, along: goesWith(key), message: (err) => ctx.t('write.failed', { key, error: err.message }) });
}

/** Merge fields into a record: the engine applies the patch to its current value. */
export function patchRecord(ctx, key, patch) {
  if (!ctx.kv.entry(key)?.value) return;
  return ctx.kv.write(key, patch, { merge: true, message: (err) => ctx.t('write.failed', { key, error: err.message }) });
}

/** Delete a record; what else goes with it is deleted by its owner (`goesWith`). */
export async function removeRecord(ctx, key) {
  return ctx.kv.write(key, undefined, { along: goesWith(key) });
}

// ───────────────────────── command line ─────────────────────────

/** The api command.js executes against (see its header). */
export function commandApi(ctx, show, sel) {
  const pb = playback(ctx, show);
  return {
    show: show.model,
    selection: () => sel.fixtures(),
    parts: () => sel.parts(),
    select: (ids, parts) => sel.selectFixtures(ids, { parts }),
    wire: (u) => show.wire(u),
    goTarget: () => show.goTarget,
    setGoTarget: (id) => (show.goTarget = id),
    program: programmerWriter(ctx),
    put: (key, value) => ctx.kv.write(key, value),
    remove: (key) => removeRecord(ctx, key),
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
 * The command-line input both the Programmer and the Keypad show. Before anything is typed it reads the command of the
 * selection, which `At 50` or `Release` goes to; → takes that text into the line to change it. Enter runs, Tab completes (the faint ghost text
 * previews the top suggestion), ↑/↓ walk the page's history, Escape leaves. A failed line stays for fixing with the
 * failing word marked in `msg`; an executed one joins the history, and what it did stands in the empty line for a moment,
 * so nothing under the line moves. `el` is the line, for a pane header or a body, `msg` what goes under it, in the body.
 */
export function commandLine(ctx, show, sel) {
  const { h } = ctx.ui;
  const t = ctx.t;
  const api = commandApi(ctx, show, sel);
  const input = h('input', { class: 'dmx-cmd-in', type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': t('cmd.label') });
  const typed = h('span', { class: 'typed' });
  const hint = h('span', { class: 'hint' });
  const ghost = h('div', { class: 'dmx-cmd-ghost', 'aria-hidden': 'true' }, typed, hint);
  const done = h('div', { class: 'dmx-cmd-done', role: 'status' });
  const msg = h('div', { class: 'dmx-cmd-msg', role: 'status' });
  let fading = 0;
  let cursor = show.history.length;
  const refreshGhost = () => {
    const text = input.value;
    if (text) done.textContent = '';
    const sg = suggest(api, text);
    const top = sg.items[0];
    typed.textContent = text;
    hint.textContent = text && top ? (sg.replaceLen ? top.slice(sg.replaceLen) : `${/\s$/.test(text) ? '' : ' '}${top}`) : '';
  };
  const say = (text, error = false) => {
    done.textContent = '';
    msg.textContent = text;
    msg.classList.toggle('err', error);
  };
  const showSelection = () => {
    const text = sel.command();
    if (text === input.placeholder) return;
    input.placeholder = text;
    done.textContent = '';
  };
  const confirm = (text) => {
    showSelection();
    say('');
    done.textContent = text;
    clearTimeout(fading);
    fading = setTimeout(() => (done.textContent = ''), 4000);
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
      confirm(res.code === 'selected' ? '' : commandText(t, res)); // a selection is in the empty line already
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
    } else if (e.key === 'ArrowRight' && !input.value && input.placeholder) {
      e.preventDefault();
      input.value = `${input.placeholder} `;
      refreshGhost();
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
  sel.on(showSelection);
  show.on(showSelection); // a fixture is renamed or gone
  showSelection();
  input.addEventListener('input', refreshGhost);
  input.addEventListener('scroll', () => (ghost.scrollLeft = input.scrollLeft));
  const el = h('div', { class: 'dmx-cmd' }, input, ghost, done);
  return {
    el,
    msg,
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

/**
 * A schema in which every field that names a record (refKind: a fixture, a channel type, a group…) is a select
 * of that kind's records, called by `label`. Returns { schema, t }: the translator resolves the generated
 * labels and falls back to the schema owner's catalog. Works on whole roots ($defs included) and single fields.
 */
export function withRefs(schema, model, baseT) {
  const names = new Map();
  const map = (node) => {
    if (Array.isArray(node)) return node.map(map);
    if (!isObj(node)) return node;
    const ref = refKind(node);
    if (ref && model.rec[ref]) {
      const ids = [...model.rec[ref].keys()].sort((a, b) => a - b);
      const labels = {};
      for (const id of ids) {
        const k = `dmx.ref.${ref}.${id}`;
        names.set(k, label(model, ref, id));
        labels[id] = k;
      }
      const none = node['x-ui'].none; // the text of 0, where a record may name none
      if (none) labels[0] = none;
      return { ...node, enum: none ? [0, ...ids] : ids, 'x-ui': { widget: 'select', ...node['x-ui'], labels } };
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, map(v)]));
  };
  return { schema: map(schema), t: (key, params) => names.get(key) ?? baseT(key, params) };
}

/** The declared schema of a key as a form root (its $defs kept), refs resolved. null when undeclared. */
export function formSchema(key, model) {
  const hit = schemas.schemaFor(key);
  if (!hit) return null;
  const base = deref(hit.schema, hit.root);
  // A field that is only a `$ref` (a cue's `values`) takes the definition's title: the form labels it with that.
  const properties = base.properties && Object.fromEntries(Object.entries(base.properties).map(([k, v]) => [k, v?.$ref ? (({ $ref: _r, ...own }) => ({ ...deref(v, hit.root), ...own }))(v) : v]));
  const root = { ...base, ...(properties ? { properties } : {}), $defs: hit.root.$defs };
  const r = withRefs(root, model, schemas.schemaT(hit.extId));
  return { schema: r.schema, root: r.schema, t: r.t, readOnly: isReadOnly(hit.schema) };
}

// ───────────────────────── records ─────────────────────────

/** The schema defaults of a record key: the manifest's declaration of what a new record starts as. */
function defaultsOf(key) {
  const form = schemas.formOf(key);
  return form ? defaultsFor(form.schema, form.root) ?? {} : {};
}

/** Default record of a kind for "add" (the manifest's defaults plus what the kind needs to be valid). */
export function newRecord(model, kind, id, t) {
  let name = `${kindTitle(t, kind)} ${id}`;
  if (NAMED.has(kind)) {
    const taken = new Set([...model.rec[kind].values()].map((r) => r.name));
    for (name = kindTitle(t, kind); taken.has(name); ) name = incrementName(name);
  }
  const base = defaultsOf(recordKey(kind, id));
  switch (kind) {
    case 'channel-type':
      return { ...base, name, family: list(model, 'family')[0]?.id ?? 1 };
    case 'fixture-type':
      return { ...base, name, gobos: [], channels: [] };
    case 'group':
      return { ...base, name, lines: [] };
    case 'preset':
      return { ...base, name, values: [] };
    case 'effect':
      return { ...base, name, rows: [] };
    case 'interface':
      return { ...base, name, artUniverse: Math.max(0, id - 1) % 16, universe: id };
  }
  return { ...base, name };
}

/** A cue record from a cuelist's defaults and what it stores (model.js cueContent). */
export function newCue(model, cl, { values, effects }, name = '') {
  const base = defaultsOf(`dmx/cue/${cl}/1`);
  return { ...base, name, fadeSec: get(model, 'cuelist', cl)?.fadeSec ?? base.fadeSec, values, effects };
}

export { nextCueId, prevCueId };

/**
 * A new item of a record's list, ready to be written: `base` (the schema's defaults and what was picked) plus a real
 * reference in every field of one (refKind) that has none (the lowest-numbered record of that kind), since a reference has no static default and an item
 * without one is refused. A fixture type's channel takes the next free DMX channel. `{ item }`, or `{ missing: <kind> }` when no record of a needed kind exists.
 */
export function newListItem(model, listKey, itemSchema, root, base, current = []) {
  const item = { ...base };
  const props = deref(itemSchema, root)?.properties ?? {};
  for (const [k, raw] of Object.entries(props)) {
    const kind = refKind(deref(raw, root));
    if (!kind || item[k]) continue;
    const first = list(model, kind)[0];
    if (!first) return { missing: kind };
    item[k] = first.id;
  }
  if (listKey === 'channels' && 'dmxChannel' in props) {
    const end = current.reduce((m, c) => Math.max(m, (Number(c?.dmxChannel) || 0) + (c?.res === '16bit' ? 1 : 0)), 0);
    item.dmxChannel = Math.min(512, end + 1);
  }
  // A value starts at the default of its channel type.
  if ('channelType' in props && 'value' in props) item.value = model.rec['channel-type'].get(item.channelType)?.defaultValue ?? 0;
  return { item };
}
