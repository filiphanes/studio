// The Stage panel's pure modules (node test/run.mjs ext/dmx/test/stage.test.mjs): where fixtures hang, and what a fixture
// type's named channels make it do in the 3D view.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHANNEL_TYPES, FIXTURE_TYPES } from '../lib/library.js';
import { duplicateFixture } from '../lib/patch-math.js';
import { panTiltTo } from '../lib/aim.js';
import { aligned, posesOf, snap } from '../lib/pose.js';
import { PIECES, newPiece, pieceBeside } from '../lib/scenery.js';
import { ASSUMED, compileType, decode, jobOf, newState } from '../viz/decode.js';
import { bodyOf } from '../viz/fixtures.js';
import { startingLevel } from '../viz/quality.js';
import ScenerySet from '../viz/scenery.js';
import * as THREE from '../viz/three.js';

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
  const { position, rotation } = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8')).properties['dmx/fixture/*'].properties;
  const [{ y, z }, turn] = [position.properties, rotation.properties];
  assert.deepEqual(posesOf([{ id: 1, universe: 1, address: 1, position: { x: 2 }, rotation: { z: 90 } }]).get(1), { position: { x: 2, y: y.default, z: z.default }, rotation: { x: turn.x.default, y: turn.y.default, z: 90 }, placed: true }, 'an axis left out has the default of the schema');
  assert.deepEqual([snap(1.2345), snap(1.2345, true), snap(-0.04), snap(999), snap(-999)], [1.2, 1.23, 0, z.maximum, z.minimum]);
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
  // What GDTF import writes (ext/dmx-files/gdtf.js).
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

test('dimmer, color mix and white: a mix at 0 is dark, a dimmer alone is white', () => {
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

test('a fixture type may say how far it pans and tilts', () => {
  const names = ['Pan', 'Tilt'];
  const type = { panRange: 630, tiltRange: 265, channels: names.map((_, i) => ({ channelType: i, subId: 0, dmxChannel: i + 1, res: '8bit' })) };
  const c = compileType(type, (id) => names[id]);
  assert.deepEqual(c.range, { pan: 630, tilt: 265 });
  const s = run(c, [255, 0]);
  near(s.pan, 315);
  near(s.tilt, -132.5);
  assert.deepEqual(compiled([['Tilt', 1]]).range, { pan: 0, tilt: ASSUMED.tilt }, 'an axis without a channel does not turn');
});

test('aiming: pan and tilt point where asked, the short way, within the ranges', () => {
  const range = { pan: 540, tilt: 270 };
  const rad = Math.PI / 180;
  const beam = ({ pan, tilt }) => [-Math.sin(pan * rad) * Math.sin(tilt * rad), Math.cos(pan * rad) * Math.sin(tilt * rad), -Math.cos(tilt * rad)];
  for (const d of [[1, 2, -3], [-4, 0.5, -1], [0, -3, -4], [2, -2, 0.5], [0, 0, -1]]) {
    for (const now of [{ pan: 0, tilt: 0 }, { pan: 200, tilt: -60 }, { pan: -260, tilt: 100 }]) {
      const to = panTiltTo(d, range, now);
      const length = Math.hypot(...d);
      beam(to).forEach((v, k) => near(v, d[k] / length, `${d} from ${now.pan}/${now.tilt}`));
      assert.ok(Math.abs(to.pan) <= 270 && Math.abs(to.tilt) <= 135);
    }
  }
  assert.deepEqual(panTiltTo([0, 0, -1], range, { pan: 77, tilt: 20 }), { pan: 77, tilt: 0 }, 'straight down needs no pan');
  // Following a point across the middle flips the tilt instead of turning the head around.
  near(panTiltTo([0, -0.1, -4], range, panTiltTo([0, 0.1, -4], range)).pan, 0);
  assert.equal(panTiltTo([0, 0, 1], range), null, 'behind its base');
  near(panTiltTo([5, 1, -1], { pan: 0, tilt: 270 }).tilt, 45, 'a scanner without pan');
  assert.equal(panTiltTo([1, 0, -1], { pan: 540, tilt: 0 }), null);
});

test('Align: as the first selected, or even gaps between the outer two', () => {
  const pose = (x, y, z, turn = 0) => ({ position: { x, y, z }, rotation: { x: 0, y: 0, z: turn } });
  const rig = new Map([[7, pose(0, 1, 4, 90)], [2, pose(6, 2, 5)], [3, pose(1, 1, 4.5)]]);
  assert.deepEqual([...aligned(rig, 'z')], [[2, { position: { x: 6, y: 2, z: 4 } }], [3, { position: { x: 1, y: 1, z: 4 } }]]);
  assert.deepEqual([...aligned(rig, 'y')], [[2, { position: { x: 6, y: 1, z: 5 } }]], 'one that is right already is not written');
  assert.deepEqual([...aligned(rig, 'space')], [[3, { position: { x: 3, y: 1, z: 4.5 } }]]);
  assert.deepEqual([...aligned(rig, 'turn').keys()], [2, 3]);
  assert.equal(aligned(new Map([[1, pose(0, 0, 0)]]), 'x').size, 0);
});

test('scenery: every new piece is a whole record, with a name of its own; a copy continues it', () => {
  const { properties } = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
  const schema = properties['dmx/scenery/*'];
  const records = [];
  for (const piece of [...Object.keys(PIECES), 'truss']) {
    const r = newPiece(piece, piece, { x: 1, y: 2 }, records);
    assert.deepEqual(schema.required.filter((k) => !(k in r)), [], piece);
    assert.ok(schema.properties.shape.enum.includes(r.shape) && new RegExp(schema.properties.color.pattern).test(r.color), piece);
    records.push(r);
  }
  assert.equal(new Set(records.map((r) => r.name)).size, records.length);
  const truss = { ...records.at(-1), rotation: { x: 0, y: 0, z: 90 } };
  assert.deepEqual(pieceBeside(truss, records).position, { x: 1, y: 8, z: 4.5 }, 'along its own length');
});

test('scenery stops a beam that lands on it whole, and none that partly misses', () => {
  const set = new ScenerySet({ scene: new THREE.Scene(), outline: { attach: () => ({ set() {}, setCount() {}, dispose() {}, attribute: { array: [] } }) }, lighting: { addReceiver() {}, removeReceiver() {} }, ambient: 0.1 });
  const deck = { shape: 'box', color: '#808080', size: { x: 4, y: 4, z: 1 }, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 } };
  const beam = (x, z = 5) => ({ origin: new THREE.Vector3(x, 0, z), direction: new THREE.Vector3(0, 0, -1), right: new THREE.Vector3(1, 0, 0), up: new THREE.Vector3(0, -1, 0), tanHalf: 0.2 });
  assert.equal(set.reach(beam(0)), Infinity);
  const put = (record) => {
    set.setPieces(new Map([[1, record]]));
    set.update();
  };
  put(deck);
  near(set.reach(beam(0)), 4.05, 'its top');
  assert.equal(set.reach(beam(1.9)), Infinity, 'over the edge');
  assert.equal(set.reach(beam(0, 0.5)), Infinity, 'from inside');
  put({ ...deck, rotation: { x: 0, y: 0, z: 45 } });
  near(set.reach(beam(1.5)), 4.05, 'turned, its corner is under the beam');
  assert.equal(set.reach(beam(1.9)), Infinity, 'only between the four outer points of the circle does it miss');
  // Into the corner of two walls: the light goes on at least to where they meet.
  const wall = (x, y, w, d) => ({ ...deck, size: { x: w, y: d, z: 9 }, position: { x, y, z: 0 } });
  set.setPieces(new Map([[1, wall(5.5, 0, 1, 20)], [2, wall(0, 5.5, 20, 1)]]));
  set.update();
  const s = Math.SQRT1_2;
  const reach = set.reach({ origin: new THREE.Vector3(0, 0, 4), direction: new THREE.Vector3(s, s, 0), right: new THREE.Vector3(s, -s, 0), up: new THREE.Vector3(0, 0, 1), tanHalf: 0.2 });
  assert.ok(reach > 5 * Math.SQRT2 && reach < 5 * Math.SQRT2 * 1.1, `${reach}`);
  put({ ...deck, shape: 'truss' });
  assert.equal(set.reach(beam(0)), Infinity, 'light goes through a truss');
  assert.equal(set.pick({ origin: new THREE.Vector3(0, 0, 5), direction: new THREE.Vector3(0, 0, -1) }).distance, 4);
  set.setPieces(new Map([[2, { ...deck, position: { x: 9, y: 0, z: 0 } }]]));
  assert.equal(set.pick(beam(9))?.id, 2, 'a new piece can be taken before a frame is drawn');
  set.setPieces(new Map());
  assert.equal(set.instances.size, 0);
});

test('cells: a pixel bar lights per sub-fixture under one master; a master dimmer reaches them all', () => {
  const channels = [['Intensity', 1]];
  for (let i = 0; i < 4; i++) channels.push(['Red', 2 + i * 2, { sub: i + 1 }], ['Blue', 3 + i * 2, { sub: i + 1 }]);
  const c = compiled(channels);
  assert.deepEqual(c.cells, [1, 2, 3, 4]);
  const s = run(c, [255, 255, 0, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual(s.cells.map((x) => x.color), [[1, 0, 0], [0, 0, 1], [0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(run(c, [0, 255, 255, 255, 255, 255, 255, 255, 255]).cells.map((x) => x.intensity), [0, 0, 0, 0]);
  // Colors of sub-fixture 0 beside cells of their own are one more cell, not a tint of the others.
  assert.deepEqual(compiled([['Red', 1], ['Blue', 2, { sub: 1 }]]).cells, [0, 1]);
});

test('the gobo wheel shares its range among the named slots, and an open slot is no gobo', () => {
  const c = compiled([['Dimmer', 1], ['Gobo', 2]], [{ name: 'Open', image: '' }, { name: 'Dots', image: 'dots.png' }]);
  const layer = (slot, i) => (assert.equal(slot.image, 'dots.png'), 40 + i);
  assert.deepEqual([0, 100, 200].map((v) => run(c, [255, v], layer).cells[0].gobo), [0, 0, 41]);
  assert.equal(run(compiled([['Gobo', 1]]), [140]).cells[0].gobo, 5, 'built-in patterns without a wheel');
});

test('ported files say so: a notice with the source, the licence and what changed', () => {
  const ours = new Set(['arrange.js', 'orbit.js', 'scenery.js', 'three.js']);
  for (const f of fs.readdirSync(path.join(DIR, 'viz')).filter((x) => x.endsWith('.js') && !ours.has(x))) {
    const head = fs.readFileSync(path.join(DIR, 'viz', f), 'utf8').slice(0, 900);
    assert.match(head, /ASLS Studio[\s\S]*GPL-3\.0/, f);
    assert.match(head, /(?:Modified|Written) for Studio Hub on \d{4}-\d\d-\d\d/, f);
  }
  assert.match(fs.readFileSync(path.join(DIR, 'viz', 'LICENSE'), 'utf8'), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
});
