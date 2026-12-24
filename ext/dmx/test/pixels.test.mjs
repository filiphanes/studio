/** Pixel maps without a browser: how fixtures are laid over a picture, and how areas are moved, stretched and hit. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { colorTypes } from '../lib/effects.js';
import { PIXELS_MAX, areaAt, areasOf, boundsOf, cellsFor, countOf, cutOf, frameOf, freeFor, hit, isMap, lightsOf, move, newMap, onAreas, placesOf, resize, rowOf, stretch, within, withTarget, withTargets } from '../lib/pixels.js';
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
const RGB = [[1, 'red'], [2, 'green'], [3, 'blue']];
const rowsOf = (types, more = {}) => types.map(([channelType, color]) => ({ group: 0, channelType, color, ...more }));
/** An effect that shows a picture on these areas. */
const mapOf = (areas, colors = {}, row = {}) => ({ rows: rowsOf(RGB, row), colors: { source: 'main', tones: 0, ...colors, areas } });
const shownBy = (map) => map.rows.map((r) => [r.channelType, r.color]);
const area = (x, y, width, height, more = {}) => ({ fixture: 1, x, y, width, height, columns: 1, rows: 1, reverse: false, ...more });
const [fixture, group] = [(id) => ({ fixture: id }), (id) => ({ group: id })];
const lights = (a) => lightsOf(show, a, RGB);
const box = (b) => [b.x, b.y, b.width, b.height].map((v) => Math.round(v * 1e4) / 1e4);

test('a fixture has as many colors as the engine gives it, a group those of its fixtures', () => {
  assert.deepEqual([1, 2, 3, 9].map((id) => lights(fixture(id))), [1, 4, 0, 0]);
  assert.deepEqual([1, 2, 9].map((id) => lights(group(id))), [5, 0, 0]);
  assert.deepEqual(colorTypes(show, [1, 2, 3]), { red: 1, green: 2, blue: 3 });
  assert.equal(colorTypes(show, [3]), null);
});

test('an open area has a cell for each place that the pattern has over its lights', () => {
  const cells = (row, to = group(1)) => cellsFor(show, mapOf([to], {}, row), to);
  assert.deepEqual([{}, { buddying: 2 }, { wings: 2 }, { buddying: 2, wings: 2 }, { repeat: 3 }, { repeat: 3, wings: 2 }, { whole: true }, { whole: true, wings: 2 }, { wings: 9 }].map((row) => cells(row)), [5, 3, 3, 2, 3, 3, 2, 1, 1]);
  assert.deepEqual([cells({}, fixture(3)), cellsFor(show, { rows: rowsOf([[4, 'none']]), colors: { areas: [group(1)] } }, group(1)), placesOf({}, 0)], [0, 0, 0], 'none where nothing shows a color');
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
  assert.deepEqual(frameOf(cut), { starts: [0, 3], length: 15 });
  assert.equal(newMap(show, [fixture(3)]), null);
  assert.equal(newMap(show, [group(2)]), null);
  const map = newMap(show, [group(1)], { source: 'input/cam1' });
  assert.deepEqual([shownBy(map), map.colors.source, isMap(map)], [RGB, 'input/cam1', true]);
  assert.ok(map.rows.every((r) => r.group === 0 && r.direction === 'still'), 'its channels are of its areas, and stand still');
  assert.deepEqual(map.colors.areas, [{ group: 1, x: 0, y: 0.4, width: 1, height: 0.2, columns: 0, rows: 1, reverse: false }]);
});

test('an area of a palette is the whole picture, and has its tones in a frame', () => {
  const palette = newMap(show, [group(1)], { tones: 5, steps: 'share' });
  const on = (areas) => ({ ...palette, colors: { ...palette.colors, areas } });
  const whole = { x: 0, y: 0, width: 1, height: 1, columns: 0, rows: 1, reverse: false };
  assert.deepEqual([palette.colors.tones, palette.colors.steps, palette.colors.areas], [5, 'share', [{ group: 1, ...whole }]]);
  const more = areasOf(withTargets(show, on([]), [1, 2, 3].map(fixture)).map);
  assert.deepEqual(more, [{ fixture: 1, ...whole }, { fixture: 2, ...whole }]);
  assert.deepEqual([frameOf(more, 5), countOf(more, 5)], [{ starts: [0, 20], length: 40 }, 10]);
  assert.deepEqual(areasOf(withTargets(show, on(more.map((a) => ({ ...a, width: 0.5 }))), [group(1)]).map), [{ group: 1, ...whole, width: 0.5, columns: 1, rows: 0 }], 'a group takes their place');
});

test('an effect that showed a list on a group shows a picture there', () => {
  const rows = [...rowsOf(RGB, { group: 1, curve: 'noise' }), { group: 2, channelType: 4, color: 'level', curve: 'sine' }, { group: 1, channelType: 4, color: 'none' }];
  assert.deepEqual(isMap({ rows, colors: { source: '', list: ['#ff0000'], areas: [] } }), false);
  const next = onAreas({ rows, colors: { source: 'main', steps: 'smooth', areas: [] } });
  assert.deepEqual(next.rows.map((r) => [r.group, r.curve]), [[0, 'noise'], [0, 'noise'], [0, 'noise'], [0, 'sine'], [1, undefined]], 'what shows no color stays on its group');
  assert.deepEqual([next.colors.steps, areasOf(next).map((a) => [a.group, a.width, a.height])], ['smooth', [[1, 1, 1], [2, 1, 1]]]);
  assert.equal(isMap(next), true);
});

test('fixtures come into a map once, with a color that it sets, beside what is there', () => {
  const map = newMap(show, [fixture(1)]);
  const free = (of, ...targets) => freeFor(show, of, targets).map((to) => to.fixture ?? `group ${to.group}`);
  assert.deepEqual([free(null, ...[1, 2, 3].map(fixture)), free(map, ...[1, 2, 3].map(fixture)), free(map, fixture(1), fixture(3))], [[1, 2], [2], []]);
  const both = withTargets(show, map, [fixture(2)]);
  assert.deepEqual([areasOf(both.map).map((a) => [a.fixture, a.y, a.width]), both.at, both.map.rows === map.rows], [[[1, 0.4, 1], [2, 0.6, 1]], [1], true], 'the next row lies under the first');
  assert.equal(areasOf(withTargets(show, mapOf([]), [fixture(3)]).map).length, 0);
  const first = withTargets(show, { rows: [], colors: { source: 'main', areas: [] } }, [fixture(1)]).map;
  assert.deepEqual([first.colors.source, shownBy(first)], ['main', RGB], 'the first ones bring their channels');
  const other = withTargets(show, { rows: rowsOf([[7, 'red'], [8, 'level']], { curve: 'noise' }), colors: { source: 'main', areas: [] } }, [fixture(1)]).map;
  assert.deepEqual([shownBy(other), other.rows.map((r) => r.curve)], [[[1, 'red'], [8, 'level'], [2, 'green'], [3, 'blue']], ['noise', 'noise', 'ramp-down', 'ramp-down']], 'and those of the ones before go to them');
  const grouped = newMap(show, [group(1)]);
  assert.deepEqual([free(grouped, fixture(1), group(1), group(2)), free(map, group(1), group(2))], [[], ['group 1']], 'what is in a group of the map is in the map');
});

test('a group takes the place of the areas that its fixtures have of their own', () => {
  const map = mapOf([area(0.1, 0.4, 0.2, 0.2), area(0, 0, 1, 0.1, { fixture: 9 }), area(0.3, 0.4, 0.5, 0.2, { fixture: 2, columns: 4 })]);
  const made = withTargets(show, map, [group(1)]);
  assert.deepEqual(areasOf(made.map).map((a) => [a.group ?? `fixture ${a.fixture}`, ...box(a), a.columns, a.rows]), [[1, 0.1, 0.4, 0.7, 0.2, 0, 1], ['fixture 9', 0, 0, 1, 0.1, 1, 1]]);
  assert.deepEqual(made.at, [0]);
  const tall = withTarget(show, mapOf([area(0.5, 0, 0.1, 1, { fixture: 9 })]), 0, group(1));
  assert.deepEqual(areasOf(tall.map), [{ group: 1, x: 0.5, y: 0, width: 0.1, height: 1, columns: 1, rows: 0, reverse: false }], 'one below the other where the place is tall');
});

test('an area given to another fixture is cut into the cells of that one', () => {
  const map = mapOf([area(0, 0, 1, 0.2), area(0, 0, 0.1, 1, { fixture: 2, rows: 4 }), area(0.5, 0.5, 0, 0), area(0, 0, 1, 1, { fixture: 2, columns: 2, rows: 2 }), { ...area(0, 0, 1, 1, { columns: 0 }), fixture: undefined, group: 1 }]);
  const cut = (i, id) => ((a) => [a.fixture, a.group, a.columns, a.rows])(areasOf(withTarget(show, map, i, fixture(id)).map)[i]);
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

test('a map has a thumbnail of its areas', () => {
  assert.deepEqual(areasSpec({ areas: [area(0.1, 0.2, 0.3, 0.4)] }), { kind: 'areas', boxes: [[0.1, 0.2, 0.3, 0.4]] });
  assert.deepEqual(areasSpec({ tones: 2, areas: [area(0, 0, 1, 1)] }), { kind: 'areas', boxes: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]], stripes: true }, 'a palette has a stripe for each color');
  assert.equal(areasSpec(undefined), null);
  assert.equal(areasSpec({ areas: [] }), null);
});
