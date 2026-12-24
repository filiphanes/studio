/** Pixel maps without a browser: how fixtures are laid over a picture, and how areas are moved, stretched and hit. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { colorTypes } from '../lib/effects.js';
import { PIXELS_MAX, areaAt, boundsOf, countOf, cutOf, freeFor, hit, lightsOf, move, newMap, resize, rowOf, startsOf, stretch, within, withTarget, withTargets } from '../lib/pixels.js';
import { areasSpec } from '../lib/thumbs.js';

const ch = (channelType, dmxChannel, subId = 0) => ({ channelType, subId, dmxChannel, res: '8bit', invert: false, defaultValue: 0 });
const NAMES = { 1: 'Red', 2: 'Green', 3: 'Blue', 4: 'Intensity' };
const TYPES = {
  1: [ch(4, 1), ch(1, 2), ch(2, 3), ch(3, 4)], // a par
  2: [ch(1, 1), ...Array.from({ length: 4 }, (_, i) => [ch(1, 3 * i + 2, i + 1), ch(2, 3 * i + 3, i + 1), ch(3, 3 * i + 4, i + 1)]).flat()], // a bar of 4 with a red of its own
  3: [ch(4, 1)], // a dimmer
};
const show = {
  rec: {
    'channel-type': new Map(Object.entries(NAMES).map(([id, name]) => [Number(id), { name }])),
    'fixture-type': new Map(Object.entries(TYPES).map(([id, channels]) => [Number(id), { channels }])),
    fixture: new Map([1, 2, 3].map((id) => [id, { fixtureType: id }])),
    group: new Map([
      [1, { lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 3 }] }],
      [2, { lines: [{ plus: true, target: 'fixture', from: 3, thru: false, to: 3 }] }], // dimmers only
    ]),
  },
};
const RGB = { red: 1, green: 2, blue: 3 };
const area = (x, y, width, height, more = {}) => ({ fixture: 1, x, y, width, height, columns: 1, rows: 1, reverse: false, ...more });
const [fixture, group] = [(id) => ({ fixture: id }), (id) => ({ group: id })];
const lights = (a) => lightsOf(show, a, RGB);
const box = (b) => [b.x, b.y, b.width, b.height].map((v) => Math.round(v * 1e4) / 1e4);

test('a fixture has as many colors as the engine gives it, a group those of its fixtures', () => {
  assert.deepEqual([1, 2, 3, 9].map((id) => lights(fixture(id))), [1, 4, 0, 0]);
  assert.deepEqual([1, 2, 9].map((id) => lights(group(id))), [5, 0, 0]);
  assert.deepEqual(colorTypes(show, [1, 2, 3]), RGB);
  assert.equal(colorTypes(show, [3]), null);
});

test('an area that leaves its columns or rows open has a cell for each color', () => {
  const cut = (...areas) => cutOf(areas, lights).map((a) => [a.columns, a.rows]);
  const all = (columns, rows) => area(0, 0, 1, 1, { fixture: undefined, group: 1, columns, rows });
  assert.deepEqual(cut(all(0, 1), all(1, 0), all(2, 0), all(0, 2), all(0, 0), all(3, 1)), [[5, 1], [1, 5], [2, 3], [3, 2], [5, 1], [3, 1]]);
  assert.deepEqual(cut(area(0, 0, 1, 1, { fixture: 3, columns: 0 })), [[1, 1]], 'one where nothing has a color');
  const full = cut(area(0, 0, 1, 1, { columns: PIXELS_MAX - 4 }), all(0, 1), area(0, 0, 1, 1));
  assert.deepEqual(full, [[PIXELS_MAX - 4, 1], [3, 1], [1, 1]], 'what the other areas leave of a frame');
  assert.equal(countOf([all(0, 1), all(2, 0), all(3, 2)]), 1 + 2 + 6, 'the least');
});

test('a new map lays the fixtures side by side, as wide as their colors are many, and a group as one area', () => {
  const areas = rowOf(show, [1, 3, 2].map(fixture), RGB);
  assert.deepEqual(areas.map((a) => [a.fixture, a.x, a.width, a.columns]), [[1, 0, 0.2, 0], [2, 0.2, 0.8, 0]], 'the dimmer has no color to show');
  const cut = cutOf(areas, lights);
  assert.equal(countOf(cut), 5);
  assert.deepEqual(startsOf(cut), [0, 1]);
  assert.equal(newMap(show, [fixture(3)]), null);
  assert.equal(newMap(show, [group(2)]), null);
  const map = newMap(show, [group(1)], 'input/cam1');
  assert.deepEqual([map.rows, map.pixels.source], [[], 'input/cam1']);
  assert.deepEqual(map.pixels.areas, [{ group: 1, x: 0, y: 0.4, width: 1, height: 0.2, columns: 0, rows: 1, reverse: false }]);
});

test('fixtures come into a map once, with a color that it sets, beside what is there', () => {
  const { pixels: map } = newMap(show, [fixture(1)]);
  const free = (of, ...targets) => freeFor(show, of, targets).map((to) => to.fixture ?? `group ${to.group}`);
  assert.deepEqual([free(null, ...[1, 2, 3].map(fixture)), free(map, ...[1, 2, 3].map(fixture)), free(map, fixture(1), fixture(3))], [[1, 2], [2], []]);
  const both = withTargets(show, map, [fixture(2)]);
  assert.deepEqual([both.map.areas.map((a) => [a.fixture, a.y, a.width]), both.at], [[[1, 0.4, 1], [2, 0.6, 1]], [1]], 'the next row lies under the first');
  assert.equal(withTargets(show, { ...map, areas: [] }, [fixture(3)]).map.areas.length, 0);
  const first = withTargets(show, { source: 'main', red: 0, green: 0, blue: 0, areas: [] }, [fixture(1)]).map;
  assert.deepEqual([first.source, first.red, first.green, first.blue], ['main', 1, 2, 3], 'the first ones bring their colors');
  const grouped = newMap(show, [group(1)]).pixels;
  assert.deepEqual([free(grouped, fixture(1), group(1), group(2)), free(map, group(1), group(2))], [[], ['group 1']], 'what is in a group of the map is in the map');
});

test('a group takes the place of the areas that its fixtures have of their own', () => {
  const map = { ...RGB, areas: [area(0.1, 0.4, 0.2, 0.2), area(0, 0, 1, 0.1, { fixture: 9 }), area(0.3, 0.4, 0.5, 0.2, { fixture: 2, columns: 4 })] };
  const made = withTargets(show, map, [group(1)]);
  assert.deepEqual(made.map.areas.map((a) => [a.group ?? `fixture ${a.fixture}`, ...box(a), a.columns, a.rows]), [[1, 0.1, 0.4, 0.7, 0.2, 0, 1], ['fixture 9', 0, 0, 1, 0.1, 1, 1]]);
  assert.deepEqual(made.at, [0]);
  const tall = withTarget(show, { ...RGB, areas: [area(0.5, 0, 0.1, 1, { fixture: 9 })] }, 0, group(1));
  assert.deepEqual(tall.map.areas, [{ group: 1, x: 0.5, y: 0, width: 0.1, height: 1, columns: 1, rows: 0, reverse: false }], 'one below the other where the place is tall');
});

test('an area given to another fixture is cut into the cells of that one', () => {
  const map = { ...RGB, areas: [area(0, 0, 1, 0.2), area(0, 0, 0.1, 1, { fixture: 2, rows: 4 }), area(0.5, 0.5, 0, 0), area(0, 0, 1, 1, { fixture: 2, columns: 2, rows: 2 }), { ...area(0, 0, 1, 1, { columns: 0 }), fixture: undefined, group: 1 }] };
  const cut = (i, id) => ((a) => [a.fixture, a.group, a.columns, a.rows])(withTarget(show, map, i, fixture(id)).map.areas[i]);
  assert.deepEqual([cut(0, 2), cut(1, 1), cut(2, 2), cut(3, 1), cut(4, 1)], [[2, undefined, 0, 1], [1, undefined, 1, 0], [2, undefined, 1, 1], [1, undefined, 2, 2], [1, undefined, 0, 1]]);
});

test('two points make an area cut along its longer side; one point is a pixel', () => {
  const at = (a, b) => areaAt(group(1), a, b, 16 / 9);
  assert.deepEqual([at([0.6, 0.5], [0.2, 0.4])].map((a) => [a.group, ...box(a), a.columns, a.rows])[0], [1, 0.2, 0.4, 0.4, 0.1, 0, 1], 'whichever corner comes first');
  const tall = at([0.5, 0.1], [0.6, 0.4]); // 0.1 of 16 against 0.3 of 9
  assert.deepEqual([tall.columns, tall.rows], [1, 0]);
  assert.deepEqual(box(at([-0.5, 0.5], [1.5, 2])), [0, 0.5, 1, 0.5], 'as far as the picture goes');
  const pixel = at([0.3, 0.3], [0.3, 0.3]);
  assert.deepEqual([...box(pixel), pixel.columns, pixel.rows], [0.3, 0.3, 0, 0, 1, 1]);
});

test('areas move together and stay in the picture', () => {
  const areas = [area(0.1, 0.1, 0.2, 0.2), area(0.5, 0.5, 0.3, 0.3), area(0, 0, 0.1, 0.1)];
  const both = new Set([0, 1]);
  const moved = move(areas, both, 0.9, -0.05);
  assert.deepEqual(moved.map(box), [[0.3, 0.05, 0.2, 0.2], [0.7, 0.45, 0.3, 0.3], [0, 0, 0.1, 0.1]], 'as far as the box around them can go');
  assert.equal(moved[2], areas[2], 'the others are left as they are');
  assert.equal(move(areas, new Set(), 1, 1), areas);
});

test('areas stretch together from the box around them', () => {
  const areas = [area(0.2, 0.2, 0.2, 0.2), area(0.4, 0.4, 0.2, 0.2), area(0.5, 0.2, 0, 0)];
  const picked = new Set([0, 1, 2]);
  const from = boundsOf(areas, picked);
  assert.deepEqual(box(from), [0.2, 0.2, 0.4, 0.4]);
  assert.deepEqual(resize(areas, picked, stretch(from, 'se', 0.2, 0.2)).map(box), [[0.2, 0.2, 0.3, 0.3], [0.5, 0.5, 0.3, 0.3], [0.65, 0.2, 0, 0]], 'a pixel moves with them and stays one');
  assert.deepEqual(box(stretch(from, 'nw', -1, 0.1)), [0, 0.3, 0.6, 0.3]);
  const least = stretch(from, 'e', -1, 0);
  assert.ok(least.width > 0 && least.width < 0.01, 'never turned inside out');
});

test('a point hits the smallest area under it, a rectangle all that it touches', () => {
  const areas = [area(0, 0, 1, 1), area(0.4, 0.4, 0.2, 0.2), area(0.9, 0.9, 0, 0)];
  assert.equal(hit(areas, 0.5, 0.5), 1);
  assert.equal(hit(areas, 0.1, 0.1), 0);
  assert.equal(hit(areas, 0.89, 0.91, [0.02, 0.02]), 2, 'a pixel within the slack');
  assert.equal(hit(areas.slice(1), 0.1, 0.1), -1);
  assert.deepEqual(within(areas, [0.95, 0.95], [0.55, 0.55]), [0, 1, 2]);
  assert.deepEqual(within(areas.slice(1), [0, 0], [0.3, 1]), []);
});

test('an effect with pixels has a thumbnail of its areas', () => {
  assert.deepEqual(areasSpec({ areas: [area(0.1, 0.2, 0.3, 0.4)] }), { kind: 'areas', boxes: [[0.1, 0.2, 0.3, 0.4]] });
  assert.equal(areasSpec(undefined), null);
  assert.equal(areasSpec({ areas: [] }), null);
});
