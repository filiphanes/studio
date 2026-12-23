/**
 * The Programmer in headless Chromium against a real hub and dmx-host: its rows are the Inspector's, they follow the
 * output until they are programmed, and the header chooses how levels show and type.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/programmer-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.3, a: pane('p1', 'dmx/fixtures'), b: { type: 'split', id: 's2', direction: 'horizontal', ratio: 0.5, a: pane('p2', 'dmx/programmer'), b: pane('p3', 'shell/inspector') } };
const ch = (channelType, dmxChannel, more = {}) => ({ channelType, subId: 0, dmxChannel, res: '8bit', invert: false, defaultValue: 0, ...more });
const rig = {
  'dmx/family/1': { name: 'Dimmer', blend: 'ltp', reactGm: false },
  'dmx/family/2': { name: 'Position', blend: 'ltp', reactGm: false },
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'ltp', reactGm: false, defaultValue: 0 },
  'dmx/channel-type/2': { name: 'Red', family: 1, blend: 'ltp', reactGm: false, defaultValue: 0 },
  'dmx/channel-type/3': { name: 'Pan', family: 2, blend: 'ltp', reactGm: false, defaultValue: 0.5 },
  'dmx/channel-type/4': { name: 'Tilt', family: 2, blend: 'ltp', reactGm: false, defaultValue: 0.5 },
  'dmx/fixture-type/1': { name: 'Spot', image: '', gobos: [], channels: [ch(1, 1), ch(2, 2), ch(2, 7, { subId: 1 }), ch(3, 3, { res: '16bit' }), ch(4, 5, { invert: true })] },
  'dmx/fixture/1': { name: 'Spot 1', fixtureType: 1, universe: 1, address: 1 },
  'dmx/fixture/2': { name: 'Spot 2', fixtureType: 1, universe: 1, address: 11 },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
  'dmx/cue/1/1': { name: 'Look', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [[1, 1], [3, 0.25], [4, 0.2]].map(([channelType, value]) => ({ fixtureId: 1, subId: 0, channelType, value })) },
};

test('the rows are the Inspector’s; following, typing, dragging and releasing in every range', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-programmer-',
    layout: 'desk',
    width: 1300,
    height: 560,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...rig },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const row = (ct) => `[...document.querySelectorAll('.dmx-pg .sc-field')].find((r) => r.querySelector('input[id$="-pg-${ct}"]'))`;
  const bar = (ct) => `${row(ct)}.querySelector('.sf-slider')`;
  const text = (ct) => page.eval(`${bar(ct)}.querySelector('.sf-slider-val').textContent`);
  const reads = (ct, want, what = '') => until(async () => (await text(ct)) === want, { timeout: 5000, interval: 30, what: `${what} ${want}` }).catch(async (err) => assert.fail(`${err.message}, shows ${await text(ct)}`));
  const value = (key) => bus.kv.fetch(`dmx/programmer/${key}`).catch(() => undefined);
  const holds = (key, want) => until(async () => { const v = await value(key); return want == null ? v == null : Math.abs(v - want) < 1e-6; }, { timeout: 5000, interval: 30, what: `${key} at ${want}` }).catch(async (err) => assert.fail(`${err.message}, holds ${await value(key)}`));
  const middle = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const press = async (key, modifiers = 0) => {
    const more = key.length === 1 ? { text: key } : { windowsVirtualKeyCode: { Enter: 13, Escape: 27, ArrowRight: 39, End: 35 }[key] };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, ...more });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers });
  };
  const enter = async (ct, typed, end = 'Enter') => {
    await page.eval(`${bar(ct)}.focus()`);
    for (const c of typed) await press(c);
    if (end) await press(end);
  };
  const choice = (label) => `[...document.querySelectorAll('.pane-toolbar .sf-seg-btn')].find((b) => b.textContent === '${label}')`;
  const showAs = async (range) => page.click(...(await middle(choice({ percent: '%', dmx: '255', unit: '0–1' }[range]))));

  await until(() => page.eval(`!!document.querySelector('.sc-tile[data-id="1"]')`), { what: 'the fixtures' });
  await page.eval(`document.querySelector('.sc-tile[data-id="1"]').click()`);
  await until(() => page.eval(`document.querySelectorAll('.dmx-pg .sf-slider').length === 4 && !document.querySelector('.dmx-pg sc-fader')`), { what: 'the bars' });
  const inspected = `document.querySelector('.sc-field:has([id$="root-universe"])')`;
  await until(() => page.eval(`!!${inspected}`), { what: 'the Inspector' });
  const look = (js) => page.eval(`(() => { const s = getComputedStyle(${js}); return [s.height, s.gridTemplateColumns.split(' ').length, s.minHeight].join(); })()`);
  assert.equal(await look(row(1)), await look(inspected), 'a row as in the Inspector');
  await reads(1, '0%');

  // Following a cue: 8 bits, 16 bits and an inverted channel.
  await bus.request('dmx/@command/go', { cuelist: 1 });
  await reads(1, '100%', 'intensity');
  await reads(3, '25%', 'pan');
  await reads(4, '20%', 'inverted tilt');
  assert.equal(await page.eval(`document.querySelectorAll('.dmx-pg .sc-field.on').length`), 0);

  // A look at the number programs nothing; entering it does, though the bar shows it already.
  const [x, y] = await middle(bar(1));
  await page.click(x, y);
  assert.equal(await page.eval(`${bar(1)}.classList.contains('editing')`), true, 'a click types');
  await page.click(...(await middle(`document.querySelector('.dmx-pg .sc-sec-h')`)));
  await page.eval(`document.activeElement.blur()`);
  await wait(400);
  assert.equal(await value('1/0/1'), undefined);
  await enter(1, '', 'End');
  await holds('1/0/1', 1);
  await until(() => page.eval(`${row(1)}.classList.contains('on')`), { what: 'the programmed row' });

  // As DMX values: typed, refused, stepped; both subfixtures of a colour.
  await showAs('dmx');
  await reads(1, '255');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.pane-toolbar .sf-seg-btn')].map((b) => b.textContent + b.getAttribute('aria-checked'))`), ['%false', '255true', '0–1false']);
  assert.ok((await page.eval(`document.querySelector('.pane-toolbar .sf-seg').offsetWidth`)) < 110, 'compact');
  await enter(1, '128');
  await holds('1/0/1', 128 / 255);
  await reads(1, '128');
  await press('ArrowRight');
  await holds('1/0/1', 129 / 255);
  await enter(1, '300');
  assert.equal(await page.eval(`${bar(1)}.querySelector('.sf-slider-edit').classList.contains('invalid')`), true, 'out of range is refused');
  await press('Escape');
  await enter(2, '50%');
  await holds('1/0/2', 0.5);
  await holds('1/1/2', 0.5);
  await wait(400);
  await holds('1/0/1', 129 / 255);
  await page.shot('programmer-dmx');

  // As 0–1, and the choice stays with the panel.
  await showAs('unit');
  await reads(2, '0.50');
  await enter(3, '50');
  assert.equal(await page.eval(`${bar(3)}.querySelector('.sf-slider-edit').classList.contains('invalid')`), true, '50 is not full');
  await press('Escape');
  assert.equal(await value('1/0/3'), undefined);
  await until(async () => /"range":"unit"/.test(JSON.stringify(await bus.kv.fetch('layout/desk'))), { what: 'the saved choice' });
  await page.eval('window.leaving = true'); // the old page still answers for a moment
  await page.reload();
  await until(() => page.eval(`!window.leaving && !!document.querySelector('.sc-tile[data-id="1"]')`), { what: 'the page again' });
  await page.eval(`document.querySelector('.sc-tile[data-id="1"]').classList.contains('is-sel') || document.querySelector('.sc-tile[data-id="1"]').click()`);
  await until(() => page.eval(`document.querySelectorAll('.dmx-pg .sf-slider').length === 4`), { what: 'the bars again' });
  await reads(2, '0.50', 'after a reload');

  // A drag goes on from where the bar stands, and the end of it is what stays.
  await showAs('percent');
  await reads(3, '25%');
  const [px, py] = await middle(bar(3));
  const width = await page.eval(`${bar(3)}.clientWidth`);
  await page.mouse('mouseMoved', px, py, { buttons: 0 });
  await page.mouse('mousePressed', px, py);
  for (const part of [0.3, 0.6, 1]) await page.mouse('mouseMoved', Math.round(px + width * 0.25 * part), py), await wait(20);
  await page.mouse('mouseReleased', Math.round(px + width * 0.25), py, { buttons: 0 });
  await wait(500);
  const pan = await value('1/0/3');
  assert.ok(Math.abs(pan - 0.5) < 0.01, `${pan}`);
  assert.equal(await text(3), `${Number((pan * 100).toFixed(1))}%`);
  await page.shot('programmer-percent');

  // The name releases its row, which follows the cue again.
  await page.eval(`${row(3)}.querySelector('.sc-field-label').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await holds('1/0/3', null);
  await reads(3, '25%', 'released');
  assert.deepEqual(page.errors(), []);
});
