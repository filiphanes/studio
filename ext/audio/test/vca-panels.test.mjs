/**
 * VCAs and linked faders on the Mixer and Mutes panels, in headless Chromium against a desk on loopback.
 *   HUB_BIN=dist/studio-agent node --test ext/audio/test/vca-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk } from './fake-osc.mjs';
import { deskSeed } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const tree = { type: 'split', id: 's', direction: 'horizontal', ratio: 0.72, a: pane('p1', 'audio/mixer'), b: pane('p2', 'audio/mutes') };

test('choose the strips, name it, link them; then by touch: one fader moves the others, the VCA all, and a mute', { timeout: 80_000, skip }, async (t) => {
  const desk = await startDesk('x32');
  t.after(() => desk.stop());
  for (const [i, name] of ['Kick', 'Snare', 'Hat', 'Vox 1', 'Vox 2'].entries()) desk.quiet(`/ch/0${i + 1}/config/name`, name), desk.quiet(`/ch/0${i + 1}/mix/fader`, [0.5, 0.625, 0.6, 0.7, 0.7][i]);
  const { page, bus } = await startStation(t, {
    prefix: 'studio-vca-',
    layout: 'desk',
    width: 1400,
    height: 760,
    seed: { ...deskSeed({ desk: { type: 'x32', address: desk.address } }), 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree } },
    ready: (b) => until(async () => (await b.kv.fetch('audio/desk/status').catch(() => null))?.state === 'online', { timeout: 30_000, what: 'the desk' }),
  });
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const click = (selector) => page.eval(`${q(selector)}.click()`);
  const strip = (id, part = '') => `.wm-bank [data-strip="${id}"]${part && ` ${part}`}`;
  const bank = (label) => page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.textContent.trim() === '${label}').click()`);
  const fader = (n) => desk.get(`/ch/0${n}/mix/fader`);
  async function drag(selector, by) {
    const [x, y] = await page.eval(`(() => { const r = ${q(selector)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const touch = (type, points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points });
    await touch('touchStart', [{ id: 1, x, y }]);
    for (const part of [0.1, 0.4, 0.7, 1]) await touch('touchMove', [{ id: 1, x, y: y + by * part }]), await wait(40);
    await touch('touchEnd', []);
    await wait(150);
  }

  await shows(`${q(strip('ch/1', 'b'))}?.textContent === 'Kick'`, 'the mixer');
  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => /^(Layers|Vrstvy)/.test(b.title)).click()`);
  await shows(`[...document.querySelectorAll('.picker-item')].some((e) => /VCAs and linked/.test(e.textContent))`, 'the menu');
  await page.eval(`[...document.querySelectorAll('.picker-item')].find((e) => /VCAs and linked/.test(e.textContent)).click()`);
  await shows(`document.querySelectorAll('.wm-bank .wm-strip').length === 8 && ${q(strip('vca/1', 'b'))}.textContent === 'Choose strips…'`, 'eight empty ones');
  assert.equal(await page.eval(`document.querySelectorAll('.wu-btn[data-strip^="vca"]').length`), 0);

  await click(strip('vca/1', '.wm-name'));
  await shows(`${q('.wm-edit [data-pick="ch/1"]')}?.checkVisibility() && !${q('.wm-edit [data-pick^="vca"]')} && !${q('.wm-bank')}.checkVisibility()`, 'who can be in it');
  for (const n of [1, 2, 3]) await click(`.wm-edit:not([hidden]) [data-pick="ch/${n}"]`); // quicker than the hub answers
  await until(async () => (await bus.kv.fetch('audio/desk/vca/1/strips').catch(() => null))?.length === 3, { what: 'the three' });
  await page.eval(`(() => { const i = ${q('.wm-edit:not([hidden]) input')}; i.value = 'Drums'; i.dispatchEvent(new Event('change')); })()`);
  await click('.wm-edit [data-link=link]');
  await click('.wm-edit [data-link=linkSends]');
  await shows(`${q('.wm-edit [data-link=linkSends]')}.getAttribute('aria-pressed') === 'true' && ${q('.wm-edit [data-link=link]')}.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('.wm-edit .wm-pick.on').length === 3`, 'linked');
  await page.shot('vca-edit');
  assert.deepEqual(desk.sets, [], 'none of this moves a fader');
  await page.eval(`[...document.querySelectorAll('.wm-edit:not([hidden]) .sc-btn')].at(-1).click()`);
  await shows(`${q(strip('vca/1', 'b'))}.textContent === 'Drums' && ${q(strip('vca/1'))}.checkVisibility()`, 'its name');

  // One of the linked faders.
  await bank('1–16');
  await shows(`${q(strip('ch/2', 'i.linked'))}?.textContent === 'V1' && !${q(strip('ch/4', '.wm-name i'))}`, 'the marks');
  assert.equal(await page.eval(`(() => { const e = ${q(strip('ch/2', '.wm-name'))}; const [head, name, small] = [e, e.querySelector('b'), e.querySelector('small')].map((x) => x.getBoundingClientRect()); return name.top >= head.top && small.bottom <= head.bottom && small.height < 14; })()`), true, 'the name stays in sight beside them');
  await drag(strip('ch/2', '.wf'), 40);
  await until(() => fader(2) < 0.6, { what: 'the fader held' });
  await wait(200);
  const db = (raw) => (raw >= 0.5 ? raw * 40 - 30 : raw >= 0.25 ? raw * 80 - 50 : raw * 160 - 70);
  const moved = db(fader(2)) + 5;
  assert.ok(moved < -1, `${moved}`);
  assert.ok(Math.abs(db(fader(1)) + 10 - moved) < 0.15 && Math.abs(db(fader(3)) + 6 - moved) < 0.15, 'the others by as much');
  assert.equal(fader(4), 0.7, 'nobody else');
  await page.shot('vca-linked');

  // Their sends to a bus, in the same strips.
  const send = (n) => desk.get(`/ch/0${n}/mix/03/level`);
  for (const [n, raw] of [[1, 0.6], [2, 0.7], [4, 0.7]]) desk.change(`/ch/0${n}/mix/03/level`, raw);
  await page.eval(`(() => { const s = [...document.querySelectorAll('.pane-toolbar select')].find((e) => [...e.options].some((o) => o.value === 'bus/3')); s.value = 'bus/3'; s.dispatchEvent(new Event('change')); })()`);
  await shows(`${q('.wm-target')}?.checkVisibility() && ${q(strip('ch/2', 'i.linked'))}?.textContent === 'V1' && !${q(strip('ch/4', '.wm-name i'))}`, 'the marks of the sends');
  await wait(200);
  const before = [1, 2, 3].map(fader);
  await drag(strip('ch/2', '.wf'), 40);
  await until(() => send(2) < 0.68, { what: 'the send held' });
  await wait(200);
  assert.ok(Math.abs(db(send(2)) - db(send(1)) - 4) < 0.2, `${db(send(2))} and ${db(send(1))}`);
  assert.deepEqual([send(3), send(4), [1, 2, 3].map(fader)], [0, 0.7, before], 'no other strip and no main fader');
  await page.shot('vca-sends');
  await page.eval(`(() => { const s = [...document.querySelectorAll('.pane-toolbar select')].find((e) => [...e.options].some((o) => o.value === 'bus/3')); s.value = ''; s.dispatchEvent(new Event('change')); })()`);

  // The VCA itself, and its mute on the other panel.
  await bank('VCA');
  await drag(strip('vca/1', '.wf'), 60);
  await until(() => db(fader(2)) + 5 < moved - 2, { what: 'all of them' });
  assert.ok(Math.abs(db(fader(1)) - db(fader(2)) + 5) < 0.15);
  await shows(`${q('.wu-btn[data-strip="vca/1"] b')}?.textContent === 'Drums'`, 'its button in Mutes');
  await click('.wu-btn[data-strip="vca/1"]');
  await until(() => [1, 2, 3].every((n) => desk.get(`/ch/0${n}/mix/on`) === 0), { what: 'the mute' });
  assert.equal(desk.get('/ch/04/mix/on'), 1);
  await shows(`${q(strip('vca/1', '.wg-mute'))}.classList.contains('on')`, 'the same state on the strip');
  await page.shot('vca-bank');
  assert.deepEqual(desk.unknown, []);
  assert.deepEqual(page.errors(), []);
});
