/**
 * The Routing panel in headless Chromium against desks on loopback: nothing goes to a desk before the hold.
 *   HUB_BIN=dist/studio-agent node --test ext/audio/test/routing-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk as startOsc } from './fake-osc.mjs';
import { startSq } from './fake-sq.mjs';
import { startDesk as startWing } from './fake-wing.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';

async function open(t, type, desk, size) {
  t.after(() => desk.stop());
  const tree = { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'audio/routing' }], activePanel: 't1' };
  const station = await startStation(t, {
    prefix: `studio-routing-${type}-`,
    layout: 'desk',
    ...size,
    seed: { ...deskSeed({ desk: { type, address: desk.address } }), 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree } },
    ready: (bus) => until(async () => (await bus.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const { page } = station;
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  return {
    ...station,
    q,
    shows: (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }),
    click: (selector) => page.eval(`${q(selector)}.click()`),
    text: (selector) => page.eval(`${q(selector)}?.textContent`),
    async hold(selector, ms = 1200) {
      const [x, y] = await page.eval(`(() => { const r = ${q(selector)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      const touch = (what, points) => page.send('Input.dispatchTouchEvent', { type: what, touchPoints: points });
      await touch('touchStart', [{ id: 1, x, y }]);
      await wait(ms);
      await touch('touchEnd', []);
    },
  };
}
const row = (socket) => `.wr-to[data-key="${socket}"]`;
const source = (text) => `.wr-pick .wm-pick[data-key="${text}"]`;
const tab = (key) => `.wr-tabs [data-key="${key}"]`;

test('X32: chosen, sent by one hold, and taken back; blocks and the second set of inputs', { timeout: 60_000, skip }, async (t) => {
  const desk = await startOsc('x32');
  desk.quiet('/bus/03/config/name', 'IEM Vox');
  desk.quiet('/ch/01/config/name', 'Kick');
  for (const [n, raw] of [['01', 1], ['02', 2], ['05', 4], ['07', 6]]) desk.quiet(`/outputs/main/${n}/src`, raw);
  const { page, q, shows, click, text, hold } = await open(t, 'x32', desk, { width: 1100, height: 760 });
  await shows(`document.querySelectorAll('.wr-to').length === 16 && ${q(row(7))}.textContent.includes('IEM Vox')`, 'the outputs');
  assert.equal(await page.eval(`${q('[data-apply]')}.checkVisibility()`), false);
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.wr > .wr-tabs button')].length`), 8);

  // A bus on output 5, and the following ones below it.
  await click(row(5));
  await shows(`${q(tab('BUS'))}.classList.contains('on') && ${q(source('bus/1'))}.classList.contains('on')`, 'what it gets, among its own kind');
  await click(source('bus/2'));
  await shows(`${q(row(5))}.classList.contains('new') && ${q('[data-apply]')}.checkVisibility()`, 'the choice');
  await page.eval(`[...document.querySelectorAll('.wr-title .sc-btn')].find((b) => !b.disabled).click()`);
  await shows(`${q(row(6))}.textContent.includes('IEM Vox') && ${q(row(16))}.textContent.includes('BUS 13')`, 'the run');
  await page.shot('routing-x32');
  await wait(200);
  assert.deepEqual(desk.sets, [], 'nothing is sent by choosing');
  await click('[data-apply]');
  await wait(200);
  assert.deepEqual(desk.sets, [], 'nor by a press');
  assert.match(await text('[data-apply]'), /12/);
  await hold('[data-apply]');
  await until(() => desk.get('/outputs/main/16/src') === 16, { what: 'the last output' });
  assert.deepEqual(['05', '06', '07'].map((n) => desk.get(`/outputs/main/${n}/src`)), [5, 6, 7]);
  assert.ok(desk.sets.every((s) => /^\/outputs\/main\/\d\d\/src$/.test(s.address)));
  await shows(`!${q('[data-apply]')}.checkVisibility() && ${q('[data-undo]')}.checkVisibility() && !document.querySelector('.wr-to.new')`, 'sent');
  await hold('[data-undo]');
  await until(() => ['05', '06', '07', '16'].every((n, i) => desk.get(`/outputs/main/${n}/src`) === [4, 0, 6, 0][i]), { what: 'as before' });
  await shows(`!${q('[data-undo]')}.checkVisibility()`, 'nothing more to take back');

  // A socket's other settings wait too, and a choice the desk has by now is none.
  await click(row(1));
  await page.eval(`(() => { const s = [...document.querySelectorAll('.wr-pick .sf-form select')].find((e) => [...e.options].some((o) => o.text === 'PRE')); s.value = s.options[[...s.options].findIndex((o) => o.text === 'PRE')].value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await shows(`${q(row(1))}.classList.contains('new') && ${q(`${row(1)} .was`)}.textContent.endsWith('Main L · POST')`, 'the tap, and what the desk has');
  assert.equal(desk.get('/outputs/main/01/pos'), 8);
  desk.change('/outputs/main/01/pos', 6);
  await shows(`!${q(row(1))}.classList.contains('new') && !${q('[data-apply]')}.checkVisibility()`, 'nothing left to send');

  // The blocks: choices of another patch stay while this one is looked at.
  await click(row(2));
  await click(tab('CH'));
  await click(source('ch/1'));
  await click(tab('patch/8'));
  await shows(`${q(row('in-1-8'))} && document.querySelectorAll('.wr-to').length === 30 && ${q(`${tab('patch/1')} i`)}.textContent === '1'`, 'the blocks');
  assert.equal(await text(`${row('in-1-8')} b`), 'Inputs 1–8');
  await click(tab('Card'));
  await click(source('Card 1–8'));
  await page.eval(`[...document.querySelectorAll('.wr-title .sc-btn')].find((b) => !b.disabled).click()`);
  await shows(`document.querySelectorAll('.wr-to.new').length === 4`, 'as far as they are alike');
  await page.eval(`${q('.wr-list .sf-form input[type=checkbox]')}.click()`);
  await shows(`/5/.test(${q('[data-apply]')}.textContent) && ${q('.wr-whole.new .was')}?.checkVisibility()`, 'the switch waits with them, and says so');
  await page.shot('routing-blocks');
  await hold('[data-apply]');
  await until(() => desk.get('/config/routing/IN/25-32') === 19 && desk.get('/config/routing/routswitch') === 1, { what: 'the blocks' });
  assert.equal(desk.get('/outputs/main/02/src'), 2, 'the other patch still waits');
  assert.deepEqual(desk.unknown, []);
  assert.deepEqual(page.errors(), []);
});

test('Wing: a source of two parts, on a phone; an SQ has no routing to show', { timeout: 60_000, skip }, async (t) => {
  const desk = await startWing();
  for (const [n, group, input] of [[1, 'MAIN', 1], [2, 'MAIN', 2], [3, 'BUS', 6]]) desk.quiet(`/io/out/LCL/${n}/grp`, group), desk.quiet(`/io/out/LCL/${n}/in`, input);
  const { page, bus, q, shows, click, hold } = await open(t, 'wing', desk, { width: 390, height: 780 });
  await shows(`document.querySelectorAll('.wr-to').length === 8 && ${q(row(3))}.textContent.includes('IEM Vox R')`, 'the outputs by the names of what they get');
  assert.equal(await page.eval(`${q(row(1))}.textContent.includes('Main LR L')`), true);
  await click(row(4));
  await click(tab('BUS'));
  await shows(`document.querySelectorAll('.wm-pick').length === 32`, 'both sides of sixteen buses');
  await click(source('BUS 7'));
  await shows(`${q(row(4))}.textContent.includes('IEM Gtr L')`, 'the choice');
  await page.shot('routing-phone');
  assert.equal(await page.eval(`document.documentElement.scrollWidth <= innerWidth`), true);
  desk.sets.length = 0;
  await hold('[data-apply]');
  await until(() => desk.get('/io/out/LCL/4/grp') === 'BUS', { what: 'the output' });
  assert.deepEqual(desk.sets.map((s) => [s.path, s.value]), [['/io/out/LCL/4/in', 7], ['/io/out/LCL/4/grp', 'BUS']]);

  // A patch that is only a switch.
  await click(tab('patch/12'));
  await shows(`${q('.wr-list .sf-form input[type=checkbox]')} && !${q('.wr-pick')}.checkVisibility()`, 'the inputs');

  const sq = await startSq();
  t.after(() => sq.stop());
  await bus.kv.put('channel/audio/desk', { type: 'sq', address: sq.address }, { merge: true });
  await shows(`!document.querySelector('.wr')?.checkVisibility() && /routing|smerovanie/.test(document.body.textContent)`, 'the reason');
  assert.deepEqual(page.errors(), []);
});
