/**
 * The Cues panel in headless Chromium against a real hub and dmx-host: every cuelist with its own header, tiles in the
 * colors of their cues, a click takes the cue, an image of its own instead, pictures of the stage, the table; the choice
 * stays with the panel.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/cue-grid.test.mjs        SHOTS=<folder> writes screenshots
 * WebGL needs a GPU or SwiftShader: CHROME_ARGS replaces the graphics switches (default: SwiftShader on Linux).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const args = process.env.CHROME_ARGS?.split(' ') ?? (process.platform === 'linux' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : []);
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => !k.startsWith('cue/'));
const type = (name) => Number(demo.find(([k, v]) => k.startsWith('channel-type/') && v.name === name)[0].split('/')[1]);
const [INT, R, G, B] = ['Intensity', 'Red', 'Green', 'Blue'].map(type);
const color = (ids, r, g, b) => ids.flatMap((fixtureId) => [[R, r], [G, g], [B, b]].map(([channelType, value]) => ({ fixtureId, subId: 0, channelType, value })));
const cue = (name, values, more = {}) => ({ name, fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values, effects: [], ...more });
const cues = {
  1: cue('Welcome', [1, 2].map((fixtureId) => ({ fixtureId, subId: 0, channelType: INT, value: 1 }))),
  2: cue('Pink', color([3, 4], 1, 0.4, 0.7)),
  3: cue('Red and blue', [...color([3], 1, 0, 0), ...color([4], 0, 0, 1)]),
  4: cue('Dark', color([3, 4], 0, 0, 0)),
  5: cue('Only an effect', [], { effects: [{ effect: 1, level: 1 }] }),
  6: cue('A cue with a long name', color([4], 0, 1, 1)),
};
const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.6, a: pane('p1', 'dmx/cues', { tables: [1] }), b: pane('p2', 'shell/inspector') };

test('a grid of cues: their colors, a click takes one, images and pictures of the stage', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-cuegrid-',
    args,
    layout: 'desk',
    width: 1300,
    height: 700,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(demo.map(([k, v]) => [`dmx/${k}`, v])), ...Object.fromEntries(Object.entries(cues).map(([id, v]) => [`dmx/cue/1/${id}`, v])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what, timeout = 6000) => until(() => page.eval(js), { timeout, interval: 30, what });
  const at = async (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const click = async (js, button) => page.click(...(await at(js)), button);
  const tool = (title, cl = 1) => `[...document.querySelectorAll('[data-cuelist="${cl}"] .dmx-cl-h .sc-btn')].find((b) => b.title.startsWith('${title}'))`;
  const head = (cl) => `document.querySelector('[data-cuelist="${cl}"] .dmx-cl-h')`;
  const list2 = (js = '') => `document.querySelectorAll('[data-cuelist="2"] .dmx-cue-grid .sc-tile${js}')`;
  const visible = (title) => page.eval(`!!${tool(title)}?.offsetWidth`);
  const tile = (id) => `document.querySelector('.dmx-cue-grid .sc-tile[data-id="${id}"]')`;
  /** The color of a tile's picture at `x` (0..1). */
  const pixel = (id, x) => page.eval(`(() => { const c = ${tile(id)}.querySelector('canvas'); return [...c.getContext('2d').getImageData(Math.floor(c.width * ${x}), 100, 1, 1).data].slice(0, 3); })()`);
  const looks = async (id, x, want) => { const got = await pixel(id, x); assert.ok(got.every((v, i) => Math.abs(v - want[i]) <= 3), `tile ${id} at ${x}: ${got}, not ${want}`); };
  const live = () => page.eval(`[...document.querySelectorAll('.dmx-cue-grid .is-live')].map((e) => e.dataset.id).join()`);
  const current = () => bus.kv.fetch('dmx/cuelist/1/current').catch(() => 0);

  // The table is what this layout has, with the same pictures and buttons as the grid.
  await sees(`document.querySelectorAll('.sc-tbl-body > .sc-tbl-row').length === 6`, 'the cue sheet');
  const row = (n) => `document.querySelectorAll('[data-cuelist="1"] .sc-tbl-body > .sc-tbl-row')[${n - 1}].querySelector('.dmx-look')`;
  await sees(`[1, 2, 3, 4, 5].every((n) => document.querySelectorAll('.dmx-look canvas')[n])`, 'a picture in every row');
  assert.deepEqual(await page.eval(`(() => { const c = ${row(1)}.getBoundingClientRect(); const p = ${row(1)}.querySelector('canvas').getBoundingClientRect(); return [p.width, p.height, p.left - c.left, p.top - c.top, c.height - p.height]; })()`), [48, 30, 0, 0, 0], 'the picture fills its cell');
  await click(tool('Pictures of the stage'));
  await sees(`[2, 3, 4].every((n) => { const i = document.querySelectorAll('.dmx-look')[n - 1].querySelector('img'); return i?.complete && i.naturalWidth === 480; })`, 'the stage in the rows', 20_000);
  await page.shot('cue-table-stage');
  await click(tool('Pictures of the stage'));
  await sees(`document.querySelectorAll('.dmx-look canvas').length === 6`, 'the colors in the rows');
  await page.shot('cue-table');
  // The column of the row's buttons is as wide as they are, with a mouse and with a finger.
  const spare = () => page.eval(`(() => { const c = document.querySelector('.sc-tbl-body .sc-cell.sc-actions'); const b = [...c.querySelectorAll('.sc-act')].map((x) => x.getBoundingClientRect()); const r = c.getBoundingClientRect(); return [b.length, Math.round(b[0].width), b[0].left - r.left, r.right - b.at(-1).right]; })()`);
  assert.deepEqual(await spare(), [3, 22, 4, 4]);
  await page.eval(`document.documentElement.style.setProperty('--target', '44px')`);
  assert.deepEqual(await spare(), [3, 44, 4, 4]);
  await page.eval(`document.documentElement.style.removeProperty('--target')`);
  await click(tool('Table view'));
  await sees(`document.querySelectorAll('.dmx-cue-grid .sc-tile').length === 6`, 'the grid');
  assert.deepEqual([await visible('Store the programmer'), await visible('Pictures of the stage'), await visible('Table view')], [true, true, true]);
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.dmx-cue-grid .sc-tile')].map((e) => [e.querySelector('.sc-tile-num').textContent, e.querySelector('.sc-tile-label').textContent])`), Object.entries(cues).map(([id, c]) => [id, c.name]));
  await looks(1, 0.5, [255, 255, 255]);
  await looks(2, 0.5, [255, 102, 179]);
  await looks(3, 0.25, [255, 0, 0]);
  await looks(3, 0.75, [0, 0, 255]);
  assert.ok((await pixel(4, 0.5)).every((v) => v < 32), 'a dark cue is dark');
  await sees(`(() => { const c = ${tile(5)}.querySelector('canvas'); return !!c && c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 < 3 && v > 60); })()`, 'the curve of the effect');

  const box = (id) => page.eval(`(() => { const r = ${tile(id)}.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })()`);
  const [first, second, sixth] = await Promise.all([1, 2, 6].map(box));
  const wide8 = await page.eval(`document.querySelector('.dmx-cue-grid').clientWidth`);
  assert.ok(sixth[1] === first[1] && Math.abs(8 * (first[2] - first[0]) + 7 - wide8) < 1, `eight in a row: ${first} in ${wide8}`);
  assert.ok(Math.abs(second[0] - first[2] - 1) < 0.1, 'a thin gap');
  assert.ok(Math.abs(first[2] - first[0] - (first[3] - first[1])) < 0.1, 'square');

  // The name and the number stand on the picture, white with a black shadow: the number at the top right.
  const on = await page.eval(`(() => { const box = (e) => e.getBoundingClientRect(); const [b, p, n, l] = ['', 'canvas', '.sc-tile-num', '.sc-tile-label'].map((s) => (s ? ${tile(2)}.querySelector(s) : ${tile(2)})); const look = [n, l].flatMap((e) => { const c = getComputedStyle(e); return [c.color, c.backgroundColor, c.textShadow.includes('rgb(0, 0, 0)')]; }); return { fills: box(p).height === box(b).height && box(p).width === box(b).width, corner: [box(b).right - box(n).right, box(n).top - box(b).top], under: box(l).top > box(n).bottom && box(l).bottom < box(b).bottom, look }; })()`);
  assert.deepEqual(on, { fills: true, corner: [5, 4], under: true, look: ['rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)', true, 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)', true] });

  // A click takes the cue; Space goes on to the next one, though the tile has the focus.
  await click(tile(2));
  await until(async () => (await current()) === 2, { timeout: 5000, what: 'cue 2 taken' });
  await sees(`${tile(2)}.classList.contains('is-live') && ${tile(2)}.getAttribute('aria-current') === 'true' && ${tile(3)}.classList.contains('is-next')`, 'the live and the next tile');
  await page.shot('cue-grid');
  for (const kind of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type: kind, key: ' ', code: 'Space', windowsVirtualKeyCode: 32, ...(kind === 'keyDown' ? { text: ' ' } : {}) });
  await until(async () => (await current()) === 3, { timeout: 5000, what: 'GO to cue 3' });
  await sees(`${tile(3)}.classList.contains('is-live') && !${tile(2)}.classList.contains('is-live')`, 'cue 3 live');
  assert.equal(await live(), '3');

  // Editing is one right click away: the Inspector, and an image of the cue's own.
  await click(tile(1), 'right');
  await sees(`document.querySelectorAll('.picker-item').length > 0`, 'the menu');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.picker-item')].map((b) => b.textContent.trim())`), ['Add to the Rundown', 'Edit in the Inspector', 'Choose an image']);
  assert.equal(await current(), 3, 'a right click takes nothing');
  // Dragged, a tile is a cue of the Rundown that takes it.
  const dragged = await page.eval(`(() => { const data = new DataTransfer(); ${tile(2)}.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data })); return [${tile(2)}.draggable, data.getData('application/x-studio-cue')]; })()`);
  assert.deepEqual([dragged[0], JSON.parse(dragged[1])], [true, { item: 'dmx.cue', title: 'Pink', actions: [{ address: 'dmx/cuelist/1/current', value: 2 }] }]);
  await click(`[...document.querySelectorAll('.picker-item')].at(-1)`);
  await sees(`!!document.querySelector('.dmx-pic[data-value="icon:sunrise"]')`, 'the images');
  await click(`document.querySelector('.dmx-pic[data-value="icon:sunrise"]')`);
  await until(async () => (await bus.kv.fetch('dmx/cue/1/1')).image === 'icon:sunrise', { timeout: 5000, what: 'the image in the cue' });
  await sees(`!!${tile(1)}.querySelector('svg.sc-tile-thumb') && !${tile(1)}.querySelector('canvas')`, 'the image on the tile');
  assert.deepEqual((await bus.kv.fetch('dmx/cue/1/1')).values, cues[1].values);

  // Pictures of the stage, for the cues without an image; an edited cue gets a new one.
  const photo = (id) => page.eval(`${tile(id)}.querySelector('img')?.src ?? ''`);
  const started = Date.now();
  await click(tool('Pictures of the stage'));
  await sees(`[2, 3, 4].every((id) => { const i = document.querySelector('.dmx-cue-grid .sc-tile[data-id="' + id + '"] img'); return i?.complete && i.naturalWidth === 480; })`, 'the pictures of the stage', 20_000);
  t.diagnostic(`3 pictures after ${Date.now() - started} ms`);
  assert.ok(await page.eval(`!!${tile(1)}.querySelector('svg.sc-tile-thumb')`), 'its own image stays');
  await wait(200);
  await page.shot('cue-grid-stage');
  const [two, three] = [await photo(2), await photo(3)];
  assert.ok(two.startsWith('blob:') && two !== three);
  await bus.kv.put('dmx/cue/1/2', { ...cues[2], values: color([3, 4], 0, 1, 0) });
  await until(async () => { const now = await photo(2); return now.startsWith('blob:') && now !== two; }, { timeout: 10_000, what: 'a new picture of the edited cue' });
  assert.equal(await photo(3), three, 'the others stay');

  // The camera is the Home saved in a Stage panel: of any layout, one in this layout first; without one, the whole rig.
  const blue = (id) => page.eval(`(async () => { const i = ${tile(id)}.querySelector('img'); await i.decode(); const c = document.createElement('canvas'); [c.width, c.height] = [48, 30]; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(i, 0, 0, 48, 30); const d = g.getImageData(0, 0, 48, 30).data; let n = 0; for (let k = 0; k < d.length; k += 4) if (d[k + 2] > 90 && d[k + 2] > d[k] + 40) n++; return n; })()`);
  const isNew = (old, what) => until(async () => { const now = await photo(3); return now.startsWith('blob:') && now !== old && now; }, { timeout: 10_000, what });
  const stageWith = (home) => ({ type: 'pane', id: 'p9', tabs: [{ id: 'p9t', panel: 'dmx/stage', state: { home } }], activePanel: 'p9t' });
  const wide = await blue(3);
  assert.ok(wide > 0, 'the blue beam is in the picture');
  const away = { position: [0, -10, 2], target: [0, -20, 2] }; // its back to the rig
  await bus.kv.put('layout/other', { id: 'other', name: 'Other', order: 9, tree: stageWith(away) });
  const four = await isNew(three, 'pictures from the Home of the other layout');
  assert.equal(await blue(3), 0, 'the camera looks away from the rig');
  const desk = await bus.kv.fetch('layout/desk');
  const near = { position: [0, -8, 3], target: [0, 0, 2] };
  await bus.kv.put('layout/desk', { ...desk, tree: { ...desk.tree, b: stageWith(near) } });
  const five = await isNew(four, 'pictures from the Home of this layout');
  assert.ok((await blue(3)) > 0, 'this layout comes first');
  await page.shot('cue-grid-home');
  await bus.kv.put('layout/desk', desk);
  await bus.kv.delete('layout/other');
  await until(async () => (await photo(3)) !== five && (await blue(3)) === wide, { timeout: 10_000, what: 'the whole rig again' });

  // The choices are the panel's; off again, the colors are back.
  await until(async () => { const s = JSON.stringify(await bus.kv.fetch('layout/desk')); return s.includes('"tables":[]') && s.includes('"stage":[1]'); }, { timeout: 5000, what: 'the saved choices' });
  await page.eval('window.leaving = true');
  await page.reload();
  await sees(`!window.leaving && !!document.querySelector('.dmx-cue-grid img')`, 'the grid after a reload', 20_000);
  await click(tool('Pictures of the stage'));
  await sees(`!document.querySelector('.dmx-cue-grid img') && document.querySelectorAll('.dmx-cue-grid canvas').length === 5`, 'the colors again');
  await looks(2, 0.5, [0, 255, 0]);
  await click(tool('Table view'));
  await sees(`document.querySelectorAll('.sc-tbl-body > .sc-tbl-row').length === 6 && !document.querySelector('.dmx-cue-grid')`, 'the cue sheet again');
  assert.equal(await visible('Store the programmer'), true);

  // A second cuelist stands under the first with a header of its own. Its buttons are for it, and so is Space from then on.
  const key = async (k, code, vk) => { for (const kind of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type: kind, key: k, code, windowsVirtualKeyCode: vk, ...(kind === 'keyDown' && k === ' ' ? { text: ' ' } : {}) }); };
  const at2 = async (want, what) => until(async () => (await bus.kv.fetch('dmx/cuelist/2/current').catch(() => 0)) === want, { timeout: 5000, what });
  await click(tool('Table view'));
  await bus.kv.put('dmx/cuelist/2', { ...(await bus.kv.fetch('dmx/cuelist/1')), name: 'Walk-in' });
  for (const id of [1, 2, 3]) await bus.kv.put(`dmx/cue/2/${id}`, { ...cues[id], name: `Two ${id}` });
  await sees(`${list2()}.length === 3 && document.querySelectorAll('[data-cuelist="1"] .dmx-cue-grid .sc-tile').length === 6`, 'the cues of both');
  assert.equal(await page.eval(`document.querySelector('.pane-toolbar').children.length`), 0, 'nothing in the pane header');
  const kept = await current();
  await click(tool('GO', 2));
  await at2(1, 'GO of the second');
  await sees(`${head(2)}.classList.contains('is-sel') && !${head(1)}.classList.contains('is-sel') && ${head(2)}.classList.contains('is-live')`, 'the second is the selected one');
  await key(' ', 'Space', 32);
  await at2(2, 'Space is for the second');
  await key('ArrowLeft', 'ArrowLeft', 37);
  await at2(1, 'and so is ←');
  await key(' ', 'Space', 32);
  await at2(2, 'Space again');
  await click(tool('Back', 2));
  await at2(1, 'BACK of the second');
  await click(tool('Off', 2));
  await at2(0, 'OFF of the second');
  assert.equal(await current(), kept, 'the first one stays where it is');
  await sees(`!${head(2)}.classList.contains('is-live')`, 'nothing on air');

  // A click on the name selects the cuelist, for the Inspector too, and takes nothing.
  await click(`${head(1)}.querySelector('.dmx-cl-name')`);
  await sees(`${head(1)}.classList.contains('is-sel') && !${head(2)}.classList.contains('is-sel')`, 'the first selected');
  await click(`${head(2)}.querySelector('.dmx-cl-name')`);
  await sees(`${head(2)}.classList.contains('is-sel') && [...document.querySelectorAll('.dmx-insp input')].some((i) => i.value === 'Walk-in')`, 'the second in the Inspector');
  await at2(0, 'nothing taken');
  assert.equal(await page.eval(`getComputedStyle(${list2(' .sc-tile-label')}[0]).fontSize`), '12px', 'titles in the size of everything else');
  await page.shot('cue-lists');

  // Docked tabs name the panel, so its pane has no bar of its own. The layout keeps the selected cuelist, a moment later.
  await until(async () => JSON.stringify((await bus.kv.fetch('layout/desk')).tree).includes('"cuelist":2'), { what: 'the selected cuelist in the layout' });
  await page.eval(`localStorage.setItem('studio.mode', 'tabs'); window.leaving = true`);
  await page.reload();
  await sees(`!window.leaving && ${list2()}.length === 3 && !!document.querySelector('.pane-tabs')`, 'the panel in a tab', 20_000);
  assert.equal(await page.eval(`document.querySelector('.dmx-cues').closest('.pane').querySelector('.pane-header').offsetHeight`), 0);
  await sees(`${head(2)}.classList.contains('is-sel')`, 'the selected cuelist after a reload');
  await page.shot('cue-lists-tabs');

  // The arrow folds the cues away; the header goes on working, and the layout keeps it.
  await click(tool('Fold the cues away', 2));
  await sees(`document.querySelector('[data-cuelist="2"] .dmx-cl-body').offsetHeight === 0 && ${tool('Show the cues', 2)}?.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('[data-cuelist="1"] .sc-tile').length === 6`, 'the second folded, the first as it was');
  assert.deepEqual([await page.eval(`!!${tool('Table view', 2)}.offsetWidth`), await page.eval(`!!${tool('Pictures of the stage', 2)}.offsetWidth`)], [false, false], 'nothing to choose a look for');
  await click(tool('GO', 2));
  await at2(1, 'GO of a folded cuelist');
  await page.shot('cue-lists-folded');
  await click(tool('Off', 2));
  await at2(0, 'OFF of a folded cuelist');
  await until(async () => JSON.stringify(await bus.kv.fetch('layout/desk')).includes('"folded":[2]'), { timeout: 5000, what: 'the fold in the layout' });
  await page.eval('window.leaving = true');
  await page.reload();
  await sees(`!window.leaving && !!${head(2)} && document.querySelectorAll('[data-cuelist="1"] .sc-tile').length === 6 && !${list2()}.length`, 'still folded after a reload', 20_000);
  await click(tool('Show the cues', 2));
  await sees(`${list2()}.length === 3`, 'the cues again');

  // Each has its own look; the columns of the tables are common.
  await click(tool('Table view', 2));
  await sees(`document.querySelectorAll('[data-cuelist="2"] .sc-tbl-body > .sc-tbl-row').length === 3 && document.querySelectorAll('[data-cuelist="1"] .dmx-cue-grid .sc-tile').length === 6`, 'a table under a grid');
  await click(tool('Table view'));
  await sees(`document.querySelectorAll('.sc-tbl').length === 2`, 'two tables');
  // A table has its height at once, before its rows are drawn: the header under it stays where it is.
  assert.deepEqual(await page.eval(`(() => { const r = document.querySelector('[data-cuelist="1"] .sc-tbl-body > .sc-tbl-row'); return [getComputedStyle(r).containIntrinsicHeight, r.clientHeight]; })()`), ['auto 30px', 30]);
  const columns = (cl) => page.eval(`[...document.querySelectorAll('[data-cuelist="${cl}"] .sc-tbl-th')].map((e) => e.textContent.trim()).join()`);
  const all = await columns(1);
  await page.eval(`document.querySelector('[data-cuelist="1"] .sc-tbl-cols').click()`);
  await sees(`[...document.querySelectorAll('.sc-cols-menu input[type="checkbox"]')].some((i) => i.checked && !i.disabled)`, 'the columns');
  await page.eval(`[...document.querySelectorAll('.sc-cols-menu input[type="checkbox"]')].filter((i) => i.checked && !i.disabled).at(-1).click()`);
  await until(async () => (await columns(1)) !== all && (await columns(1)) === (await columns(2)), { timeout: 5000, what: 'a column less in both' });
  await page.shot('cue-tables');
  await page.key('Escape');

  // The menu of a header deletes its cuelist; one without cues keeps ＋.
  await click(`${head(2)}.querySelector('.dmx-cl-name')`, 'right');
  await sees(`document.querySelectorAll('.picker-item').length === 1`, 'the menu');
  await page.confirm(`document.querySelector('.picker-item')`);
  await sees(`!${head(2)} && !!${head(1)}`, 'the second gone');
  await until(async () => (await bus.kv.fetch('dmx/cue/2/1').catch(() => undefined)) === undefined, { timeout: 5000, what: 'its cues gone' });
  await click(tool('Table view'));
  await sees(`!!document.querySelector('.dmx-cue-grid')`, 'the grid again');
  for (const id of Object.keys(cues)) await bus.kv.delete(`dmx/cue/1/${id}`);
  await sees(`document.querySelector('[data-cuelist="1"] .sc-empty')?.offsetHeight > 0 && !document.querySelector('.dmx-cue-grid .sc-tile')`, 'no cues');
  assert.equal(await visible('Store the programmer'), true);
  assert.deepEqual(page.errors(), []);
});
