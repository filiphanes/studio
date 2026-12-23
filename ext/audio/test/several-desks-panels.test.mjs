/**
 * Two desks on one screen, in Chromium: a WING on loopback and a mix of the real Playout backend, each in its own Mixer panel; and a
 * WING with an X32 in panels that share an area.
 *
 *   HUB_BIN=dist/studio-agent [CHROME_BIN=…] [SHOTS=<dir>] node --test ext/audio/test/several-desks-panels.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk as startOsc } from './fake-osc.mjs';
import { startDesk } from './fake-wing.mjs';
import { deskSeed, near } from './hub.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel, state) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, ...(state && { state }) }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s1', 'vertical', 0.5, split('s2', 'horizontal', 0.62, pane('p1', 'audio/mixer', { channel: 'foh' }), pane('p2', 'audio/mixer', { channel: 'mix' })), split('s3', 'horizontal', 0.7, pane('p3', 'audio/channel'), pane('p4', 'audio/mix')));

test('a WING and a Playout mix side by side: each fader its own desk, and the Channel panel goes where the strip is', { timeout: 120_000, skip }, async (t) => {
  const wing = await startDesk();
  t.after(() => wing.stop());
  const { page, bus } = await startStation(t, {
    prefix: 'studio-audio-several-',
    layout: 'both',
    width: 1700,
    height: 1050,
    seed: {
      ...deskSeed({ foh: { type: 'wing', address: wing.address, name: 'WING' }, mix: { type: 'playout', address: 'main', name: 'Playout' } }),
      'config/ext/playout': { enabled: true },
      'channel/playout/main': { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true },
      'playout/main/layer/10/label': 'Host',
      'playout/main/layer/20/label': 'Music',
      'layout/both': { id: 'both', name: 'Both', order: 0, tree },
    },
    ready: (b) => until(async () => (await Promise.all(['foh', 'mix'].map((id) => b.kv.fetch(`audio/${id}/status`).catch(() => null)))).every((s) => s?.state === 'online'), { timeout: 30_000, what: 'both desks' }),
  });
  const get = (key) => bus.kv.fetch(key).catch(() => undefined);
  const q = (p, selector) => `document.querySelector('[data-pane="${p}"]')?.querySelector(${JSON.stringify(selector)})`;
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const click = (p, selector) => page.eval(`${q(p, selector)}.click()`);
  const title = (p, id) => `${q(p, `[data-strip="${id}"] b`)}?.textContent`;
  const at = async (p, selector) => page.eval(`(() => { const r = ${q(p, selector)}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const touch = (type, points) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
  const desks = (p) => page.eval(`(() => { const s = ${q(p, '.tb-select')}; return [s.value, ...[...s.options].map((o) => o.text)]; })()`);
  const choose = (p, id) => page.eval(`(() => { const s = ${q(p, '.tb-select')}; s.value = '${id}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const menu = (p) => page.eval(`[...${q(p, '.pane-toolbar')}.querySelectorAll('.tb-btn')].find((b) => b.title === 'Mixing desks').click()`);

  await shows(`${title('p1', 'ch/1')} === 'Kick' && ${title('p2', 'ch/10')} === 'Host' && ${title('p2', 'main/1')} === 'Program'`, 'both desks');
  assert.deepEqual([await desks('p1'), await desks('p2')], [['foh', 'WING', 'Playout'], ['mix', 'WING', 'Playout']]);

  // A finger on each: both move at once, and each reaches its own desk only.
  const [a, b] = [await at('p1', '[data-strip="ch/10"] .wf-cap'), await at('p2', '[data-strip="ch/10"] .wf-cap')];
  await touch('touchStart', [[1, ...a], [2, ...b]]);
  for (let i = 1; i <= 10; i++) await touch('touchMove', [[1, a[0], a[1] - i * 6], [2, b[0], b[1] + i * 5]]);
  await touch('touchEnd', []);
  await until(async () => wing.get('/ch/10/fdr') > -100 && (await get('playout/main/layer/10/volume')) < -1, { timeout: 5000, what: 'both levels' });
  await wait(300);
  near(wing.get('/ch/10/fdr'), await get('audio/foh/ch/10/fader'), 0.01, 'the WING');
  assert.equal(await get('playout/main/layer/10/volume'), await get('audio/mix/ch/10/fader'));
  assert.deepEqual([...new Set(wing.sets.map((s) => s.path))], ['/ch/10/fdr']);

  // A name pressed: the Channel panel goes to that desk, and only that strip is marked, though both have a ch/10.
  await click('p2', '[data-strip="ch/10"] .wm-name');
  await shows(`${title('p3', 'ch/10')} === 'Host' && ${q('p3', '.tb-select')}.value === 'mix'`, 'the layer of Playout');
  assert.deepEqual([await page.eval(`${q('p1', '.is-sel')} == null`), await page.eval(`${q('p2', '.is-sel')}.dataset.strip`)], [true, 'ch/10']);
  await click('p1', '[data-strip="ch/10"] .wm-name');
  await shows(`${q('p3', '.tb-select')}.value === 'foh' && !!${q('p3', '[data-section=gate]')}`, 'the channel of the WING');
  assert.deepEqual([await page.eval(`${q('p1', '.is-sel')}.dataset.strip`), await page.eval(`${q('p2', '.is-sel')} == null`)], ['ch/10', true]);
  await page.shot('several-desks');

  // Another desk while a finger still holds a fader of this one: the finger holds nothing any more.
  const before = wing.sets.length;
  const [x, y] = await at('p1', '[data-strip="ch/5"] .wf-cap');
  await touch('touchStart', [[1, x, y]]);
  await choose('p1', 'mix');
  await shows(`${title('p1', 'ch/10')} === 'Host' && !${q('p1', '[data-strip="ch/5"]')}`, 'Playout in the first panel too');
  const held = await get('playout/main/layer/10/volume');
  for (let i = 1; i <= 8; i++) await touch('touchMove', [[1, x, y - i * 8]]);
  await touch('touchEnd', []);
  await wait(300);
  assert.deepEqual([wing.sets.length, await get('playout/main/layer/10/volume')], [before, held], 'nothing went anywhere');
  assert.equal((await page.eval(`[...${q('p1', '.pane-toolbar')}.querySelectorAll('button, select')].map((e) => e.title)`)).filter((one, i, all) => one && all.indexOf(one) !== i).length, 0, 'no control twice in the header');

  // It stays so over a reload, and the panel nobody chose for has not saved where the selection took it.
  await wait(1200);
  await page.eval('window.old = true');
  await page.reload();
  await shows(`!window.old && ${title('p1', 'ch/10')} === 'Host' && ${title('p2', 'ch/10')} === 'Host'`, 'the choice');
  const saved = JSON.stringify((await get('layout/both')).tree);
  assert.match(saved, /"panel":"audio\/mixer","state":\{"channel":"mix"\}.*"panel":"audio\/mixer","state":\{"channel":"mix"\}/);
  assert.doesNotMatch(saved, /"panel":"audio\/channel","state":\{"channel"/);
  await choose('p1', 'foh');
  await shows(`${title('p1', 'ch/1')} === 'Kick'`, 'the WING again');

  // The WING falls silent: its panel says so, and the other goes on.
  wing.freeze();
  await shows(`/No connection/.test(${q('p1', '.wg-banners')}.textContent)`, 'word of it');
  assert.equal(await page.eval(`${q('p2', '.wg-banners')}.textContent`), '');
  await click('p2', '[data-strip="ch/20"] .wg-mute');
  await until(async () => (await get('playout/main/layer/20/mute')) === true, { timeout: 2000, what: 'the mute' });
  wing.thaw();
  await shows(`!${q('p1', '.wg-banners')}.textContent`, 'the WING back');

  // A musician's mix says of which desk it is once two have one.
  await bus.kv.put('audio/foh/layer/anna', { name: 'Anna', order: 1, strips: ['ch/1'], to: 'bus/3' });
  await shows(`${q('p4', '.sc-btn')}?.textContent === 'Anna'`, 'one mix');
  await bus.kv.put('audio/mix/layer/anna', { name: 'Anna', order: 1, strips: [], to: 'bus/3' });
  const mixes = `[...(${q('p4', '.wg')}?.querySelectorAll('.sc-btn') ?? [])]`;
  assert.equal(await page.eval(title('p2', 'ch/10')), 'Host', 'a layer that is added leaves the faders of a mixer as they are');
  await shows(`${mixes}.map((b) => b.textContent).sort().join() === 'Anna · Playout,Anna · WING'`, 'two mixes');
  await page.eval(`${mixes}.find((b) => b.textContent === 'Anna · WING').click()`);
  await shows(`${title('p4', 'bus/3')} !== undefined && ${title('p4', 'ch/1')} === 'Kick'`, 'the mix on the WING');

  // The form comes and goes; a desk is removed by a hold, and its panel shows the other one.
  await menu('p1');
  await shows(`document.querySelectorAll('.picker-item').length === 4`, 'the menu');
  await page.shot('several-desks-menu');
  await page.eval(`document.querySelector('.picker-item').click()`);
  await shows(`${q('p1', '.wg-setup')}.checkVisibility() && !${q('p1', '.wg-desk')}.checkVisibility()`, 'the form');
  await page.shot('several-desks-add');
  await page.eval(`[...${q('p1', '.wg-setup')}.querySelectorAll('.sc-btn')].find((b) => b.textContent === 'Cancel').click()`);
  await shows(`!${q('p1', '.wg-setup')}.checkVisibility() && ${q('p1', '.wm')}.checkVisibility()`, 'the faders again');
  await bus.kv.delete('audio/mix/layer/anna');
  await bus.kv.delete('channel/audio/foh');
  await shows(`${title('p1', 'ch/10')} === 'Host' && ${q('p1', '.tb-select')}.options.length === 1`, 'the one that is left');
  assert.deepEqual([...(await bus.kv.fetchAll('audio/foh/**')).keys()], []);
  await shows(`!${q('p4', '.wm')}`, 'no faders of a desk that is gone');
  assert.deepEqual(page.errors(), [], 'console errors');
});

/** A WING (`foh`) and an X32 (`mon`), and an area that holds a Mixer panel, saved on `desk`, and a Channel panel; `front` is the one seen. */
async function stacked(t, { desk, front }) {
  const [wing, x32] = await Promise.all([startDesk(), startOsc('x32')]);
  t.after(() => Promise.all([wing.stop(), x32.stop()]));
  const tree = { type: 'pane', id: 'p1', tabs: [{ id: 'mixing', panel: 'audio/mixer', state: { channel: desk } }, { id: 'detail', panel: 'audio/channel' }], activePanel: front };
  const { page, bus } = await startStation(t, {
    prefix: 'studio-audio-tabs-',
    layout: 'tabs',
    width: 1200,
    height: 800,
    seed: { ...deskSeed({ foh: { type: 'wing', address: wing.address, name: 'WING' }, mon: { type: 'x32', address: x32.address, name: 'Monitors' } }), 'layout/tabs': { id: 'tabs', name: 'Tabs', order: 0, tree } },
    ready: (b) => until(async () => (await Promise.all(['foh', 'mon'].map((id) => b.kv.fetch(`audio/${id}/status`).catch(() => null)))).every((s) => s?.state === 'online'), { timeout: 30_000, what: 'both desks' }),
  });
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const opened = new Set();
  bus.alive('audio/*/@open/**', (key, alive) => opened[alive ? 'add' : 'delete'](key.split('/').slice(1, 5).join('/')));
  /** The other panel of the area, by the menu beside its name. */
  const tab = async (name) => {
    const item = `[...document.querySelectorAll('.picker-item')].find((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.data === '${name}'))`;
    await page.eval(`document.querySelector('.tab-cycle').click()`);
    await shows(`!!${item}`, name);
    await page.eval(`${item}.click()`);
  };
  return { page, shows, opened, tab };
}

test('a Channel panel behind another one follows to another desk, and asks it for nothing until it is seen', { timeout: 60_000, skip }, async (t) => {
  const { page, shows, opened, tab } = await stacked(t, { desk: 'foh', front: 'detail' });
  await shows(`document.querySelector('.wc-strip .wm-strip')?.dataset.strip === 'ch/1' && document.querySelectorAll('.wc-sec').length > 8`, 'the first channel of the WING');
  await until(() => [...opened].join() === 'foh/@open/ch/1', { what: 'the strip that is open' });

  await tab('Mixer');
  await shows(`document.querySelectorAll('.wm-bank .wm-strip').length === 16`, 'the mixer in front');
  await until(() => opened.size === 0, { what: 'the strip let go of' });
  const desk = `[...document.querySelectorAll('.tb-select')].find((e) => e.checkVisibility() && e.value === 'foh')`;
  await shows(`!!${desk}`, 'the choice of desk');
  await page.eval(`(() => { const s = ${desk}; s.value = 'mon'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await shows(`document.querySelector('.wm-bank [data-strip="ch/3"] b')?.textContent === 'CH 3'`, 'the X32, whose strips have no names');
  await page.eval(`document.querySelector('.wm-bank [data-strip="ch/3"] .wm-name').click()`);
  await wait(500);
  assert.deepEqual([...opened], [], 'nothing is read for a panel nobody sees');
  await tab('Channel');
  await shows(`document.querySelector('.wc-strip .wm-strip')?.dataset.strip === 'ch/3' && [...document.querySelectorAll('.tb-select')].some((e) => e.checkVisibility() && e.value === 'mon') && document.querySelectorAll('.wc-sec').length > 6`, 'the strip of the X32');
  assert.deepEqual([...opened], ['mon/@open/ch/3']);
  assert.deepEqual(page.errors(), [], 'console errors');
});

test('a Channel panel nobody has seen yet opens on the desk of the strip picked meanwhile', { timeout: 60_000, skip }, async (t) => {
  const { page, shows, opened, tab } = await stacked(t, { desk: 'mon', front: 'mixing' });
  await shows(`document.querySelector('.wm-bank [data-strip="ch/5"] b')?.textContent === 'CH 5'`, 'the X32');
  await page.eval(`document.querySelector('.wm-bank [data-strip="ch/5"] .wm-name').click()`);
  await wait(300);
  assert.deepEqual([...opened], []);
  await tab('Channel');
  await shows(`document.querySelector('.wc-strip .wm-strip')?.dataset.strip === 'ch/5' && [...document.querySelectorAll('.tb-select')].some((e) => e.checkVisibility() && e.value === 'mon')`, 'the strip of the X32');
  await until(() => [...opened].join() === 'mon/@open/ch/5', { what: 'only that strip read' });
  assert.deepEqual(page.errors(), [], 'console errors');
});
