/**
 * DMX Output in headless Chromium against a real hub and dmx-host: a header button per universe with patched
 * fixtures, one universe at a time without a title, the grid of values edge to edge.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/output-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { cellAt, gridCells, gridValues, watchGrid } from './grid.mjs';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.25, a: { type: 'split', id: 's1', direction: 'vertical', ratio: 0.5, a: pane('p1', 'dmx/fixtures'), b: pane('p3', 'dmx/groups') }, b: pane('p2', 'dmx/output') };

test('a button per patched universe, no titles, the grid edge to edge', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-output-',
    layout: 'desk',
    width: 1300,
    height: 560,
    // Universe 3 has an interface and no fixture: no button.
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(Object.entries(demo).map(([k, v]) => [`dmx/${k}`, v])), 'dmx/interface/3': { ...demo['interface/1'], name: 'Spare', enabled: false, universe: 3 } },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 5000, interval: 30, what });
  const middle = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const P = `[...document.querySelectorAll('.pane')].find((p) => p.querySelector('.dmx-out'))`;
  const universes = () => page.eval(`[...${P}.querySelectorAll('.sf-seg-btn')].map((b) => b.textContent + (b.getAttribute('aria-checked') === 'true' ? '*' : ''))`);
  const button = (u) => `[...${P}.querySelectorAll('.sf-seg-btn')].find((b) => b.textContent === '${u}')`;
  /** Wait for channels to show values ({ channel: value }; 0 is an empty cell). */
  const reads = (want, what) => until(async () => { const v = await gridValues(page); return Object.entries(want).every(([ch, x]) => v[ch - 1] === x); }, { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${await gridValues(page, 12)}`));
  await watchGrid(page);
  /** The gaps between the view and the scrolling area around it: left, top, right. */
  const gaps = (view) => page.eval(`(() => { const a = ${P}.querySelector('${view}').getBoundingClientRect(); const b = ${P}.querySelector('.sc-scroll').getBoundingClientRect(); return [a.left - b.left, a.top - b.top, b.left + ${P}.querySelector('.sc-scroll').clientWidth - a.right].map((x) => Math.abs(Math.round(x))); })()`);

  await sees(`!!${P}.querySelector('.dmx-out canvas')`, 'the bars');
  assert.deepEqual(await universes(), ['1*', '2']);
  assert.equal(await page.eval(`${P}.textContent.includes('DMX Output')`), true);
  assert.equal(await page.eval(`${P}.querySelector('.dmx-out').textContent`), '', 'no title over the bars');
  assert.deepEqual(await gaps('.dmx-out canvas'), [0, 0, 0]);
  assert.equal(await page.eval(`${P}.querySelector('.dmx-out canvas').clientHeight === ${P}.querySelector('.sc-scroll').clientHeight`), true, 'the bars fill the panel');

  // The grid of the other universe: its values, its fixture under the pointer.
  await page.click(...(await middle(`${P}.querySelector('.tb-btn[title="Grid of values"]')`)));
  await sees(`${P}.querySelectorAll('.dmx-out canvas').length === 1 && !!${P}.querySelector('.dmx-out-grid')`, 'one grid');
  assert.deepEqual(await gaps('.dmx-out-grid'), [0, 0, 0]);
  await bus.kv.put('dmx/programmer/1/0/1', 1);
  await reads({ 1: 255 }, 'the dimmer in universe 1');
  await page.shot('output-grid');
  await page.click(...(await middle(button(2))));
  await sees(`${button(2)}.getAttribute('aria-checked') === 'true'`, 'universe 2');
  await reads({ 1: 0 }, 'universe 2');
  await bus.kv.put('dmx/programmer/6/1/2', 0.5);
  await until(async () => (await gridValues(page)).filter((v) => v === 127 || v === 128).length === 1, { timeout: 5000, what: 'the bar in universe 2' });
  await page.click(...(await cellAt(page, 3)));
  await sees(`${P}.querySelector('.pane-toolbar').textContent.includes('U2.3')`, 'the channel under the pointer');
  await sees(`document.querySelector('.sc-tile[data-id="6"]').classList.contains('is-sel')`, 'its fixture selected');
  await until(async () => /"universe":2/.test(JSON.stringify(await bus.kv.fetch('layout/desk'))), { what: 'the saved choice' });

  // The selected fixtures are blocks of cells, and so are those of a selected group (its record, in the Inspector).
  const blocks = async () => {
    const out = [];
    (await gridCells(page)).forEach((c, i) => c.sel && (c.first ? out.push([i + 1, i + 1]) : (out.at(-1)[1] = i + 1)));
    return out.map((r) => r.join('–')).join();
  };
  const marks = (want, what) => until(async () => (await blocks()) === want, { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${await blocks()}`));
  const groupTile = `[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${demo['group/2'].name}'))`;
  await marks('1–108', 'the bar');
  await page.click(...(await middle(button(1))));
  await marks('', 'nothing of it in universe 1');
  await page.click(...(await middle(`document.querySelector('.sc-tile[data-id="4"]')`)));
  await marks('6–8', 'a spot');
  await page.click(...(await middle(groupTile)), 'right');
  const edit = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent.includes('Edit in'))`;
  await sees(`!!${edit}`, 'the menu of the group');
  await page.click(...(await middle(edit)));
  await marks('3–5,6–8,9–12', 'the fixtures 3 to 5 of the group');
  await bus.kv.put('dmx/group/2', { ...demo['group/2'], lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 2 }] });
  await marks('1–1,2–2', 'the group as it is now');
  await sees(`${groupTile}.querySelector('.sc-tile-sub').textContent === '2'`, 'its count on the tile');
  await bus.kv.put('dmx/group/2', demo['group/2']);
  await marks('3–5,6–8,9–12', 'the group again');
  await sees(`${groupTile}.querySelector('.sc-tile-sub').textContent === '4'`, 'and its count');
  for (const [key, value] of [['3/0/2', 1], ['4/0/3', 0.6], ['5/0/4', 0.4]]) await bus.kv.put(`dmx/programmer/${key}`, value);
  await reads({ 3: 255, 11: 102 }, 'values in marked cells');
  await page.shot('output-marked');

  // The window moves to a screen with twice the pixels: the panel's size is the same, its canvas is drawn finer.
  const pixels = () => page.eval(`(({ width, clientWidth }) => width / clientWidth)(document.querySelector('.dmx-out-grid'))`);
  assert.equal(await pixels(), 1);
  const screen = (deviceScaleFactor) => page.send('Emulation.setDeviceMetricsOverride', { width: 1300, height: 560, deviceScaleFactor, mobile: false });
  await screen(2);
  await until(async () => (await pixels()) === 2, { timeout: 5000, what: 'a finer canvas' });
  await reads({ 3: 255, 11: 102 }, 'the values, drawn again');
  await marks('3–5,6–8,9–12', 'the marks, drawn again');
  await screen(1);
  await until(async () => (await pixels()) === 1, { timeout: 5000, what: 'the first screen again' });
  await page.click(...(await middle(button(2))));

  // Without its last fixture a universe has no button, and the first one shows.
  await bus.kv.delete('dmx/fixture/6');
  await until(async () => (await universes()).join() === '1*', { timeout: 5000, what: 'universe 1 alone' });
  await reads({ 1: 255 }, 'its values');
  await bus.kv.put('dmx/fixture/6', demo['fixture/6']);
  await until(async () => (await universes()).join() === '1,2*', { timeout: 5000, what: 'the chosen universe again' });
  assert.deepEqual(page.errors(), []);
});
