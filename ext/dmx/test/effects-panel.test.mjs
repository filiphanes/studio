/**
 * Effects in headless Chromium against a real hub and dmx-host, on a small rig (a dimmer, an RGB spot and an RGBWA+UV
 * one): ＋ makes a ready-made effect that moves the output, stopping leaves it untouched, the Inspector edits all
 * channels or one, a cue starts and stops the effects it names.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/effects-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { gridValues, watchGrid } from './grid.mjs';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.66, split('s1', 'vertical', 0.5, split('s2', 'horizontal', 0.4, pane('p1', 'dmx/fixtures'), pane('p2', 'dmx/effects', { 'cols.effect': { hidden: [], order: ['id', 'name', 'group', 'tempo', 'speedHz'], widths: {}, sort: null } })), split('s3', 'horizontal', 0.5, pane('p3', 'dmx/output'), pane('p5', 'dmx/cues'))), pane('p4', 'shell/inspector'));

const [INTENSITY, RED, GREEN, BLUE] = [1, 2, 3, 4];
const channels = (...cts) => cts.map((channelType, i) => ({ channelType, subId: 0, dmxChannel: i + 1, res: '8bit', invert: false, snap: false, defaultValue: 0 }));
const rig = {
  ...Object.fromEntries(Object.entries(demo).filter(([k]) => /^(family|channel-type)\//.test(k)).map(([k, v]) => [`dmx/${k}`, v])),
  'dmx/fixture-type/1': { name: 'Dimmer', image: '', gobos: [], channels: channels(INTENSITY) },
  'dmx/fixture-type/2': { name: 'RGB', image: '', gobos: [], channels: channels(RED, GREEN, BLUE) },
  'dmx/fixture-type/3': { name: 'RGBWA+UV', image: '', gobos: [], channels: channels(RED, GREEN, BLUE, 5, 6, 7) },
  'dmx/fixture/1': { name: 'Front', fixtureType: 1, universe: 1, address: 1 },
  'dmx/fixture/2': { name: 'Left', fixtureType: 2, universe: 1, address: 2 },
  'dmx/fixture/3': { name: 'Right', fixtureType: 3, universe: 1, address: 5 },
};

test('＋ makes an effect that moves the lights; the Inspector edits its channels', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-effects-',
    layout: 'desk',
    width: 1500,
    height: 900,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...rig },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 6000, interval: 30, what });
  const click = async (js, button) => {
    await sees(`!!${js}`, js);
    await page.click(...(await page.eval(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)), button);
  };
  const tile = (name) => `[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${name}'))`;
  const tool = (title) => `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === '${title}' && b.offsetWidth)`;
  const item = (name) => `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent.includes('${name}'))`;
  const holds = (key, ok, what) => until(async () => ok(await bus.kv.fetch(key)), { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await bus.kv.fetch(key))}`));
  await watchGrid(page);
  const shown = () => gridValues(page, 10);
  /** The first 10 channels over a time: which of them moved. */
  const moving = async (ms) => {
    const seen = Array.from({ length: 10 }, () => new Set());
    for (const end = Date.now() + ms; Date.now() < end; await wait(30)) (await shown()).forEach((v, i) => seen[i].add(v));
    return seen.flatMap((s, i) => (s.size > 1 ? [i + 1] : []));
  };

  await bus.kv.put('dmx/programmer/2/0/2', 1); // the left one red, the right one blue
  await bus.kv.put('dmx/programmer/3/0/4', 1);
  await click(tool('Grid of values'));
  await until(async () => String(await shown()) === '0,255,0,0,0,0,255,0,0,0', { what: 'the two colors' });

  // ── ＋: ready-made effects for all fixtures, since none is selected ──
  await click(tool('Add Effect'));
  await sees(`!!${item('Rainbow')}`, 'the menu');
  assert.equal(await page.eval(`${item('Circle')}.matches('[aria-disabled="true"], :disabled')`), true, 'no pan and tilt in this rig');
  await page.shot('effects-add');
  await click(item('Chase'));
  await holds('dmx/group/1', (g) => g?.name === 'Fixtures 1–3' && g.lines.length === 1, 'the group of the fixtures');
  await holds('dmx/effect/1', (e) => e?.rows.length === 7, 'a row per channel type');
  await wait(300);
  assert.deepEqual(await moving(400), [], 'a new effect waits for its start');

  await click(tile('Chase'));
  await holds('dmx/effect/1/level', (v) => v === 1, 'the start');
  await until(async () => String(await moving(1500)) === '1,2,7', { timeout: 9000, what: 'the dimmer and the two colors that are on' });
  await page.shot('effects-chase');
  await click(tile('Chase'));
  await until(async () => String(await shown()) === '0,255,0,0,0,0,255,0,0,0', { what: 'the look from before' });

  // ── For the selected fixtures: both have red, green and blue ──
  await click(tile('Left'));
  await page.eval(`${tile('Right')}.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true, ctrlKey: true }))`);
  await click(tool('Add Effect'));
  await sees(`[...document.querySelectorAll('.picker:popover-open')].some((e) => e.textContent.includes('Fixtures 2–3'))`, 'the fixtures in the menu');
  await click(item('Rainbow'));
  await holds('dmx/effect/2', (e) => e?.rows.length === 3 && e.rows.every((r) => r.group === 2), 'the rainbow on a group of its own');
  for (const key of ['2/0/2', '3/0/4']) await bus.kv.delete(`dmx/programmer/${key}`);

  // ── The Inspector: the new effect is open there; Start, then all channels or one ──
  const insp = (js) => `document.querySelector('.dmx-insp')${js}`;
  const seg = (name) => `[...document.querySelectorAll('.dmx-fx .sf-seg-btn')].find((b) => b.textContent.trim() === '${name}')`;
  const field = (name) => `[...document.querySelectorAll('.dmx-fx .sc-field')].find((r) => r.querySelector('.sc-field-label')?.textContent === '${name}')`;
  await sees(`!!${seg('Green')} && !!${insp(`.querySelector('.dmx-fx canvas')`)}`, 'the channels of the effect');
  await click(`[...document.querySelectorAll('.dmx-insp-btns .sc-btn')].find((b) => b.textContent.trim() === 'Start')`);
  await bus.kv.put('dmx/effect/2', { speedHz: 1 }, { merge: true }); // all colors in a second: one channel moves at a time
  await until(async () => String(await moving(1100)) === '2,3,4,5,6,7', { timeout: 6000, what: 'both fixtures through the colors' });
  await page.shot('effects-inspector-all');
  assert.equal(await page.eval(`!!${field('Phase')}`), false, 'the phase belongs to one channel');
  const typed = async (name, text) => {
    await page.eval(`${field(name)}.querySelector('.sf-slider').focus()`);
    for (const key of [...text, 'Enter']) {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...(key.length === 1 ? { text: key } : { windowsVirtualKeyCode: 13 }) });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
    }
  };
  await page.eval('window.gridDark = 0');
  await typed('Size', '50');
  await holds('dmx/effect/2', (e) => e.rows.every((r) => r.size === 0.5), 'the size of all');
  await click(seg('Green'));
  await sees(`!!${field('Phase')}`, 'the phase of green');
  await typed('Size', '80');
  await holds('dmx/effect/2', (e) => String(e.rows.map((r) => r.size)) === '0.5,0.8,0.5', 'the size of green alone');
  await page.shot('effects-inspector-one');
  await click(seg('All'));
  await sees(`${field('Size')}.querySelector('.sf-slider-val').textContent === '50–80'`, 'the range where they differ');
  await page.shot('effects-inspector-differ');
  await bus.kv.put('dmx/effect/2', { rows: (await bus.kv.fetch('dmx/effect/2')).rows.map((r, i) => ({ ...r, curve: i ? 'sine' : 'square' })) }, { merge: true });
  await sees(`${field('Shape')}.querySelector('select').value === '≠'`, 'curves that differ');
  await page.eval(`(() => { const s = ${field('Shape')}.querySelector('select'); s.value = 'sine'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await holds('dmx/effect/2', (e) => e.rows.every((r) => r.curve === 'sine') && String(e.rows.map((r) => r.size)) === '0.5,0.8,0.5', 'one curve, the sizes as they were');

  for (const wings of [2, 1, 2, 1, 2, 1]) await bus.kv.put('dmx/effect/2', { rows: (await bus.kv.fetch('dmx/effect/2')).rows.map((r) => ({ ...r, wings })) }, { merge: true }), await wait(90);
  assert.equal(await page.eval('window.gridDark'), 0, 'an edit does not blank the output');

  // A channel off, a channel on.
  await click(seg('Blue'));
  await click(`document.querySelector('.dmx-fx .sf-del')`);
  await holds('dmx/effect/2', (e) => String(e.rows.map((r) => r.channelType)) === '2,3', 'blue gone');
  await click(`document.querySelector('.dmx-insp [title="Add a channel"]')`);
  await page.shot('effects-inspector-add');
  await click(item('White'));
  await holds('dmx/effect/2', (e) => String(e.rows.map((r) => r.channelType)) === '2,3,5', 'white added');
  await click(`[...document.querySelectorAll('.dmx-insp-btns .sc-btn')].find((b) => b.textContent.trim() === 'Stop')`);
  await until(async () => (await shown()).every((v) => v === 0), { what: 'a dark rig' });
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.toast.error, .toast.err')].map((e) => e.textContent)`), []);

  // ── Cues: ＋ stores the effect that runs, GO and OFF run it, the Inspector edits it ──
  await bus.kv.put('dmx/cuelist/1', { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 });
  await click(tile('Chase'));
  await sees(`${tile('Chase')}.classList.contains('is-live')`, 'the chase running');
  await click(`document.querySelector('.dmx-cl-h [title="Store the programmer and the running effects as a new cue"]')`);
  await holds('dmx/cue/1/1', (c) => JSON.stringify(c?.effects) === '[{"effect":1,"level":1}]', 'the effect in the cue');
  await click(tile('Chase')); // stopped by hand
  await holds('dmx/effect/1/level', (v) => v === 0, 'the stop');
  await click(`[...document.querySelectorAll('.dmx-cl-h button')].find((b) => b.textContent.trim() === 'GO')`);
  await holds('dmx/effect/1/level', (v) => v === 1, 'started by the cue');
  await sees(`${tile('Chase')}.classList.contains('is-live')`, 'its tile');
  await until(async () => (await moving(900)).includes(1), { timeout: 6000, what: 'the dimmer in the chase' });
  const effectsOf = `[...document.querySelectorAll('.dmx-insp .sf-rep-row')].map((r) => r.querySelector('select').selectedOptions[0]?.text + ' ' + r.querySelector('.sf-slider-val').textContent).join()`;
  await sees(`${effectsOf} === '1 · Chase 1 100%'`, 'the effect of the cue in the Inspector');
  await click(`document.querySelector('.dmx-insp .sf-block:has(.sf-rep-table) .sf-add')`);
  await page.shot('cue-effects-add');
  await click(item('Rainbow'));
  await holds('dmx/effect/2/level', (v) => v === 1, 'added to the running cue: it runs');
  await sees(`${effectsOf} === '1 · Chase 1 100%,2 · Rainbow 2 100%'`, 'both bars');
  await page.shot('cue-effects');
  await click(`document.querySelector('.dmx-insp .sf-del')`);
  await holds('dmx/effect/1/level', (v) => v === 0, 'taken out: it stops');
  await click(`document.querySelector('.dmx-cl-h [title="Off"]')`);
  await holds('dmx/effect/2/level', (v) => v === 0, 'off with the cuelist');

  // The table of the same effects.
  const effects = `document.querySelectorAll('.pane')[1]`;
  await click(`${effects}.querySelector('.tb-btn[title="Table view"]')`);
  await sees(`${effects}.querySelectorAll('.sc-tbl-body > .sc-tbl-row').length === 2`, 'the table');
  // Its picture stands before the name, in a layout saved before there was one too; groups go by their names.
  const titles = () => page.eval(`[...${effects}.querySelectorAll('.sc-tbl-th .sc-tbl-label')].map((e) => e.textContent)`);
  assert.deepEqual((await titles()).slice(0, 4), ['#', 'Look', 'Name', 'Group']);
  assert.equal((await titles()).includes('Image'), false, 'one column for the look and the image');
  assert.equal(await page.eval(`getComputedStyle(${effects}.querySelector('.sc-tbl-th')).textTransform`), 'none');
  const row = (n) => `${effects}.querySelectorAll('.sc-tbl-body > .sc-tbl-row')[${n - 1}]`;
  assert.equal(await page.eval(`${row(1)}.querySelector('[data-col="group"]').textContent`), 'Fixtures 1–3');
  assert.equal(await page.eval(`!!${row(1)}.querySelector('.dmx-look canvas')`), true);
  await page.shot('effects-table');
  await bus.kv.put('dmx/effect/1', { image: 'icon:sunrise' }, { merge: true });
  await sees(`!!${row(1)}.querySelector('.dmx-look svg')`, 'its image in place of the curves');
  // The buttons of a row.
  const act = (n, title) => `${row(n)}.querySelector('.sc-act[title="${title}"]')`;
  await click(act(1, 'Start the effect'));
  await holds('dmx/effect/1/level', (v) => v === 1, 'started from the row');
  await click(act(1, 'Stop the effect'));
  await holds('dmx/effect/1/level', (v) => v === 0, 'stopped from the row');
  await click(act(1, 'Duplicate'));
  await holds('dmx/effect/3', (e) => e?.rows.length === 7, 'the copy');
  await sees(`!!${row(3)} && !!${act(3, 'Delete (hold)')}`, 'the row of the copy');
  const [x, y] = await page.eval(`(() => { const r = ${act(3, 'Delete (hold)')}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await page.mouse('mousePressed', x, y);
  await wait(800);
  await page.mouse('mouseReleased', x, y, { buttons: 0 });
  await sees(`${effects}.querySelectorAll('.sc-tbl-body > .sc-tbl-row').length === 2`, 'the copy deleted');
  await page.shot('effects-table-image');
});
