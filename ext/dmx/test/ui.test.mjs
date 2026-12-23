// The panels' pure modules (node --test ext/dmx/test): the show model built from KV records and its mapping to the
// engine manifest, the WASM mirror fed from it, the command-line parser and executor, patch math and the cue
// sequencer; plus the catalogs (every result code, kind and manifest title translated in both languages).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { applyChange, createShow, cueContent, cueKey, effectsByHand, get, list, mergeCue, nextId, parseKey, programmerPreset, programmerValues, resolveGroup, structuralKey, toMirrorManifest, universesOf } from '../lib/model.js';
import { duplicateFixture, footprintOf, incrementName, nextFreeAddress, occupiedRanges, overlaps } from '../lib/patch-math.js';
import { editLevel, formatLevel, LEVEL_RANGES, levelRange, levelStep, parseLevel } from '../lib/levels.js';
import { currentOf, nextCueId, prevCueId } from '../lib/sequencer.js';
import { addChannel, addFixture, replaceChannel, replaceFixture, setValues, sheetOf, valueIndex } from '../lib/values.js';
import { columnShape, orderFields, pickView, refKinds, swipeIds, withUnit } from '../lib/views.js';
import { CODES, executeCommand, KIND_WORDS, parseCommand, suggest } from '../lib/command.js';
import { WasmMirror } from '../lib/mirror.js';
import { tapTempo } from '../lib/tap.js';
import { EFFECTS, effectOf } from '../lib/effects.js';
import { SETS, goboUrl, symbolOf } from '../lib/icons.js';
import { effectSpec, typeImage } from '../lib/thumbs.js';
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
    program: (values) => values.forEach(([k, v]) => apply(`dmx/programmer/${k}`, v ?? undefined)),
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
  applyChange(show, 'dmx/effect/1/level', 0.5);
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
  assert.equal(fx.level, 0.5);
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
  assert.deepEqual(swipeIds([5, 1, 3, 2], 3, 1), [1, 3, 2]); // positions, either direction
});

// ───────────────────────── mirror ─────────────────────────

const rowDefaults = Object.fromEntries(Object.entries(readJson('manifest.json').properties['dmx/effect/*'].properties.rows.items.properties).flatMap(([k, p]) => ('default' in p ? [[k, p.default]] : [])));

test('an effect joins where the host has it, whenever the page opens and whatever its speed was', async () => {
  const wasm = fs.readFileSync(path.join(DIR, 'lib', 'show.wasm'));
  const [host, page] = [await new WasmMirror().load(wasm), await new WasmMirror().load(wasm)];
  const show = demoShow();
  const m = toMirrorManifest(show); // effect 1: a sine over all intensities, led by speed master 1 at 120 BPM
  for (const x of [host, page]) assert.ok(x.build(m), x.readError());
  host.tick(7_000_000);
  host.effectLevel(1, 1); // starts from the beginning here
  for (let i = 0; i < 40; i++) host.tick(25_000);
  host.speedMasterBpm(1, 45);
  for (let i = 0; i < 40; i++) host.tick(25_000);
  page.effectLevel(1, 1);
  page.speedMasterBpm(1, 45);
  page.effectSeek(1, 1 * 2 + 1 * 0.75);
  page.tick(300_000);
  host.tick(300_000);
  assert.ok(host.wire(1).some((v) => v > 0));
  assert.deepEqual([...page.wire(1)], [...host.wire(1)]);
  const look = page.effectLook(1, 0);
  assert.equal(look.phases.length, 2); // both dimmers, half a cycle apart
  assert.ok(Math.abs(Math.abs(look.phases[0] - look.phases[1]) - 0.5) < 1e-4);
  assert.ok(look.form[0] < 0.01 && Math.abs(look.form[32] - 1) < 0.01);
  assert.equal(page.effectLook(1, 1), null);
  const spec = effectSpec(show, show.rec.effect.get(1), (row) => page.effectLook(1, row), { dots: true });
  assert.equal(spec.waves.length, 1);
  assert.equal(spec.waves[0].dots.length, 2);
  host.effectLevel(1, 0);
  host.tick(25_000);
  assert.ok(host.wire(1).every((v) => v === 0), 'a stopped effect leaves nothing behind');
});

test('every curve has its own shape, and the numbers in model.js are the engine\'s', async () => {
  // At 1/8, 3/8, 5/8 and 7/8 of the cycle: between the edges of the square and the pulse.
  const shapes = {
    ramp: [0.125, 0.375, 0.625, 0.875],
    smooth: [0.043, 0.316, 0.684, 0.957],
    sine: [0.146, 0.854, 0.854, 0.146],
    triangle: [0.25, 0.75, 0.75, 0.25],
    square: [0, 0, 1, 1],
    cosine: [0.854, 0.146, 0.146, 0.854],
    'ramp-down': [0.875, 0.625, 0.375, 0.125],
    bounce: [0.4375, 0.9375, 0.9375, 0.4375],
    'square-pwm': [1, 1, 0, 0],
  };
  const seeded = ['random', 'noise'];
  const curves = readJson('manifest.json').properties['dmx/effect/*'].properties.rows.items.properties.curve.enum;
  assert.deepEqual([...curves].sort(), [...Object.keys(shapes), ...seeded].sort());
  const show = demoShow();
  applyChange(show, 'dmx/effect/1', { name: 'x', master: 0, speedHz: 1, rows: curves.map((curve) => ({ ...rowDefaults, group: 1, channelType: 2, curve })) });
  const m = await new WasmMirror().load(fs.readFileSync(path.join(DIR, 'lib', 'show.wasm')));
  assert.ok(m.build(toMirrorManifest(show)), m.readError());
  const forms = curves.map((_, i) => [...m.effectLook(1, i).form]);
  assert.equal(new Set(forms.map(String)).size, curves.length, 'no two curves are the same');
  for (const [i, curve] of curves.entries()) {
    const at = [0.125, 0.375, 0.625, 0.875].map((t) => forms[i][Math.round(t * (forms[i].length - 1))]);
    if (shapes[curve]) assert.ok(at.every((v, k) => Math.abs(v - shapes[curve][k]) < 0.01), `${curve}: ${at}`);
    assert.ok(forms[i].every((v) => v >= 0 && v <= 1), `${curve} stays between 0 and 1`);
  }
});

test('a cue stores the programmer and the effects the operator runs, and the engine runs the effects of the cue', async () => {
  const show = demoShow();
  const cue = (effects) => ({ name: 'x', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [], ...(effects ? { effects } : {}) });
  assert.equal(cueContent(show), null, 'nothing to store');
  applyChange(show, 'dmx/effect/1/level', 0.6);
  assert.deepEqual(cueContent(show), { values: [], effects: [{ effect: 1, level: 0.6 }] });
  applyChange(show, 'dmx/cue/1/8', cue([{ effect: 1, level: 1 }]));
  applyChange(show, 'dmx/cue/1/9', cue()); // stored before cues had effects
  assert.equal(effectsByHand(show).length, 1, 'a cue that is not the current one runs nothing');
  applyChange(show, 'dmx/cuelist/1/current', 8);
  assert.deepEqual(effectsByHand(show), [], 'a cue runs it now');
  applyChange(show, 'dmx/effect/2/level', 0.5);
  applyChange(show, 'dmx/programmer/1/0/1', 1);
  assert.deepEqual(mergeCue({ id: 8, ...cue([{ effect: 2, level: 1 }, { effect: 1, level: 1 }]) }, cueContent(show)), {
    ...cue([{ effect: 1, level: 1 }, { effect: 2, level: 0.5 }]),
    values: [{ fixtureId: 1, subId: 0, channelType: 1, value: 1 }],
  });
  const m = toMirrorManifest(show);
  assert.deepEqual(m.cuelists[0].cues.slice(-2).map((c) => c.effects), [[{ effect: 1, level: 1 }], []]);
  const before = structuralKey(m);
  applyChange(show, 'dmx/cue/1/8', cue([{ effect: 1, level: 0.5 }]));
  assert.notEqual(structuralKey(toMirrorManifest(show)), before);

  const mirror = await new WasmMirror().load(fs.readFileSync(path.join(DIR, 'lib', 'show.wasm')));
  applyChange(show, 'dmx/programmer/1/0/1', undefined);
  assert.ok(mirror.build({ ...toMirrorManifest(show), effects: toMirrorManifest(show).effects.map((e) => ({ ...e, level: 0 })) }), mirror.readError());
  const moves = () => {
    const seen = new Set();
    for (let i = 0; i < 40; i++) mirror.tick(25_000), seen.add(String(mirror.wire(1)));
    return seen.size > 1;
  };
  assert.equal(moves(), false);
  mirror.cuelistGoto(1, 8);
  assert.equal(moves(), true, 'the cue runs it');
  mirror.cuelistGoto(1, 9);
  assert.equal(moves(), false, 'the next cue does not');
});

test('tap tempo: the BPM of the last taps, none after a pause', () => {
  let now = 0;
  const tap = tapTempo(() => now);
  const at = (ms) => ((now = ms), tap());
  assert.equal(at(0), null);
  assert.equal(at(500), 120);
  assert.equal(at(1010), 118.8);
  assert.equal(at(9000), null);
  assert.equal(at(9461), 130.2);
});

test('every ready-made effect moves the fixtures it is offered for, and only then', async () => {
  const mirror = await new WasmMirror().load(fs.readFileSync(path.join(DIR, 'lib', 'show.wasm')));
  // A dimmer, an RGB spot and an RGBWA+UV one without intensity, and a moving head.
  const show = createShow();
  const types = ['Intensity', 'Red', 'Green', 'Blue', 'White', 'Amber', 'UV', 'Pan', 'Tilt'];
  applyChange(show, 'dmx/family/1', { name: 'All', blend: 'ltp', reactGm: false });
  types.forEach((name, i) => applyChange(show, `dmx/channel-type/${i + 1}`, { name, family: 1, blend: 'ltp', reactGm: false, defaultValue: name === 'Pan' || name === 'Tilt' ? 0.5 : 0 }));
  const type = (id, cts) => applyChange(show, `dmx/fixture-type/${id}`, { name: `T${id}`, image: '', gobos: [], channels: cts.map((channelType, i) => ({ channelType, subId: 0, dmxChannel: i + 1, res: '8bit', invert: false, snap: false, defaultValue: 0 })) });
  type(1, [1]);
  type(2, [2, 3, 4]);
  type(3, [2, 3, 4, 5, 6, 7]);
  type(4, [1, 8, 9]);
  [[1, 1], [2, 2], [3, 5], [4, 11]].forEach(([id, address]) => applyChange(show, `dmx/fixture/${id}`, { name: `F${id}`, fixtureType: id, universe: 1, address }));
  applyChange(show, 'dmx/group/1', { name: 'Some', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 4 }] });
  for (const id of [2, 3]) applyChange(show, `dmx/programmer/${id}/0/2`, 1); // both red

  const offered = (ids) => EFFECTS.filter((kind) => effectOf(show, kind, ids, { group: 1, row: rowDefaults }));
  assert.deepEqual(offered([1]), ['pulse', 'wave', 'chase', 'strobe', 'twinkle']);
  assert.deepEqual(offered([2, 3]), ['pulse', 'wave', 'chase', 'strobe', 'twinkle', 'rainbow']);
  assert.deepEqual(offered([1, 4]), ['pulse', 'wave', 'chase', 'strobe', 'twinkle', 'circle', 'sweep']);
  assert.deepEqual(offered([]), []);

  const props = readJson('manifest.json').properties['dmx/effect/*'];
  const slots = { 1: [1], 2: [2, 3, 4], 3: [5, 6, 7, 8, 9, 10], 4: [11, 12, 13] };
  for (const [ids, kinds] of [[[1, 2, 3], ['pulse', 'wave', 'chase', 'strobe', 'twinkle']], [[2, 3], ['rainbow']], [[4], ['circle', 'sweep']]]) {
    applyChange(show, 'dmx/group/1', { name: 'Some', lines: ids.map((from) => ({ plus: true, target: 'fixture', from, thru: false, to: from })) });
    for (const kind of kinds) {
      const effect = { name: kind, ...effectOf(show, kind, ids, { group: 1, row: rowDefaults }) };
      assert.deepEqual(coerce(effect, props), { value: effect, errors: [] }, `${kind} is a whole, valid record`);
      applyChange(show, 'dmx/effect/1', effect);
      assert.ok(mirror.build(toMirrorManifest(show)), mirror.readError());
      for (const id of [2, 3]) mirror.programmerSet(id, 0, 2, 1);
      mirror.tick(10_000);
      const before = [...mirror.wire(1)];
      mirror.effectLevel(1, 1);
      const seen = new Map(ids.map((id) => [id, new Set()]));
      let lit = 0;
      for (let i = 0; i < 400; i++) {
        mirror.tick(23_000);
        const w = mirror.wire(1);
        for (const id of ids) seen.get(id).add(slots[id].map((s) => w[s - 1]).join());
        if (kind === 'chase') lit = Math.max(lit, ids.filter((id) => slots[id].some((s) => w[s - 1] > 0)).length);
        for (const id of Object.keys(slots)) if (!ids.includes(Number(id))) for (const s of slots[id]) assert.equal(w[s - 1], before[s - 1], `${kind} leaves fixture ${id} alone`);
      }
      for (const [id, looks] of seen) assert.ok(looks.size >= 2, `${kind} moves fixture ${id}`);
      if (kind === 'chase') assert.equal(lit, 1, 'one at a time');
      mirror.effectLevel(1, 0);
      mirror.tick(10_000);
      assert.deepEqual([...mirror.wire(1)], before, `${kind} stopped`);
    }
  }
});

test('a group selects the same fixtures in the engine and in the model', async () => {
  const m = await new WasmMirror().load(fs.readFileSync(path.join(DIR, 'lib', 'show.wasm')));
  let seed = 11;
  const any = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  for (let k = 0; k < 60; k++) {
    const show = demoShow();
    for (const id of [2, 5]) if (any(2)) applyChange(show, `dmx/fixture/${id}`, undefined); // the ends of ranges go missing
    for (let g = 1; g <= 6; g++) {
      // a group names only lower ones, so none leads back to itself
      const line = () => (g > 1 && any(3) === 0 ? { target: 'group', from: 1 + any(g - 1), to: 1 + any(g - 1) } : { target: 'fixture', from: 1 + any(6), to: 1 + any(6) });
      applyChange(show, `dmx/group/${g}`, { name: `G${g}`, lines: Array.from({ length: 1 + any(3) }, () => ({ plus: any(4) > 0, thru: any(2) > 0, ...line() })) });
    }
    assert.equal(m.build(toMirrorManifest(show)), true, m.readError());
    for (let g = 1; g <= 6; g++) assert.deepEqual([...m.groupFixtureIds(g)], resolveGroup(show, g).sort((a, b) => a - b), JSON.stringify([...show.rec.group.values()]));
  }
});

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
  assert.deepEqual(columnShape('name', { type: 'string' }), { width: 'minmax(80px, 1fr)', align: 'left', mono: false, sortable: true });
  assert.deepEqual(columnShape('address', { type: 'integer' }), { width: 'minmax(44px, .25fr)', align: 'right', mono: true, sortable: true });
  assert.equal(columnShape('fixtureType', { type: 'integer', 'x-ui': { ref: 'fixture-type' } }).width, 'minmax(80px, 1fr)', 'a reference stretches');
  assert.equal(columnShape('fadeSec', { type: 'number', 'x-ui': { unit: 's' } }).width, 'minmax(56px, .25fr)', 'a unit takes room');
  assert.equal(columnShape('image', { type: 'string', 'x-ui': { widget: 'dmxImage' } }).align, 'center');
  assert.equal(columnShape('values', { type: 'array' }).sortable, false);
  assert.equal(columnShape('enabled', { type: 'boolean' }).width, 'minmax(36px, .2fr)');
  assert.equal(withUnit('1', 'Hz'), '1 Hz');
  assert.equal(withUnit('', 'Hz'), '');
  assert.deepEqual([...refKinds({ a: { 'x-ui': { ref: 'group' } }, b: [{ items: { 'x-ui': { ref: 'fixture' } } }] })].sort(), ['fixture', 'group']);
  // The shared definitions count where a record uses them: no form lists its own kind, so none is built again for its own name.
  const { $defs, properties } = readJson('manifest.json');
  const refsOf = (kind) => [...refKinds({ ...properties[kind === 'cue' ? 'dmx/cue/*/*' : `dmx/${kind}/*`], $defs })].sort().join();
  assert.equal(refsOf('fixture'), 'fixture-type');
  assert.equal(refsOf('cue'), 'channel-type,effect,fixture');
  for (const kind of ['family', 'channel-type', 'fixture-type', 'fixture', 'group', 'preset', 'effect', 'cuelist', 'cue', 'speed-master', 'interface']) assert.ok(!refsOf(kind).split(',').includes(kind), kind);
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
  assert.deepEqual({ ...get(api.show, 'preset', r.params.id), id: undefined }, { id: undefined, name: 'Mine', values: [2, 3, 4, 5, 6, 7, 8].map((channelType) => ({ channelType, value: 1 })) }, 'no fixture in it');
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

// ───────────────────────── levels ─────────────────────────

test('a level shows and types as percent, DMX value or 0–1', () => {
  assert.deepEqual(LEVEL_RANGES.map((r) => r.value), ['percent', 'dmx', 'unit']);
  assert.equal(levelRange('dmx'), 'dmx');
  for (const other of [undefined, null, 'toString', 'hex']) assert.equal(levelRange(other), 'percent');
  // [level, percent, dmx, unit] of a value that was set
  for (const [v, ...texts] of [[0, '0%', '0', '0.00'], [0.5, '50%', '128', '0.50'], [0.502, '50.2%', '128', '0.502'], [1, '100%', '255', '1.00']])
    assert.deepEqual(LEVEL_RANGES.map((r) => formatLevel(v, r.value, { exact: true })), texts);
  assert.equal(formatLevel(128 / 255, 'percent'), '50%', 'one that follows the output keeps its width');
  assert.equal(formatLevel(0.5, 'dmx', { fine: true, exact: true }), '127.5', 'a 16-bit channel has values between two steps');
  assert.deepEqual([parseLevel('50', 'percent'), parseLevel('50 %', 'dmx'), parseLevel('0,5', 'unit'), parseLevel('.5', 'unit'), parseLevel('255', 'dmx')], [0.5, 0.5, 0.5, 0.5, 1]);
  for (const [text, range] of [['50', 'unit'], ['128', 'percent'], ['256', 'dmx'], ['-1', 'dmx'], ['', 'percent'], ['full', 'percent']]) assert.equal(parseLevel(text, range), null, `${text} in ${range}`);
});

test('every DMX value survives being shown, typed back and stepped in every range', () => {
  const wire = (v) => Math.floor(Math.fround(v * 255) + 0.5); // the engine's rounding
  for (const { value: range } of LEVEL_RANGES)
    for (let n = 0; n < 256; n++) assert.equal(wire(parseLevel(editLevel(n / 255, range), range)), n, `${n} in ${range}`);
  for (let n = 0; n < 256; n++) assert.equal(wire(n * levelStep('dmx')), n);
  assert.equal(levelStep('percent', true), 0.001);
});

test('a preset is one value per channel type: stored from what the bars show, recalled on any fixture that has them', () => {
  const api = fakeApi();
  const { show } = api;
  for (const [key, value] of [['1/0/1', 0.3], ['3/0/2', 0.4], ['3/0/3', 0.1], ['4/0/2', 0.9], ['4/0/4', 0.6]]) applyChange(show, `dmx/programmer/${key}`, value);
  const at = (values) => Object.fromEntries(values.map((v) => [v.channelType, v.value]));
  assert.deepEqual(at(programmerPreset(show, [4, 3])), { 2: 0.9, 3: 0.1, 4: 0.6 }, 'the first selected fixture counts');
  assert.deepEqual(at(programmerPreset(show, [3, 4])), { 2: 0.4, 3: 0.1, 4: 0.6 });
  assert.deepEqual(at(programmerPreset(show)), { 1: 0.3, 2: 0.4, 3: 0.1, 4: 0.6 }, 'nothing selected: the whole programmer');
  assert.deepEqual(programmerPreset(show, [5]), []);

  applyChange(show, 'dmx/preset/9', { name: 'Violet', values: [{ channelType: 2, value: 0.5 }, { channelType: 4, value: 1 }] });
  assert.equal(executeCommand(api, 'Clear').ok, true);
  api.select([]);
  assert.equal(executeCommand(api, 'Preset 9').error.code, 'nothingSelected');
  api.select([1]);
  assert.equal(executeCommand(api, 'Preset 9').error.code, 'presetUnfit', 'a dimmer has no colour');
  assert.equal(show.live.programmer.size, 0);
  api.select([3, 6]);
  assert.deepEqual(executeCommand(api, 'Preset 9').params, { id: 9, n: 2 + 2 * 18 }, 'every cell of the bar');
  assert.equal(show.live.programmer.get('3/0/2'), 0.5);
  assert.equal(show.live.programmer.get('6/18/4'), 1);
  assert.equal(show.live.programmer.has('3/0/3'), false, 'a channel type the preset does not name is left alone');
});

test('the universes of a show are the numbers its fixtures are patched to', () => {
  const show = createShow();
  assert.deepEqual(universesOf(show), []);
  applyChange(show, 'dmx/fixture/1', { name: 'A', fixtureType: 1, universe: 4, address: 1 });
  applyChange(show, 'dmx/fixture/2', { name: 'B', fixtureType: 1, universe: 1, address: 1 });
  applyChange(show, 'dmx/interface/1', { name: 'Out', universe: 2 });
  applyChange(show, 'dmx/fixture/3', { name: 'C', fixtureType: 1, universe: 4, address: 9 });
  assert.deepEqual(universesOf(show), [1, 4]);
});

test('the values of a cue as a sheet: a row per fixture, a column per channel type', () => {
  const show = demoShow();
  const v = (fixtureId, subId, channelType, value = 0.5) => ({ fixtureId, subId, channelType, value });
  const values = [v(6, 2, 3), v(3, 0, 2), v(6, 1, 2), v(99, 0, 2)];
  const { columns, rows } = sheetOf(show, values);
  assert.deepEqual(columns, [2, 3], 'in the order the fixtures list them');
  assert.deepEqual(rows.map((r) => r.id), [3, 6, 99], 'a fixture that is gone keeps its row');
  assert.deepEqual(rows[0].slots, new Map([[2, [0]], [3, [0]]]), 'what the fixture has can be filled in');
  assert.equal(rows[1].subs.length, 18);
  assert.deepEqual(rows[2].slots, new Map([[2, [0]]]));
  assert.deepEqual(sheetOf(show, []), { columns: [], rows: [] });
  const added = sheetOf(show, values, { fixtures: [1], channels: [1] });
  assert.deepEqual([added.columns, added.rows[0].id, added.rows[0].slots], [[1, 2, 3], 1, new Map([[1, [0]]])]);
});

test('setting values keeps the list’s order and what else a value holds', () => {
  const values = [{ fixtureId: 6, subId: 2, channelType: 3, value: 0.1, note: 'x' }, { fixtureId: 3, channelType: 2, value: 0.2 }];
  const next = setValues(values, [{ fixtureId: 1, subId: 0, channelType: 1, value: 1 }, { fixtureId: 3, subId: 0, channelType: 2, value: 0.9 }]);
  assert.deepEqual(next, [values[0], { fixtureId: 3, channelType: 2, value: 0.9 }, { fixtureId: 1, subId: 0, channelType: 1, value: 1 }]);
  assert.equal(values[1].value, 0.2);
  assert.equal(valueIndex([...values, { fixtureId: 3, subId: 0, channelType: 2, value: 0.7 }]).get('3/0/2'), 0.7, 'the last one counts');
});

test('fixtures and channel types come into a list of values and change places', () => {
  const show = demoShow(); // 1, 2 dimmers · 3, 4 RGB · 5 RGBW · 6 a bar of 18 cells; channel types 1 intensity, 2–4 RGB, 5 white
  const v = (fixtureId, subId, channelType, value) => ({ fixtureId, subId, channelType, value });
  const red = [v(4, 0, 2, 0.9), v(3, 0, 2, 0.4), v(3, 0, 3, 0.1)];
  const of = (list, id) => list.filter((x) => x.fixtureId === id);
  // A new fixture looks like the ones that are there.
  assert.deepEqual(addFixture(show, red, 5), [...red, v(5, 0, 2, 0.9), v(5, 0, 3, 0.1)]);
  assert.deepEqual(of(addFixture(show, red, 6), 6).filter((x) => x.channelType === 2).map((x) => [x.subId, x.value]), Array.from({ length: 18 }, (_, i) => [i + 1, 0.9]));
  assert.deepEqual(addFixture(show, red, 1), [...red, v(1, 0, 1, 0)], 'nothing in common: its own first family');
  assert.deepEqual(addFixture(show, [], 3).map((x) => x.channelType), [2, 3, 4], 'the colours of an RGB spot');
  // Another fixture in the same place.
  assert.deepEqual(replaceFixture(show, red, 3, 5), [red[0], v(5, 0, 2, 0.4), v(5, 0, 3, 0.1)]);
  assert.deepEqual(replaceFixture(show, red, 4, 1), [v(1, 0, 1, 0), red[1], red[2]]);
  assert.deepEqual(replaceFixture(show, red, 2, 1), [...red, v(1, 0, 1, 0)], 'a row without values');
  const bar = [v(6, 3, 2, 0.3), v(6, 4, 2, 0.6)];
  assert.deepEqual(replaceFixture(show, bar, 6, 3), [v(3, 0, 2, 0.3)]);
  // Another channel type; a fixture that does not have it keeps its value.
  assert.deepEqual(replaceChannel(show, [...bar, v(1, 0, 2, 1)], 2, 4, [1, 6]), [v(6, 3, 4, 0.3), v(6, 4, 4, 0.6), v(1, 0, 2, 1)]);
  assert.deepEqual(addChannel(show, red, 5, [3, 4, 5]), [...red, v(5, 0, 5, 0)]);
  assert.deepEqual(replaceChannel(show, red, 7, 4, [4]), [...red, v(4, 0, 4, 0)], 'a column without values');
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

test('pictures: every symbol and gobo has its drawing and both labels, and nothing in them can run', () => {
  const { gobo, ...symbols } = SETS;
  const catalogs = ['en', 'sk'].map((l) => readJson(`locales/${l}.json`));
  for (const id of new Set(Object.values(symbols).flat())) {
    assert.match(symbolOf(`icon:${id}`) ?? '', /^<[^]*>$/, id);
    for (const c of catalogs) assert.ok(c[`icons.${id}`], id);
  }
  for (const id of gobo) {
    const svg = fs.readFileSync(fileURLToPath(goboUrl(`gobo:${id}`)), 'utf8');
    assert.doesNotMatch(svg.replace(/^<!--[^]*?-->/, ''), /<script|<image|<foreignObject|href=|\son\w+=|url\((?!#)|<!/i, id);
    for (const c of catalogs) assert.ok(c[`gobos.${id}`], id);
  }
  assert.deepEqual(fs.readdirSync(path.join(DIR, 'gobos')).filter((f) => f.endsWith('.svg')).sort(), gobo.map((id) => `${id}.svg`).sort(), 'a file per gobo');
  assert.equal(symbolOf('/files/dmx/media/par.png'), null);
  assert.equal(symbolOf('icon:nothing'), null);
  assert.equal(goboUrl('gobo:../manifest'), null, 'a name, never a path');
  // Every image field names a set the picker has.
  const sets = [];
  (function walk(o) {
    if (o?.['x-ui']?.widget === 'dmxImage') sets.push(o['x-ui'].set);
    else if (o && typeof o === 'object') Object.values(o).forEach(walk);
  })(readJson('manifest.json'));
  assert.deepEqual(sets.sort(), ['effect', 'fixture', 'gobo', 'group', 'preset']);
});

test('a fixture type without a picture shows a symbol of what it is', () => {
  const show = createShow();
  show.rec['channel-type'] = new Map(['Intensity', 'Red', 'Pan', 'Strobe', 'Haze', 'Fan speed'].map((name, i) => [i + 1, { name }]));
  const of = (channels, image) => {
    show.rec['fixture-type'].set(1, { channels: channels.map((channelType) => ({ channelType })), image });
    return typeImage(show, 1);
  };
  assert.equal(of([1]), 'icon:par');
  assert.equal(of([1, 2, 4]), 'icon:led-par', 'a colour lamp that can strobe is not a strobe');
  assert.equal(of([1, 2, 2]), 'icon:led-bar', 'a colour per cell');
  assert.equal(of([1, 2, 3]), 'icon:moving-spot');
  assert.equal(of([1, 4]), 'icon:strobe');
  assert.equal(of([5, 6]), 'icon:hazer');
  assert.equal(of([6]), 'icon:bulb');
  assert.equal(of([1], 'gobo:star'), 'gobo:star', 'its own picture wins');
  assert.equal(typeImage(show, 9), '');
});
