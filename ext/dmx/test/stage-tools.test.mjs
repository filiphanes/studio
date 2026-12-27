/**
 * The Stage panel's tools in headless Chromium against a real hub and dmx-host: scenery is added, dragged, copied and
 * deleted, stops the beams, and the ring turns it; a rectangle selects fixtures, Align lines them up, and Aim points the
 * heads through the programmer.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/stage-tools.test.mjs        SHOTS=<folder> writes screenshots
 * WebGL needs a GPU or SwiftShader: CHROME_ARGS replaces the graphics switches (default: SwiftShader on Linux).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const args = process.env.CHROME_ARGS?.split(' ') ?? (process.platform === 'linux' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []);
const pane = (id, panel, state) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, ...(state && { state }) }], activePanel: `${id}t` });
// Seen from the front, a little from above: a metre is the same everywhere across the row of fixtures.
const home = { position: [0, -16, 6], target: [0, 0, 2] };
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.25, a: pane('p1', 'shell/inspector'), b: pane('p2', 'dmx/stage', { home, quality: 'high' }) };

const TYPES = ['Intensity', 'Pan', 'Tilt', 'Red'];
const ch = (type, dmxChannel, res = '8bit') => ({ channelType: TYPES.indexOf(type) + 1, subId: 0, dmxChannel, res, invert: false, defaultValue: type === 'Intensity' || type === 'Red' ? 1 : 0.5 });
const zero = { x: 0, y: 0, z: 0 };
const seed = {
  'dmx/family/1': { name: 'All', blend: 'ltp', reactGm: false },
  'dmx/fixture-type/1': { name: 'Spot', image: '', gobos: [], channels: [ch('Pan', 1, '16bit'), ch('Tilt', 3, '16bit'), ch('Intensity', 5)] },
  'dmx/fixture-type/2': { name: 'Can', image: '', gobos: [], channels: [ch('Intensity', 1)] },
  ...Object.fromEntries(TYPES.map((name, i) => [`dmx/channel-type/${i + 1}`, { name, family: 1, blend: 'ltp', reactGm: name === 'Intensity', defaultValue: 0 }])),
  ...Object.fromEntries([-4, -1.5, 1.3].map((x, i) => [`dmx/fixture/${i + 1}`, { name: `Spot ${i + 1}`, fixtureType: 1, universe: 1, address: 1 + i * 10, position: { x, y: i / 2, z: 4 + i / 4 }, rotation: zero }])),
  'dmx/fixture/4': { name: 'Can 4', fixtureType: 2, universe: 1, address: 40, position: { x: 4, y: 0, z: 4 }, rotation: zero },
};

test('scenery, the ring, the rectangle, Align and Aim', { timeout: 120_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-stage-tools-',
    layout: 'stage',
    width: 1500,
    height: 860,
    args,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/stage': { id: 'stage', name: 'Stage', order: 0, tree }, ...seed },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }).catch(async (err) => { await page.shot('tools-failed'); throw err; });
  const record = (key) => bus.kv.fetch(`dmx/${key}`).catch(() => undefined);
  const becomes = (key, ok, what) => until(async () => { const r = await record(key); return ok(r) && (r ?? true); }, { timeout: 5000, what }).catch(async (err) => { await page.shot('tools-failed'); console.log(key, await record(key), page.errors()); throw err; });
  const bar = (title) => `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title.startsWith('${title}') && !b.hidden)`;
  const press = (title) => page.eval(`${bar(title)}.click()`);
  const item = (label) => `[...document.querySelectorAll('.picker-item')].find((e) => e.textContent.trim() === '${label}')`;
  const choose = async (menu, label) => {
    await shows(`!document.querySelector('.picker')`, 'the last menu closed');
    // A menu that has just closed does not open again at once.
    await shows(`!!${item(label)} || void ${bar(menu)}.click()`, `${menu}: ${label}`);
    await page.eval(`${item(label)}.click()`);
  };
  await shows(`!!document.querySelector('.dmx-stage canvas') && document.querySelector('.dmx-stage .sc-empty').hidden`, 'the stage');
  await wait(800);
  const canvas = await page.eval(`(() => { const r = document.querySelector('.dmx-stage canvas').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

  /** Where a point of the stage is on the page, for the saved Home (the view's 50° lens). */
  const at = (x, y, z) => {
    const sub = (a, b) => a.map((v, i) => v - b[i]);
    const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const unit = (a) => a.map((v) => v / Math.hypot(...a));
    const forward = unit(sub(home.target, home.position));
    const right = unit(cross(forward, [0, 0, 1]));
    const p = sub([x, y, z], home.position);
    const k = canvas.height / 2 / Math.tan((25 * Math.PI) / 180) / dot(p, forward);
    return [canvas.x + canvas.width / 2 + dot(p, right) * k, canvas.y + canvas.height / 2 - dot(p, cross(right, forward)) * k];
  };
  const mouse = (type, [x, y], modifiers = 0) => page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !mouse.down ? 'none' : 'left', buttons: type === 'mouseReleased' || !mouse.down ? 0 : 1, clickCount: 1, modifiers });
  const drag = async (from, to, modifiers = 0, during = null) => {
    mouse.down = false;
    await mouse('mouseMoved', from);
    mouse.down = true;
    await mouse('mousePressed', from, modifiers);
    for (const part of [0.1, 0.4, 0.7, 1]) await mouse('mouseMoved', from.map((v, i) => v + (to[i] - v) * part), modifiers), await wait(25);
    await during?.();
    await mouse('mouseReleased', to, modifiers);
    mouse.down = false;
  };
  const click = async (p) => {
    mouse.down = false;
    await mouse('mouseMoved', p);
    mouse.down = true;
    await mouse('mousePressed', p);
    await mouse('mouseReleased', p);
    mouse.down = false;
  };
  const pixel = async ([x, y]) => {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: x - 3, y: y - 3, width: 6, height: 6, scale: 1 } });
    return page.eval(`(async () => { const c = new OffscreenCanvas(6, 6).getContext('2d'); c.drawImage(await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob()), 0, 0); const d = c.getImageData(0, 0, 6, 6).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += Math.max(d[i], d[i + 1], d[i + 2]); return s / 36; })()`);
  };

  /** Once what was asked for so far is drawn: without a GPU a frame may take a second. */
  const drawn = () => page.eval('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');

  // Scenery is added while arranging, stands on the floor in the middle of the view, and is selected for the Inspector.
  assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].filter((b) => ['Scenery', 'Align'].includes(b.textContent.trim()) && b.offsetParent).length`), 0, 'its tools come with Arrange');
  await press('Move fixtures');
  await choose('Scenery', 'Platform');
  const deck = await becomes('scenery/1', Boolean, 'the platform');
  assert.deepEqual([deck.name, deck.shape, deck.position], ['Platform', 'box', zero]);
  await shows(`document.querySelector('.dmx-insp').textContent.includes('Scenery') && document.querySelector('.sf-form [id$="-root-name"]')?.value === 'Platform'`, 'the platform in the Inspector');
  await wait(300);
  await page.shot('tools-platform');

  // Its near edge, dragged to the right: only x and y change, on the 10 cm grid.
  await drag(at(2, -2, 0.3), at(4, -2, 0.3));
  const moved = (await becomes('scenery/1', (r) => r.position.x !== 0, 'the drag')).position;
  assert.ok(Math.abs(moved.x - 2) < 0.15 && moved.y === 0 && moved.z === 0, JSON.stringify(moved));

  // The ring turns it in steps of 15°; Escape puts it back.
  const ringAt = (angle) => {
    const [cx, cy] = at(moved.x, moved.y, 0);
    const [ex] = at(moved.x + 1, moved.y, 0);
    const r = 64 / (ex - cx); // metres on the screen's 64 px
    const [x, y] = at(moved.x + Math.cos(angle) * r, moved.y + Math.sin(angle) * r, 0);
    return cy > 0 && [x, y];
  };
  await drag(ringAt(0), ringAt(Math.PI / 6), 0, () => page.key('Escape'));
  await wait(200);
  assert.deepEqual((await record('scenery/1')).rotation, zero, 'Escape while turning');
  await drag(ringAt(0), ringAt(Math.PI / 6));
  const turned = await becomes('scenery/1', (r) => r.rotation.z !== 0, 'the turn');
  assert.deepEqual([turned.rotation, turned.position], [{ x: 0, y: 0, z: 30 }, moved]);

  await choose('Scenery', 'Duplicate');
  assert.equal((await becomes('scenery/2', Boolean, 'the copy')).name, 'Platform 2');
  await bus.kv.delete('dmx/scenery/2');

  // A rectangle selects fixtures; the scenery is let go. (⌘ on a Mac, where Ctrl+click is a right click.)
  const [x1, y1] = at(-5, 0, 5.2);
  const [x2, y2] = at(2, 0, 3.4);
  await drag([x1, y1], [x2, y2], process.platform === 'darwin' ? 4 : 2, () => shows(`!document.querySelector('.dmx-stage-box').hidden`, 'the rectangle'));
  await shows(`document.querySelector('.dmx-insp').textContent.includes('Fixture 1') && document.querySelector('.dmx-stage-box').hidden`, 'three fixtures selected');
  await choose('Align', 'Same height as the first');
  await becomes('fixture/3', (r) => r.position.z === 4, 'one height');
  assert.equal((await record('fixture/2')).position.z, 4);
  assert.equal((await record('fixture/4')).position.z, 4);
  await choose('Align', 'Even gaps');
  assert.equal((await becomes('fixture/2', (r) => r.position.x !== -1.5, 'even gaps')).position.x, -1.35);

  // Aim: the three heads point at the clicked spot of the floor, and stand where they stood.
  const before = await record('fixture/1');
  await press('Aim:');
  const spot = [-2, -3, 0];
  const darkness = await pixel(at(...spot));
  await click(at(...spot));
  const heads = await until(async () => { const v = (await bus.kv.fetchAll('dmx/programmer/**')); return v.size === 6 && v; }, { timeout: 5000, what: 'pan and tilt of three heads' });
  for (const [id, x, y] of [[1, -4, 0], [2, -1.35, 0.5], [3, 1.3, 1]]) {
    const pan = ((heads.get(`dmx/programmer/${id}/0/2`) - 0.5) * 540 * Math.PI) / 180;
    const tilt = ((heads.get(`dmx/programmer/${id}/0/3`) - 0.5) * 270 * Math.PI) / 180;
    const d = [-Math.sin(pan) * Math.sin(tilt), Math.cos(pan) * Math.sin(tilt), -Math.cos(tilt)];
    const reach = 4 / -d[2];
    assert.ok(Math.hypot(x + d[0] * reach - spot[0], y + d[1] * reach - spot[1]) < 0.1, `head ${id}: ${x + d[0] * reach}, ${y + d[1] * reach}`);
  }
  assert.deepEqual(await record('fixture/1'), before);
  await until(async () => (await pixel(at(...spot))) > darkness + 40, { timeout: 5000, what: 'the light on the spot' });
  await page.shot('tools-aimed');

  // A light that cannot move is hung to point there, as Arrange is on; nothing goes to the programmer.
  await click(at(4, 0, 4));
  await shows(`document.querySelector('.dmx-insp').textContent.includes('Can 4')`, 'the can selected while aiming');
  await click(at(4, -4, 0));
  const can = await becomes('fixture/4', (r) => r.rotation.x !== 0, 'the can turned');
  assert.ok(Math.abs(can.rotation.x + 45) < 1 && Math.abs(can.rotation.y) < 1, JSON.stringify(can.rotation));
  assert.equal((await bus.kv.fetchAll('dmx/programmer/**')).size, 6);
  await press('Move fixtures');
  await click(at(0, -4, 0));
  await wait(300);
  assert.deepEqual((await record('fixture/4')).rotation, can.rotation, 'without Arrange it stays');
  await press('Aim:');

  for (const piece of ['Wall', 'Truss', 'Screen', 'Person']) {
    if (piece === 'Wall') await press('Move fixtures');
    await choose('Scenery', piece);
    await until(async () => [...(await bus.kv.fetchAll('dmx/scenery/*')).values()].some((r) => r.name === piece), { timeout: 5000, what: piece });
  }
  // Set out as a small stage, the lights back at the audience's feet.
  for (const [i, position] of [[2, { x: 0, y: 3, z: 0 }], [3, { x: 0, y: 0.5, z: 4.5 }], [4, { x: 0, y: 2.6, z: 1.2 }], [5, { x: 1, y: 0, z: 0.6 }]]) await bus.kv.put(`dmx/scenery/${i}`, { position }, { merge: true });
  await wait(400);
  await page.shot('tools-scenery');
  // Each quality has shaders of its own.
  for (const quality of ['Guides (no light)', 'Low', 'Medium']) {
    await choose('Quality', quality);
    await wait(300);
    await page.shot(`tools-${quality.split(' ')[0].toLowerCase()}`);
  }
  // The heads' light lands on the platform, at every quality that has light. Without haze it is only on surfaces.
  await bus.kv.put('dmx/scenery/1', { position: { x: -2, y: -3, z: 0 }, rotation: zero }, { merge: true });
  await press('Haze');
  await page.key('Home');
  await page.key('Escape');
  for (const quality of ['Low', 'Medium', 'High']) {
    await choose('Quality', quality);
    await drawn();
    let seen;
    await until(async () => {
      seen = [await pixel(at(-4.7, -4.7, deck.size.z)), await pixel(at(-2.2, -2.6, deck.size.z))];
      return seen[1] > seen[0] + 40;
    }, { timeout: 10_000, what: 'the light on the platform' }).catch((err) => assert.fail(`${quality}: ${err.message}, ${seen.join(' → ')}`));
    await page.shot(`tools-on-deck-${quality.toLowerCase()}`);
  }
  assert.deepEqual(page.errors(), []);
  assert.deepEqual(page.warnings().filter((w) => /webgl|shader|stage/i.test(w)), []);
});
