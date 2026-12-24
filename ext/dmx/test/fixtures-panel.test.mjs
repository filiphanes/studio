/**
 * The table of the Fixtures panel in headless Chromium against a real hub and dmx-host: a column per field, the patch in one
 * (`universe.address`), edited in place; fixtures may share addresses, with a warning.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/fixtures-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture)\/\d+$/.test(k));
const tree = { type: 'pane', id: 'p1', tabs: [{ id: 'p1t', panel: 'dmx/fixtures', state: { view: 'table' } }], activePanel: 'p1t' };

test('the table of fixtures: the patch is one column, edited as universe.address', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-fixtures-',
    layout: 'desk',
    width: 900,
    height: 400,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(demo.map(([k, x]) => [`dmx/${k}`, x])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 5000, interval: 30, what });
  const cellOf = (id) => `[...document.querySelectorAll('.sc-tbl-body > .sc-tbl-row')].map((r) => [...r.children]).find((c) => c[0].textContent.trim() === '${id}')?.[3]`;
  const reads = (id, want) => sees(`${cellOf(id)}?.textContent.trim() === '${want}'`, `fixture ${id} at ${want}`);
  const type = async (id, text) => {
    const [x, y] = await page.eval(`(() => { const r = ${cellOf(id)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    await page.click(x, y);
    for (const kind of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type: kind, x, y, button: 'left', clickCount: 2 });
    await sees(`document.activeElement.classList.contains('inline-edit')`, 'the input');
    await page.eval(`(() => { const i = document.activeElement; i.value = '${text}'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); })()`);
  };
  const fixture = async (id) => (({ universe, address }) => [universe, address])(await bus.kv.fetch(`dmx/fixture/${id}`));

  await reads(6, '2.1');
  await page.shot('fixtures-table');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.sc-tbl-head > .sc-tbl-row > *')].map((x) => x.textContent.trim()).filter(Boolean)`), ['#', 'Name', 'Fixture type', 'Address']);
  await type(6, '3.20');
  await reads(6, '3.20');
  assert.deepEqual(await fixture(6), [3, 20], 'one write for both');
  await type(6, '40');
  await reads(6, '3.40');
  assert.deepEqual(await fixture(6), [3, 40], 'an address alone stays in its universe');
  for (const [text, says] of [['x', 'An address is universe.address'], ['3.600', '']]) {
    await type(6, text);
    await sees(`[...document.querySelectorAll('.toast, .sc-toast, [role="status"], [role="alert"]')].some((x) => x.offsetWidth && x.textContent.includes('${says}'))`, `a word about ${text}`);
    await reads(6, '3.40');
    assert.deepEqual(await fixture(6), [3, 40], `${text} is refused`);
  }

  // A type is called by its name alone, in its column and in the choice of another one.
  const typeCell = cellOf(6).replace('[3]', '[2]');
  assert.equal(await page.eval(`${typeCell}.textContent.trim()`), 'LED Bar 18xRGBWAUV');
  // Again until it opens: the cell of the refused address may still be closing.
  await sees(`document.activeElement.localName === 'select' || void ${typeCell}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`, 'the choice of a type');
  assert.deepEqual(await page.eval(`[...document.activeElement.options].map((o) => o.text)`), ['Dimmer', 'RGB Spot', 'RGBW Wash', 'LED Bar 18xRGBWAUV']);
  await page.key('Escape');

  // Onto the addresses of fixture 3: it is patched there, and both say so.
  const marked = `[...document.querySelectorAll('.sc-tbl-body > .is-warn')].map((r) => r.children[0].textContent.trim()).join()`;
  assert.equal(await page.eval(marked), '');
  await type(6, '1.5');
  await reads(6, '1.5');
  assert.deepEqual(await fixture(6), [1, 5]);
  await sees(`${marked} === '3,4,5,6'`, 'the fixtures that share addresses');
  await page.shot('fixtures-shared');
  await page.eval(`document.querySelector('.pane-toolbar [title="Table view"]').click()`);
  await sees(`document.querySelectorAll('.sc-tile.is-warn').length === 4 && document.querySelector('.sc-tile[data-id="3"]').title.includes('Overlaps fixtures 6')`, 'the same on the tiles');
  await page.shot('fixtures-shared-tiles');
});
