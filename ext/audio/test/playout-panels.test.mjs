/**
 * A mix of Playout on the Mixer and Channel panels, in headless Chromium against the real Playout backend; Playout's own Audio panel
 * stands beside them. The Find button is never pressed here: it broadcasts.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/playout-panels.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s1', 'vertical', 0.48, split('s2', 'horizontal', 0.55, pane('p1', 'audio/mixer'), pane('p3', 'playout/audio')), split('s3', 'horizontal', 0.72, pane('p2', 'audio/channel'), pane('p4', 'audio/mutes')));
const mix = (name, order) => ({ name, order, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: order === 0 });

test('press the mix, then mix it: faders, mutes, an equaliser by touch, and a layer that comes while a fader is held', { timeout: 100_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-audio-playout-',
    layout: 'mix',
    width: 1500,
    height: 1000,
    seed: {
      'config/ext/audio': { enabled: true },
      'config/ext/playout': { enabled: true },
      'channel/playout/main': mix('Program', 0),
      'channel/playout/aux': mix('Aux', 1),
      'playout/main/layer/10/label': 'Host',
      'playout/main/layer/10/producer': { type: 'color', color: '#203040' },
      'playout/main/layer/20/label': 'Music',
      'playout/main/layer/20/volume': -10,
      'playout/main/layer/20/producer': { type: 'color', color: '#402030' },
      'layout/mix': { id: 'mix', name: 'Mix', order: 0, tree },
    },
    ready: (b) => until(async () => (await b.request('audio/@discover', { here: true }).catch(() => null))?.desks.length === 2, { timeout: 30_000, what: 'the mixes' }),
  });
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const holds = (key, test, what = key) => until(async () => test(await bus.kv.fetch(key).catch(() => undefined)), { timeout: 10_000, interval: 25, what });
  const click = (selector) => page.eval(`${q(selector)}.click()`);
  const strip = (id, part = '') => `[data-strip="${id}"]${part && ` ${part}`}`;
  const touch = (type, points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
  const middle = async (selector) => page.eval(`(() => { const e = ${q(selector)}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);

  // No desk is set: the mixes of this hub are there to be pressed, without anything being asked of the network.
  // Each of the three panels lists them, and fills its list when it is ready: this is the Mixer's.
  const mixes = '[data-pane="p1"] .wg-setup .wg-found';
  await shows(`${q(mixes)}?.checkVisibility() && ${q(mixes)}.querySelectorAll('.sc-btn').length === 2 && /Program · Playout · main.*Aux · Playout · aux/.test(${q(mixes)}.textContent)`, 'the mixes of this hub');
  await page.shot('playout-desk-setup');
  await click(`${mixes} .sc-btn`);
  assert.deepEqual(await until(() => bus.kv.fetch('channel/audio/playout-program'), { what: 'the desk' }), { name: 'Playout Program', order: 0, type: 'playout', address: 'main' });

  await shows(`${q(strip('ch/20', 'b'))}?.textContent === 'Music' && ${q(strip('ch/10', 'b'))}?.textContent === 'Host' && ${q(strip('main/1', 'b'))}?.textContent === 'Program'`, 'its strips');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.wm-bank .wm-strip')].map((e) => e.dataset.strip)`), ['ch/10', 'ch/20']);
  await shows(`${q(strip('ch/20', '.wg-db'))}.textContent === '-10.0'`, 'its level');
  // What it has not is not there: scenes, a send target.
  assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].filter((b) => /Scenes/.test(b.title) && b.checkVisibility()).length`), 0);

  await shows(`/no mute groups/.test(${q('.wu')}.textContent)`, 'the Mutes panel says why it is empty');

  // A fader held while a layer comes: it stays held, and goes on moving.
  const fader = strip('ch/20', '.wf');
  const [x, y] = await middle(`.wm-bank ${fader}`);
  await touch('touchStart', [[1, x, y]]);
  for (const by of [10, 20, 30]) await touch('touchMove', [[1, x, y + by]]), await wait(30);
  await holds('playout/main/layer/20/volume', (db) => db < -12);
  await bus.kv.put('playout/main/layer/15/volume', -3);
  await shows(`[...document.querySelectorAll('.wm-bank .wm-strip')].map((e) => e.dataset.strip).join() === 'ch/10,ch/15,ch/20'`, 'the new strip in its place');
  assert.equal(await page.eval(`${q(`.wm-bank ${fader}`)}.classList.contains('held')`), true, 'the fader is held still');
  const held = await bus.kv.fetch('playout/main/layer/20/volume');
  for (const by of [50, 70, 90]) await touch('touchMove', [[1, x, y + by]]), await wait(30);
  await touch('touchEnd', []);
  await holds('playout/main/layer/20/volume', (db) => db < held - 3, 'the fader moved on');

  // The mute of a strip and of the main; Playout's own panel says the same.
  await click(`.wm-bank ${strip('ch/10', '.wg-mute')}`);
  await holds('playout/main/layer/10/mute', (on) => on === true);
  await shows(`${q('.ap-row[data-layer="10"] [data-audio-mute]')}.getAttribute('aria-pressed') === 'true'`, 'muted in Playout too');
  await click('.ap-master [data-audio-mute]');
  await shows(`${q(strip('main/1', '.wg-mute'))}.textContent === 'Muted'`, 'the main muted from there');
  await click('.ap-master [data-audio-mute]');
  // A layer that is switched off is silent for that reason, not because of a group.
  await bus.kv.put('playout/main/layer/15/on', false);
  await shows(`${q(strip('ch/15', '.wg-mute'))}.textContent === 'Layer off'`, 'why it is silent');

  // Meters.
  await bus.kv.put('playout/main/layer/15/on', true);
  await until(async () => {
    bus.publish('playout/main/@meter', new Uint8Array([200, 200, 0, 0, 150, 150, 0, 0, 220, 220, 0, 0]));
    return page.eval(`[...document.querySelectorAll('.wm-bank ${strip('ch/20', '.wf-meter')} i')].at(-1).style.transform === 'scaleY(${0.5875})'`);
  }, { timeout: 10_000, interval: 50, what: 'the meter of the second' });

  // The channel: its sections, and a band dragged on the curve while the layers change beside it.
  await click(`.wm-bank ${strip('ch/20', '.wm-name')}`);
  await shows(`${q('.wc-strip')}?.textContent.includes('Music') && ${q('[data-section="eq"] .wc-band')}?.checkVisibility()`, 'the channel');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.wc-grid [data-section]')].map((e) => e.dataset.section)`), ['gate', 'dyn', 'eq', 'setup']);
  const untranslated = await page.eval(`[...document.querySelectorAll('.wc-grid .sf-form label, .wc-grid .sf-label')].map((e) => e.textContent.trim()).filter((s) => /^[a-z]|\\./.test(s))`);
  assert.deepEqual(untranslated, []);
  await click('[data-section="eq"] .wc-switch');
  await holds('playout/main/layer/20/eq', (eq) => eq?.enabled === true);
  const [bx, by] = await middle('[data-section="eq"] .wc-band[data-band="3"]');
  await touch('touchStart', [[1, bx, by]]);
  for (const up of [10, 20, 30]) await touch('touchMove', [[1, bx + up, by - up]]), await wait(30);
  await bus.kv.put('playout/main/layer/17/volume', 0);
  await shows(`!!${q(strip('ch/17'))}`, 'another strip');
  for (const up of [40, 50, 60]) await touch('touchMove', [[1, bx + up, by - up]]), await wait(30);
  await touch('touchEnd', []);
  await holds('playout/main/layer/20/eq', (eq) => eq.bands[2].enabled && eq.bands[2].type === 'peaking' && eq.bands[2].gain > 8 && eq.bands[2].frequency > 2100, 'the band all the way');
  await page.shot('playout-desk');

  await click(strip('main/1', '.wm-name'));
  await shows(`${q('[data-section="loudness"]')}?.checkVisibility()`, 'the loudness processor');
  assert.match(await page.eval(`${q('[data-section="loudness"]')}.textContent`), /EBU R128.*Speech/s);
  await click('[data-section="loudness"] .wc-switch');
  await holds('playout/main/masterProcessor', (rec) => rec?.enabled === true);
  assert.equal(await page.eval(`!!${q('[data-section="setup"]')}`), false, 'no empty section: the name of a mix is given in Playout');
  await page.shot('playout-desk-main');

  // The layer that is open goes away: the panel opens another, and nothing of it stays.
  await click(`.wm-bank ${strip('ch/17', '.wm-name')}`);
  await shows(`${q('.wc-strip .wm-strip')}.dataset.strip === 'ch/17'`, 'the one that goes');
  await bus.request('playout/@command/clear', { channel: 'main', layer: 17 });
  await shows(`${q('.wc-strip .wm-strip')}.dataset.strip !== 'ch/17' && !${q('.wm-bank [data-strip="ch/17"]')}`, 'another one open');

  // The other mix, added by the menu: this panel shows it, with its own strips, and the others stay where they are.
  await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Mixing desks').click()`);
  await page.eval(`document.querySelector('.picker-item').click()`);
  await shows(`[...document.querySelectorAll('.wg-setup .wg-found .sc-btn')].filter((b) => b.checkVisibility()).length === 1`, 'the mix that is no desk yet');
  await page.eval(`[...document.querySelectorAll('.wg-setup .wg-found .sc-btn')].find((b) => b.checkVisibility()).click()`);
  await shows(`${q(strip('main/1', 'b'))}?.textContent === 'Aux' && !${q('.wm-bank [data-strip^="ch/"]')}`, 'the other mix');
  assert.equal(await page.eval(`${q('.wc-strip .wm-strip')}.dataset.strip.startsWith('ch/')`), true, 'the channel of the first');
  // In Slovak on a narrow screen: nothing is cut off.
  await page.eval(`(() => { const s = [...document.querySelectorAll('.tb-select')].find((e) => e.value === 'playout-aux'); s.value = 'playout-program'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await shows(`${q('.wm-bank [data-strip="ch/10"]')} !== null`, 'the first again');
  await wait(1200); // the layout is saved
  await page.eval(`localStorage.setItem('studio.lang', 'sk')`);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.reload');
  await bus.kv.put('playout/main/layer/15/on', false);
  await shows(`${q('.wm-bank [data-strip="ch/15"] .wg-mute')}?.textContent === 'Vrstva vyp.'`, 'in Slovak');
  assert.equal(await page.eval(`[...document.querySelectorAll('.wm-bank .wg-mute, .ap-mute')].some((b) => b.scrollWidth > b.clientWidth)`), false, 'the buttons hold their words');
  await page.shot('playout-desk-sk');
  assert.deepEqual(page.errors(), [], 'console errors');
});
