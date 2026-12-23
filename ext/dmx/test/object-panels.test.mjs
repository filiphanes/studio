/**
 * Types, Effects, Speed masters, Interfaces and Cues in headless Chromium against a real hub and dmx-host, on a show without a cuelist:
 * a panel of several kinds shows one at a time, chosen in the header; ＋ in Cues adds the first cuelist, then cues.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/object-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture|effect|speed-master|interface)\/\d+$/.test(k));
const count = (kind) => demo.filter(([k]) => k.startsWith(`${kind}/`)).length;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, a, b) => ({ type: 'split', id, direction, ratio: 0.5, a, b });
const tree = split('s', 'horizontal', split('s1', 'vertical', pane('p1', 'dmx/types'), pane('p2', 'dmx/cues')), split('s2', 'vertical', split('s3', 'horizontal', pane('p3', 'dmx/effects'), pane('p5', 'dmx/speed-masters')), pane('p4', 'dmx/interfaces')));

test('Types shows one kind at a time, a click on a speed master taps its tempo; ＋ adds the first cuelist and its cues', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-types-',
    layout: 'desk',
    width: 1500,
    height: 900,
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...Object.fromEntries(demo.map(([k, x]) => [`dmx/${k}`, x])) },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const click = async (js) => page.click(...(await page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
  const sees = (js, what) => until(() => page.eval(js), { timeout: 5000, interval: 30, what });
  const button = (title) => `[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === '${title}' && b.offsetWidth)`;
  const kind = (label) => `[...document.querySelectorAll('.pane-toolbar .sf-seg-btn')].find((b) => b.textContent === '${label}')`;
  const rows = (pane) => `[...document.querySelectorAll('.pane')][${pane}].querySelectorAll('.sc-tbl-body > .sc-tbl-row').length`;
  const tables = `[...document.querySelectorAll('.pane')][0].querySelectorAll('.sc-tbl').length`;

  // ── Types ──
  await sees(`${rows(0)} === ${count('fixture-type')} && ${tables} === 1`, 'the fixture types alone');
  assert.ok(await page.eval(`!!${button('Add Fixture type')} && ${kind('Fixtures')}.getAttribute('aria-checked') === 'true'`));
  await page.shot('types-fixtures');
  await click(kind('Channels'));
  await sees(`${rows(0)} === ${count('channel-type')} && ${tables} === 1`, 'the channel types alone');
  await page.shot('types-channels');
  await click(kind('Families'));
  await sees(`${rows(0)} === ${count('family')} && ${tables} === 1`, 'the families alone');
  await sees(`!!${button('Add Family')}`, 'the ＋ of a family');
  await click(button('Add Family'));
  await sees(`${rows(0)} === ${count('family') + 1}`, 'the new family');
  assert.equal((await bus.kv.fetchAll('dmx/family/*')).size, count('family') + 1);
  // The choice is the panel's own, saved with the layout.
  await until(async () => /"kind":"family"/.test(JSON.stringify(await bus.kv.fetch('layout/desk'))), { what: 'the saved choice' });

  // ── Effects and speed masters: a panel each, tiles or a table ──
  const paneOf = (n) => `[...document.querySelectorAll('.pane')][${n}]`;
  const tiles = (n) => `${paneOf(n)}.querySelectorAll('.sc-tile').length`;
  const tool = (n, title) => `[...${paneOf(n)}.querySelectorAll('.tb-btn')].find((b) => b.title === '${title}' && b.offsetWidth)`;
  await sees(`${tiles(2)} === ${count('effect')} && ${tiles(3)} === ${count('speed-master')}`, 'both as tiles');
  await click(tool(2, 'Table view'));
  await sees(`${tiles(2)} === 0 && ${rows(2)} === ${count('effect')}`, 'the effects as a table');
  await click(tool(3, 'Add Speed master'));
  await until(async () => (await bus.kv.fetchAll('dmx/speed-master/*')).size === count('speed-master') + 1, { timeout: 5000, what: 'a new speed master' });
  const master = `[...${paneOf(3)}.querySelectorAll('.sc-tile')][0]`;
  for (let i = 0; i < 5; i++) await click(master), await wait(250);
  await until(async () => ((v) => v > 170 && v < 245)(await bus.kv.fetch('dmx/speed-master/1/bpm')), { timeout: 3000, what: 'the tapped tempo' }).catch(async (err) => assert.fail(`${err.message}: ${await bus.kv.fetch('dmx/speed-master/1/bpm')}`));
  await bus.kv.put('dmx/speed-master/1/bpm', 96.5);
  await sees(`${master}.textContent.includes('96.5 BPM') && !${master}.classList.contains('is-live')`, 'the tempo on the tile');
  await bus.kv.put('dmx/effect/1/level', 1);
  await sees(`${master}.classList.contains('is-live')`, 'an effect runs on it');
  await page.shot('panels-speed');
  await click(tool(3, 'Table view'));
  await sees(`${rows(3)} === ${count('speed-master') + 1} && ${paneOf(3)}.querySelector('.sc-tbl-body > .sc-tbl-row').textContent.includes(${JSON.stringify(demo.find(([k]) => k === 'effect/1')[1].name)})`, 'the effects that follow it, in the table');
  await page.shot('panels-speed-table');
  await bus.kv.put('dmx/effect/1/level', 0);

  // ── Interfaces: one table, with the number of fixtures in each one's universe ──
  await sees(`${rows(4)} === ${count('interface')} && !!${button('Add Interface')}`, 'the interfaces');
  const inUniverse = (u) => demo.filter(([k, r]) => k.startsWith('fixture/') && r.universe === u).length;
  const counts = await page.eval(`[...[...document.querySelectorAll('.pane')][4].querySelectorAll('.sc-tbl-body > .sc-tbl-row')].map((r) => r.lastElementChild.textContent)`);
  assert.deepEqual(counts, demo.filter(([k]) => k.startsWith('interface/')).map(([, r]) => String(inUniverse(r.universe))));
  await page.shot('panels-interfaces');

  // ── Cues: no cuelist yet ──
  await sees(`document.body.textContent.includes('No cuelists yet')`, 'the hint');
  await click(button('Add a cuelist'));
  await until(async () => (await bus.kv.fetch('dmx/cuelist/1'))?.name === 'Cuelist 1', { timeout: 5000, what: 'the first cuelist' });
  await sees(`${rows(1)} === 1`, 'its row');
  await click(button('Add a cuelist'));
  await sees(`${rows(1)} === 2`, 'a second one in the same table');
  await page.shot('cues-lists');

  // Its cue sheet: ＋ stores the programmer.
  await bus.kv.put('dmx/programmer/1/0/1', 0.5);
  await click(`document.querySelector('[data-cuelist="2"] button[title="Open the cue sheet"]')`);
  await sees(`!!${button('Store the programmer and the running effects as a new cue')}`, 'the cue sheet');
  await click(button('Store the programmer and the running effects as a new cue'));
  await until(async () => (await bus.kv.fetch('dmx/cue/2/1'))?.values?.[0]?.value === 0.5, { timeout: 5000, what: 'the first cue' });
  await sees(`${rows(1)} === 1`, 'its row');
  await page.shot('cues-sheet');
  assert.deepEqual(page.errors(), []);
});
