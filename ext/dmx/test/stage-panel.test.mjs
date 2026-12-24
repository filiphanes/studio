/**
 * The Stage panel in headless Chromium against a real hub and dmx-host: a cue lights the rig, the selection goes both
 * ways, dragging in Arrange writes `position`, and closing the panel gives its WebGL context back.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/stage-panel.test.mjs        SHOTS=<folder> writes screenshots
 * WebGL needs a GPU or SwiftShader: CHROME_ARGS replaces the graphics switches (default: SwiftShader on Linux).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const args = process.env.CHROME_ARGS?.split(' ') ?? (process.platform === 'linux' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []);
const software = args.some((a) => a.includes('swiftshader')); // draws guide lines, no light
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.3, a: { type: 'split', id: 's2', direction: 'vertical', ratio: 0.4, a: pane('p1', 'dmx/fixtures'), b: pane('p3', 'shell/inspector') }, b: pane('p2', 'dmx/stage') };

const TYPES = ['Intensity', 'Red', 'Green', 'Blue', 'Pan', 'Tilt', 'Gobo', 'Zoom'];
const ch = (type, dmxChannel, subId = 0, res = '8bit') => ({ channelType: TYPES.indexOf(type) + 1, subId, dmxChannel, res, invert: false, defaultValue: 0 });
const rig = {
  'dmx/family/1': { name: 'All', blend: 'ltp', reactGm: false },
  'dmx/fixture-type/1': { name: 'Spot', image: '', gobos: [], channels: [ch('Pan', 1, 0, '16bit'), ch('Tilt', 3, 0, '16bit'), ch('Intensity', 5), ch('Red', 6), ch('Green', 7), ch('Blue', 8), ch('Gobo', 9), ch('Zoom', 10)] },
  'dmx/fixture-type/2': { name: 'Bar', image: '', gobos: [], channels: Array.from({ length: 8 }, (_, i) => [ch('Red', i * 3 + 1, i + 1), ch('Green', i * 3 + 2, i + 1), ch('Blue', i * 3 + 3, i + 1)]).flat() },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
};
for (const [i, name] of TYPES.entries()) rig[`dmx/channel-type/${i + 1}`] = { name, family: 1, blend: 'ltp', reactGm: name === 'Intensity', defaultValue: 0 };
const values = [];
const set = (fixtureId, type, value, subId = 0) => values.push({ fixtureId, subId, channelType: TYPES.indexOf(type) + 1, value });
const COLORS = [[1, 0, 0], [1, 0.6, 0], [0, 1, 0], [0, 0.4, 1], [0, 0, 1], [1, 0, 1]];
for (let i = 0; i < 6; i++) {
  const id = i + 1;
  rig[`dmx/fixture/${id}`] = { name: `Spot ${id}`, fixtureType: 1, universe: 1, address: 1 + i * 10 };
  set(id, 'Pan', 0.5);
  set(id, 'Tilt', 0.5 + (i % 2 ? 0.08 : -0.08));
  set(id, 'Intensity', 1);
  COLORS[i].forEach((v, c) => set(id, ['Red', 'Green', 'Blue'][c], v));
  set(id, 'Gobo', i % 3 ? 0.3 + 0.1 * i : 0);
  set(id, 'Zoom', 0.35);
}
for (const id of [7, 8]) {
  rig[`dmx/fixture/${id}`] = { name: `Bar ${id - 6}`, fixtureType: 2, universe: 1, address: 100 + (id - 7) * 24, position: { x: id === 7 ? -3 : 3, y: 3, z: 1 }, rotation: { x: 0, y: 0, z: 0 } };
  for (let c = 0; c < 8; c++) COLORS[(c + id) % 6].forEach((v, k) => set(id, ['Red', 'Green', 'Blue'][k], v, c + 1));
}
rig['dmx/cue/1/1'] = { name: 'Look', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values };
rig['dmx/cue/1/2'] = { ...rig['dmx/cue/1/1'], name: 'Dark', values: [] };

test('a cue lights the rig; selection both ways; Arrange writes the position; closing gives the context back', { timeout: 90_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-stage-',
    layout: 'stage',
    width: 1500,
    height: 860,
    args,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/stage': { id: 'stage', name: 'Stage', order: 0, tree }, ...rig },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const shows = (js, what) => until(() => page.eval(js), { timeout: 15_000, interval: 50, what });
  const box = () => page.eval(`(() => { const r = ${q('.dmx-stage canvas')}.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  /** What the screen shows of the canvas: its mean brightness and how many pixels are clearly colored. */
  async function picture() {
    const clip = { ...(await box()), scale: 1 };
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip });
    return page.eval(`(async () => {
      const img = await createImageBitmap(await (await fetch('data:image/png;base64,${data}')).blob());
      const c = new OffscreenCanvas(img.width, img.height).getContext('2d');
      c.drawImage(img, 0, 0);
      const d = c.getImageData(0, 0, img.width, img.height).data;
      let sum = 0, colored = 0;
      for (let i = 0; i < d.length; i += 4) { const hi = Math.max(d[i], d[i + 1], d[i + 2]); sum += hi; if (hi > 60 && hi - Math.min(d[i], d[i + 1], d[i + 2]) > 40) colored++; }
      return { mean: sum / (d.length / 4), colored: colored / (d.length / 4) };
    })()`);
  }
  const readout = `document.querySelector('.dmx-stage-at:not([hidden])')?.textContent`;
  const middle = async () => {
    const r = await box();
    return [r.x + r.width / 2, r.y + r.height / 2];
  };
  const mouse = (type, x, y, more = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...more });

  await shows(`!!${q('.dmx-stage canvas')} && ${q('.dmx-stage .sc-empty')}.hidden`, 'the stage');
  await wait(1200);
  const dark = await picture();
  await page.shot('stage-dark');
  await bus.request('dmx/@command/go', { cuelist: 1 });
  const lit = await until(async () => { const p = await picture(); return p.colored > 0.03 && p; }, { what: 'the beams', timeout: 15_000 }).catch(async (err) => { await page.shot('stage-failed'); console.log(dark, await picture(), page.errors(), page.warnings()); throw err; });
  await wait(1500);
  await page.shot('stage-lit');
  assert.ok(lit.mean > dark.mean + 2, `${dark.mean} → ${lit.mean}`); // software rendering draws guide lines only

  // Quality, haze and exposure each have a button, which says what is chosen and keeps it.
  const labels = () => page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].map((b) => b.textContent.trim()).filter((s) => /^(Camera|Quality|Haze|Exposure)/.test(s))`);
  assert.deepEqual(await labels(), ['Camera', 'Quality: Auto', 'Haze: 50 %', 'Exposure: 100 %']);
  const button = (name) => `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.textContent.trim().startsWith('${name}'))`;
  const pop = q('.dmx-stage-pop:popover-open');
  const reads = (name, value) => shows(`${button(name)}.textContent.trim() === '${name}: ${value} %' && ${button(name)}.title === '${name}: ${value} %' && (${pop}?.querySelector('output').textContent ?? '${value} %') === '${value} %'`, `${name} at ${value}`);
  const press = async (name) => { const [x, y] = await page.eval(`(() => { const r = ${button(name)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`); await page.click(x, y); };
  // A click opens an upright fader: from the thumb in the middle to the top, and beyond, is the most.
  for (const [name, top] of [['Haze', 100], ['Exposure', 400]]) {
    await press(name);
    await shows(`!!${pop}`, `the fader of ${name}`);
    await wait(200);
    const r = await page.eval(`(() => { const r = ${pop}.querySelector('sc-fader').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y, width: r.width, height: r.height }; })()`);
    assert.ok(r.height > 3 * r.width, 'upright');
    await page.shot(`stage-fader-${name.toLowerCase()}`);
    await mouse('mousePressed', r.x, r.y + r.height / 2);
    for (const k of [0.3, 0.1, -0.2]) await mouse('mouseMoved', r.x, r.y + r.height * k);
    await mouse('mouseReleased', r.x, r.y - r.height * 0.2);
    await reads(name, top);
    await press(name);
    await shows(`!${q('.dmx-stage-pop')}`, 'a second click closes it');
    await wait(500); // the click that closed it does not open it again, nor does one right after
  }
  const bright = await until(async () => { const p = await picture(); return p.mean > lit.mean + 1 && p; }, { what: 'more haze and light', timeout: 5000 }).catch(() => picture());
  assert.ok(software || bright.mean > lit.mean + 1, `${lit.mean} → ${bright.mean}`);
  await until(async () => /"haze":100/.test(JSON.stringify(await bus.kv.fetch('layout/stage'))), { what: 'the choice in the layout' });
  await press('Exposure');
  await shows(`!!${pop}`, 'the fader again');
  await page.key('ArrowDown');
  await reads('Exposure', 389);
  await page.key('Escape');
  await shows(`!${q('.dmx-stage-pop')}`, 'Escape closes it');

  // The arrows turn the camera, held ones on and on; ← is also the key of BACK, which would take another cue.
  const live = () => bus.kv.fetch('dmx/cuelist/1/live');
  const cue = await live();
  assert.equal(cue.current, 1);
  await page.eval(`(() => { window.pressed = []; const c = ${q('.dmx-stage canvas')}; c.addEventListener('keydown', (e) => window.pressed.push(e.key)); c.focus(); })()`);
  for (const autoRepeat of [false, true, true]) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', autoRepeat });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft' });
  await page.key('ArrowRight');
  assert.deepEqual(await page.eval(`window.pressed`), ['ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowRight']);
  await page.eval(`document.querySelector('.pane-toolbar .tb-btn').focus()`); // in the pane header, where a menu leaves the focus
  await page.key('ArrowLeft');
  await wait(500);
  assert.deepEqual(await live(), cue, 'no other cue');

  // The list selects, F frames it: that fixture is now in the middle of the picture, under the pointer.
  const tile = (id) => `.sc-tile[data-id="${id}"]`;
  const selected = () => page.eval(`[...document.querySelectorAll('.sc-tile.is-sel')].map((e) => Number(e.dataset.id))`);
  const selects = (ids, what) => until(async () => JSON.stringify(await selected()) === JSON.stringify(ids), { timeout: 5000, interval: 50, what: `${what}: ${JSON.stringify(ids)}` });
  const under = (id, what) => shows(`(${readout} ?? '').startsWith('${id} ')`, what);
  const frameIt = async () => {
    await page.eval(`${q('.dmx-stage canvas')}.focus()`);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'f', code: 'KeyF' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'f', code: 'KeyF' });
    await wait(900); // the camera's move
  };
  const click = async (x, y, modifiers = 0) => {
    await mouse('mouseMoved', x, y, { buttons: 0, button: 'none' });
    await mouse('mousePressed', x, y, { modifiers });
    await mouse('mouseReleased', x, y, { modifiers });
  };
  const [mx, my] = await middle();
  await page.eval(`${q(tile(3))}.click()`);
  await selects([3], 'the list');
  await frameIt();
  await page.shot('stage-framed');
  await mouse('mouseMoved', mx, my, { buttons: 0, button: 'none' });
  await under(3, 'the framed fixture under the pointer');
  await click(mx, my);
  await selects([], 'a click on the only selected one releases it, as in the list');
  await click(mx, my);
  await selects([3], 'a click on the stage');
  await page.eval(`${q(tile(5))}.click()`);
  await selects([5], 'the list again');
  await click(mx, my, 8);
  await selects([3, 5], 'Shift adds');
  const b = await box();
  await click(b.x + 30, b.y + 20);
  await selects([], 'a click on nothing');

  // A drag orbits until Arrange is on; then it moves the fixture and writes where it is let go.
  const record = (id) => bus.kv.fetch(`dmx/fixture/${id}`);
  const drag = async (dx, dy, modifiers = 0) => {
    await mouse('mouseMoved', mx, my, { buttons: 0, button: 'none' });
    await mouse('mousePressed', mx, my, { modifiers });
    for (const part of [0.2, 0.5, 0.8, 1]) await mouse('mouseMoved', mx + dx * part, my + dy * part, { modifiers }), await wait(30);
    await mouse('mouseReleased', mx + dx, my + dy, { modifiers });
  };
  const arrange = () => page.eval(`[...document.querySelectorAll('.pane-toolbar button')].find((e) => /^Move fixtures/.test(e.title)).click()`);
  await page.eval(`${q(tile(3))}.click()`);
  await drag(80, 0);
  await wait(300);
  assert.equal((await record(3)).position, undefined, 'orbiting writes nothing');
  await frameIt();
  await arrange();
  await shows(`${q('.dmx-stage')}.classList.contains('arrange')`, 'Arrange');
  await drag(60, 0);
  const moved = await until(async () => (await record(3)).position, { what: 'the position' });
  await page.shot('stage-moved');
  assert.equal(moved.z, 4, 'at its height');
  assert.ok(Math.hypot(moved.x, moved.y) > 0.05 && [moved.x, moved.y].every((v) => Math.abs(v * 10 - Math.round(v * 10)) < 1e-6), `on the 10 cm grid: ${JSON.stringify(moved)}`);
  assert.equal((await record(3)).name, 'Spot 3', 'the rest of the record stays');
  assert.equal((await record(2)).position, undefined, 'the others keep to the grid');
  await frameIt();
  await drag(0, -60, 8);
  const raised = await until(async () => { const p = (await record(3)).position; return p.z !== 4 && p; }, { what: 'the height' });
  assert.ok(raised.z > 4 && raised.x === moved.x && raised.y === moved.y, JSON.stringify(raised));

  // The Inspector shows where an unplaced fixture hangs, and changing one axis starts from there.
  await page.eval(`${q(tile(2))}.click()`);
  const field = (id) => q(`.sf-form [id$="-${id}"]`);
  const type = (id, value) => page.eval(`(() => { const i = ${field(id)}; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await shows(`${field('position-x')}?.value === '-3.75' && ${field('root-name')}.value === 'Spot 2'`, 'its place on the grid');
  await type('root-name', 'Left');
  await until(async () => (await record(2)).name === 'Left', { what: 'the name' });
  assert.equal((await record(2)).position, undefined, 'a rename places nothing');
  await type('position-y', '2');
  await until(async () => (await record(2)).position, { what: 'the position typed' });
  assert.deepEqual((await record(2)).position, { x: -3.75, y: 2, z: 4 });
  await type('rotation-z', '90');
  await until(async () => (await record(2)).rotation, { what: 'the rotation typed' });
  assert.equal((await record(2)).rotation.z, 90);

  // Opening and closing it over and over: a page has about 16 WebGL contexts, so a closed panel gives its own back.
  await page.eval(`(() => { window.contexts = []; const get = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (kind, ...a) { const c = get.call(this, kind, ...a); if (kind === 'webgl2' && c && !window.contexts.includes(c)) window.contexts.push(c); return c; }; })()`);
  const show = (panel) => bus.kv.put('layout/stage', { id: 'stage', name: 'Stage', order: 0, tree: { ...tree, b: pane('p2', panel) } });
  for (let i = 0; i < 18; i++) {
    await show('dmx/output');
    await shows(`!${q('.dmx-stage')}`, 'the output');
    await show('dmx/stage');
    await shows(`!!${q('.dmx-stage canvas')}`, 'the stage again');
    await wait(60);
  }
  await until(async () => (await picture()).colored > 0.03, { what: 'the beams after reopening' });
  await page.shot('stage-reopened');
  assert.deepEqual(await page.eval(`window.contexts.map((c) => c.isContextLost())`), [...Array(17).fill(true), false], 'only the open one is alive');
  assert.deepEqual(page.errors(), []);
  assert.deepEqual(page.warnings().filter((w) => /webgl|stage/i.test(w)), []);
});
