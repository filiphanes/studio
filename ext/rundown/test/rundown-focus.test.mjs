/**
 * The Rundown panel under the keyboard and the pointer in headless Chromium: every edit draws the rows again when it comes back
 * from the backend, and the focus, a click and the undo history have to outlast that.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/rundown/test/rundown-focus.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until as untilIn, wait } from '../../../test/helpers/browser-harness.mjs';
import { readRundown, split } from '../store.js';

const until = (fn, opts) => untilIn(fn, { timeout: 5000, interval: 20, ...opts });
const pane = { type: 'pane', id: 'p', tabs: [{ id: 't', panel: 'rundown/rundown' }], activePanel: 't' };
const note = (id, title, more = {}) => ({ id, title, actions: [], ...more });

test('the focus, a click and undo outlast a redraw of the list', { timeout: 60_000, skip: CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)' }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-rundown-focus-',
    layout: 'desk',
    seed: {
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: pane },
      ...Object.fromEntries(split({ id: 'show', name: 'Show', items: ['A', 'B', 'C', 'D', 'E'].map((title) => note(`c-${title}`, title)) })),
      ...Object.fromEntries(split({ id: 'other', name: 'Other', items: [note('x', 'X')] })),
      'rundown/active': 'show',
    },
    ready: (b) => until(async () => (await b.kv.fetch(`ext/rundown/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: 'the rundown engine' }),
  });
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const row = (name) => `[...document.querySelectorAll('.rd-rows .rd-cue')].find((r) => r.querySelector('.rd-t').textContent === ${JSON.stringify(name)})`;
  const shown = () => page.eval(`[...document.querySelectorAll('.rd-rows .rd-cue')].map((r) => r.querySelector('.rd-t').textContent).join('')`);
  const focused = () => page.eval(`document.activeElement.closest?.('.rd-cue')?.querySelector('.rd-t').textContent ?? document.activeElement.tagName`);
  const shows = async (want, focus) => {
    await until(async () => (await shown()) === want && (!focus || (await focused()) === focus), { what: `${want} with ${focus}` }).catch(async (err) => assert.fail(`${err.message}: ${await shown()} with ${await focused()}`));
    await wait(150); // nothing comes after it
    if (focus) assert.equal(await focused(), focus);
  };
  /** A real key press: `mod` 1 is Alt, 2 Ctrl. */
  const press = async (key, mod = 0, code = key) => {
    const event = { key, code, modifiers: mod, windowsVirtualKeyCode: { ArrowDown: 40, ArrowUp: 38, Delete: 46, z: 90 }[key] };
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const centre = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await shows('ABCDE');

  await t.test('Alt+↓ goes on moving the cue, and the arrows go on from it', async () => {
    await page.eval(`${row('A')}.focus()`);
    await press('ArrowDown', 1);
    await shows('BACDE', 'A');
    await press('ArrowDown', 1);
    await shows('BCADE', 'A');
    await press('ArrowDown');
    await shows('BCADE', 'D');
  });

  await t.test('Delete goes on to the next cue, at the end to the one before', async () => {
    await press('Delete');
    await shows('BCAE', 'E');
    await press('Delete');
    await shows('BCA', 'A');
  });

  await t.test('a cue that another station removes leaves the focus nowhere: the next Delete is of no other cue', async () => {
    await bus.request('rundown/@cue-remove', { list: 'show', cue: 'c-A' });
    await shows('BC', 'BODY');
  });

  await t.test('the click that ends a rename selects the row it is on', async () => {
    await page.eval(`(() => { const r = ${row('B')}; r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 60, clientY: 80 })); })()`);
    const rename = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.includes('Rename'))`;
    await until(() => page.eval(`!!${rename}`), { what: 'the menu' });
    await page.click(...(await centre(rename)));
    await until(() => page.eval(`document.activeElement.matches('.rd-t input')`), { what: 'the field' });
    await page.send('Input.insertText', { text: '2' });
    const [x, y] = await centre(row('C'));
    await page.mouse('mousePressed', x, y);
    await until(async () => (await bus.kv.fetch('rundown/list/show/cues/c-B')).title !== 'B', { what: 'the new name' });
    await wait(100); // its echo is here
    await page.mouse('mouseReleased', x, y, { buttons: 0 });
    await until(() => page.eval(`${row('C')}?.classList.contains('sel')`), { what: 'the clicked cue selected' });
    await until(async () => (await shown()) === 'B2C', { what: 'the new name on screen' }).catch(async () => assert.equal(await shown(), 'B2C'));
  });

  await t.test('a deleted rundown comes back with its cues', async () => {
    const before = await readRundown(bus.kv, 'show');
    await page.click(...(await centre(`document.querySelector('.pane-toolbar .tb-btn[title="Manage rundowns"], .tb-btn[aria-haspopup="menu"]')`)));
    const remove = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => /^Delete/.test(b.textContent.trim()))`;
    await until(() => page.eval(`!!${remove}`), { what: 'the menu of the rundown' }).catch(async (err) => assert.fail(`${err.message}: ${await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => b.textContent).join('|')`)}`));
    await page.confirm(remove);
    await until(async () => (await bus.kv.fetch('rundown/list/show')) === undefined && (await shown()) === 'X', { what: 'the rundown gone' });
    await press('z', 2, 'KeyZ');
    await until(async () => (await readRundown(bus.kv, 'show'))?.items.length === before.items.length, { what: 'the rundown back' });
    assert.deepEqual(await readRundown(bus.kv, 'show'), before);
  });
  assert.deepEqual(page.errors(), []);
});
