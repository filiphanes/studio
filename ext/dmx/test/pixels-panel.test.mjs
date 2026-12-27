/**
 * The Pixels panel in headless Chromium against a real hub: a group is spread across the picture and followed, areas are placed, moved,
 * stretched, turned and removed with the pointer and the keyboard, the selection goes both ways, and the dots show the frames.
 * The Inspector edits every area of the map, one by one and all at once.
 * With the gst engine: the colors of a playout channel light the fixtures, on the wire (Art-Net) and in the panel.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/pixels-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const ENGINE = path.join(ROOT, 'ext/gst', JSON.parse(fs.readFileSync(path.join(ROOT, 'ext/gst/manifest.json'), 'utf8')).backend.command[`${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`] ?? 'none');
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.3, a: { type: 'split', id: 's2', direction: 'vertical', ratio: 0.3, a: pane('p1', 'dmx/fixtures'), b: pane('p3', 'shell/inspector') }, b: pane('p2', 'dmx/pixels') };
const COLORS = ['Red', 'Green', 'Blue'];
const ch = (c, dmxChannel, subId = 0) => ({ channelType: c + 1, subId, dmxChannel, res: '8bit', invert: false, defaultValue: 0 });
const rig = {
  'config/ext/dmx': { enabled: true },
  'layout/pixels': { id: 'pixels', name: 'Pixels', order: 0, tree },
  'dmx/family/1': { name: 'Color', blend: 'ltp', reactGm: false },
  ...Object.fromEntries(COLORS.map((name, c) => [`dmx/channel-type/${c + 1}`, { name, family: 1, blend: 'ltp', reactGm: false, defaultValue: 0 }])),
  'dmx/fixture-type/1': { name: 'Par', image: '', gobos: [], channels: COLORS.map((_, c) => ch(c, c + 1)) },
  'dmx/fixture-type/2': { name: 'Bar', image: '', gobos: [], channels: Array.from({ length: 24 }, (_, i) => ch(i % 3, i + 1, Math.floor(i / 3) + 1)) },
  'dmx/fixture/1': { name: 'Par 1', fixtureType: 1, universe: 1, address: 1 },
  'dmx/fixture/2': { name: 'Par 2', fixtureType: 1, universe: 1, address: 4 },
  'dmx/fixture/3': { name: 'Bar', fixtureType: 2, universe: 1, address: 11 },
  'dmx/group/1': { name: 'Floor', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 3 }] },
};

/** A page on the panel with the helpers of both tests. */
async function station(t, seed, ready) {
  const { page, bus, hub } = await startStation(t, { prefix: 'studio-pixels-', layout: 'pixels', width: 1400, height: 800, args: ['--autoplay-policy=no-user-gesture-required'], seed: { ...rig, ...seed }, ready });
  const shows = (js, what) => until(() => page.eval(js), { interval: 50, what });
  await shows(`!!document.querySelector('.dmx-px canvas')`, 'the panel');
  const fetch = (key) => bus.kv.fetch(key);
  const areas = async () => (await fetch('dmx/effect/1'))?.colors.areas;
  const areasAre = (test, what) =>
    until(async () => ((a) => a && test(a) && a)(await areas()), { interval: 40, what }).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await areas())}`);
    });
  /** A point of the 16:9 picture on the screen. */
  const at = (x, y) => page.eval(`(() => { const r = document.querySelector('.dmx-px canvas').getBoundingClientRect(); const w = Math.min(r.width, r.height * 16 / 9), h = w * 9 / 16; return [r.x + (r.width - w) / 2 + ${x} * w, r.y + (r.height - h) / 2 + ${y} * h]; })()`);
  const mouse = (type, [x, y], more = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...more });
  const drag = async (from, to, more = {}) => {
    const [a, b] = [await at(...from), await at(...to)];
    await mouse('mousePressed', a, more);
    for (const k of [0.3, 0.7, 1]) await mouse('mouseMoved', [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], more);
    if (more.keep) return;
    await mouse('mouseReleased', b, more);
  };
  const click = async (x, y, button) => page.click(...(await at(x, y)), button);
  const key = async (name, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: name, modifiers });
  };
  const readout = `document.querySelector('.dmx-px-at').textContent`;
  const button = async (js) => {
    const p = await shows(`(() => { const r = (${js})?.getBoundingClientRect(); return r?.width ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`, js);
    await page.click(...p);
  };
  const header = (title) => button(`[...document.querySelectorAll('.tb-btn')].find((b) => b.title === ${JSON.stringify(title)} && b.getBoundingClientRect().x > 420)`);
  const menu = (text) => button(`[...document.querySelectorAll('.picker-item')].find((b) => b.textContent.startsWith(${JSON.stringify(text)}))`);
  const fixture = (id) => button(`document.querySelector('.sc-tile[data-id="${id}"]')`);
  /** The color on the screen at a point of the picture. */
  const pixel = async (x, y) => {
    const [px, py] = await at(x, y);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: px, y: py, width: 1, height: 1, scale: 1 } });
    return page.eval(`(async () => { const img = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob()); const c = new OffscreenCanvas(1, 1).getContext('2d'); c.drawImage(img, 0, 0); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); })()`);
  };
  return { page, bus, hub, shows, fetch, areas, areasAre, at, mouse, drag, click, key, readout, button, header, menu, fixture, pixel };
}
const near = (a, b, by = 0.004) => Math.abs(a - b) <= by;
/** The channels of a map as the panel makes them: red, green and blue of its areas. */
const ROWS = COLORS.map((name, c) => ({ group: 0, channelType: c + 1, color: name.toLowerCase(), curve: 'ramp-down', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 1, direction: 'still', buddying: 1, wings: 1, swing: 0, repeat: 0, shuffle: false, whole: false }));
/** The three fixtures side by side, each cut into its cells by the engine. */
const ROW = [[1, 0, 0.1], [2, 0.1, 0.1], [3, 0.2, 0.8]].map(([fixture, x, width]) => ({ fixture, x, y: 0.4, width, height: 0.2, columns: 0, rows: 1, reverse: false }));

test('a map is made, placed, moved, stretched and played in the panel', { timeout: 90_000, skip }, async (t) => {
  const { page, bus, shows, fetch, areas, areasAre, drag, click, key, readout, header, menu, fixture, pixel, mouse, at } = await station(t, {}, (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }));

  // ＋ spreads a group: one area, that follows what is in the group
  await shows(`document.querySelectorAll('.sc-tile').length > 0`, 'the group');
  await shows(`!document.querySelector('.dmx-px .sc-empty').hidden`, 'the empty state');
  await page.eval(`document.querySelectorAll('.sc-tile').forEach((tile, i) => tile.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: i > 0 })))`); // its fixtures, as its tile selects them
  await header('Add fixtures');
  await menu('Selected fixtures');
  await areasAre((a) => a.length === 1 && a[0].group === 1 && a[0].fixture === undefined && a[0].columns === 0 && a[0].width === 1, 'the group across the picture');
  const { rows, colors: map } = await fetch('dmx/effect/1');
  assert.deepEqual([map.source, map.gamma, map.tones], ['main', 1, 0]);
  assert.deepEqual(rows, ROWS);
  await click(0.6, 0.5);
  await shows(`${readout} === 'Group 1 Floor · 10 × 1'`, 'a cell for each color in it');
  await page.shot('pixels-group');
  const floor = await fetch('dmx/group/1');
  await bus.kv.put('dmx/group/1', { ...floor, lines: [{ ...floor.lines[0], to: 2 }] });
  await shows(`${readout} === 'Group 1 Floor · 2 × 1'`, 'the bar left the group');
  assert.equal((await areas()).length, 1);
  await bus.kv.put('dmx/group/1', floor);
  await bus.kv.put('dmx/effect/1', { colors: { ...map, areas: ROW } }, { merge: true });
  await areasAre((a) => a.length === 3, 'an area each');
  await page.shot('pixels-spread');

  // a click picks, in the Inspector too; a drag moves; a handle stretches
  await click(0.6, 0.5);
  await shows(`${readout} === '3 Bar · 8 × 1'`, 'the picked bar');
  await shows(`[...document.querySelectorAll('.dmx-insp .sf-rep-row')].findIndex((r) => r.classList.contains('picked')) === 2`, 'its row in the Inspector');
  await drag([0.6, 0.5], [0.5, 0.7]);
  await areasAre((a) => near(a[2].x, 0.1) && near(a[2].y, 0.6), 'moved');
  await drag([0.9, 0.8], [0.5, 0.9]);
  await areasAre((a) => near(a[2].width, 0.4) && near(a[2].height, 0.3) && near(a[2].x, 0.1), 'stretched');
  await drag([0.3, 0.7], [0.3, 0.2], { keep: true });
  await bus.kv.put('dmx/programmer/1/0/1', 0.5);
  await key('Escape');
  await mouse('mouseReleased', await at(0.3, 0.2));
  await wait(200);
  assert.ok(near((await areas())[2].y, 0.6), 'Escape takes a drag back');
  assert.equal(await fetch('dmx/programmer/1/0/1'), 0.5, 'and leaves the programmer');
  await key('Escape');
  await until(async () => (await fetch('dmx/programmer/1/0/1')) == null, { what: 'without a drag it clears the programmer, as in the other panels' });

  // the keyboard: next, all, nudge
  await key('PageDown');
  await shows(`${readout}.startsWith('1 Par 1')`, 'the next one, from the start again');
  await key('ArrowRight');
  await key('ArrowDown', 8);
  await areasAre((a) => near(a[0].x, 0.002, 1e-6) && near(a[0].y, 0.42, 1e-6), 'nudged');
  await key('ArrowLeft');
  await areasAre((a) => near(a[0].x, 0, 1e-6), 'and back: ← is not the BACK of the cues here');
  await key('a', 2);
  await shows(`${readout} === '3 areas'`, 'all of them');
  await click(0.95, 0.95);
  await shows(`${readout} === ''`, 'none');

  // both pars by a rectangle, the menu of a picked one, and Delete
  await drag([0.01, 0.95], [0.19, 0.42]);
  await shows(`${readout} === '3 areas' || ${readout} === '2 areas'`, 'a rectangle picks');
  await click(0.3, 0.75);
  await click(0.3, 0.75, 'right');
  await menu('Reverse');
  await areasAre((a) => a[2].reverse && !a[0].reverse, 'turned round');
  await click(0.3, 0.75, 'right');
  await menu('One below the other');
  await areasAre((a) => a[2].columns === 1 && a[2].rows === 0, 'cells one below the other');
  await key('Delete');
  await areasAre((a) => a.length === 2, 'removed');

  // selected fixtures that are not in the map wait for a click (a pixel) or a drag (an area)
  await fixture(3);
  await shows(`${readout}.startsWith('3 · Bar: click')`, 'the bar waits');
  await drag([0.4, 0.1], [0.45, 0.35]);
  await areasAre((a) => a.length === 3 && a[2].fixture === 3 && a[2].rows === 0 && a[2].columns === 1, 'a tall area cuts downwards');
  await fixture(1);
  await shows(`${readout}.startsWith('1 Par 1')`, 'its area is picked when the fixture is');
  await page.eval(`document.querySelector('.dmx-px canvas').focus()`);
  await key('Delete');
  await fixture(1);
  await shows(`${readout}.startsWith('1 · Par 1: click')`, 'the par waits');
  await click(0.7, 0.25);
  await areasAre((a) => a.length === 3 && a[2].width === 0 && a[2].height === 0 && near(a[2].x, 0.7) && near(a[2].y, 0.25), 'one pixel');

  // it runs: the frames of the sampler are in the dots
  const before = await pixel(0.7, 0.25);
  await header('Start the effect');
  await until(async () => (await fetch('dmx/effect/1/live'))?.running, { what: 'running' });
  const frame = new Uint8Array(30); // par 2, the 8 cells of the bar, par 1
  frame.set([255, 128, 0], 27);
  await until(async () => {
    bus.publish('dmx/effect/1/@rgb', frame, { qos: 'stream' });
    return String(await pixel(0.7, 0.25)) !== String(before);
  }, { what: 'the frame in the panel' });
  const [r, g, b] = await pixel(0.7, 0.25);
  assert.ok(r > 230 && g > 90 && g < 160 && b < 60, `the dot is orange: ${[r, g, b]}`);
  await page.shot('pixels-running');
  await header('Stop the effect');
  await until(async () => (await fetch('dmx/effect/1/level')) === 0, { what: 'stopped' });
  assert.deepEqual(page.errors(), []);
});

test('the Inspector edits every area of a map, and ＋ takes fixtures and groups', { timeout: 90_000, skip }, async (t) => {
  const { page, bus, shows, fetch, areas, areasAre, click, readout, header, menu, button } = await station(t, { 'config/ext/playout': { enabled: true }, 'playout/input/wash': { name: 'Wash', kind: 'color', color: '#00c000' } }, (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }));
  const rows = `document.querySelectorAll('.dmx-insp .sf-rep-row')`;
  const row = (i) => `${rows}[${i}]`;
  const all = `document.querySelector('.dmx-insp .sf-tbl-all > .sf-tbl-row')`;
  const set = (at, field, value) => page.eval(`(() => { const i = ${at}.querySelector('[id$="-${field}"]'); i.value = ${value}; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const text = (at, field) => `${at}.querySelector('[id$="-${field}"]').closest('.sf-slider').querySelector('.sf-slider-val').textContent`;
  const add = () => button(`document.querySelector('.dmx-insp .sf-rep-table').closest('.sf-block').querySelector('.sf-add')`);

  // one fixture is enough for a map; the menu of the Inspector is the panel's
  await shows(`document.querySelectorAll('.sc-tile[data-id]').length >= 3`, 'the fixtures'); // a menu has what the page knew when it was opened
  await header('Add fixtures');
  await shows(`[...document.querySelectorAll('.picker-item')].filter((b) => !b.disabled).length === 5`, 'a new map, the group and three fixtures');
  await menu('1 · Par 1');
  await areasAre((a) => a.length === 1 && a[0].fixture === 1, 'one area');
  await shows(row(0), 'its row, with nothing picked by hand');
  await add();
  await shows(`[...document.querySelectorAll('.picker-item')].some((b) => b.disabled && b.textContent.includes('already here'))`, 'what is there is not offered');
  await menu('1 · Floor');
  await areasAre((a) => a.length === 1 && a[0].group === 1 && a[0].fixture === undefined && near(a[0].y, 0.4), 'the group in the place of its par');
  await shows(`${text(row(0), 'columns')} === 'auto' && ${row(0)}.textContent.startsWith('1 · Floor')`, 'the engine counts its cells');
  await page.shot('pixels-inspector-group');
  await button(`${row(0)}.querySelector('.dmx-target')`);
  await shows(`[...document.querySelectorAll('.picker-item')].some((b) => b.disabled && b.textContent.includes('Everything is already here'))`, 'its menu');
  await page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  const { colors } = await fetch('dmx/effect/1');
  await bus.kv.put('dmx/effect/1', { colors: { ...colors, areas: ROW.map((a, i) => ({ ...a, y: i ? 0.6 : 0.4 })) } }, { merge: true });
  await areasAre((a) => a.length === 3, 'an area each');

  // all areas are there, whatever is picked, and the first row sets them all
  await click(0.5, 0.05);
  await shows(`${readout} === '' && ${rows}.length === 3 && !document.querySelector('.dmx-insp .sf-rep-row.picked')`, 'three rows, none picked');
  await shows(`${all}.querySelector('.sf-tbl-name').textContent === 'All' && ${text(all, 'y')} === '40–60'`, 'the range of them all');
  await page.shot('pixels-inspector');
  await set(all, 'height', 0.1);
  await areasAre((a) => a.every((x) => near(x.height, 0.1)), 'all of them');
  await set(row(1), 'x', 0.5);
  await areasAre((a) => near(a[1].x, 0.5) && a[0].x === 0, 'one of them');
  await button(`${row(2)}.querySelector('[id$="-reverse"]')`);
  await shows(`${all}.querySelector('[id$="-reverse"]').indeterminate`, 'one of them is turned round');
  await button(`${all}.querySelector('[id$="-reverse"]')`);
  await areasAre((a) => a.every((x) => x.reverse), 'turned round');

  // a row that is entered is picked in the panel; several picked there are the first row's
  await page.eval(`${row(2)}.querySelector('[id$="-x"]').closest('.sf-slider').focus()`);
  await shows(`${readout}.startsWith('3 Bar')`, 'the bar in the panel');
  await page.eval(`document.querySelector('.dmx-px canvas').focus()`);
  await page.eval(`document.querySelector('.dmx-px canvas').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }))`);
  await shows(`${all}.querySelector('.sf-tbl-name').textContent === '3 picked' && document.querySelectorAll('.dmx-insp .sf-rep-row.picked').length === 3`, 'all picked');

  // an area goes to another fixture and out of the map
  await button(`${row(0)}.querySelector('.sf-del')`);
  await areasAre((a) => a.length === 2 && a[0].fixture === 2, 'removed');
  await shows(`${rows}.length === 2`, 'its row too');
  await button(`${row(0)}.querySelector('.dmx-target')`);
  await menu('1 · Par 1');
  await areasAre((a) => a[0].fixture === 1 && near(a[0].x, 0.5), 'the same place for another fixture');
  await set(row(1), 'columns', 4000);
  await areasAre((a) => a[1].columns === 512, 'not more than an area has');
  await shows(`[...(document.querySelector('.dmx-insp select[id$="-source"]')?.options ?? [])].some((o) => o.value === 'input/wash')`, 'the input among the sources');
  await page.eval(`(() => { const s = document.querySelector('.dmx-insp select[id$="-source"]'); s.value = 'input/wash'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(async () => (await fetch('dmx/effect/1')).colors.source === 'input/wash', { what: 'the picture' });
  assert.equal((await areas()).length, 2);
  assert.deepEqual(page.errors(), []);
});

test('the colors of a channel light the fixtures', { timeout: 120_000, skip: skip ?? (fs.existsSync(ENGINE) ? undefined : `${ENGINE} not found; run make -C ext/gst/engine`) }, async (t) => {
  const artnet = dgram.createSocket('udp4');
  t.after(() => artnet.close());
  artnet.bind(0, '127.0.0.1');
  await once(artnet, 'listening');
  let wire = null;
  artnet.on('message', (msg) => msg.readUInt16LE(8) === 0x5000 && (wire = msg.subarray(18)));
  const area = (fixture, x, columns) => ({ fixture, x, y: 0.2, width: 0.2, height: 0.6, columns, rows: 1, reverse: false });
  const { page, bus, hub, fetch, shows, click, pixel } = await station(
    t,
    {
      'config/ext/gst': { enabled: true },
      'config/ext/playout': { enabled: true },
      'dmx/interface/1': { name: 'Test', enabled: true, protocol: 'artnet', host: '127.0.0.1', port: artnet.address().port, net: 0, subnet: 0, artUniverse: 0, universe: 1 },
      'dmx/group/2': { name: 'Pars', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 2 }] }, // its two cells are the engine's to count
      'dmx/effect/1': { name: 'Wall', speedHz: 1, rows: ROWS, colors: { source: 'main', frameRate: 30, gamma: 1, areas: [area(3, 0.1, 8), { ...area(undefined, 0.7, 0), group: 2 }] } },
    },
    (b) => until(async () => (await b.kv.fetch(`ext/playout/${b.server.name}`).catch(() => null))?.status === 'running' && (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 40_000, what: 'playout and the lighting engine' }),
  );
  const samplers = async () => (await bus.kv.keys('gst/*/sampler/*')).length;
  await until(async () => (await fetch('gst/main/channel/main/status').catch(() => null))?.state === 'running' || (await bus.kv.keys('gst/*/channel/*/status')).length, { timeout: 30_000, what: `the channel\n${hub.logs().slice(-3000)}` });
  assert.equal(await samplers(), 0, 'a stopped map samples nothing');
  await bus.kv.put('playout/main/layer/10/producer', { type: 'color', color: '#ff8000' });
  await bus.kv.put('dmx/effect/1/level', 1);
  const lit = (slot, want, by = 6) => wire && want.every((v, i) => Math.abs(wire[slot - 1 + i] - v) <= by);
  const all = (want) => () => [1, 4, 11, 32].every((slot) => lit(slot, want));
  const said = () => wire && [...wire.subarray(0, 14)].join(' ');
  await until(all([255, 128, 0]), { timeout: 20_000, what: 'orange everywhere' }).catch((err) => {
    throw new Error(`${err.message}: ${said()}\n${hub.logs().slice(-3000)}`);
  });
  assert.equal(await samplers(), 1);
  await shows(`document.querySelector('.dmx-px video')?.currentTime > 0.3`, 'the picture under the areas');
  await wait(500);
  const [r, g, b] = await pixel(0.75, 0.5); // the first par: a half of the area of its group
  assert.ok(r > 230 && g > 90 && g < 160 && b < 60, `its dot: ${[r, g, b]}`);
  await page.shot('pixels-live');
  const t0 = performance.now();
  await bus.kv.put('playout/main/layer/10/producer', { type: 'color', color: '#0040ff' });
  await until(all([0, 64, 255]), { interval: 5, what: 'blue everywhere' });
  t.diagnostic(`from the take to the wire: ${Math.round(performance.now() - t0)} ms`);

  // an input that no layer shows runs while the map reads it
  await bus.kv.put('playout/input/wash', { name: 'Wash', kind: 'color', color: '#00c000' });
  await click(0.2, 0.5);
  const source = `document.querySelector('.dmx-insp select[id$="-source"]')`; // the Inspector offers what there is
  await shows(`[...(${source}?.options ?? [])].some((o) => o.value === 'input/wash' && o.text === 'Wash')`, 'the input in the Inspector');
  await page.eval(`(() => { const s = ${source}; s.value = 'input/wash'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(all([0, 192, 0]), { what: 'the green of the input' }).catch((err) => {
    throw new Error(`${err.message}: ${said()}\n${hub.logs().slice(-3000)}`);
  });
  await bus.kv.put('dmx/effect/1/level', 0);
  await until(() => lit(1, [0, 0, 0], 0), { what: 'dark' });
  await until(async () => (await samplers()) === 0, { what: 'the sampler gone' });
  assert.deepEqual(page.errors(), []);
});
