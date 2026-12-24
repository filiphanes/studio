/**
 * The values of a cue in the Inspector (`dmxValues`, inspect/values.js) in headless Chromium against a real
 * hub and dmx-host: the sheet, its edits, what it records and takes out.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/inspector-values.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state: {} }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.6, { type: 'pane', id: 'p1', tabs: [{ id: 'p1t', panel: 'dmx/cues', state: { tables: [1] } }], activePanel: 'p1t' }, pane('p3', 'shell/inspector'));
const v = (fixtureId, subId, channelType, value) => ({ fixtureId, subId, channelType, value });
// Not in fixture order on purpose. The bar (6): red on every cell, green on two of 18.
const look = [v(4, 0, 2, 0.25), v(3, 0, 2, 1), ...Array.from({ length: 18 }, (_, i) => v(6, i + 1, 2, i / 17)), v(6, 1, 3, 0.5), v(6, 2, 3, 0.5)];

test('a sheet of fixtures by channels: ranges, subfixtures, recording, taking out, releasing', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-values-',
    layout: 'desk',
    width: 1100,
    height: 900,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(Object.entries(demo).map(([k, x]) => [`dmx/${k}`, x])), 'dmx/cue/1/8': { ...demo['cue/1/1'], name: 'Gradient', values: look } },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const row = (fixture, sub = null) => `document.querySelector('.dmx-vals-row[data-fixture="${fixture}"]${sub == null ? ':not([data-sub])' : `[data-sub="${sub}"]`}')`;
  const cell = (fixture, ct, sub = null) => `${row(fixture, sub)}?.querySelector('[data-ct="${ct}"]')`;
  const text = (...at) => page.eval(`${cell(...at)}?.querySelector('.sf-slider-val').textContent`);
  const reads = (at, want) => until(async () => (await text(...at)) === want, { timeout: 5000, interval: 30, what: `${at} at ${want}` }).catch(async (err) => assert.fail(`${err.message}, shows ${await text(...at)}`));
  const table = () => page.eval(`[...document.querySelectorAll('.dmx-vals-row')].map((r) => [...r.children].map((c) => c.querySelector('.sf-slider-val')?.textContent ?? c.textContent))`);
  const values = async (key) => (await bus.kv.fetch(key)).values;
  const saved = (key, check, what) => until(async () => check(await values(key)), { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await values(key))}`));
  const press = async (key) => {
    const more = key.length === 1 ? { text: key } : { windowsVirtualKeyCode: { Enter: 13, Delete: 46 }[key] };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...more });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
  };
  const enter = async (at, typed) => {
    await page.eval(`${cell(...at)}.focus()`);
    for (const c of typed) await press(c);
    await press('Enter');
  };
  const choose = async (label) => {
    const item = `[...document.querySelectorAll('.picker-item')].find((e) => e.textContent.trim() === '${label}')`;
    await until(() => page.eval(`!!${item}`), { what: `the menu item ${label}` });
    await click(item);
  };
  const click = async (js, button) => page.click(...(await page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)), button);
  const menu = async (js, label) => {
    await click(js, 'right');
    await choose(label);
  };
  const pick = async (name) => {
    const at = `[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row')].find((e) => e.textContent.includes('${name}'))`;
    await until(() => page.eval(`!!${at}`), { what: name });
    await page.eval(`${at}.click()`);
  };
  const P = 'dmx/cue/1/8';
  const addButton = (label) => `[...document.querySelectorAll('.dmx-insp .sf-add')].find((b) => b.textContent.trim() === '${label}')`;
  const items = () => page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((e) => e.textContent.trim())`);

  // 22 values in three rows.
  await pick('Gradient');
  await reads([6, 2], '0–100');
  const name = (id) => `${id} · ${demo[`fixture/${id}`].name}`;
  assert.deepEqual(await table(), [['', 'Red', 'Green'], [name(3), '100%', '—'], [name(4), '25%', '—'], [`${name(6)}×18`, '0–100', '50%']]);
  assert.match(await page.eval(`${cell(6, 3)}.title`), /2 of 18/);
  assert.equal(await page.eval(`${row(3)}.offsetHeight`), 24);
  await page.shot('values-sheet');

  // A cell is a bar of the form; the list keeps its order, a new value goes to its end.
  await enter([3, 2], '62.5');
  await saved(P, (x) => x[1].value === 0.625 && x.length === 22, 'a typed value');
  await enter([4, 3], '10');
  await saved(P, (x) => x.length === 23 && x[0].fixtureId === 4 && JSON.stringify(x[22]) === JSON.stringify(v(4, 0, 3, 0.1)), 'a value in an empty cell');

  // A bar's row sets the cells that are recorded, also to the highest value they have.
  await enter([6, 3], '80');
  await saved(P, (x) => x.filter((y) => y.fixtureId === 6 && y.channelType === 3).map((y) => y.value).join() === '0.8,0.8', 'the two recorded cells');
  await enter([6, 2], '100');
  await saved(P, (x) => x.filter((y) => y.fixtureId === 6 && y.channelType === 2 && y.value === 1).length === 18, 'all to the top of the range');
  await reads([6, 2], '100%');

  // Its name opens the subfixtures.
  await page.eval(`${row(6)}.querySelector('.dmx-vals-open').click()`);
  await reads([6, 3, 1], '80%');
  assert.deepEqual([await text(6, 3, 3), await page.eval(`document.querySelectorAll('.dmx-vals-row[data-sub]').length`)], ['—', 18]);
  await enter([6, 2, 5], '20');
  await saved(P, (x) => x.find((y) => y.fixtureId === 6 && y.subId === 5 && y.channelType === 2).value === 0.2, 'one subfixture');
  await reads([6, 2], '20–100');
  await page.shot('values-open');
  await page.eval(`${row(6)}.querySelector('.dmx-vals-open').click()`);

  // Delete takes a value out and leaves the cell; the menus take out a column and a fixture.
  await page.eval(`${cell(4, 3)}.focus()`);
  await press('Delete');
  await saved(P, (x) => x.length === 22, 'one value less');
  await reads([4, 3], '—');
  assert.equal(await page.eval(`document.activeElement === ${cell(4, 3)}`), true, 'the focus stays');
  await menu(`document.querySelectorAll('.dmx-vals-h > .dmx-vals-btn')[1]`, 'Remove Green');
  await saved(P, (x) => !x.some((y) => y.channelType === 3), 'no green');
  await menu(`${row(6)}.querySelector('.dmx-vals-name')`, `Remove ${name(6)}`);
  await saved(P, (x) => x.map((y) => y.fixtureId).join() === '4,3', 'no bar');

  // ＋ Fixture records a fixture at once, with the look of the others, and it is there after another selection.
  await click(addButton('Fixture'));
  await choose(name(5));
  await saved(P, (x) => JSON.stringify(x) === JSON.stringify([v(4, 0, 2, 0.25), v(3, 0, 2, 0.625), v(5, 0, 2, 0.25)]), 'the added fixture');
  await until(() => page.eval(`document.activeElement === ${cell(5, 2)}`), { what: 'the focus on its value' });
  await pick(demo['cue/1/3'].name);
  await until(async () => !(await page.eval(`!!${row(5)}`)), { what: 'the other cue' });
  await pick('Gradient');
  await reads([5, 2], '25%');

  // A name changes its fixture or its channel to another one; a fixture that is in the sheet already says so.
  await click(`${row(5)}.querySelector('.dmx-vals-btn')`);
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.picker:popover-open :is(.picker-item, .picker-group)')].map((e) => e.textContent.trim())`), [`Remove ${name(5)}`, 'Change to', name(1), name(2), name(6), `${name(3)}already here`, `${name(4)}already here`]);
  await page.shot('values-change');
  await choose(name(6));
  await saved(P, (x) => x.length === 20 && x.slice(2).every((y) => y.fixtureId === 6 && y.value === 0.25), 'the bar instead of the wash');
  await click(`document.querySelector('.dmx-vals-h > .dmx-vals-btn')`);
  await choose('Blue');
  await saved(P, (x) => x.length === 20 && x.every((y) => y.channelType === 4), 'blue instead of red');
  await reads([3, 4], '62.5%');
  await click(`${row(6)}.querySelector('.dmx-vals-btn')`);
  await choose(`Remove ${name(6)}`);
  await saved(P, (x) => x.length === 2, 'the bar removed from its menu');
  await click(addButton('Channel'));
  await page.shot('values-add-channel');
  assert.deepEqual(await items(), ['Red', 'Green'], 'only the channels the fixtures still have');
  await choose('Green');
  await saved(P, (x) => JSON.stringify(x.slice(2)) === JSON.stringify([v(3, 0, 3, 0), v(4, 0, 3, 0)]), 'an added channel');

  // What another station writes shows.
  await bus.kv.put(P, { ...(await bus.kv.fetch(P)), values: [v(4, 0, 2, 0.4), v(3, 0, 2, 0.3)] });
  await reads([4, 2], '40%');

  // With every fixture in the sheet the menus still list them.
  await bus.kv.put(P, { ...(await bus.kv.fetch(P)), values: [1, 2].map((id) => v(id, 0, 1, 1)).concat([3, 4, 5].map((id) => v(id, 0, 2, 1)), v(6, 1, 2, 1)) });
  await reads([1, 1], '100%');
  const greyed = () => page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item:disabled')].map((e) => e.textContent.trim())`);
  await click(`${row(1)}.querySelector('.dmx-vals-btn')`);
  assert.deepEqual(await greyed(), [2, 3, 4, 5, 6].map((id) => `${name(id)}already here`));
  await page.shot('values-all');
  await page.key('Escape');
  await wait(450); // a button ignores a click just after its own menu closed (ui-kit pickerDismissed), and ＋ Fixture was used above
  await click(addButton('Fixture'));
  await until(async () => (await greyed()).length === 6, { timeout: 3000, what: 'every fixture, greyed' });
  await page.key('Escape');

  // A cue without values: a channel needs a fixture, and says so; the first fixture comes with its first channels.
  await bus.kv.put(P, { ...(await bus.kv.fetch(P)), values: [] });
  await until(() => page.eval(`!document.querySelector('.dmx-vals-row')`), { what: 'the empty sheet' });
  await click(addButton('Channel'));
  await until(async () => (await greyed()).join() === 'Add a fixture first', { timeout: 3000, what: 'the reason' });
  await page.key('Escape');
  await wait(450);
  await click(addButton('Fixture'));
  await choose(name(3));
  await saved(P, (x) => JSON.stringify(x) === JSON.stringify([v(3, 0, 2, 0), v(3, 0, 3, 0), v(3, 0, 4, 0)]), 'the first fixture');
  await click(addButton('Channel'));
  await until(async () => (await greyed()).join() === 'Every channel is already here', { timeout: 3000, what: 'nothing left to add' });
  await page.key('Escape');

  // An attribute can be released.
  await pick(demo['cue/1/3'].name);
  await until(() => page.eval(`!!document.querySelector('.dmx-insp-btns')`), { what: 'the cue' });
  await reads([3, 2], '100%');
  const live = () => page.eval(`document.querySelector('.dmx-insp-btns .dmx-insp-text').offsetWidth > 0`);
  assert.equal(await live(), false, 'a cue that is not running');
  await menu(cell(3, 2), 'Release Red');
  await saved('dmx/cue/1/3', (x) => x.find((y) => y.fixtureId === 3 && y.channelType === 2).value === -1, 'a released attribute');
  await reads([3, 2], '↩');
  await page.shot('values-cue');
  await enter([3, 2], '50');
  await saved('dmx/cue/1/3', (x) => x.find((y) => y.fixtureId === 3 && y.channelType === 2).value === 0.5, 'a value again');
  await bus.kv.put('dmx/cuelist/1/current', 3);
  await until(live, { what: 'the running cue' });
  assert.deepEqual(page.errors(), []);
});
