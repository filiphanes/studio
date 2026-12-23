/**
 * A rig of 16 LED bars (18 RGBWAUV cells each, 1728 channels) in headless Chromium against a real hub and dmx-host: a
 * preset recalled and stored as a cue holds every cell, an effect runs along the cells, a group outlives the ends of
 * its range, and many values are one request with one message.
 *   HUB_BIN=dist/studio-agent node --test ext/dmx/test/large-rig.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { startStation } from '../../playout/test/helpers/browser-harness.mjs';
import { CHROME, until } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.3, split('s1', 'vertical', 0.5, pane('p1', 'dmx/groups'), pane('p2', 'dmx/presets')), split('s2', 'vertical', 0.6, pane('p3', 'dmx/output'), pane('p4', 'dmx/programmer')));
const BARS = 16;
const CELLS = 18;
const [RED, GREEN, BLUE] = [2, 3, 4];
const bars = Object.fromEntries(Array.from({ length: BARS }, (_, i) => [`dmx/fixture/${i + 1}`, { name: `Bar ${i + 1}`, fixtureType: 4, universe: 1 + (i >> 2), address: 1 + (i % 4) * 108 }]));
const rig = Object.fromEntries(Object.entries(demo).filter(([k]) => /^(family|channel-type|fixture-type)\//.test(k)).map(([k, v]) => [`dmx/${k}`, v]));
const row = { group: 1, channelType: RED, curve: 'sine', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0.5, rate: 1, phase: 0, offset: 1, direction: 'forward', buddying: 1, wings: 1, swing: 0 };

test('16 LED bars: every cell takes the preset, the cue and the effect', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-large-',
    layout: 'desk',
    width: 1500,
    height: 800,
    seed: {
      'config/ext/dmx': { enabled: true },
      'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree },
      ...rig,
      ...bars,
      'dmx/group/1': { name: 'Bars', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: BARS }] },
      'dmx/preset/1': { name: 'Warm', values: [[RED, 1], [GREEN, 0.4], [BLUE, 0.2]].map(([channelType, value]) => ({ channelType, value })) },
      'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
      'dmx/effect/1': { name: 'Wave', master: 0, speedHz: 0.5, rows: [row] },
    },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what, timeout = 8000) => until(() => page.eval(js), { timeout, interval: 30, what });
  const middle = (js) => page.eval(`(() => { const r = ${js}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const tile = (name) => `[...document.querySelectorAll('.sc-tile')].find((e) => e.textContent.includes('${name}'))`;
  const click = async (js) => (await sees(`!!${js}`, js), page.click(...(await middle(js))));
  const programmer = () => bus.kv.fetchAll('dmx/programmer/**');
  /** The values of a channel type (its place in the cell) of the 72 cells shown: universe 1. */
  const shown = (at) => page.eval(`[...document.querySelectorAll('.dmx-out-grid > i')].filter((c) => c.dataset.ch <= 432 && (c.dataset.ch - 1) % 6 === ${at}).map((c) => Number(c.textContent) || 0)`);
  const toasts = () => page.eval(`[...document.querySelectorAll('.toast')].map((e) => e.textContent)`);
  const grid = `document.querySelector('.tb-btn[title="Grid of values"]')`;

  // One click programs 16 × 18 cells × 3 colours.
  await click(grid);
  await click(tile('Bars'));
  await click(tile('Warm'));
  await until(async () => (await programmer()).size === BARS * CELLS * 3, { what: 'every cell programmed' }).catch(async (err) => assert.fail(`${err.message}: ${(await programmer()).size}, ${await toasts()}`));
  await until(async () => (await shown(0)).every((v) => v === 255) && (await shown(1)).every((v) => v === 102), { what: 'every cell in the output' });
  assert.deepEqual(await toasts(), []);
  await page.shot('large-preset');

  // Stored as a cue it is all there, and plays without the programmer.
  const values = [...(await programmer())].map(([k, value]) => [...k.split('/').slice(2).map(Number), value]).map(([fixtureId, subId, channelType, value]) => ({ fixtureId, subId, channelType, value }));
  await bus.kv.put('dmx/cue/1/1', { name: 'Warm', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values });
  await click(`[...document.querySelectorAll('.pane-toolbar button')].find((b) => b.textContent.trim() === 'Clear')`);
  await until(async () => (await programmer()).size === 0 && (await shown(0)).every((v) => v === 0), { what: 'a dark rig' });
  await bus.kv.put('dmx/cuelist/1/current', 1);
  await until(async () => (await shown(0)).every((v) => v === 255) && (await shown(2)).every((v) => v === 51), { what: 'the cue on every cell' });
  await bus.kv.put('dmx/cuelist/1/current', 0);

  // The effect is a wave along the cells: neighbours differ a little, all of them move.
  await bus.kv.put('dmx/effect/1/level', 1);
  await until(async () => new Set(await shown(0)).size > 25, { what: 'a wave over the cells' }).catch(async (err) => assert.fail(`${err.message}: ${await shown(0)}`));
  assert.ok((await shown(1)).every((v) => v === 0), 'only the red of it');
  await page.shot('large-effect');

  // Without the fixtures at the ends of its range the group still has the rest, and the effect runs on.
  await bus.kv.delete('dmx/fixture/1');
  await bus.kv.delete(`dmx/fixture/${BARS}`);
  await sees(`${tile('Bars')}.querySelector('.sc-tile-sub').textContent === '${BARS - 2}'`, 'the group without its ends');
  await until(async () => (await shown(0)).slice(0, CELLS).every((v) => v === 0) && new Set((await shown(0)).slice(CELLS)).size > 15, { what: 'the effect on the rest' });

  // A drag over the rig: the first step goes out, the ones made meanwhile are one request, a refusal is one message.
  const calls = await page.eval(`(async () => {
    const { programmerWriter } = await import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\\/dmx\\/lib\\/ui\\.js/.test(n)));
    const calls = [], toasts = [];
    let refuse = false;
    const request = async (key, { values }) => { calls.push([key, values]); await new Promise((r) => setTimeout(r, 30)); if (refuse) throw new Error('full'); };
    const program = programmerWriter({ bus: { request }, t: (k, p) => k + ' ' + p.error, toast: (m) => toasts.push(m) });
    const drag = () => Promise.all([0.1, 0.2, 0.3, 7].map((v) => program(['1/1/2', '1/2/2'].map((k) => [k, v])).then(() => {})));
    await drag();
    await program([['1/1/2', null]]);
    refuse = true;
    await drag();
    return { calls, toasts };
  })()`);
  assert.deepEqual(calls, {
    calls: [['dmx/@program', { '1/1/2': 0.1, '1/2/2': 0.1 }], ['dmx/@program', { '1/1/2': 1, '1/2/2': 1 }], ['dmx/@program', { '1/1/2': null }], ['dmx/@program', { '1/1/2': 0.1, '1/2/2': 0.1 }]],
    toasts: ['programmer.failed full'],
  });
});
