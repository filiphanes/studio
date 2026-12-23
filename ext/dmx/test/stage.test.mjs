// The Stage panel's pure modules (node --test ext/dmx/test/stage.test.mjs): where fixtures hang, and what a fixture
// type's named channels make it do in the 3D view.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHANNEL_TYPES, FIXTURE_TYPES } from '../lib/library.js';
import { duplicateFixture } from '../lib/patch-math.js';
import { posesOf, snap } from '../lib/pose.js';
import { ASSUMED, compileType, decode, jobOf, newState } from '../viz/decode.js';
import { bodyOf } from '../viz/fixtures.js';
import { startingLevel } from '../viz/quality.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A fixture type from `[name, dmxChannel, { sub, res, invert }]`, compiled. */
function compiled(channels, gobos = []) {
  const names = channels.map(([name]) => name);
  const type = { gobos, channels: channels.map(([, dmxChannel, o = {}], i) => ({ channelType: i, subId: o.sub ?? 0, dmxChannel, res: o.res ?? '8bit', invert: !!o.invert, defaultValue: 0 })) };
  return compileType(type, (id) => names[id]);
}
const run = (c, bytes, slotLayer) => decode(c, Uint8Array.from(bytes), newState(c), slotLayer);
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.01, `${what ?? ''} ${a} ≈ ${b}`);

test('unplaced fixtures hang on a centred grid by patch order; placing one moves no other', () => {
  const rig = Array.from({ length: 10 }, (_, i) => ({ id: 10 - i, universe: 1, address: 10 * (i + 1) }));
  const before = posesOf(rig);
  assert.equal(before.size, 10);
  assert.equal(new Set([...before.values()].map((p) => JSON.stringify(p.position))).size, 10, 'no two in one place');
  assert.ok(before.get(10).position.x < before.get(9).position.x, 'patch order, not id order');
  const row = [...before.values()].slice(0, 8).map((p) => p.position.x);
  near(row.reduce((a, b) => a + b, 0), 0, 'the row is centred');
  rig[3] = { ...rig[3], position: { x: 5, y: 1, z: 2 }, rotation: { x: 0, y: 0, z: 90 } };
  const after = posesOf(rig);
  assert.deepEqual(after.get(7), { position: { x: 5, y: 1, z: 2 }, rotation: { x: 0, y: 0, z: 90 }, placed: true });
  for (const [id, p] of before) if (id !== 7) assert.deepEqual(after.get(id), p);
  assert.deepEqual(posesOf([{ id: 1, universe: 1, address: 1, position: { x: 2 }, rotation: { z: 90 } }]).get(1), { position: { x: 2, y: 0, z: 4 }, rotation: { x: 0, y: 0, z: 90 }, placed: true }, 'an axis left out has its default');
  assert.deepEqual([snap(1.2345), snap(1.2345, true), snap(-0.04), snap(999)], [1.2, 1.23, 0, 100]);
});

test('a large rig still hangs over the floor, well inside the ±100 m a position may have', () => {
  const all = [...posesOf(Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, universe: 1 + (i >> 5), address: 1 + (i & 31) }))).values()].map((p) => p.position);
  assert.ok(Math.max(...all.map((p) => Math.abs(p.x))) < 40 && Math.max(...all.map((p) => Math.abs(p.y))) < 40);
  assert.equal(new Set(all.map((p) => `${p.x} ${p.y}`)).size, 1000);
});

test('the starting quality asks only the renderer: Brave reports random cores and memory', () => {
  const gl = (name) => ({ getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }), getParameter: () => name });
  assert.equal(startingLevel(gl('ANGLE (Intel, Mesa Intel(R) UHD Graphics 620)')), 'high');
  assert.equal(startingLevel(gl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))')), 'guides');
  assert.equal(startingLevel({ getExtension: () => null }), 'high');
  assert.doesNotMatch(fs.readFileSync(path.join(DIR, 'viz', 'quality.js'), 'utf8'), /navigator\./);
});

test('a duplicated fixture is not hung inside the original', () => {
  const f = { id: 1, name: 'Spot 1', fixtureType: 1, universe: 1, address: 1, position: { x: 1, y: 1, z: 1 } };
  assert.equal('position' in duplicateFixture([f], new Map([[1, { channels: [{ dmxChannel: 1 }] }]]), f).record, false);
});

test('every standard channel type has the job its name says, or none', () => {
  const jobs = Object.fromEntries(CHANNEL_TYPES.map((c) => [c.name, jobOf(c.name)?.role ?? null]));
  assert.deepEqual(Object.entries(jobs).filter(([, r]) => !r).map(([n]) => n).sort(), ['Color wheel', 'Control', 'Fan', 'Focus', 'Fog', 'Speed']);
  assert.equal(jobs['Gobo rotation'], 'goboAngle');
  // What GDTF import writes (ext/dmx-files/server/gdtf.js).
  for (const [name, role] of [['intensity', 'dimmer'], ['gobo1', 'gobo'], ['prism1', 'prism'], ['colorsub_m', 'filter'], ['dimmercurve', undefined], ['shutter', undefined], ['pantiltspeed', undefined]]) assert.equal(jobOf(name)?.role, role, name);
});

test('every standard fixture type compiles to a body with its cells in clusters', () => {
  for (const ft of FIXTURE_TYPES) {
    const c = compiled(ft.channels.map(([name, ch, res]) => [name, ch, { res }]));
    const body = bodyOf(c);
    assert.equal(c.moving, /^Moving head/.test(ft.name), ft.name);
    assert.equal(c.lit, ft.name !== 'Hazer', ft.name);
    assert.deepEqual(body.clusters.flat().sort((a, b) => a - b), c.cells.map((_, i) => i), ft.name);
  }
});

test('dimmer, colour mix and white: a mix at 0 is dark, a dimmer alone is white', () => {
  const rgbw = compiled([['Intensity', 1], ['Red', 2], ['Green', 3], ['Blue', 4], ['White', 5]]);
  let [s] = run(rgbw, [255, 255, 0, 0, 0]).cells;
  assert.deepEqual([s.intensity, ...s.color], [1, 1, 0, 0]);
  [s] = run(rgbw, [255, 0, 0, 0, 0]).cells;
  assert.deepEqual(s.color, [0, 0, 0]);
  [s] = run(rgbw, [128, 255, 255, 255, 255]).cells;
  near(s.intensity, 0.5);
  assert.deepEqual(s.color, [1, 1, 1], 'all at full stays white, not brighter than 1');
  [s] = run(compiled([['Dimmer', 1]]), [255]).cells;
  assert.deepEqual([s.intensity, ...s.color], [1, 1, 1, 1]);
  assert.equal(run(compiled([['Fog', 1]]), [255]).cells[0].intensity, 0, 'a hazer makes no light');
});

test('cyan, magenta and yellow filter a lamp, and add light beside red, green and blue', () => {
  const [lamp] = run(compiled([['Dimmer', 1], ['Cyan', 2], ['Magenta', 3], ['Yellow', 4]]), [255, 255, 0, 0]).cells;
  assert.deepEqual(lamp.color, [0, 1, 1]);
  const [led] = run(compiled([['Red', 1], ['Green', 2], ['Blue', 3], ['Cyan', 4]]), [0, 0, 0, 255]).cells;
  assert.deepEqual(led.color, [0, 1, 1]);
});

test('pan and tilt: the middle is straight down, 16-bit reads both bytes, invert turns the other way', () => {
  const c = compiled([['Pan', 1, { res: '16bit' }], ['Tilt', 3, { res: '16bit' }], ['Dimmer', 5]]);
  let s = run(c, [128, 0, 128, 0, 0]);
  near(s.pan, 0);
  near(s.tilt, 0);
  s = run(c, [255, 255, 0, 0, 0]);
  near(s.pan, ASSUMED.pan / 2);
  near(s.tilt, -ASSUMED.tilt / 2);
  near(run(compiled([['Pan', 1, { invert: true }]]), [255]).pan, -ASSUMED.pan / 2);
});

test('cells: a pixel bar lights per sub-fixture under one master; a master dimmer reaches them all', () => {
  const channels = [['Intensity', 1]];
  for (let i = 0; i < 4; i++) channels.push(['Red', 2 + i * 2, { sub: i + 1 }], ['Blue', 3 + i * 2, { sub: i + 1 }]);
  const c = compiled(channels);
  assert.deepEqual(c.cells, [1, 2, 3, 4]);
  const s = run(c, [255, 255, 0, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual(s.cells.map((x) => x.color), [[1, 0, 0], [0, 0, 1], [0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(run(c, [0, 255, 255, 255, 255, 255, 255, 255, 255]).cells.map((x) => x.intensity), [0, 0, 0, 0]);
  // Colours of sub-fixture 0 beside cells of their own are one more cell, not a tint of the others.
  assert.deepEqual(compiled([['Red', 1], ['Blue', 2, { sub: 1 }]]).cells, [0, 1]);
});

test('the gobo wheel shares its range among the named slots, and an open slot is no gobo', () => {
  const c = compiled([['Dimmer', 1], ['Gobo', 2]], [{ name: 'Open', image: '' }, { name: 'Dots', image: 'dots.png' }]);
  const layer = (slot, i) => (assert.equal(slot.image, 'dots.png'), 40 + i);
  assert.deepEqual([0, 100, 200].map((v) => run(c, [255, v], layer).cells[0].gobo), [0, 0, 41]);
  assert.equal(run(compiled([['Gobo', 1]]), [140]).cells[0].gobo, 5, 'built-in patterns without a wheel');
});

test('ported files say so: a notice with the source, the licence and what changed', () => {
  const ours = new Set(['orbit.js', 'three.js']);
  for (const f of fs.readdirSync(path.join(DIR, 'viz')).filter((x) => x.endsWith('.js') && !ours.has(x))) {
    const head = fs.readFileSync(path.join(DIR, 'viz', f), 'utf8').slice(0, 900);
    assert.match(head, /ASLS Studio[\s\S]*GPL-3\.0/, f);
    assert.match(head, /(?:Modified|Written) for Studio Hub on \d{4}-\d\d-\d\d/, f);
  }
  assert.match(fs.readFileSync(path.join(DIR, 'viz', 'LICENSE'), 'utf8'), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
});
