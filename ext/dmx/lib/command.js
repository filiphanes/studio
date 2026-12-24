/**
 * The grandMA-style command line (pure: no DOM, no bus): tokenizer, parser, executor and completion. The
 * Programmer's input and the Keypad run the same parser over an `api` the panel supplies, so both write the same
 * keys:
 *
 *   api = {
 *     show,                          the show model (model.js)
 *     selection() → [fixture id]     the fixture selection;   select(ids, parts) replaces it
 *     parts() → { id: [part, …] }    of the selected fixtures that are not selected as a whole (selection.js)
 *     wire(universe) → Uint8Array    the mirror's frame, the base of a relative At (or null)
 *     goTarget() → cuelist id | null;  setGoTarget(id)
 *     program([[key, value], …])     programmer values in one step, by progKey (model.js); null releases
 *     put(key, value)                a record or parameter write;   remove(key) deletes the key
 *     go(cl) back(cl) off(cl) take(cl, cue) release()   playback and the programmer clear (the panel runs the
 *                                    dmx.* commands, or writes `current` itself when no backend runs)
 *   }
 *
 * Results are data, never text: { ok: true, code, params } or { ok: false, error: { code, params, pos } }, and the
 * panel shows `t('cmd.<code>', params)` (pos marks the failing word with a caret). The grammar words themselves are
 * the console's language (Fixture, Thru, At…), like code, and stay English:
 *
 *   selection  [Fixture] 1 [Thru 5] [+ 7] [- 3] … Except <sel> · If <sel> · Group <n|name> [Thru <n>] · All
 *              parts of a fixture: 1.2 · 1.1 Thru 1.4 · 1.1 Thru 8.4 (1 to 4 of each) · … Every <n>: each nth, from the first
 *   values     At 50 | At Full | At Off | At +10 / -10 · <ChannelType|Family> At …  ·  Full · Off · Release · Clear
 *   objects    Preset <n|name> (recall) · Cuelist <n|name> (GO target, + Go fires it) · Cue <n> (take it)
 *   playback   Go [Cue n] [Cuelist r] · Back | Go- · Goto [Cue] n · Off Cuelist <r> · Blackout (toggles)
 *   storing    Store Preset [name] · Store Group [name] · Store Cue [n] [name] · Update
 *   editing    Delete | Label | Copy <kind> <ref> [name]   (Fixture Group Preset Cuelist Cue Effect
 *              Interface FixtureType ChannelType Family)
 *   timings    Fade / Delay / Speed / Rate <s>: accepted and ignored (the programmer is immediate)
 */
import { cueKey, cuesOf, fmtCue, get, list, cueContent, mergeCue, nextId, progKey, programmerPreset, recordKey, resolveLines } from './model.js';
import { linesOf, pack } from './selection.js';
import { cueSeq, currentOf, nextCueId, prevCueId } from './sequencer.js';
import { duplicateFixture, incrementName } from './patch-math.js';

/** Every result code (`cmd.<code>` in the panels' catalogs; the tests check both catalogs carry them). */
export const CODES = [
  'empty', 'selected', 'at', 'off', 'released', 'cleared', 'blackout', 'blackoutOff', 'preset', 'target', 'go', 'back', 'goto', 'offList',
  'storedPreset', 'storedGroup', 'storedCue', 'updated', 'deleted', 'labeled', 'copied',
  'parser', 'storeWhat', 'needKind', 'missingRef', 'labelName', 'needRef', 'unknownAfter', 'gotoCue', 'groupRef', 'thruStart', 'everyN',
  'atValue', 'atExpected', 'timing', 'unknownWord', 'ambiguous', 'noNamed', 'noGroup', 'noScope', 'noCuelists', 'noCuelist',
  'noTarget', 'emptyProgrammer', 'nothingSelected', 'presetUnfit', 'noCurrent', 'notFound', 'universeFull', 'executor',
];

export function tokenize(text) {
  const toks = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(text)))) {
    if (m[1] !== undefined) toks.push({ text: m[1].replace(/\\(.)/g, '$1'), pos: m.index, quote: true });
    else toks.push({ text: m[2], pos: m.index });
  }
  return toks;
}

const STORE_VERBS = new Set(['store', 'update', 'delete', 'label', 'copy']);
const TIMINGS = new Set(['fade', 'delay', 'speed', 'rate']);
/** Object words → record kind (KV segment); `cue` is resolved on the GO target cuelist. */
export const KIND_WORDS = {
  fixture: 'fixture',
  group: 'group',
  preset: 'preset',
  cuelist: 'cuelist',
  effect: 'effect',
  interface: 'interface',
  fixturetype: 'fixture-type',
  channeltype: 'channel-type',
  family: 'family',
};

const ok = (code = 'empty', params = {}) => ({ ok: true, code, params });
const err = (code, params = {}, pos = null) => ({ ok: false, error: { code, params, pos } });

/** `50`, `50%`, `2.5`, `.5`, `+10`, `-5` → { sign, v } or null. */
function num(tok) {
  const m = tok?.text.match(/^([+-]?)(\d+(?:\.\d*)?|\.\d+)%?$/);
  return m ? { sign: m[1], v: parseFloat(m[2]) } : null;
}
const refOf = (tok) => {
  const n = num(tok);
  return n && n.sign === '' ? n.v : tok.text;
};

// ───────────────────────── parser (syntax only, never throws) ─────────────────────────

export function parseCommand(text) {
  try {
    return parse(String(text ?? ''));
  } catch (e) {
    return err('parser', { error: e?.message ?? String(e) });
  }
}

function parse(text) {
  const toks = tokenize(text);
  if (!toks.length) return { ok: true, ast: { verb: null } };
  const w0 = toks[0].text.toLowerCase();
  if (w0 === 'blackout' && toks.length === 1) return { ok: true, ast: { verb: 'blackout' } };
  if (w0 === 'clear' && toks.length === 1) return { ok: true, ast: { verb: 'select', ops: [], at: null, clear: true, timings: {} } };
  if (STORE_VERBS.has(w0)) return parseStorage(w0, toks.slice(1), toks[0].pos);
  if (['go', 'goto', 'back', 'go-'].includes(w0)) return parsePlayback(w0, toks.slice(1), toks[0].pos);
  if (w0 === 'off' && toks[1]?.text.toLowerCase() === 'cuelist') return parsePlayback('offcl', toks.slice(1), toks[0].pos);
  return parseSelect(toks);
}

function parseStorage(verb, toks, pos0) {
  if (verb === 'update') return toks.length ? err('unknownAfter', { word: toks[0].text, verb: 'Update' }, toks[0].pos) : { ok: true, ast: { verb: 'update' } };
  const nameText = (ts) => ts.map((t) => t.text).join(' ').trim() || null;
  if (verb === 'store') {
    const kind = toks[0]?.text.toLowerCase();
    if (kind === 'preset' || kind === 'group') return { ok: true, ast: { verb: 'store', what: kind, name: nameText(toks.slice(1)) } };
    if (kind === 'cue') {
      const rest = toks.slice(1);
      const n = num(rest[0]);
      const cueId = n && n.sign === '' ? n.v : null;
      return { ok: true, ast: { verb: 'store', what: 'cue', cueId, name: nameText(cueId != null ? rest.slice(1) : rest) } };
    }
    return err('storeWhat', {}, toks[0]?.pos ?? pos0);
  }
  const word = toks[0]?.text.toLowerCase();
  if (!word || !(word in KIND_WORDS || word === 'cue')) return err('needKind', { verb: verb[0].toUpperCase() + verb.slice(1) }, toks[0]?.pos ?? pos0);
  const refTok = toks[1];
  if (!refTok) return err('missingRef', { verb, kind: word === 'cue' ? 'cue' : KIND_WORDS[word] }, toks[0].pos);
  const ref = refOf(refTok);
  if (verb === 'label') {
    const text = nameText(toks.slice(2));
    if (!text) return err('labelName', {}, refTok.pos);
    return { ok: true, ast: { verb, kind: word, ref, text } };
  }
  if (toks.length > 2) return err('unknownAfter', { word: toks[2].text, verb }, toks[2].pos);
  return { ok: true, ast: { verb, kind: word, ref } };
}

function parsePlayback(verb, toks, pos0) {
  const ast = { verb: verb === 'go-' ? 'back' : verb, clRef: null, cueRef: null };
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i].text.toLowerCase();
    if (w === 'cue' || w === 'cuelist') {
      const refTok = toks[i + 1];
      if (!refTok) return err('needRef', { word: toks[i].text }, toks[i].pos);
      if (w === 'cue') ast.cueRef = refOf(refTok);
      else ast.clRef = refOf(refTok);
      i++;
      continue;
    }
    const n = num(toks[i]);
    if (n && n.sign === '') {
      if (verb === 'offcl') ast.clRef = n.v;
      else ast.cueRef = n.v;
      continue;
    }
    return err('unknownAfter', { word: toks[i].text, verb }, toks[i].pos);
  }
  if (verb === 'goto' && ast.cueRef == null) return err('gotoCue', {}, pos0);
  return { ok: true, ast };
}

function parseSelect(toks) {
  const ast = { verb: 'select', ops: [], at: null, scope: null, clear: false, release: false, timings: {}, presetRef: null, clRef: null, cueRef: null };
  let op = null;
  let trailingGo = false;
  const flush = () => {
    if (op) ast.ops.push(op);
    op = null;
  };
  const open = (kind) => {
    flush();
    op = { op: kind, lines: [], thru: false };
  };
  /** For a group or all: what `-`, If or Except has just opened, else another one to add. */
  const openNamed = () => {
    if (!op || op.lines.length || op.all || op.group != null) open('add');
  };
  /** A fixture, or with `sub` a part of it, or the other end of a range. */
  const pushFixture = (id, sub = 0) => {
    if (!op) open('add');
    const last = op.lines.at(-1);
    if (op.thru) Object.assign(last, { thru: id !== last.from, to: id, subFrom: last.subFrom || (sub && 1), subTo: sub === last.subFrom ? 0 : sub });
    else op.lines.push({ plus: true, target: 'fixture', from: id, thru: false, to: id, subFrom: sub, subTo: 0, every: 1 });
    op.thru = false;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const w = t.text.toLowerCase();
    if (w === 'go' && i === toks.length - 1) {
      trailingGo = true;
      continue;
    }
    if (w === 'clear') {
      ast.clear = true;
      continue;
    }
    if (w === 'release') {
      ast.release = true;
      continue;
    }
    if (w === 'off') {
      ast.at = { mode: 'off' };
      continue;
    }
    if (w === 'full') {
      ast.at = { mode: 'abs', pct: 100 };
      continue;
    }
    if (w === 'fixture' || w === 'fixtures') continue;
    if (w === 'all') {
      openNamed();
      op.all = true;
      continue;
    }
    if (w === 'group') {
      const refTok = toks[i + 1];
      if (!refTok) return err('groupRef', {}, t.pos);
      openNamed();
      op.group = refOf(refTok);
      i++;
      if (['thru', 'through'].includes(toks[i + 1]?.text.toLowerCase())) {
        const n2 = num(toks[i + 2]);
        if (n2 && n2.sign === '' && typeof op.group === 'number') {
          op.groupThru = n2.v;
          i += 2;
        }
      }
      continue;
    }
    if (w === 'preset' || w === 'cuelist' || w === 'cue') {
      const refTok = toks[i + 1];
      if (!refTok) return err('needRef', { word: t.text }, t.pos);
      const ref = refOf(refTok);
      if (w === 'preset') ast.presetRef = ref;
      else if (w === 'cuelist') ast.clRef = ref;
      else ast.cueRef = ref;
      i++;
      continue;
    }
    if (w === 'thru' || w === 'through') {
      if (!op?.lines.length) return err('thruStart', {}, t.pos);
      op.thru = true;
      continue;
    }
    if (w === 'every') {
      const n = num(toks[i + 1]);
      if (!op || !(op.lines.length || op.all || op.group != null) || n?.sign !== '' || !Number.isInteger(n.v) || n.v < 1) return err('everyN', {}, t.pos);
      if (op.lines.length) op.lines.at(-1).every = n.v;
      else op.every = n.v;
      i++;
      continue;
    }
    if (w === '+' || w === ',') {
      open('add');
      continue;
    }
    if (w === '-') {
      open('sub');
      continue;
    }
    if (w === 'if' || w === 'except') {
      open(w === 'if' ? 'if' : 'sub');
      continue;
    }
    if (w === 'at') {
      const vt = toks[i + 1];
      if (!vt) return err('atValue', {}, t.pos);
      const vl = vt.text.toLowerCase();
      i++;
      if (vl === 'full') ast.at = { mode: 'abs', pct: 100 };
      else if (vl === 'off') ast.at = { mode: 'off' };
      else {
        const n = num(vt);
        if (!n) return err('atExpected', { got: vt.text }, vt.pos);
        ast.at = n.sign ? { mode: 'rel', pct: n.v * (n.sign === '-' ? -1 : 1) } : { mode: 'abs', pct: n.v };
      }
      continue;
    }
    if (TIMINGS.has(w)) {
      const n = num(toks[i + 1]);
      if (!n) return err('timing', { word: t.text }, t.pos);
      ast.timings[w] = n.v;
      i++;
      continue;
    }
    const [, id, sub] = /^(\d+)(?:\.(\d+))?$/.exec(t.quote ? '' : t.text) ?? [];
    if (id) {
      pushFixture(Number(id), Number(sub ?? 0));
      continue;
    }
    // A bare word is an attribute scope only right before "At" ("Dimmer At 50", "Red At Full").
    if ((t.quote || /^[a-z][a-z0-9 _-]*$/i.test(t.text)) && toks[i + 1]?.text.toLowerCase() === 'at') {
      ast.scope = t.text;
      continue;
    }
    return err('unknownWord', { word: t.text }, t.pos);
  }
  flush();
  if (trailingGo && ast.clRef != null) ast.verb = 'clGo';
  return { ok: true, ast };
}

// ───────────────────────── semantic helpers ─────────────────────────

/** Case-insensitive name lookup: an exact name, else a unique prefix. → { item } | { error } */
function findByName(items, name, what) {
  const q = String(name).toLowerCase();
  const exact = items.filter((x) => String(x.name ?? '').toLowerCase() === q);
  if (exact.length) return { item: exact[0] };
  const pre = items.filter((x) => String(x.name ?? '').toLowerCase().startsWith(q));
  if (pre.length === 1) return { item: pre[0] };
  if (pre.length > 1) return { error: err('ambiguous', { what, name, list: pre.slice(0, 4).map((x) => x.name).join(', ') }) };
  return { error: err('noNamed', { what, name }) };
}

/** A ref (number or name) of a record kind → { item } | { error }. */
function resolveRef(api, kind, ref) {
  if (typeof ref === 'number') {
    const item = get(api.show, kind, ref);
    return item ? { item } : { error: err('notFound', { kind, id: ref }) };
  }
  return findByName(list(api.show, kind), ref, kind);
}

function resolveScope(api, word) {
  const ct = findByName(list(api.show, 'channel-type'), word, 'channel-type');
  if (ct.item) return { ctIds: new Set([ct.item.id]) };
  const fam = findByName(list(api.show, 'family'), word, 'family');
  if (fam.item) return { ctIds: new Set(list(api.show, 'channel-type').filter((c) => c.family === fam.item.id).map((c) => c.id)) };
  return { error: err('noScope', { word }) };
}

const channelsOfFixture = (show, f) => {
  const ft = f && show.rec['fixture-type'].get(f.fixtureType);
  return Array.isArray(ft?.channels) ? ft.channels : [];
};

/** The base of a relative At: the programmer value, else the mirror's output, else 0. */
function currentValue(api, f, ch) {
  const pv = api.show.live.programmer.get(`${f.id}/${ch.subId ?? 0}/${ch.channelType}`);
  if (typeof pv === 'number') return pv;
  const wire = api.wire?.(f.universe ?? 1);
  const idx = (f.address ?? 1) - 1 + ((ch.dmxChannel ?? 1) - 1);
  return wire && idx >= 0 && idx < wire.length ? wire[idx] / 255 : 0;
}

function goTarget(api) {
  const id = api.goTarget?.();
  if (id != null && api.show.rec.cuelist.has(id)) return id;
  return list(api.show, 'cuelist')[0]?.id ?? null;
}

function resolveCuelist(api, ref) {
  if (ref == null) {
    const id = goTarget(api);
    return id == null ? { error: err('noCuelists') } : { id };
  }
  if (typeof ref === 'number') return api.show.rec.cuelist.has(ref) ? { id: ref } : { error: err('noCuelist', { ref }) };
  const r = findByName(list(api.show, 'cuelist'), ref, 'cuelist');
  return r.error ? r : { id: r.item.id };
}

// ───────────────────────── executor ─────────────────────────

export function executeAst(api, ast) {
  try {
    return execute(api, ast);
  } catch (e) {
    return err('executor', { error: e?.message ?? String(e) });
  }
}

/** Parse and execute one line. */
export function executeCommand(api, text) {
  const r = parseCommand(text);
  return r.ok ? executeAst(api, r.ast) : r;
}

function execute(api, ast) {
  if (!ast || ast.verb == null) return ok();
  switch (ast.verb) {
    case 'blackout': {
      const on = !api.show.live.blackout;
      api.put('dmx/blackout', on);
      return ok(on ? 'blackout' : 'blackoutOff');
    }
    case 'select':
      return execSelect(api, ast);
    case 'clGo':
      return execCuelist(api, ast.clRef, true);
    case 'go':
    case 'back':
    case 'goto':
    case 'offcl':
      return execPlayback(api, ast);
    case 'store':
      return ast.what === 'preset' ? storePreset(api, ast) : ast.what === 'group' ? storeGroup(api, ast) : storeCue(api, ast);
    case 'update':
      return execUpdate(api);
    case 'delete':
    case 'label':
    case 'copy':
      return execEdit(api, ast);
  }
  return err('unknownWord', { word: ast.verb });
}

/** The channels of a fixture, of one selected in part those of these parts. */
const selectedChannels = (show, id, parts) => channelsOfFixture(show, get(show, 'fixture', id)).filter((ch) => parts[id]?.includes(ch.subId ?? 0) ?? true);

/** Recall a preset into the programmer: every selected fixture takes the channel types it has, on all its selected parts. */
export function recallPreset(api, id) {
  const p = get(api.show, 'preset', id);
  if (!p) return err('notFound', { kind: 'preset', id });
  const fixtures = api.selection();
  if (!fixtures.length) return err('nothingSelected');
  const values = new Map((p.values ?? []).map((v) => [v.channelType, v.value]));
  const out = [];
  for (const fid of fixtures) {
    for (const ch of selectedChannels(api.show, fid, api.parts?.() ?? {})) {
      if (values.has(ch.channelType)) out.push([progKey(fid, ch.subId ?? 0, ch.channelType), values.get(ch.channelType)]);
    }
  }
  if (!out.length) return err('presetUnfit', { id });
  api.program(out);
  return ok('preset', { id, n: out.length });
}

function execCuelist(api, ref, fire) {
  const r = resolveCuelist(api, ref);
  if (r.error) return r.error;
  api.setGoTarget?.(r.id);
  if (!fire) return ok('target', { cuelist: r.id });
  const cue = nextCueId(api.show, r.id);
  api.go(r.id);
  return ok('go', { cuelist: r.id, cue: cue == null ? '—' : fmtCue(cue) });
}

function execPlayback(api, ast) {
  let cl;
  if (ast.clRef != null) {
    const r = resolveCuelist(api, ast.clRef);
    if (r.error) return r.error;
    cl = r.id;
    api.setGoTarget?.(cl);
  } else cl = goTarget(api);
  if (cl == null) return err('noTarget');
  if (ast.verb === 'go') {
    if (ast.cueRef != null) return takeCue(api, cl, ast.cueRef, 'go');
    const cue = nextCueId(api.show, cl);
    api.go(cl);
    return ok('go', { cuelist: cl, cue: cue == null ? '—' : fmtCue(cue) });
  }
  if (ast.verb === 'back') {
    const cue = prevCueId(api.show, cl);
    api.back(cl);
    return ok('back', { cuelist: cl, cue: cue == null ? '—' : fmtCue(cue) });
  }
  if (ast.verb === 'goto') return takeCue(api, cl, ast.cueRef, 'goto');
  api.off(cl);
  return ok('offList', { cuelist: cl });
}

function takeCue(api, cl, ref, code) {
  const n = Number(ref);
  if (!Number.isFinite(n) || !cueSeq(api.show, cl).includes(n)) return err('notFound', { kind: 'cue', id: ref });
  api.take(cl, n);
  return ok(code, { cuelist: cl, cue: fmtCue(n) });
}

function storePreset(api, ast) {
  const values = programmerPreset(api.show, api.selection(), api.parts?.());
  if (!values.length) return err('emptyProgrammer');
  const id = nextId(api.show, 'preset');
  api.put(recordKey('preset', id), { name: ast.name ?? `Preset ${id}`, values });
  return ok('storedPreset', { id });
}

function storeGroup(api, ast) {
  const sel = api.selection();
  if (!sel.length) return err('nothingSelected');
  const id = nextId(api.show, 'group');
  api.put(recordKey('group', id), { name: ast.name ?? `Group ${id}`, lines: linesOf(api.show, sel, api.parts?.()) });
  return ok('storedGroup', { id, n: sel.length });
}

function storeCue(api, ast) {
  const cl = goTarget(api);
  if (cl == null) return err('noTarget');
  const content = cueContent(api.show);
  if (!content) return err('emptyProgrammer');
  const cues = cuesOf(api.show, cl);
  const cueId = ast.cueId ?? Math.floor(cues.reduce((m, c) => Math.max(m, c.id), 0)) + 1;
  const prev = cues.find((c) => c.id === cueId);
  const fadeSec = prev?.fadeSec ?? api.show.rec.cuelist.get(cl)?.fadeSec ?? 1;
  api.put(cueKey(cl, cueId), { name: ast.name ?? prev?.name ?? `Cue ${fmtCue(cueId)}`, fadeSec, delaySec: prev?.delaySec ?? 0, autoFollowSec: prev?.autoFollowSec ?? 0, timeSec: prev?.timeSec ?? 0, ...content });
  return ok('storedCue', { cuelist: cl, cue: fmtCue(cueId), n: content.values.length });
}

function execUpdate(api) {
  const cl = goTarget(api);
  if (cl == null) return err('noTarget');
  const cur = currentOf(api.show, cl);
  if (!cur) return err('noCurrent', { cuelist: cl });
  const content = cueContent(api.show);
  if (!content) return err('emptyProgrammer');
  const cue = cuesOf(api.show, cl).find((c) => c.id === cur);
  if (!cue) return err('noCurrent', { cuelist: cl });
  api.put(cueKey(cl, cur), mergeCue(cue, content));
  return ok('updated', { cuelist: cl, cue: fmtCue(cur), n: content.values.length });
}

function execEdit(api, ast) {
  if (ast.kind === 'cue') {
    const cl = goTarget(api);
    if (cl == null) return err('noTarget');
    const n = Number(ast.ref);
    const cue = cuesOf(api.show, cl).find((c) => c.id === n);
    if (!cue) return err('notFound', { kind: 'cue', id: ast.ref });
    const { id: _id, ...rec } = cue;
    if (ast.verb === 'delete') api.remove(cueKey(cl, n));
    else if (ast.verb === 'label') api.put(cueKey(cl, n), { ...rec, name: ast.text });
    else {
      const seq = cueSeq(api.show, cl);
      const after = seq.find((x) => x > n);
      const to = after == null ? Math.floor(n) + 1 : Math.round(((n + after) / 2) * 1000) / 1000;
      api.put(cueKey(cl, to), { ...rec, name: incrementName(rec.name) });
      return ok('copied', { kind: 'cue', id: fmtCue(n), to: fmtCue(to) });
    }
    return ok(ast.verb === 'delete' ? 'deleted' : 'labeled', { kind: 'cue', id: fmtCue(n) });
  }
  const kind = KIND_WORDS[ast.kind];
  const r = resolveRef(api, kind, ast.ref);
  if (r.error) return r.error;
  const { id, ...rec } = r.item;
  if (ast.verb === 'delete') {
    api.remove(recordKey(kind, id));
    return ok('deleted', { kind, id });
  }
  if (ast.verb === 'label') {
    api.put(recordKey(kind, id), { ...rec, name: ast.text });
    return ok('labeled', { kind, id });
  }
  if (kind === 'fixture') {
    const dup = duplicateFixture(list(api.show, 'fixture'), api.show.rec['fixture-type'], r.item);
    if (!dup) return err('universeFull', { universe: rec.universe });
    api.put(recordKey('fixture', dup.id), dup.record);
    return ok('copied', { kind, id, to: dup.id });
  }
  const to = nextId(api.show, kind);
  api.put(recordKey(kind, to), { ...rec, name: incrementName(rec.name) });
  return ok('copied', { kind, id, to });
}

/** Selection algebra, then At / Off / Release on the selection. */
function execSelect(api, ast) {
  const show = api.show;
  if (ast.clear) api.release();
  if (ast.presetRef != null) {
    const r = resolveRef(api, 'preset', ast.presetRef);
    if (r.error) return r.error;
    return recallPreset(api, r.item.id);
  }
  if (ast.clRef != null) return execCuelist(api, ast.clRef, false);
  if (ast.cueRef != null) {
    const cl = goTarget(api);
    if (cl == null) return err('noTarget');
    return takeCue(api, cl, ast.cueRef, 'goto');
  }

  let targets = null;
  let parts = api.parts?.() ?? {};
  if (ast.ops.length) {
    const cur = new Map(); // "<fixture>/<part>" → [fixture, part]
    let started = false;
    for (const op of ast.ops) {
      const every = op.every ?? 1;
      let lines = op.lines;
      if (op.all) lines = [{ from: 1, thru: true, to: Math.max(1, ...show.rec.fixture.keys()), every }];
      else if (op.group != null) {
        const first = resolveRef(api, 'group', op.group);
        if (first.error) return err('noGroup', { ref: op.group });
        const { id } = first.item;
        const last = op.groupThru ?? id;
        for (let g = Math.min(id, last); g <= Math.max(id, last); g++) if (!show.rec.group.has(g)) return err('noGroup', { ref: g });
        lines = [{ target: 'group', from: id, thru: last !== id, to: last, every }];
      }
      const named = new Map(resolveLines(show, lines).map((x) => [x.join('/'), x]));
      if (op.op === 'add') {
        started = true;
        for (const [key, x] of named) if (!cur.has(key)) cur.set(key, x);
      } else for (const key of [...cur.keys()]) if (named.has(key) === (op.op === 'sub')) cur.delete(key);
    }
    if (started) {
      const now = pack(show, [...cur.values()]);
      targets = now.ids;
      parts = now.parts;
      api.select(targets, parts);
    }
  }
  const sel = targets ?? api.selection();
  let scope = null;
  if (ast.scope) {
    scope = resolveScope(api, ast.scope);
    if (scope.error) return scope.error;
  }
  if (ast.at != null || ast.release) {
    if (!sel.length) return err('nothingSelected');
    const values = [];
    for (const fid of sel) {
      const f = get(show, 'fixture', fid);
      let chans = selectedChannels(show, fid, parts);
      if (scope) chans = chans.filter((ch) => scope.ctIds.has(ch.channelType));
      for (const ch of chans) {
        const key = progKey(fid, ch.subId ?? 0, ch.channelType);
        if (ast.release) {
          if (show.live.programmer.has(key)) values.push([key, null]);
          continue;
        }
        let v;
        if (ast.at.mode === 'off') v = 0;
        else if (ast.at.mode === 'abs') v = ast.at.pct / 100;
        else v = currentValue(api, f, ch) + ast.at.pct / 100;
        values.push([key, Math.min(1, Math.max(0, v))]);
      }
    }
    if (values.length) api.program(values);
    if (ast.release) return ok('released', { n: sel.length });
    if (ast.at.mode === 'off') return ok('off', { n: sel.length });
    return ok('at', { n: sel.length, value: `${ast.at.mode === 'rel' && ast.at.pct > 0 ? '+' : ''}${Math.round(ast.at.pct)}%` });
  }
  if (targets) return ok('selected', { n: targets.length });
  if (ast.clear) return ok('cleared');
  return ok();
}

// ───────────────────────── completion ─────────────────────────

const TOP = ['Fixture', 'Group', 'All', 'Preset', 'Cuelist', 'Cue', 'At', 'Go', 'Goto', 'Back', 'Off', 'Release', 'Clear', 'Blackout', 'Store', 'Update', 'Delete', 'Label', 'Copy'];
const MID = ['Fixture', 'Group', 'All', 'Preset', 'Cuelist', 'Cue', 'At', 'Thru', 'Every', 'If', 'Except', '+', '-', 'Fade'];
const quote = (n) => (/\s/.test(n) ? `"${n}"` : n);

/** Next-word suggestions: { items: [string], replaceLen } (replaceLen = the partial word they complete). */
export function suggest(api, text) {
  try {
    const show = api.show;
    const s = String(text ?? '');
    const toks = tokenize(s);
    const partial = toks.length > 0 && !/\s$/.test(s);
    const prev = (partial ? toks[toks.length - 2] : toks[toks.length - 1])?.text.toLowerCase() ?? '';
    const part = partial ? toks[toks.length - 1].text : '';
    let pool;
    if (!toks.length || (partial && toks.length === 1)) pool = TOP;
    else
      switch (prev) {
        case 'fixture':
        case 'fixtures':
          pool = list(show, 'fixture').map((f) => String(f.id));
          break;
        case 'group':
          pool = list(show, 'group').map((g) => quote(g.name ?? String(g.id)));
          break;
        case 'preset':
          pool = list(show, 'preset').map((p) => quote(p.name ?? String(p.id)));
          break;
        case 'cuelist':
          pool = list(show, 'cuelist').map((c) => quote(c.name ?? String(c.id)));
          break;
        case 'at':
          pool = ['Full', 'Off', '0', '25', '50', '75', '100'];
          break;
        case 'go':
        case 'goto':
        case 'back':
          pool = ['Cue', 'Cuelist'];
          break;
        case 'store':
          pool = ['Preset', 'Group', 'Cue'];
          break;
        case 'delete':
        case 'label':
        case 'copy':
          pool = ['Fixture', 'Group', 'Preset', 'Cuelist', 'Cue', 'Effect'];
          break;
        case 'thru':
        case 'through':
        case 'if':
        case 'except':
        case 'fade':
        case 'delay':
          pool = [];
          break;
        default:
          pool = MID;
      }
    const q = part.toLowerCase();
    let items = pool.filter((w) => q && w.toLowerCase().replace(/^"/, '').startsWith(q.replace(/^"/, '')));
    if (!items.length && !partial) items = pool.slice(0, 8);
    return { items: [...new Set(items)].slice(0, 8), replaceLen: partial ? part.length : 0 };
  } catch {
    return { items: [], replaceLen: 0 };
  }
}
