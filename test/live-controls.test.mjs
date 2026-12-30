/**
 * What the Inspector makes from a manifest alone (public/live-controls.js), in a browser: the buttons, switches and values of a
 * channel whose extension has no editor of its own, and of an OGraf source beside its own editor.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/live-controls.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CHROME, until, wait } from './helpers/browser-harness.mjs';
import { startStation } from './helpers/station.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const beside = (panel, state) => ({ type: 'split', id: 's', direction: 'horizontal', ratio: 0.6, a: pane('p1', panel, state), b: pane('p2', 'shell/inspector') });
const running = (id) => (bus) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: `${id} running` });
const live = `document.querySelector('.live-controls')`;
const offered = (page) => page.eval(`[...${live}.querySelectorAll('[data-command], [data-live], .sc-field-label')].filter((e) => e.checkVisibility()).map((e) => e.dataset.command ?? e.dataset.live ?? e.textContent)`);
const pressed = (page, name, want) => until(() => page.eval(`${live}.querySelector('[data-live="${name}"] .sc-btn').getAttribute('aria-pressed') === '${want}'`), { what: `${name} ${want}` });

test('a media channel is operated from its declaration', { timeout: 60_000, skip }, async (t) => {
  const { bus, page } = await startStation(t, {
    prefix: 'studio-live-media-',
    layout: 'live',
    seed: { 'config/ext/media': { enabled: true }, 'layout/live': { id: 'live', name: 'Live', order: 0, tree: beside('shell/channels') }, 'channel/media/main': { name: 'Playback', order: 0 }, 'media/main/volume': 80 },
    ready: running('media'),
  });
  const holds = (key, want) => until(async () => (await bus.kv.fetch(`media/main/${key}`)) === want, { what: `${key} at ${want}` });
  const row = `document.querySelector('[title="channel/media/main"]')`;
  await until(() => page.eval(`!!${row}`), { timeout: 20_000, what: 'the channel' });
  await page.eval(`${row}.click()`);
  await until(() => page.eval(`!!${live}`), { what: 'the live controls' });
  assert.deepEqual((await offered(page)).sort(), ['Content', 'File', 'In point', 'Out point', 'Speed', 'Volume', 'blank', 'loop', 'media.restart', 'paused'].sort());
  assert.ok(await page.eval(`!!document.querySelector('.sc-inspector .sf-form input[id$="-name"]')`), 'the record has its form below');
  await until(() => page.eval(`${live}.querySelector('input[id$="-volume"]').closest('.sf-slider').textContent.includes('80')`), { what: 'the volume as it is' });

  const loop = `${live}.querySelector('[data-live="loop"] .sc-btn')`;
  await page.eval(`${loop}.focus(), ${loop}.click()`);
  await holds('loop', true);
  await pressed(page, 'loop', true);
  assert.ok(await page.eval(`document.activeElement === ${loop}`), 'the switch keeps the focus');
  await bus.kv.put('media/main/loop', false); // from another station
  await pressed(page, 'loop', false);
  await page.shot('live-media');

  // A value that follows another one is locked, and its menu lets it go.
  await page.eval(`${loop}.parentElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 900, clientY: 100 }))`);
  await until(() => page.eval(`[...document.querySelectorAll('.picker-item')].some((e) => e.textContent.includes('Copy address'))`), { what: 'the menu of a switch' });
  await page.key('Escape');
  const rule = { name: 'Loop it', in: { on: 'media/main/blank' }, then: [{ to: 'media/main/loop', from: 'on' }] };
  await bus.kv.put('logic/rule/lp', rule);
  await until(() => page.eval(`${loop}.disabled && ${loop}.title === 'ƒ Loop it'`), { what: 'the switch that a rule drives' });
  await bus.kv.delete('logic/rule/lp');
  await until(() => page.eval(`!${loop}.disabled`), { what: 'the switch again' });
  assert.deepEqual(page.errors(), []);
});

/** A graphic of three steps. */
async function writeGraphic(home) {
  const dir = path.join(home, 'files', 'ograf', 'graphics', 'test', 'steps');
  await fsp.mkdir(dir, { recursive: true });
  const manifest = { id: 'steps', name: 'Steps', main: 'graphic.mjs', supportsRealTime: true, supportsNonRealTime: false, stepCount: 3, schema: { type: 'object', properties: { title: { type: 'string', title: 'Title' } } } };
  await fsp.writeFile(path.join(dir, 'steps.ograf.json'), JSON.stringify(manifest));
  await fsp.writeFile(path.join(dir, 'graphic.mjs'), 'export default class extends HTMLElement {}');
}

test('an OGraf source is shown, hidden, named and stepped from its declaration', { timeout: 60_000, skip }, async (t) => {
  const { bus, page } = await startStation(t, {
    prefix: 'studio-live-ograf-',
    layout: 'live',
    seed: { 'config/ext/ograf': { enabled: true }, 'layout/live': { id: 'live', name: 'Live', order: 0, tree: beside('ograf/sources', { channel: 'main' }) }, 'channel/ograf/main': { name: 'Program', width: 1920, height: 1080, frameRate: 50, order: 0 } },
    setup: writeGraphic,
    ready: running('ograf'),
  });
  await bus.request('ograf/@load', { renderer: 'main', layer: 2, graphicId: 'steps' });
  const source = await until(async () => (await bus.kv.keys('ograf/main/*/graphic'))[0]?.split('/')[2], { what: 'the source' });
  const holds = (name, want) => until(async () => (await bus.kv.fetch(`ograf/main/${source}/${name}`)) === want, { what: `${name} at ${want}` });
  await until(() => page.eval(`!!document.querySelector('.og-row')`), { timeout: 20_000, what: 'the row of the source' });
  await page.eval(`document.querySelector('.og-row').click()`);
  await until(() => page.eval(`!!${live}`), { what: 'the live controls' });
  assert.deepEqual(await offered(page), ['ograf.prevStep', 'ograf.nextStep', 'visible', 'Name']);
  await pressed(page, 'visible', true);
  await page.eval(`${live}.querySelector('[data-live="visible"] .sc-btn').click()`);
  await holds('visible', false);
  await pressed(page, 'visible', false);
  const type = (text) => page.eval(`(() => { const i = ${live}.querySelector('input[id$="-label"]'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await type('Opener');
  await holds('label', 'Opener');
  await page.shot('live-ograf');
  await type('');
  await until(async () => (await bus.kv.fetch(`ograf/main/${source}/label`)) == null, { what: 'no label of its own' });
  const step = async () => (await bus.kv.fetch(`ograf/main/${source}/state`))?.step;
  await page.eval(`${live}.querySelector('[data-command="ograf.nextStep"]').click()`);
  await until(async () => (await step()) === 0, { what: 'the first step' });
  await page.eval(`${live}.querySelector('[data-command="ograf.nextStep"]').click()`);
  await until(async () => (await step()) === 1, { what: 'the second step' });
  assert.deepEqual(page.errors(), []);
});
