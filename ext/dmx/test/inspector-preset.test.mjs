/**
 * Presets in headless Chromium against a real hub and dmx-host: the Inspector's bars (`dmxPreset`, inspect/preset.js),
 * storing what the Programmer shows and recalling it on other fixtures.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/inspector-preset.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state: {} }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.6, split('s1', 'horizontal', 0.5, pane('p1', 'dmx/fixtures'), split('s2', 'vertical', 0.5, pane('p2', 'dmx/presets'), pane('p3', 'dmx/programmer'))), pane('p4', 'shell/inspector'));
const at = (...pairs) => pairs.map(([channelType, value]) => ({ channelType, value }));

test('a preset: a bar per channel, stored from the programmer, recalled on any fixture', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-preset-',
    layout: 'desk',
    width: 1300,
    height: 760,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(Object.entries(demo).map(([k, x]) => [`dmx/${k}`, x])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const click = async (js, button) => page.click(...(await page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)), button);
  const tile = (label) => `[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${label}'))`;
  const choose = async (label) => {
    const item = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent.trim() === '${label}')`;
    await until(() => page.eval(`!!${item}`), { what: `the menu item ${label}` });
    await click(item);
  };
  const press = async (key) => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...(key.length === 1 ? { text: key } : { windowsVirtualKeyCode: 13 }) });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
  };
  const rows = () => page.eval(`[...document.querySelectorAll('.dmx-insp .sc-field:has(.sf-del)')].map((r) => r.querySelector('.sc-field-label').textContent + ' ' + r.querySelector('.sf-slider-val').textContent)`);
  const reads = (want) => until(async () => JSON.stringify(await rows()) === JSON.stringify(want), { timeout: 5000, interval: 30, what: want.join() }).catch(async (err) => assert.fail(`${err.message}, shows ${await rows()}`));
  const holds = (key, want) => until(async () => JSON.stringify(await bus.kv.fetch(key)) === JSON.stringify(want), { timeout: 5000, interval: 30, what: `${key} at ${JSON.stringify(want)}` }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await bus.kv.fetch(key))}`));
  const field = (name) => `[...document.querySelectorAll('.dmx-insp .sc-field')].find((r) => r.querySelector('.sc-field-label').textContent === '${name}')`;
  const programmer = async () => [...(await bus.kv.fetchAll('dmx/programmer/**'))].map(([key, value]) => [key.slice('dmx/programmer/'.length), value]).sort();

  // The preset in the Inspector: no fixture, no scope; a bar per channel.
  await until(() => page.eval(`!!${tile('Red')}`), { what: 'the presets' });
  await click(tile('Red'), 'right');
  await choose('Edit in the Inspector');
  await reads(['Red 100%', 'Green 0%', 'Blue 0%']);
  assert.equal(await page.eval(`document.querySelectorAll('.dmx-insp .dmx-vals, .dmx-insp select:not([hidden])').length`), 0);

  // Typed, added, removed.
  await page.eval(`${field('Green')}.querySelector('.sf-slider').focus()`);
  for (const key of ['2', '5', 'Enter']) await press(key);
  await holds('dmx/preset/2', { name: 'Red', values: at([2, 1], [3, 0.25], [4, 0]) });
  await click(`document.querySelector('.dmx-insp .sf-add')`);
  await page.shot('preset-add');
  assert.equal(await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].some((e) => e.textContent.trim() === 'Red')`), false);
  await choose('Amber');
  await holds('dmx/preset/2', { name: 'Red', values: at([2, 1], [3, 0.25], [4, 0], [6, 0]) });
  await until(() => page.eval(`document.activeElement === ${field('Amber')}.querySelector('.sf-slider')`), { what: 'the focus on the new bar' });
  await click(`${field('Blue')}.querySelector('.sf-del')`);
  await holds('dmx/preset/2', { name: 'Red', values: at([2, 1], [3, 0.25], [6, 0]) });
  await bus.kv.put('dmx/preset/2', { name: 'Red', values: at([2, 1], [3, 0.5]) });
  await reads(['Red 100%', 'Green 50%']);
  await page.shot('preset-inspector');

  // Recalled with nothing selected it says so; then on an RGB spot and on every cell of the bar.
  await click(tile('Red'));
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((e) => e.textContent.includes('No fixtures selected'))`), { what: 'the hint to select' });
  assert.deepEqual(await programmer(), []);
  await click(tile(demo['fixture/3'].name));
  await click(tile('Red'));
  await until(async () => JSON.stringify(await programmer()) === JSON.stringify([['3/0/2', 1], ['3/0/3', 0.5]]), { what: 'the spot’s values' });
  await click(tile(demo['fixture/6'].name));
  await click(tile('Red'));
  await until(async () => (await programmer()).length === 2 + 36, { what: 'the values of 18 cells' });

  // Stored: what the bars of the selected fixture show, without the fixture.
  await bus.kv.put('dmx/programmer/3/0/4', 0.75);
  await click(tile(demo['fixture/3'].name));
  await until(() => page.eval(`[...document.querySelectorAll('.dmx-pg .sc-field.on')].length === 3`), { what: 'the programmed bars' });
  await click(`[...document.querySelectorAll('.pane')].find((p) => p.querySelector('.sc-tile')?.textContent.includes('Full')).querySelector('.pane-toolbar .tb-btn:last-child')`);
  await holds('dmx/preset/3', { name: 'Preset 3', values: at([2, 1], [3, 0.5], [4, 0.75]) });
  assert.deepEqual(page.errors(), []);
});
