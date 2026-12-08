// The panels' pure modules (node --test ext/dmx/test): the show model built from KV records and its mapping to the
// engine manifest, the WASM mirror fed from it, the command-line parser and executor, patch math and the cue
// sequencer; plus the catalogs (every result code, kind and manifest title translated in both languages).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyChange, createShow, cueKey, get, list, nextId, parseKey, programmerValues, rangeIds, resolveGroup, structuralKey, toMirrorManifest } from '../lib/model.js';
import { duplicateFixture, footprintOf, incrementName, nextFreeAddress, occupiedRanges, overlaps } from '../lib/patch-math.js';
import { currentOf, nextCueId, prevCueId } from '../lib/sequencer.js';
import { columnShape, orderFields, pickView, refKinds, swipeIds, withUnit } from '../lib/views.js';
import { CODES, executeCommand, KIND_WORDS, parseCommand, suggest } from '../lib/command.js';
import { WasmMirror } from '../lib/mirror.js';
import { CHANNEL_TYPES, FAMILIES, FIXTURE_TYPES, mergeLibrary } from '../lib/library.js';
import { coerce, matchSchema, schemaEntries } from '../../../public/schema-registry.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
const demo = readJson('demo.show.json');

/** The demo show as the KV watch would deliver it. */
function demoShow() {
  const show = createShow();
  for (const [k, v] of Object.entries(demo.records)) applyChange(show, `dmx/${k}`, v);
  return show;
}

/** A command-line api over a show model that records its writes (and applies them, like the KV echo would). */
function fakeApi(show = demoShow()) {
  const writes = [];
  let selection = [];
  let target = null;
  const apply = (key, value) => {
    writes.push([key, value]);
    applyChange(show, key, value);
  };
  return {
    writes,
    show,
    selection: () => selection,
    select: (ids) => (selection = [...ids]),
    groupIds: (id) => resolveGroup(show, id),
    wire: () => null,
    goTarget: () => target,
    setGoTarget: (id) => (target = id),
    set: apply,
    put: apply,
    remove: (key) => apply(key, undefined),
    go: (cl) => apply(`dmx/cuelist/${cl}/current`, nextCueId(show, cl)),
    back: (cl) => apply(`dmx/cuelist/${cl}/current`, prevCueId(show, cl) ?? 0),
    off: (cl) => apply(`dmx/cuelist/${cl}/current`, 0),
    take: (cl, cue) => apply(`dmx/cuelist/${cl}/current`, cue),
    release: () => {
      for (const k of [...show.live.programmer.keys()]) apply(`dmx/programmer/${k}`, undefined);
    },
  };
}

// ───────────────────────── model ─────────────────────────

test('parseKey names records, cues, live parameters and programmer values', () => {
  assert.deepEqual(parseKey('dmx/fixture/3'), { type: 'record', kind: 'fixture', id: 3 });
  assert.deepEqual(parseKey('dmx/cue/1/2.5'), { type: 'cue', kind: 'cue', cuelist: 1, cue: 2.5 });
  assert.deepEqual(parseKey('dmx/cuelist/2/level'), { type: 'live', kind: 'cuelist', id: 2, part: 'level' });
  assert.deepEqual(parseKey('dmx/programmer/6/1/8'), { type: 'programmer', kind: 'programmer', fixture: 6, sub: 1, channelType: 8 });
  assert.deepEqual(parseKey('dmx/gm'), { type: 'live', kind: 'gm' });
  assert.equal(parseKey('dmx/fixture/x'), null);
  assert.equal(parseKey('dmx/group/1/level'), null);
  assert.equal(parseKey('other/fixture/1'), null);
  assert.equal(cueKey(1, 2.5), 'dmx/cue/1/2.5');
});

test('applyChange keeps records, cues and live values; a delete removes them', () => {
  const show = demoShow();
  assert.equal(list(show, 'fixture').length, 6);
  assert.equal(get(show, 'fixture', 3).name, '3 - RGB Spot');
  assert.equal(show.cues.get(1).size, 7);
  assert.equal(show.live.bpm.get(1), 120);
  applyChange(show, 'dmx/programmer/1/0/1', 0.5);
  assert.deepEqual(programmerValues(show), [{ fixtureId: 1, subId: 0, channelType: 1, value: 0.5 }]);
  applyChange(show, 'dmx/fixture/3', undefined);
  assert.equal(get(show, 'fixture', 3), null);
  applyChange(show, 'dmx/cue/1/7', undefined);
  assert.equal(show.cues.get(1).size, 6);
  assert.equal(nextId(show, 'fixture'), 7);
});

test('records map to the engine manifest with integer enums and the live values folded in', () => {
  const show = demoShow();
  applyChange(show, 'dmx/speed-master/1/bpm', 90);
  applyChange(show, 'dmx/effect/1/size', 0.5);
  const m = toMirrorManifest(show);
  assert.equal(m.fixtures.length, 6);
  const ct = m.channelTypes.find((c) => c.id === 2);
  assert.equal(ct.blend, 1); // htp
  assert.equal(ct.reactGm, 1);
  const cl = m.cuelists.find((c) => c.id === 1);
  assert.equal(cl.mode, 0); // normal
  assert.equal(cl.cues.length, 7);
  assert.deepEqual(cl.cues.map((c) => c.cueId), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(m.speedMasters.find((s) => s.id === 1).bpm, 90);
  const fx = m.effects.find((e) => e.id === 1);
  assert.equal(fx.size, 0.5);
  assert.equal(fx.rows[0].curve, 2); // sine
  // A live value is not structural: the compiled shape stays when only levels move.
  const before = structuralKey(m);
  applyChange(show, 'dmx/cuelist/1/level', 0.3);
  assert.equal(structuralKey(toMirrorManifest(show)), before);
});

test('groups resolve their lines (thru ranges, minus lines, nested groups)', () => {
  const show = demoShow();
  assert.deepEqual(resolveGroup(show, 1), [1, 2, 3, 4, 5, 6]);
  applyChange(show, 'dmx/group/3', { name: 'Not 4', lines: [{ plus: true, target: 'group', from: 2, thru: false, to: 2 }, { plus: false, target: 'fixture', from: 4, thru: false, to: 4 }] });
  assert.deepEqual(resolveGroup(show, 3), [3, 5, 6]);
  assert.deepEqual(rangeIds([5, 1, 3, 2], 3, 1), [1, 3, 2]); // positions, either direction
});

// ───────────────────────── mirror ─────────────────────────

test('the WASM mirror compiles the demo show and previews cues and the programmer', async () => {
  const show = demoShow();
  const m = await new WasmMirror().load(fs.readFileSync(path.join(DIR, 'lib', 'show.wasm')));
  assert.equal(m.build(toMirrorManifest(show)), true, m.readError());
  m.grandMaster(1);
  m.cuelistLevel(1, 1);
  m.cuelistSnap(1, 1);
  m.tick(100_000);
  assert.deepEqual([...m.wire(1).slice(0, 2)], [255, 255]);
  m.programmerSet(1, 0, 1, 0.5);
  m.tick(1000);
  assert.equal(m.wire(1)[0], 128);
  m.grandMaster(0);
  m.tick(1000);
  assert.equal(m.wire(1)[1], 0);
  assert.deepEqual([...m.groupFixtureIds(2)], resolveGroup(show, 2));
});

// ───────────────────────── sequencer ─────────────────────────

test('GO and BACK walk the cue order; the end stops unless the cuelist is a chaser', () => {
  const show = demoShow();
  assert.equal(currentOf(show, 1), 0);
  assert.equal(nextCueId(show, 1), 1);
  assert.equal(prevCueId(show, 1), null);
  applyChange(show, 'dmx/cuelist/1/current', 3);
  assert.equal(nextCueId(show, 1), 4);
  assert.equal(prevCueId(show, 1), 2);
  applyChange(show, 'dmx/cuelist/1/current', 7);
  assert.equal(nextCueId(show, 1), null);
  applyChange(show, 'dmx/cuelist/1', { ...get(show, 'cuelist', 1), id: undefined, mode: 'chaser' });
  assert.equal(nextCueId(show, 1), 1);
  // The backend's live state wins over the parameter.
  applyChange(show, 'dmx/cuelist/1/live', { current: 2, next: 3, previous: 1, fading: false, startedAt: 0 });
  assert.equal(currentOf(show, 1), 2);
  // A deleted current cue continues with the next higher number.
  applyChange(show, 'dmx/cuelist/1/live', undefined);
  applyChange(show, 'dmx/cuelist/1/current', 4.5);
  assert.equal(nextCueId(show, 1), 5);
});

// ───────────────────────── patch math ─────────────────────────

test('patch math: footprints, free addresses, overlaps, duplicates', () => {
  const show = demoShow();
  const types = show.rec['fixture-type'];
  const fixtures = list(show, 'fixture');
  assert.equal(footprintOf(types.get(1)), 1);
  assert.equal(footprintOf({ channels: [{ dmxChannel: 3, res: '16bit' }] }), 4);
  assert.deepEqual(occupiedRanges(fixtures, types)[1].map((r) => [r.from, r.to]), [[1, 1], [2, 2], [3, 5], [6, 8], [9, 12]]);
  assert.equal(nextFreeAddress(fixtures, types, 1, 3), 13);
  assert.equal(nextFreeAddress(fixtures, types, 3, 3), 1);
  // A gap is reused.
  const gap = fixtures.filter((f) => f.id !== 3);
  assert.equal(nextFreeAddress(gap, types, 1, 3), 3);
  assert.equal(nextFreeAddress(gap, types, 1, 4), 13);
  assert.equal(nextFreeAddress([{ id: 1, fixtureType: 9, universe: 1, address: 1 }], new Map([[9, { channels: [{ dmxChannel: 510 }] }]]), 1, 3), 0);
  assert.deepEqual(overlaps(fixtures, types, { id: 99, fixtureType: 2, universe: 1, address: 5 }), [3, 4]);
  assert.deepEqual(overlaps(fixtures, types, { ...get(show, 'fixture', 4) }), []);
  assert.equal(incrementName('Spot 2'), 'Spot 3');
  assert.equal(incrementName('3 - RGB Spot'), '4 - RGB Spot');
  assert.equal(incrementName('Pars'), 'Pars 2');
  const dup = duplicateFixture(fixtures, types, get(show, 'fixture', 4));
  assert.deepEqual(dup, { id: 7, record: { name: '4 - RGB Spot 3', fixtureType: 2, universe: 1, address: 13 } });
});

// ───────────────────────── object views ─────────────────────────

test('object views: the remembered view, column order and shape, swipe ranges', () => {
  assert.equal(pickView(undefined), 'tiles');
  assert.equal(pickView('table'), 'table');
  assert.equal(pickView('nope', ['tiles', 'table'], 'table'), 'table');
  assert.equal(pickView('nope', ['table'], 'tiles'), 'table', 'a fallback the panel does not offer is skipped');
  // fields first, then name, then x-ui.order, then declaration order (the manifest serves sorted keys).
  const props = { a: {}, c: { 'x-ui': { order: -1 } }, name: {}, b: {} };
  assert.deepEqual(orderFields(props, ['b']), ['b', 'name', 'c', 'a']);
  assert.deepEqual(columnShape('name', { type: 'string' }), { width: 'minmax(110px, 1fr)', align: 'left', mono: false, sortable: true });
  assert.deepEqual(columnShape('address', { type: 'integer' }), { width: '72px', align: 'right', mono: true, sortable: true });
  assert.equal(columnShape('fixtureType', { type: 'integer', 'x-ui': { ref: 'fixture-type' } }).width, 'minmax(110px, 1fr)', 'a reference stretches');
  assert.equal(columnShape('values', { type: 'array' }).sortable, false);
  assert.equal(columnShape('enabled', { type: 'boolean' }).width, '64px');
  assert.equal(withUnit('1', 'Hz'), '1 Hz');
  assert.equal(withUnit('', 'Hz'), '');
  assert.deepEqual([...refKinds({ a: { 'x-ui': { ref: 'group' } }, b: [{ items: { 'x-ui': { ref: 'fixture' } } }] })].sort(), ['fixture', 'group']);
  // Positions in the record's id order, either direction, clamped; `add` extends the base selection.
  const order = [5, 3, 8, 1];
  assert.deepEqual(swipeIds(order, 1, 3), [3, 8, 1]);
  assert.deepEqual(swipeIds(order, 3, 1), [3, 8, 1]);
  assert.deepEqual(swipeIds(order, 1, 2), [3, 8]);
  assert.deepEqual(swipeIds(order, 1, 3, { add: true, base: [9] }), [9, 3, 8, 1]);
  assert.deepEqual(swipeIds(order, -5, 99), [5, 3, 8, 1]);
});

// ───────────────────────── command line ─────────────────────────

test('the parser reads selections, values and verbs', () => {
  const p = (text) => parseCommand(text);
  assert.equal(p('Fixture 1 Thru 3 At 50').ok, true);
  assert.equal(p('1 thru 3 + 5 - 2 at full').ok, true);
  assert.equal(p('Group 2 Full').ok, true);
  assert.equal(p('Store Cue 8 "Big look"').ok, true);
  assert.equal(p('Cuelist 1 Go').ok, true);
  assert.equal(p('Goto').ok, false);
  const bad = p('Fixture 1 Florp');
  assert.equal(bad.ok, false);
  assert.ok(CODES.includes(bad.error.code));
  assert.equal(typeof bad.error.pos, 'number');
});

test('the executor selects fixtures, programs values and stores', () => {
  const api = fakeApi();
  let r = executeCommand(api, 'Fixture 1 Thru 3');
  assert.equal(r.ok, true);
  assert.equal(r.code, 'selected');
  assert.deepEqual(api.selection(), [1, 2, 3]);
  r = executeCommand(api, 'Fixture 1 Thru 3 + 5 - 2 At 50');
  assert.equal(r.code, 'at');
  assert.deepEqual(api.selection(), [1, 3, 5]);
  assert.equal(api.show.live.programmer.get('1/0/1'), 0.5);
  r = executeCommand(api, 'Group 2 Full');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(api.selection(), [3, 4, 5, 6]);
  r = executeCommand(api, 'Store Preset "Mine"');
  assert.equal(r.code, 'storedPreset');
  assert.equal(get(api.show, 'preset', r.params.id).name, 'Mine');
  r = executeCommand(api, 'Clear');
  assert.equal(r.ok, true);
  assert.equal(api.show.live.programmer.size, 0);
  r = executeCommand(api, 'Cuelist 1 Go');
  assert.equal(r.code, 'go');
  assert.equal(api.show.live.current.get(1), 1);
  r = executeCommand(api, 'Go');
  assert.equal(api.show.live.current.get(1), 2);
  r = executeCommand(api, 'Blackout');
  assert.equal(r.code, 'blackout');
  assert.equal(api.show.live.blackout, true);
  assert.equal(executeCommand(api, 'Blackout').code, 'blackoutOff');
  r = executeCommand(api, 'Delete Group 99');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'notFound');
  r = executeCommand(api, 'Fixture 1 At');
  assert.equal(r.ok, false);
  for (const res of [r, executeCommand(api, 'Fixture 1 Florp'), executeCommand(api, 'Store')]) assert.ok(CODES.includes(res.error.code), res.error.code);
});

test('completion suggests the console words', () => {
  const api = fakeApi();
  const s = suggest(api, 'Fix');
  assert.ok(s.items.some((w) => /^fixture/i.test(w)));
});

// ───────────────────────── catalogs ─────────────────────────

test('every result code, kind and manifest title is translated in both catalogs', () => {
  const en = readJson('locales/en.json');
  const sk = readJson('locales/sk.json');
  const manifest = readJson('manifest.json');
  const keys = new Set();
  for (const c of CODES) keys.add(`cmd.${c}`);
  for (const k of [...new Set(Object.values(KIND_WORDS)), 'cue']) keys.add(`kinds.${k}`);
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    if (typeof n.titleKey === 'string') {
      keys.add(n.titleKey);
      if (Array.isArray(n.enum) && !n['x-ui']?.labels) for (const v of n.enum) keys.add(`${n.titleKey}.${v}`);
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(manifest);
  for (const id of Object.keys(manifest.commands ?? {})) keys.add(`commands.${id}`);
  for (const [point, entries] of Object.entries(manifest.contributes ?? {})) for (const id of Object.keys(entries)) keys.add(`contributes.${point}.${id}`);
  for (const f of fs.readdirSync(path.join(DIR, 'panels'))) if (f.endsWith('.js')) keys.add(`panels.${f.slice(0, -3)}`);
  const missing = [...keys].filter((k) => !(k in en) || !(k in sk));
  assert.deepEqual(missing, []);
});

test("the shared modules' literal t('…') keys exist", () => {
  const en = readJson('locales/en.json');
  const shell = JSON.parse(fs.readFileSync(path.join(DIR, '..', '..', 'public', 'locales', 'en.json'), 'utf8'));
  const missing = [];
  for (const f of fs.readdirSync(path.join(DIR, 'lib')).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(DIR, 'lib', f), 'utf8');
    for (const m of src.matchAll(/(?<![\w.])t\(\s*'([a-zA-Z0-9_.-]+)'/g)) if (!(m[1] in en) && !(m[1] in shell)) missing.push(`lib/${f}: ${m[1]}`);
  }
  assert.deepEqual(missing, []);
});

test('the standard types merge by name, validate against the manifest and add nothing twice', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json'), 'utf8'));
  const entries = schemaEntries([{ id: 'dmx', ...manifest }]);
  const show = createShow();
  applyChange(show, 'dmx/fixture-type/1', { name: 'Fixture type 1', image: '', gobos: [], channels: [] });
  applyChange(show, 'dmx/family/1', { name: 'dimmer', blend: 'htp', reactGm: true }); // matched case-insensitively
  const writes = mergeLibrary(show);
  assert.equal(writes.filter((w) => w.key.startsWith('dmx/family/')).length, FAMILIES.length - 1);
  assert.equal(writes.filter((w) => w.key.startsWith('dmx/channel-type/')).length, CHANNEL_TYPES.length);
  assert.equal(writes.filter((w) => w.key.startsWith('dmx/fixture-type/')).length, FIXTURE_TYPES.length);
  assert.ok(!writes.some((w) => w.key === 'dmx/fixture-type/1' || w.key === 'dmx/family/1'), 'existing records are kept');
  for (const w of writes) {
    const e = matchSchema(entries, 'kv', w.key);
    assert.deepEqual(coerce(w.value, e.schema, e.root).errors, [], w.key);
    applyChange(show, w.key, w.value);
  }
  const intensity = list(show, 'channel-type').find((c) => c.name === 'Intensity');
  assert.equal(intensity.family, 1, 'a channel type names the family the show already had');
  const spot = list(show, 'fixture-type').find((f) => f.name === 'Moving head spot');
  assert.equal(footprintOf(spot), 12);
  assert.ok(spot.channels.every((c) => get(show, 'channel-type', c.channelType)), 'every channel names a written channel type');
  assert.deepEqual(mergeLibrary(show), [], 'a second merge adds nothing');
});
