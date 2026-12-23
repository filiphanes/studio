/**
 * The pictures of show objects in headless Chromium against a real hub and dmx-host: a table cell shows the picture and
 * nothing else, the edit gesture opens the picker (search, sets, upload, no image), the Inspector opens the same one, a gobo
 * wheel takes gobos only, and every gobo lets light through on the Stage.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/pictures.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { SETS } from '../lib/icons.js';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture|group|preset|effect)\/\d+$/.test(k));
const pane = (id, panel, state) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const split = (id, direction, a, b) => ({ type: 'split', id, direction, ratio: 0.5, a, b });
const tree = split('s', 'horizontal', split('s1', 'vertical', pane('p1', 'dmx/types'), pane('p2', 'dmx/fixtures')), split('s2', 'horizontal', split('s3', 'vertical', pane('p3', 'dmx/groups'), pane('p4', 'dmx/presets')), pane('p5', 'shell/inspector')));

test('a picture is chosen in one picker: from a table cell, in the Inspector, for a gobo wheel', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-pictures-',
    layout: 'desk',
    width: 1500,
    height: 900,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(demo.map(([k, x]) => [`dmx/${k}`, k === 'fixture-type/1' ? { ...x, gobos: [{ name: 'Slot 1', image: '' }] } : x])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const at = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const click = async (js) => page.click(...(await at(js)));
  const edit = async (js) => {
    const [x, y] = await at(js);
    await page.click(x, y);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 2 });
  };
  const sees = (js, what) => until(() => page.eval(js), { timeout: 5000, interval: 30, what });
  const wrote = (key, test_, what) => until(async () => test_(await bus.kv.fetch(key)), { timeout: 5000, interval: 30, what });
  const paneOf = (n) => `[...document.querySelectorAll('.pane')][${n}]`;
  const cell = (row) => `${paneOf(0)}.querySelectorAll('.sc-tbl-body > .sc-tbl-row')[${row}].querySelector('.dmx-pic-cell')`;
  const picker = `document.querySelector('.dmx-pics:popover-open')`;
  const pic = (v) => `${picker}.querySelector('[data-value="${v}"]')`;
  const gone = () => sees(`!${picker}`, 'the picker closed');
  const type = (text) => page.eval(`(() => { const i = ${picker}.querySelector('.picker-search'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); return document.activeElement === i; })()`);
  const key = (k) => page.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true, cancelable: true }))`);
  const label = (n) => `${picker}.querySelectorAll('.picker-group')[${n}].textContent`;

  // ── A table cell: the picture alone; the edit gesture opens the picker ──
  await sees(`!!${cell(0)}?.querySelector('svg')`, 'a symbol for a type without a picture');
  assert.equal(await page.eval(`${paneOf(0)}.querySelectorAll('.sc-tbl-body button').length`), 0, 'no button in the rows');
  await sees(`${paneOf(1)}.querySelectorAll('.sc-tile > svg.sc-tile-thumb').length > 5`, 'the symbols on the fixture tiles');
  await page.shot('pictures-panels');
  await click(cell(0));
  assert.equal(await page.eval(`!!${picker}`), false, 'a click only selects the row');
  await edit(cell(0));
  await sees(`!!${picker}`, 'the picker');
  assert.equal(await page.eval(label(0)), 'Fixtures', 'its own set first');
  assert.equal(await page.eval(`${picker}.querySelectorAll('.dmx-pic').length`), new Set(Object.entries(SETS).flatMap(([s, ids]) => ids.map((id) => (s === 'gobo' ? 'gobo' : 'icon') + id))).size);
  await sees(`getComputedStyle(${picker}).opacity === '1'`, 'the picker shown');
  await page.shot('pictures-picker');
  assert.ok(await type('beam'), 'the search has the focus');
  await sees(`[...${picker}.querySelectorAll('.dmx-pic')].filter((b) => b.offsetWidth).map((b) => b.dataset.value).includes('icon:moving-beam')`, 'the matches');
  const before = await page.eval(`${cell(0)}.innerHTML`);
  await type('moving beam');
  await key('Enter');
  await wrote('dmx/fixture-type/1', (r) => r.image === 'icon:moving-beam', 'the chosen symbol in the record');
  await gone();
  await sees(`${cell(0)}.innerHTML !== ${JSON.stringify(before)}`, 'the symbol in the cell');
  await sees(`document.activeElement.closest?.('.sc-tbl-row') === ${cell(0)}.closest('.sc-tbl-row')`, 'the focus back on the cell');

  // ── The arrow keys walk the pictures, the row under is the next one; no image clears ──
  await key('F2');
  await sees(`!!${picker} && ${pic('icon:moving-beam')}.classList.contains('active')`, 'the current one marked');
  await key('ArrowDown');
  const [x0, y0] = await at('document.activeElement');
  await key('ArrowDown');
  const [x1, y1] = await at('document.activeElement');
  assert.ok(Math.abs(x1 - x0) < 2 && y1 > y0 + 20, `${[x0, y0]} → ${[x1, y1]}`);
  await click(`${picker}.querySelector('[title="Remove the image"]')`);
  await wrote('dmx/fixture-type/1', (r) => r.image === '', 'no image');
  await gone();

  // ── Upload: the file goes to files/dmx/media and its URL into the record ──
  await page.eval(`(() => { const real = HTMLInputElement.prototype.click; HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file') return real.call(this);
    HTMLInputElement.prototype.click = real;
    const dt = new DataTransfer(); dt.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" width="90" height="90"><circle cx="4" cy="4" r="4"/></svg>'], 'my lamp.svg', { type: 'image/svg+xml' }));
    Object.defineProperty(this, 'files', { value: dt.files }); this.dispatchEvent(new Event('change')); }; })()`);
  await edit(cell(0));
  await sees(`!!${picker}`, 'the picker again');
  await click(`${picker}.querySelector('[title="Upload an image"]')`);
  await wrote('dmx/fixture-type/1', (r) => /^\/files\/dmx\/media\/my/.test(r.image), 'the uploaded file');
  await sees(`${cell(0)}.querySelector('img')?.naturalWidth === 90`, 'the uploaded picture in the cell');

  // ── The Inspector: the same picker; a gobo wheel offers gobos alone ──
  const field = (n) => `[...document.querySelectorAll('.pane')][4].querySelectorAll('.dmx-img')[${n}]`;
  await sees(`${field(0)}?.textContent === 'my lamp.svg' && !!${field(1)}`, 'the image and the gobo of the type');
  await page.eval(`${field(1)}.scrollIntoView({ block: 'center' })`);
  await click(field(1));
  await sees(`!!${picker}`, 'the gobos');
  assert.equal(await page.eval(`${picker}.querySelectorAll('.picker-group').length === 1 && ${label(0)}`), 'Gobos');
  await sees(`[...${picker}.querySelectorAll('img')].slice(0, 20).every((i) => i.naturalWidth > 0)`, 'their pictures');
  await page.shot('pictures-gobos');
  await click(pic('gobo:star'));
  await wrote('dmx/fixture-type/1', (r) => r.gobos[0].image === 'gobo:star' && r.gobos[0].name === 'Slot 1', 'the gobo in its slot');
  await sees(`${field(1)}.textContent === 'Star' && ${field(1)}.querySelector('img').naturalWidth > 0`, 'the gobo in the form');

  // ── A preset: its picture replaces the thumbnail on the tile ──
  const preset = demo.find(([k]) => k.startsWith('preset/'))[0];
  const tile = `${paneOf(3)}.querySelector('.sc-tile')`;
  await sees(`!!${tile}.querySelector('canvas')`, 'the colours of the preset');
  await bus.kv.put(`dmx/${preset}`, { ...demo.find(([k]) => k === preset)[1], image: 'icon:sunset' });
  await sees(`!!${tile}.querySelector('svg.sc-tile-thumb') && !${tile}.querySelector('canvas')`, 'its picture');
  await page.shot('pictures-end');
  assert.deepEqual(page.errors(), []);

  // ── Every gobo on the Stage: light inside, none at the border (a bright border would turn it inside out) ──
  const light = await page.eval(`(async () => {
    const [{ default: Gobos }, { SETS, goboUrl }, { GOBO_LAYERS, GOBO_SIZE }] = await Promise.all(['viz/gobos.js', 'lib/icons.js', 'viz/gobo-patterns.js'].map((f) => import('/n/dmx/' + f)));
    const out = [];
    for (let i = 0; i < SETS.gobo.length; i += 16) {
      const ids = SETS.gobo.slice(i, i + 16);
      let left = ids.length;
      await new Promise((done) => { const g = new Gobos(() => --left || done(out.push(...ids.map((id) => { const d = g.data[g.layerOf(goboUrl('gobo:' + id), 0) - GOBO_LAYERS]; const n = GOBO_SIZE; return [id, d.reduce((a, b) => a + b, 0) / d.length / 255, Math.max(...d.subarray(0, n), ...d.subarray(-n))]; })))); ids.forEach((id) => g.layerOf(goboUrl('gobo:' + id), 0)); });
    }
    return out;
  })()`);
  assert.equal(light.length, SETS.gobo.length);
  for (const [id, mean, border] of light) assert.ok(mean > 0.01 && mean < 0.7 && border < 60, `${id}: ${mean.toFixed(3)} of the light, border ${border}`);
});
