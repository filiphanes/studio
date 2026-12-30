/**
 * The mark in the corner of a control whose value is held (public/held.js badge), in headless Chromium: the faders of the playout's
 * Audio panel, held by a cue of the Rundown, and those of the lighting's Playback.
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/held-badge.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { startStation } from './helpers/station.mjs';
import { CHROME, until } from './helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const VOLUME = 'playout/main/layer/20/volume';

test('a mark comes and goes with what holds the fader, and its menu ends it', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-held-badge-',
    layout: 'desk',
    width: 1100,
    height: 560,
    seed: {
      'config/ext/playout': { enabled: true },
      'config/ext/dmx': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: { type: 'split', id: 's', direction: 'horizontal', ratio: 0.6, a: pane('p1', 'playout/audio'), b: pane('p2', 'dmx/playback') } },
      'channel/playout/main': { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true },
      [VOLUME]: 0,
      'playout/main/layer/20/label': 'Music',
      'playout/main/layer/10/label': 'Host',
      'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
      'rundown/list/show': { name: 'Show' },
      'rundown/active': 'show',
      'rundown/list/show/cues/duck': { title: 'Speech', order: 1, fadeIn: 200, actions: [{ op: 'hold', key: VOLUME, value: -20 }, { op: 'hold', key: 'playout/main/masterMute', value: true }] },
    },
    ready: (b) => Promise.all(['playout', 'rundown'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext }))),
  });
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what });
  const mark = (within) => `document.querySelector(${JSON.stringify(`${within} .sc-held:not([hidden])`)})`;
  const [music, host, master, lights] = ['.ap-row[data-layer="20"]', '.ap-row[data-layer="10"]', '.ap-master', '.dmx-pb-faders'];
  await shows(`!!document.querySelector('${music}') && !!document.querySelector('${lights} sc-fader')`, 'both panels');
  assert.equal(await page.eval(`!!${mark('body')}`), false);

  await bus.kv.put('rundown/cue', 'duck');
  await until(async () => (await bus.kv.fetch(VOLUME)) === -20, { what: 'the layer down' });
  await shows(`${mark(music)}?.title === 'Held by Speech' && ${mark(master)}?.title === 'Held by Speech' && !${mark(host)}`, 'the marks');
  // The lighting engine's record, as it writes it.
  await bus.kv.store('held/dmx/cuelist/1/level', { under: 1, by: ['rundown/show.duck'] });
  await shows(`document.querySelectorAll('${lights} .sc-held:not([hidden])').length === 1`, 'the mark of the level');
  await page.shot('held-badge');
  await bus.kv.store('held/dmx/cuelist/1/level', undefined);
  await shows(`!${mark(lights)}`, 'it goes');

  await page.eval(`${mark(music)}.click()`);
  await shows(`document.querySelectorAll('.picker-item').length === 3`, 'the menu');
  await page.eval(`[...document.querySelectorAll('.picker-item')].at(-1).click()`);
  await shows(`!${mark('body')}`, 'all of them gone');
  await until(async () => (await bus.kv.fetch(VOLUME)) === 0 && !(await bus.kv.fetch('playout/main/masterMute').catch(() => null)), { what: 'both back' });
});

test('tables and headers show it too: a layer, a lighting group, the media channel', { timeout: 60_000, skip }, async (t) => {
  const by = ['rundown/show.duck'];
  const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
  const { page, bus } = await startStation(t, {
    prefix: 'studio-held-tables-',
    layout: 'desk',
    width: 1200,
    height: 600,
    seed: {
      'config/ext/playout': { enabled: true },
      'config/ext/dmx': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree: split('s', 'vertical', 0.5, pane('p1', 'playout/layers'), split('s2', 'horizontal', 0.5, pane('p2', 'dmx/groups'), pane('p3', 'media/player'))) },
      'channel/playout/main': { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true },
      'channel/media/program': { name: 'Main screen', order: 1 },
      [VOLUME]: -12.5,
      'playout/main/layer/20/label': 'Music',
      'playout/main/layer/10/label': 'Host',
      'dmx/group/1': { name: 'Front', lines: [] },
      'dmx/group/2': { name: 'Back', lines: [] },
    },
    ready: (b) => Promise.all(['playout', 'media'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 30_000, what: ext }))),
  });
  const shows = (js, what) => until(() => page.eval(js), { timeout: 10_000, interval: 50, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await page.eval(`[...document.querySelectorAll('.sc-held:not([hidden]), .is-held')].map((x) => x.className + ' ' + x.title)`))}`));
  const marks = (within) => `document.querySelectorAll(${JSON.stringify(`${within} .sc-held:not([hidden])`)}).length`;
  const table = `[...document.querySelectorAll('.pane .tb-btn')].find((b) => b.title === 'Table view')`;
  await shows(`document.querySelectorAll('.pl-row').length === 2 && !!${table} && !!document.querySelector('.md-play')`, 'the panels');
  await page.eval(`${table}.click()`);
  await shows(`document.querySelectorAll('.sf-knob').length === 2`, 'the masters of the groups');
  assert.equal(await page.eval(`${marks('body')} + document.querySelectorAll('.is-held').length`), 0);

  await bus.kv.put('media/program/file', '/files/ograf/media/clip.webm'); // a channel with nothing on it has no volume to show
  const held = [VOLUME, 'playout/main/layer/10/on', 'dmx/group/2/master', 'media/program/volume', 'media/program/blank'];
  await bus.kv.store('playback/rundown/show.duck', { name: 'Speech', band: 'cue', startedAt: Math.round(bus.now()), then: [] });
  for (const key of held) await bus.kv.store(`held/${key}`, { under: 1, by });
  await shows(`${marks('.pl-row[data-layer="20"] .pl-vol')} === 1 && ${marks('.pl-row[data-layer="10"] .pl-on')} === 1 && ${marks('.sf-knob')} === 1 && document.querySelectorAll('.is-held').length === 2`, 'the marks');
  assert.equal(await page.eval(`${marks('.pl-row')}`), 2, 'no other one in the layers');
  assert.match(await page.eval(`document.querySelector('.is-held').title`), /\nHeld by Speech$/);
  await page.shot('held-tables');
  // A button has the menu under the right button of the mouse.
  const [x, y] = await page.eval(`(() => { const r = [...document.querySelectorAll('.is-held')].at(-1).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await page.click(x, y, 'right');
  await shows(`document.querySelectorAll('.picker-item').length === 3`, 'the menu');
  await page.key('Escape');

  for (const key of held) await bus.kv.store(`held/${key}`, undefined);
  await shows(`${marks('body')} + document.querySelectorAll('.is-held').length === 0`, 'all gone');
  assert.deepEqual(page.errors(), []);
});
