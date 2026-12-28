/** The arrangement and the wiring of cabinets: layout.js, no processor. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { alignPicture, autoWire, bounds, cabinetLabel, chains, grid, loads, move, placePicture, problems, sameLayout, screenSize, snap, unwire, wire, wirePattern, without } from '../layout.js';

const cards = (cabinets) => cabinets.map(cabinetLabel);
const codes = (cabinets, options) => problems(cabinets, options).map(({ code }) => code);

test('auto-wiring snakes from the corner the cable enters at', () => {
  const wall = grid({ cols: 3, rows: 2, width: 128, height: 128 });
  assert.deepEqual(cards(autoWire(wall)), ['1·6', '1·5', '1·4', '1·1', '1·2', '1·3']);
  assert.deepEqual(cards(autoWire(wall, { corner: 'topRight' })), ['1·3', '1·2', '1·1', '1·4', '1·5', '1·6']);
  assert.deepEqual(cards(autoWire(wall, { corner: 'topLeft', along: 'columns' })), ['1·1', '1·4', '1·5', '1·2', '1·3', '1·6']);
  assert.deepEqual(cards(autoWire(wall, { corner: 'bottomRight', along: 'columns' })), ['1·6', '1·3', '1·2', '1·5', '1·4', '1·1']);
});

test('a port takes whole lines, and the next one begins at the same side', () => {
  const wall = grid({ cols: 4, rows: 4, width: 100, height: 100 });
  const wired = autoWire(wall, { corner: 'topLeft', limit: 90_000 });
  assert.deepEqual(cards(wired), ['1·1', '1·2', '1·3', '1·4', '1·8', '1·7', '1·6', '1·5', '2·1', '2·2', '2·3', '2·4', '2·8', '2·7', '2·6', '2·5']);
  assert.deepEqual(problems(wired, { ports: 4 }), []);
});

test('a line that is too much for one port is divided, and the snake goes on', () => {
  const wired = autoWire(grid({ cols: 3, rows: 2, width: 100, height: 100 }), { corner: 'topLeft', limit: 20_000 });
  assert.deepEqual(cards(wired), ['1·1', '1·2', '2·1', '3·2', '3·1', '2·2']);
  assert.ok(loads(wired).every(({ pixels }) => pixels <= 20_000));
});

test('without a snake every line starts from the same side', () => {
  const wall = grid({ cols: 3, rows: 2, width: 100, height: 100 });
  assert.deepEqual(cards(autoWire(wall, { corner: 'topLeft', snake: false })), ['1·1', '1·2', '1·3', '1·4', '1·5', '1·6']);
  assert.deepEqual(cards(autoWire(wall, { corner: 'bottomRight', along: 'columns', snake: false })), ['1·6', '1·4', '1·2', '1·5', '1·3', '1·1']);
});

test('some cabinets in a pattern go to the end of one port, again and again', () => {
  const wall = wire(grid({ cols: 3, rows: 2, width: 100, height: 100 }), [0], 2);
  const once = wirePattern(wall, [5, 1, 4, 2], { corner: 'topLeft', along: 'rows', snake: true }, 2);
  assert.deepEqual(cards(once), ['2·1', '2·2', '2·3', '', '2·5', '2·4']);
  assert.deepEqual(cards(wirePattern(once, [1, 2, 4, 5], { corner: 'topLeft', along: 'rows', snake: false }, 2)), ['2·1', '2·2', '2·3', '', '2·4', '2·5']);
});

test('cabinets that no port is left for stay without a cable, and that is a problem', () => {
  const wired = autoWire(grid({ cols: 4, rows: 1, width: 100, height: 100 }), { ports: 1, limit: 20_000 });
  assert.deepEqual(cards(wired), ['1·1', '1·2', '', '']);
  assert.deepEqual(problems(wired), [{ code: 'unwired', count: 2, cabinets: [2, 3] }]);
});

test('wiring by hand: the order given, off the old cable, and no gap stays behind', () => {
  let wall = autoWire(grid({ cols: 4, rows: 1, width: 64, height: 64 }), { corner: 'topLeft' });
  wall = wire(wall, [2, 1], 2);
  assert.deepEqual(cards(wall), ['1·1', '2·2', '2·1', '1·2']);
  wall = wire(wall, [3], 2);
  assert.deepEqual(cards(wall), ['1·1', '2·2', '2·1', '2·3']);
  assert.deepEqual(cards(unwire(wall, [2])), ['1·1', '2·1', '', '2·2']);
  assert.deepEqual(cards(without(wall, [2])), ['1·1', '2·1', '2·2']);
  assert.deepEqual(cards(wire(wall, [0], 1, 2)), ['2·1·1', '2·2', '2·1', '2·3']);
});

test('what cannot be sent is said, with the cabinets it is about', () => {
  const at = (x, card, more) => ({ x, y: 0, width: 64, height: 64, port: 1, card, ...more });
  assert.deepEqual(codes([]), ['empty']);
  assert.deepEqual(problems([at(0, 1), at(64, 3)]), [{ code: 'gap', count: 1, port: '1', card: 2, cabinets: [1] }]);
  assert.deepEqual(problems([at(0, 1), at(64, 1)]), [{ code: 'twice', count: 2, port: '1', card: 1, cabinets: [0, 1] }]);
  assert.deepEqual(codes([at(0, 1), at(32, 2)]), ['overlap']);
  assert.deepEqual(codes([at(0, 1), at(64, 1, { port: 5 })], { ports: 4 }), ['port']);
  assert.deepEqual(codes([at(-1, 1)]), ['range']);
  assert.deepEqual(codes([at(65_500, 1)]), ['range']);
  assert.deepEqual(codes([at(0, 1), at(64, 1, { sender: 2 })]), []);
});

test('moving and snapping stay in the picture', () => {
  const wall = grid({ cols: 2, rows: 1, width: 100, height: 100, x: 50 });
  assert.equal(move(wall, [0], -80, -10)[0].x, 0);
  assert.deepEqual(snap(wall, [1], 6, 95, 10), [0, 100]);
  assert.deepEqual(snap(wall, [1], 40, 40, 10), [40, 40]);
  const screen = { width: 300, height: 150 };
  assert.deepEqual(bounds(move(wall, [0, 1], 500, 500, screen)), { x: 100, y: 50, width: 200, height: 100 });
  assert.deepEqual(snap(wall, [1], 44, 48, 10, screen), [50, 50]);
  assert.deepEqual(problems(wire(wall, [0, 1], 1), { screen: { width: 200, height: 100 } }), [{ code: 'outside', count: 1, width: 200, height: 100, cabinets: [1] }]);
  assert.deepEqual(screenSize({ cabinets: wall }), { width: 1920, height: 1080 });
  assert.deepEqual(bounds(wall), { x: 50, y: 0, width: 200, height: 100 });
});

test('a picture is fitted to a screen, and aligned on it', () => {
  const screen = { x: 0, y: 0, width: 1024, height: 512 };
  assert.deepEqual(placePicture('fit', screen), { x: 0, y: -32, width: 1024, height: 576 });
  assert.deepEqual(placePicture('fill', screen), { x: 57, y: 0, width: 910, height: 512 });
  assert.deepEqual(placePicture('stretch', { ...screen, x: 100, y: 50 }), { x: 100, y: 50, width: 1024, height: 512 });
  assert.deepEqual(placePicture('fill', { x: 10, y: 0, width: 160, height: 900 }), { x: 10, y: 405, width: 160, height: 90 });
  assert.deepEqual(placePicture('fit', { x: 0, y: 0, width: 768, height: 512 }), { x: -72, y: 0, width: 912, height: 512 }, 'no row of pixels is left out');
  assert.deepEqual(placePicture('fit', screen, { width: 1024, height: 768 }), { x: 0, y: -128, width: 1024, height: 768 });
  assert.deepEqual(placePicture('same', screen, { width: 1280, height: 720 }), { x: 0, y: 0, width: 1280, height: 720 });
  assert.deepEqual(alignPicture({ x: 5, y: 5, width: 1024, height: 576 }, screen, 0, 1), { x: 0, y: -64, width: 1024, height: 576 });
});

test('the load of a port, and layouts that are the same in another order', () => {
  const wall = autoWire(grid({ cols: 10, rows: 5, width: 128, height: 128 }), { ports: 4 });
  assert.deepEqual(loads(wall).map(({ port, cards, load }) => [port, cards, load < 1]), [[1, 30, true], [2, 20, true]]);
  assert.equal(chains(wall).get('1/2').length, 20);
  assert.ok(sameLayout(wall, wall.toReversed().map((c) => ({ card: c.card, ...c, sender: 1 }))));
  assert.ok(!sameLayout(wall, unwire(wall, [3])));
});
