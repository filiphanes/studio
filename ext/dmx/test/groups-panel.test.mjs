/**
 * Groups of parts of fixtures in headless Chromium against a real hub and dmx-host: a tile selects just the parts of its
 * group, a fader of the Programmer writes only them, ＋ stores them again, and the Inspector has a line as one table row.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/groups-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture)\/\d+$/.test(k));
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, a, b) => ({ type: 'split', id, direction, ratio: 0.5, a, b });
const tree = { ...split('s', 'horizontal', split('s1', 'vertical', pane('p1', 'dmx/groups'), pane('p2', 'dmx/programmer')), pane('p3', 'shell/inspector')), ratio: 0.72 };
const line = (more) => ({ plus: true, target: 'fixture', from: 6, thru: false, to: 6, subFrom: 0, subTo: 0, every: 1, ...more });

test('a group of parts of a fixture: selected, written, stored again and edited', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-groups-',
    layout: 'desk',
    width: 1300,
    height: 800,
    seed: {
      'config/ext/dmx': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree },
      ...Object.fromEntries(demo.map(([k, x]) => [`dmx/${k}`, x])),
      'dmx/group/1': { name: 'Cells', lines: [line({ subFrom: 4, subTo: 1 })] },
      'dmx/group/2': { name: 'Odd', lines: [line({ from: 1, thru: true, to: 5, every: 2 })] },
    },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 5000, interval: 30, what });
  const click = async (js, button) => page.click(...(await page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)), button);
  const paneOf = (n) => `[...document.querySelectorAll('.pane')][${n}]`;
  const tile = (name) => `[...${paneOf(0)}.querySelectorAll('.sc-tile')].find((x) => x.textContent.includes('${name}'))`;

  await sees(`!!${tile('Cells')} && !!${tile('Odd')}`, 'the groups');
  await click(tile('Cells'));
  await sees(`${paneOf(1)}.querySelector('.dmx-cmd-in').placeholder === 'Fixture 6.4 Thru 6.1'`, 'which parts are selected');
  await page.shot('groups-selected');
  await sees(`${paneOf(1)}.querySelectorAll('input').length > 0`, 'the bars');
  const [x, y, width] = await page.eval(`(() => { const r = ${paneOf(1)}.querySelector('.sf-slider').getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2, r.width]; })()`);
  await page.mouse('mouseMoved', x, y, { buttons: 0 });
  await page.mouse('mousePressed', x, y);
  for (const part of [0.1, 0.3, 0.5]) await page.mouse('mouseMoved', Math.round(x + width * part), y), await wait(20);
  await page.mouse('mouseReleased', Math.round(x + width * 0.5), y, { buttons: 0 });
  const written = async () => [...(await bus.kv.fetchAll('dmx/programmer/**')).keys()].map((k) => k.split('/').slice(2, 4).join('/'));
  await until(async () => (await written()).length > 0, { timeout: 5000, what: 'a value in the programmer' });
  await until(async () => [...new Set(await written())].sort().join() === '6/1,6/2,6/3,6/4', { timeout: 5000, what: 'the four cells' });

  await click(`[...${paneOf(0)}.querySelectorAll('.tb-btn')].find((b) => b.title === 'Add a group (of the selected fixtures)')`);
  const made = await until(() => bus.kv.fetch('dmx/group/3').catch(() => null), { timeout: 5000, what: 'the new group' });
  assert.deepEqual(made.lines, [line({ subFrom: 4, subTo: 1 })], 'the same parts in the same order');

  // Another part of the same bar: only the tile of the group that is selected is marked.
  await bus.kv.put('dmx/group/4', { name: 'Last', lines: [line({ subFrom: 18 })] });
  await sees(`!!${tile('Last')}`, 'a group of another cell');
  await click(tile('Last'));
  await sees(`${tile('Last')}.classList.contains('is-sel') && !${tile('Cells')}.classList.contains('is-sel')`, 'only its tile');
  await click(tile('Odd'));
  await sees(`${tile('Odd')}.classList.contains('is-sel') && !${tile('Last')}.classList.contains('is-sel')`, 'every second fixture');

  // The table selects like the tiles: the Programmer never stays on the fixtures of another group.
  const view = `[...${paneOf(0)}.querySelectorAll('.tb-btn')].find((b) => b.title === 'Table view')`;
  const row = (name) => `[...${paneOf(0)}.querySelectorAll('.sc-tbl-row')].find((x) => x.textContent.includes('${name}'))`;
  const reads = (command) => sees(`${paneOf(1)}.querySelector('.dmx-cmd-in').placeholder === '${command}'`, command);
  await click(view);
  await sees(`!!${row('Cells')} && !!${row('Last')}`, 'the table');
  await click(row('Cells'));
  await reads('Fixture 6.4 Thru 6.1');
  await click(row('Last'));
  await reads('Fixture 6.18');
  const [rx, ry] = await page.eval(`(() => { const r = ${row('Cells')}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await page.eval(`void document.elementFromPoint(${rx}, ${ry}).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
  await reads('Fixture 6.18 + 6.4 Thru 6.1');
  const marked = (names, sel = '.sc-tile.is-sel') => sees(`[...${paneOf(0)}.querySelectorAll('${sel}')].map((x) => ['Cells', 'Odd', 'Last', 'Wide'].find((n) => x.textContent.includes(n) || [...x.querySelectorAll('input')].some((i) => i.value === n))).sort().join() === '${names}'`, `marked: ${names}`);
  await marked('Cells,Last', '.sc-tbl-row.sel');

  // A group inside the selection is not marked: only those that were picked, or one with exactly the selected fixtures.
  await bus.kv.put('dmx/group/5', { name: 'Wide', lines: [line({ from: 1, thru: true, to: 6 })] });
  await sees(`!!${row('Wide')}`, 'a group around the others');
  await click(row('Wide'));
  await reads('Fixture 1 Thru 6');
  await marked('Wide', '.sc-tbl-row.sel');
  await click(view);
  await sees(`!!${tile('Cells')}`, 'the tiles again');
  await marked('Wide');
  await page.eval(`${tile('Odd')}.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`);
  await marked('Odd,Wide');
  const command = async (text) => {
    await click(`${paneOf(1)}.querySelector('.dmx-cmd-in')`);
    await page.eval(`(() => { const i = ${paneOf(1)}.querySelector('.dmx-cmd-in'); i.value = '${text}'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  };
  await command('Fixture 1 Thru 5');
  await marked('');
  await command('Fixture 5 + 3 + 1');
  await marked('Odd');
  await bus.kv.delete('dmx/group/5');
  await sees(`!${tile('Wide')}`, 'the group gone');

  // The Inspector: a line is a form of its own with a row per field; what a line does not use is left out.
  await click(tile('Cells'), 'right');
  const item = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((x) => x.textContent.trim() === 'Edit in the Inspector')`;
  await sees(`!!${item}`, 'the menu');
  await click(item);
  await sees(`${paneOf(2)}.querySelectorAll('.sf-rep-row').length === 1`, 'the line');
  assert.equal(await page.eval(`[...${paneOf(2)}.querySelectorAll('.sf-err')].map((e) => e.textContent).join('')`), '', 'a master that nobody has written is at its default');
  const field = (i, name) => `${paneOf(2)}.querySelector('[id$="lines-${i}-${name}"]')`;
  const fieldsOf = (i) => page.eval(`['plus', 'target', 'from', 'thru', 'to', 'subFrom', 'subTo', 'every'].filter((name) => ((e) => e && e.closest('.sc-field').offsetHeight)(${paneOf(2)}.querySelector('[id$="lines-${i}-' + name + '"]')))`);
  assert.deepEqual(await fieldsOf(0), ['plus', 'target', 'from', 'thru', 'subFrom', 'subTo', 'every'], 'without Thru there is no To');
  await click(`${paneOf(2)}.querySelector('.sf-add')`);
  await until(async () => (await bus.kv.fetch('dmx/group/1')).lines.length === 2, { timeout: 5000, what: 'a second line' });
  assert.deepEqual(await fieldsOf(1), ['plus', 'target', 'from', 'thru', 'subFrom', 'every'], 'without a part there is no last one');
  await page.eval(`${field(1, 'thru')}.click()`);
  await until(async () => (await bus.kv.fetch('dmx/group/1')).lines[1].thru === true, { timeout: 5000, what: 'Thru' });
  await sees(`${field(1, 'to')}.closest('.sc-field').offsetHeight > 0`, 'To');
  await page.shot('groups-inspector');

  // With no fixture selected ＋ makes an empty group, open in the Inspector.
  await page.eval(`(sessionStorage.clear(), void (window.before = true))`);
  await page.navigate(await page.eval('location.href'));
  const add = `[...${paneOf(0)}.querySelectorAll('.tb-btn')].find((b) => b.title === 'Add a group (of the selected fixtures)')`;
  await sees(`!window.before && !!${add} && !!${tile('Cells')}`, 'the panel again');
  await click(add);
  const empty = await until(() => bus.kv.fetch('dmx/group/5').catch(() => null), { timeout: 5000, what: 'the empty group' });
  assert.deepEqual(empty.lines, []);
  await sees(`${paneOf(2)}.textContent.includes('Group 5') || [...${paneOf(2)}.querySelectorAll('input')].some((x) => x.value === 'Group 5')`, 'the group in the Inspector');
  assert.equal(await page.eval(`document.querySelectorAll('.toast').length`), 0);
});
