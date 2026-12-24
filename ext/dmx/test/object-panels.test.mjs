/**
 * Types, Effects, Interfaces and Cues in headless Chromium against a real hub and dmx-host, on a show without a cuelist:
 * a panel of several kinds shows one at a time, chosen in the header; ＋ in Cues adds the first cuelist, then cues.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/object-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = Object.entries(JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records).filter(([k]) => /^(family|channel-type|fixture-type|fixture|effect|interface)\/\d+$/.test(k));
const count = (kind) => demo.filter(([k]) => k.startsWith(`${kind}/`)).length;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, a, b) => ({ type: 'split', id, direction, ratio: 0.5, a, b });
const tree = split('s', 'horizontal', split('s1', 'vertical', pane('p1', 'dmx/types'), pane('p2', 'dmx/cues')), split('s2', 'vertical', pane('p3', 'dmx/effects'), pane('p4', 'dmx/interfaces')));

test('Types shows one kind at a time, Effects taps the tempo; ＋ adds the first cuelist and its cues', { timeout: 60_000, skip }, async (t) => {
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
  await click(button('Add Family'));
  await sees(`${rows(0)} === ${count('family') + 2}`, 'and another one');
  assert.deepEqual([...(await bus.kv.fetchAll('dmx/family/*')).values()].map((f) => f.name).filter((name) => name.startsWith('Family')).sort(), ['Family', 'Family 2'], 'a number only where the name is taken');
  // The choice is the panel's own, saved with the layout.
  await until(async () => /"kind":"family"/.test(JSON.stringify(await bus.kv.fetch('layout/desk'))), { what: 'the saved choice' });

  // ── Effects: tiles or a table, and the tempo in the header ──
  const paneOf = (n) => `[...document.querySelectorAll('.pane')][${n}]`;
  const tiles = (n) => `${paneOf(n)}.querySelectorAll('.sc-tile').length`;
  const tool = (n, title) => `[...${paneOf(n)}.querySelectorAll('.tb-btn')].find((b) => b.title === '${title}' && b.offsetWidth)`;
  await sees(`${tiles(2)} === ${count('effect')}`, 'the effects as tiles');
  await click(tool(2, 'Table view'));
  await sees(`${tiles(2)} === 0 && ${rows(2)} === ${count('effect')}`, 'the effects as a table');
  const header = `${paneOf(2)}.querySelector('.pane-toolbar')`;
  const knob = `${header}.querySelector('sc-knob')`;
  const bpm = () => bus.kv.fetch('dmx/bpm');
  await sees(`Math.abs(${knob}.value - 120 / 300) < 1e-4 && ${header}.innerText.includes('120')`, 'the tempo as a knob');
  for (let i = 0; i < 5; i++) await click(tool(2, 'Tempo of the effects that follow it: click in time')), await wait(250);
  await until(async () => ((v) => v > 170 && v < 245)(await bpm()), { timeout: 3000, what: 'the tapped tempo' }).catch(async (err) => assert.fail(`${err.message}: ${await bpm()}`));
  await bus.kv.put('dmx/bpm', 96.5);
  await sees(`Math.abs(${knob}.value - 96.5 / 300) < 1e-4 && ${header}.innerText.includes('96.5')`, 'the tempo from elsewhere');
  assert.deepEqual(await page.eval(`[...${paneOf(2)}.querySelectorAll('.sc-tbl-body > .sc-tbl-row')].map((r) => r.textContent.includes(' Hz'))`), [false, true], 'a speed of its own only where the tempo does not lead');
  await page.shot('panels-tempo');
  /** Its middle, brought into view; a new row takes its place a frame later. */
  const at = (js) => page.eval(`(async () => { ${js}.scrollIntoView({ block: 'nearest', inline: 'center' }); for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const [kx, ky] = await at(knob);
  await page.mouse('mousePressed', kx, ky);
  for (const dy of [4, 8, 16]) await page.mouse('mouseMoved', kx, ky - dy), await wait(20);
  await page.mouse('mouseReleased', kx, ky - 16, { buttons: 0 });
  await until(async () => ((v) => v > 96.5 && Number.isInteger(v))(await bpm()), { timeout: 3000, what: 'the turned tempo, in whole BPM' }).catch(async (err) => assert.fail(`${err.message}: ${await bpm()}`));
  /** Types in the cell of a knob: a double-click on its value opens the field. */
  const type = async (js, text) => {
    const [x, y] = await at(js);
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
    await sees(`document.activeElement.matches('.sc-tbl input[type=number]')`, 'the field of the cell');
    const was = await page.eval('document.activeElement.value');
    await page.eval('document.activeElement.select()');
    for (const c of text) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: c, text: c });
    await page.key('Enter');
    return was;
  };
  const holds = (key, want) => until(async () => (await bus.kv.fetch(key)) === want, { timeout: 3000, what: `${key} at ${want}` }).catch(async (err) => assert.fail(`${err.message}: ${await bus.kv.fetch(key)}`));
  // A level is typed in percent, as it shows, and stays within its range.
  const level = `[...${paneOf(2)}.querySelectorAll('.sc-tbl-body > .sc-tbl-row')].at(-1).querySelector('.sf-knob-val')`;
  assert.equal(await type(level, '25'), '0');
  await holds('dmx/effect/2/level', 0.25);
  await sees(`${level}.textContent === '25%'`, 'the level in percent');
  await page.shot('panels-knobs');
  assert.equal(await type(level, '250'), '25');
  await holds('dmx/effect/2/level', 1);
  await bus.kv.put('dmx/effect/2/level', 0);
  await bus.kv.put('dmx/effect/1/level', 0);

  // ── Interfaces: one table ──
  await sees(`${rows(3)} === ${count('interface')} && !!${button('Add Interface')}`, 'the interfaces');
  await page.shot('panels-interfaces');

  // ── Cues: no cuelist yet ──
  await sees(`document.body.textContent.includes('No cuelists yet')`, 'the hint');
  assert.equal(await page.eval(`${paneOf(1)}.querySelector('.pane-toolbar').children.length`), 0, 'the pane header is empty');
  const inCues = (title, cl) => `[...${paneOf(1)}.querySelectorAll('${cl ? `[data-cuelist="${cl}"] ` : ''}.sc-btn')].find((b) => b.title.startsWith('${title}') && b.offsetWidth)`;
  const names = `[...${paneOf(1)}.querySelectorAll('.dmx-cl-name')].map((e) => e.textContent).join()`;
  await click(inCues('Add a cuelist'));
  await until(async () => (await bus.kv.fetch('dmx/cuelist/1'))?.name === 'Cuelist 1', { timeout: 5000, what: 'the first cuelist' });
  await sees(`${names} === '1 · Cuelist 1'`, 'its header');
  await click(inCues('Add a cuelist'));
  await sees(`${names} === '1 · Cuelist 1,2 · Cuelist 2'`, 'a second one under it');
  await page.shot('cues-lists');

  // ＋ of a cuelist stores the programmer in it.
  await bus.kv.put('dmx/programmer/1/0/1', 0.5);
  await click(inCues('Store the programmer', 2));
  await until(async () => (await bus.kv.fetch('dmx/cue/2/1'))?.values?.[0]?.value === 0.5, { timeout: 5000, what: 'the first cue' });
  await sees(`${paneOf(1)}.querySelectorAll('[data-cuelist="2"] .sc-tile').length === 1 && !${paneOf(1)}.querySelector('[data-cuelist="1"] .sc-tile')`, 'its tile');
  await page.shot('cues-sheet');
  assert.deepEqual(page.errors(), []);
});
