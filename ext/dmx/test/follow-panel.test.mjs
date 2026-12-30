/**
 * Fields of an effect that follow another value, in headless Chromium against a real hub, Logic and dmx-host: the ⇠ menu of
 * a field links it for all channels or for one, the output and the locked field show what it follows, the record stays as
 * it is, and the links go with their channel and their effect.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/follow-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { gridValues, watchGrid } from './grid.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const demo = JSON.parse(fs.readFileSync(new URL('../demo.show.json', import.meta.url), 'utf8')).records;
const pane = (id, panel, state = {}) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel, state }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.62, split('s1', 'vertical', 0.4, pane('p1', 'dmx/effects', { view: 'table' }), pane('p2', 'dmx/output')), pane('p3', 'shell/inspector'));

const [INTENSITY, RED, GREEN] = [1, 2, 3];
// Always at the top of its curve: the output is the size.
const row = (channelType) => ({ group: 1, channelType, curve: 'square-pwm', width: 1, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 0, direction: 'forward', buddying: 1, wings: 1, swing: 0 });
const cuelist = (name) => ({ name, mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 });
const rig = {
  ...Object.fromEntries(Object.entries(demo).filter(([k]) => /^(family|channel-type)\//.test(k)).map(([k, v]) => [`dmx/${k}`, v])),
  'dmx/fixture-type/1': { name: 'Spot', image: '', gobos: [], channels: [INTENSITY, RED, GREEN].map((channelType, i) => ({ channelType, subId: 0, dmxChannel: i + 1, res: '8bit', invert: false, snap: false, defaultValue: 0 })) },
  'dmx/fixture/1': { name: 'Front', fixtureType: 1, universe: 1, address: 1 },
  'dmx/group/1': { name: 'All', lines: [{ plus: true, target: 'fixture', from: 1, thru: false, to: 1 }] },
  'dmx/effect/1': { name: 'Wash', tempo: false, speedHz: 1, rows: [row(INTENSITY), row(RED)] },
  'dmx/effect/1/level': 1,
  // Two values to follow, of nothing that is on.
  'dmx/cuelist/1': cuelist('One'),
  'dmx/cuelist/1/level': 0.2,
  'dmx/cuelist/2': cuelist('Two'),
  'dmx/cuelist/2/level': 0.4,
};

test('a field of an effect follows another value from the Inspector', { timeout: 60_000, skip }, async (t) => {
  const { page, bus } = await startStation(t, {
    prefix: 'studio-follow-',
    layout: 'desk',
    width: 1300,
    height: 1000, // the whole form: a scrollbar that shows after a scroll lies over the ⇠ buttons
    seed: { 'config/ext/dmx': { enabled: true }, 'layout/desk': { id: 'desk', name: 'Desk', order: 0, tree }, ...rig },
    ready: (b) => until(async () => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled, { timeout: 30_000, what: 'the lighting engine' }),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 6000, interval: 30, what });
  const click = async (js) => {
    await sees(`!!${js}`, js);
    await page.click(...(await page.eval(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)));
  };
  const field = (name) => `[...document.querySelectorAll('.dmx-insp .sc-field')].find((r) => r.querySelector('.sc-field-label')?.textContent === '${name}' && r.offsetWidth)`;
  const value = (name) => page.eval(`${field(name)}?.querySelector('.sf-slider-val')?.textContent`);
  const reads = (name, want) => until(async () => (await value(name)) === want, { timeout: 5000, interval: 30, what: `${name} ${want}` }).catch(async (err) => assert.fail(`${err.message}, shows ${await value(name)}`));
  const locked = (name) => page.eval(`${field(name)}.querySelector('.sf-control').classList.contains('sf-linked')`);
  const seg = (name) => `[...document.querySelectorAll('.dmx-fx .sf-seg-btn')].find((b) => b.textContent.trim() === '${name}')`;
  const item = (name) => `[...document.querySelectorAll('.picker:popover-open .picker-item')].find((e) => e.textContent.includes('${name}'))`;
  const press = async (key) => {
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...(key.length === 1 ? { text: key } : { windowsVirtualKeyCode: 13 }) });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
  };
  const menu = async (name, entry) => {
    await click(`${field(name)}.querySelector('.sf-addr')`);
    await click(item(entry));
  };
  const link = async (name, source) => {
    await menu(name, 'Other KV key');
    await sees(`!!document.activeElement?.closest('.sc-prompt')`, 'the field for the key');
    for (const key of [...source, 'Enter']) await press(key);
  };
  await watchGrid(page);
  const out = async (want, what) => until(async () => String(await gridValues(page, 3)) === want, { timeout: 5000, interval: 30, what }).catch(async (err) => assert.fail(`${err.message}: ${want}, not ${await gridValues(page, 3)}`));
  const targets = async () => [...(await bus.kv.fetchAll('logic/rule/*')).values()].map((r) => r.link?.target?.replace('dmx/effect/1/@follow/', '')).sort().join();
  const stored = JSON.stringify(await bus.kv.fetch('dmx/effect/1'));

  await click(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Grid of values' && b.offsetWidth)`);
  await out('255,255,0', 'the sizes of the record');
  await click(`[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row')].find((r) => r.textContent.includes('1'))`);
  await reads('Size', '100%');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.dmx-insp .sc-field')].filter((r) => r.offsetWidth && r.querySelector('.sf-addr')).map((r) => r.querySelector('.sc-field-label').textContent)`), ['Speed', 'Spread', 'Rate', 'Swing', 'Width', 'Size', 'Center'], 'the fields that follow');

  // ── All channels ──
  await link('Size', 'dmx/cuelist/1/level');
  await out('51,51,0', 'the value it follows, on every channel');
  await reads('Size', '20%');
  assert.equal(await locked('Size'), true);
  assert.equal(JSON.stringify(await bus.kv.fetch('dmx/effect/1')), stored, 'the record stays');
  assert.equal(await targets(), 'size');
  await page.shot('follow-all');
  await bus.kv.put('dmx/cuelist/1/level', 0.6);
  await out('153,153,0', 'its next value');
  await reads('Size', '60%');

  // ── One of them ──
  await click(seg('Red'));
  await reads('Size', '60%');
  assert.equal(await locked('Size'), true, 'driven by the link of all');
  await link('Size', 'dmx/cuelist/2/level');
  await out('153,102,0', 'red by itself');
  await reads('Size', '40%');
  await page.shot('follow-one');
  // Another channel in its place takes the link along.
  await page.eval(`(() => { const s = ${field('Channel type')}.querySelector('select'); s.value = [...s.options].find((o) => o.text.includes('Green')).value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(async () => (await targets()) === 'size,size/1/3', { timeout: 5000, what: 'the link of green' }).catch(async (err) => assert.fail(`${err.message}: ${await targets()}`));
  await out('153,0,102', 'green as red was');
  await sees(`!!${seg('Green')}`, 'the form of green');
  await menu('Size', 'Unlink');
  await out('153,0,153', 'as all channels again');
  await click(seg('All'));
  await menu('Size', 'Unlink');
  await out('255,0,255', 'as stored again');
  await reads('Size', '100%');
  assert.equal(await locked('Size'), false);

  // ── The speed ──
  const speeds = `[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row')].map((r) => r.textContent).join()`;
  await sees(`${speeds}.includes('1 Hz')`, 'its own speed in the table');
  await link('Speed', 'dmx/cuelist/2/level');
  await until(async () => (await bus.kv.fetch('dmx/effect/1/live'))?.speedHz.toFixed(3) === '0.400', { timeout: 5000, what: 'the speed it follows' });
  await sees(`${speeds}.includes('⇠') && !${speeds}.includes(' Hz')`, 'marked in the table');
  await page.shot('follow-speed');

  // ── A deleted effect leaves no link that would drive the next one ──
  await link('Size', 'dmx/cuelist/2/level');
  await until(async () => (await targets()) === 'size,speedHz', { timeout: 5000, what: 'both links' });
  await page.eval(`[...document.querySelectorAll('.sc-tbl-body .sc-tbl-row')][0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 60, clientY: 80 }))`);
  await sees(`!!${item('Delete')}`, 'the menu of the effect');
  await page.confirm(item('Delete'));
  await until(async () => (await bus.kv.fetch('dmx/effect/1')) === undefined && (await targets()) === '', { timeout: 5000, what: 'the effect and its links gone' }).catch(async (err) => assert.fail(`${err.message}: ${await targets()}`));

  // ── The undo brings both back, the redo takes both away ──
  const undo = async (modifiers, what, done) => {
    for (const type of ['rawKeyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', modifiers, windowsVirtualKeyCode: 90 });
    await until(done, { timeout: 5000, what }).catch(async (err) => assert.fail(`${err.message}: ${await targets()}`));
  };
  await undo(2, 'the effect and its links back', async () => !!(await bus.kv.fetch('dmx/effect/1')) && (await targets()) === 'size,speedHz');
  await wait(300);
  assert.equal(await targets(), 'size,speedHz', 'Logic leaves them');
  await undo(10, 'both gone again', async () => (await bus.kv.fetch('dmx/effect/1')) === undefined && (await targets()) === '');
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.toast.error, .toast.err')].map((e) => e.textContent)`), []);
});
