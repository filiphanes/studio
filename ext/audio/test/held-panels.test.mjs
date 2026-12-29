/**
 * The mark of a held value (public/held.js) on the Mixer's strips, in headless Chromium: what holds the fader, and the three ways to
 * end it.   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/held-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from './fake-osc.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const tree = { type: 'pane', id: 'p1', tabs: [{ id: 'p1t', panel: 'audio/mixer' }], activePanel: 'p1t' };

test('a strip says what holds its fader, and gives it back, keeps it or ends the cue', { timeout: 60_000, skip }, async (t) => {
  const desk = await startDesk('x32');
  t.after(() => desk.stop());
  for (const n of [1, 2]) desk.quiet(`/ch/0${n}/mix/fader`, 0.75);
  const hold = (n, value) => ({ op: 'hold', key: `audio/desk/ch/${n}/fader`, value });
  const { page, bus } = await startStation(t, {
    prefix: 'studio-held-',
    layout: 'desk',
    width: 1200,
    height: 640,
    seed: {
      ...deskSeed({ desk: { type: 'x32', address: desk.address } }),
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree },
      'rundown/list/show': { name: 'Show' },
      'rundown/active': 'show',
      'rundown/list/show/cues/duck': { title: 'Speech', order: 1, actions: [hold(1, -30), hold(2, -20)] },
    },
    ready: async (b) => {
      await until(async () => (await b.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' });
      await until(async () => (await b.kv.fetch(`ext/rundown/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'the rundown' });
    },
  });
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const mark = (n) => q(`.wm-bank [data-strip="ch/${n}"] .wm-name i.held`);
  const at = (n, raw) => until(() => Math.abs(desk.get(`/ch/0${n}/mix/fader`) - raw) < 0.002, { timeout: 10_000, what: `fader ${n} at ${raw}` });
  const menu = (n) => page.eval(`${q(`.wm-bank [data-strip="ch/${n}"]`)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: ${60 * n}, clientY: 200 }))`);
  const items = () => page.eval(`[...document.querySelectorAll('.picker-item')].filter((e) => e.checkVisibility()).map((e) => e.textContent.trim())`);
  const pick = async (n, label) => {
    await shows(`!${q('.picker-item')}`, 'the menu before is gone');
    await menu(n);
    await shows(`[...document.querySelectorAll('.picker-item')].some((e) => e.textContent.includes(${JSON.stringify(label)}))`, `“${label}” in the menu`);
    await page.eval(`[...document.querySelectorAll('.picker-item')].find((e) => e.textContent.includes(${JSON.stringify(label)})).click()`);
  };
  const take = () => bus.kv.put('rundown/cue', 'duck');
  const running = () => bus.kv.fetch('rundown/running').catch(() => []);

  await shows(`!!${q('.wm-bank [data-strip="ch/1"]')}`, 'the mixer');
  assert.equal(await page.eval(`!!${mark(1)}`), false);
  await menu(1);
  assert.deepEqual(await items(), [], 'a strip nothing holds has no menu');

  await take();
  await shows(`${mark(1)}?.title === 'Held by Speech' && !!${mark(2)}`, 'the marks');
  await Promise.all([at(1, 0.25), at(2, 0.375)]);
  await menu(1);
  await shows(`document.querySelectorAll('.picker-item').length === 3`, 'the menu');
  await page.shot('held-strip');
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  // Back, for this fader only.
  await pick(1, 'Let it go back now');
  await at(1, 0.75);
  await shows(`!${mark(1)} && !!${mark(2)}`, 'only its mark is gone');
  assert.equal(desk.get('/ch/02/mix/fader'), 0.375);

  // For good.
  await pick(2, 'Keep this value');
  await shows(`!${mark(2)}`, 'its mark is gone');
  await bus.request('rundown/@command/stop', null);
  await until(async () => !(await running()).length, { what: 'stopped' });
  assert.equal(desk.get('/ch/02/mix/fader'), 0.375);

  // All that the cue holds; and the cue is over with it.
  await take();
  await shows(`!!${mark(1)} && !!${mark(2)}`, 'held again');
  await pick(2, 'End all that “Speech” holds');
  await Promise.all([at(1, 0.75), at(2, 0.375)]);
  await shows(`!${mark(1)} && !${mark(2)}`, 'the marks are gone');
  await until(async () => !(await running()).length, { what: 'the cue is over' });
});
