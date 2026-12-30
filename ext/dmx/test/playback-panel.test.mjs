/**
 * Playback's show menu over the dmx.showFiles contribution: with DMX show files running, Load the demo show goes through
 * its command; with it disabled, no fallback writes records and the menu items are disabled.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/playback-panel.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = { type: 'pane', id: 'p', tabs: [{ id: 't', panel: 'dmx/playback' }], activePanel: 't' };

test('playback show files come from dmx.showFiles, with no local fallback', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-playback-',
    layout: 'showfiles',
    seed: {
      'config/ext/dmx': { enabled: true },
      'config/ext/dmx-files': { enabled: true },
      'layout/showfiles': { id: 'showfiles', name: 'Show files', order: 0, tree: pane },
    },
    ready: async (b) => {
      for (const id of ['dmx', 'dmx-files']) await until(async () => (await b.kv.fetch(`ext/${id}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: `${id} running` });
    },
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 40, what });
  const openMenu = async () => {
    await page.eval(`document.querySelector('.pane-toolbar .tb-btn[title="Show and import"]').click()`);
    await sees(`!!document.querySelector('.picker:popover-open')`, 'the show menu');
  };
  const items = () =>
    page.eval(`(() => [...document.querySelectorAll('.picker:popover-open .picker-item')].map((e) => ({ label: e.textContent.trim(), disabled: e.disabled })))()`);
  await sees(`!!document.querySelector('.dmx-pb')`, 'the Playback panel');
  await openMenu();
  await sees(
    `(() => { const all = [...document.querySelectorAll('.picker:popover-open .picker-item')]; const save = all.find((e) => e.textContent.includes('Save show')); const demo = all.find((e) => e.textContent.includes('Load the demo show')); return !!save && !save.disabled && !!demo && !demo.disabled; })()`,
    'the show files ready',
  ).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await items())}`));
  const demo = `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent.includes('Load the demo show'))`;
  await page.confirm(demo);
  await until(async () => (await bus.kv.fetch('dmx/effect/1')) !== undefined, { timeout: 15_000, what: 'the demo loaded through dmx-files' });

  // Turning DMX show files off removes the contribution: no item can run a local fallback.
  await page.eval(`document.querySelector('.picker:popover-open')?.hidePopover()`);
  await sees(`!document.querySelector('.picker:popover-open')`, 'the show menu closed');
  await bus.kv.put('config/ext/dmx-files', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/dmx-files/${bus.server.name}`).catch(() => null))?.status !== 'running', { timeout: 15_000, what: 'dmx-files stopped' });
  await wait(600);
  await openMenu();
  await sees(`(() => { const all = [...document.querySelectorAll('.picker:popover-open .picker-item')]; const save = all.find((e) => e.textContent.includes('Save show')); const demo = all.find((e) => e.textContent.includes('Load the demo show')); return !!save?.disabled && !!demo?.disabled; })()`, 'the show items disabled without dmx-files');
  assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
});
