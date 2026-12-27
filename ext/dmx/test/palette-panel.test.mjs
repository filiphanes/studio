/**
 * The steps of an effect and its colors in headless Chromium against a real hub: ＋ of the Effects panel makes a palette of a
 * picture for the selected fixtures, the Inspector sets how the lights are placed in it and how its colors go into each other,
 * and the Pixels panel shows them by their shares. A list typed there shows on the lights, and goes to a picture and back.
 * With the gst engine: the most common colors of a playout channel go to the lights, on the wire (Art-Net).
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/dmx/test/palette-panel.test.mjs        SHOTS=<folder> writes screenshots
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startStation } from '../../../test/helpers/station.mjs';
import { CHROME, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';

const skip = CHROME ? undefined : 'no Chromium-based browser found (set CHROME_BIN)';
const ENGINE = path.join(ROOT, 'ext/gst', JSON.parse(fs.readFileSync(path.join(ROOT, 'ext/gst/manifest.json'), 'utf8')).backend.command[`${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`] ?? 'none');
const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}t`, panel }], activePanel: `${id}t` });
const split = (id, direction, ratio, a, b) => ({ type: 'split', id, direction, ratio, a, b });
const tree = split('s', 'horizontal', 0.42, split('s2', 'vertical', 0.35, split('s3', 'horizontal', 0.5, pane('p1', 'dmx/fixtures'), pane('p2', 'dmx/effects')), pane('p3', 'shell/inspector')), pane('p4', 'dmx/pixels'));
const COLORS = ['Red', 'Green', 'Blue'];
const ch = (c, dmxChannel, subId = 0) => ({ channelType: c + 1, subId, dmxChannel, res: '8bit', invert: false, defaultValue: 0 });
const rig = (port) => ({
  'config/ext/dmx': { enabled: true },
  'layout/palette': { id: 'palette', name: 'Palette', order: 0, tree },
  'dmx/family/1': { name: 'Color', blend: 'ltp', reactGm: false },
  ...Object.fromEntries(COLORS.map((name, c) => [`dmx/channel-type/${c + 1}`, { name, family: 1, blend: 'ltp', reactGm: false, defaultValue: 0 }])),
  'dmx/fixture-type/1': { name: 'Par', image: '', gobos: [], channels: COLORS.map((_, c) => ch(c, c + 1)) },
  'dmx/fixture-type/2': { name: 'Bar', image: '', gobos: [], channels: Array.from({ length: 24 }, (_, i) => ch(i % 3, i + 1, Math.floor(i / 3) + 1)) },
  'dmx/fixture/1': { name: 'Par 1', fixtureType: 1, universe: 1, address: 1 },
  'dmx/fixture/2': { name: 'Par 2', fixtureType: 1, universe: 1, address: 4 },
  'dmx/fixture/3': { name: 'Bar', fixtureType: 2, universe: 1, address: 7 },
  'dmx/interface/1': { name: 'Test', enabled: true, protocol: 'artnet', host: '127.0.0.1', port, net: 0, subnet: 0, artUniverse: 0, universe: 1 },
});
const LIGHTS = 10; // two pars and the eight cells of the bar, one after another from slot 1

/** The lights as they are on the wire: colors() is one [r, g, b] each. */
async function wires(t) {
  const socket = dgram.createSocket('udp4');
  t.after(() => socket.close());
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  let last = null;
  socket.on('message', (msg) => msg.readUInt16LE(8) === 0x5000 && (last = msg.subarray(18)));
  return { port: socket.address().port, colors: () => (last ? Array.from({ length: LIGHTS }, (_, i) => [...last.subarray(3 * i, 3 * i + 3)]) : []) };
}
const compiled = async (b) => (await b.kv.fetch('dmx/status').catch(() => null))?.compiled;

/** A page with the helpers of both tests that need no picture. */
async function station(t, seed) {
  const { page, bus } = await startStation(t, { prefix: 'studio-palette-', layout: 'palette', width: 1500, height: 900, seed, ready: (b) => until(() => compiled(b), { timeout: 30_000, what: 'the lighting engine' }) });
  const shows = (js, what) => until(() => page.eval(js), { timeout: 8000, interval: 40, what });
  const click = async (js) => page.click(...(await shows(`(() => { const e = ${js}; e?.scrollIntoView({ block: 'nearest' }); const r = e?.getBoundingClientRect(); return r?.width ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`, js)));
  const effect = () => bus.kv.fetch('dmx/effect/1');
  const holds = (ok, what) => until(async () => ((e) => e && ok(e) && e)(await effect()), { interval: 40, what }).catch(async (err) => assert.fail(`${err.message}: ${JSON.stringify(await effect())}`));
  /** A field of the Inspector, by the end of its id; what `set` writes is what a hand would leave in it. */
  const field = (name) => `document.querySelector('.dmx-insp [id$="-${name}"]')`;
  const set = async (name, value) => {
    await shows(`!!${field(name)}`, name);
    await page.eval(`(() => { const e = ${field(name)}; ${typeof value === 'boolean' ? `if (e.checked !== ${value}) e.click();` : `e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('change', { bubbles: true }));`} })()`);
  };
  /** The headings of the form of the channels, as they are on the screen. */
  const headings = () => page.eval(`[...document.querySelectorAll('.dmx-fx .sf-group')].filter((g) => g.offsetWidth).map((g) => g.getAttribute('aria-label'))`);
  return { page, bus, shows, click, holds, field, set, headings };
}
/** The colors on the wire as the numbers they have in a list: 1 is its first one, 0 is not in it. */
const spell = (now, list) => now.map((c) => list.findIndex((color) => color.every((v, i) => Math.abs(v - c[i]) < 3)) + 1).join('');

test('a palette is made for the selected fixtures, spread in the Inspector and shown in the Pixels panel', { timeout: 60_000, skip }, async (t) => {
  const { port, colors } = await wires(t);
  const { page, bus, shows, click, holds, field, set } = await station(t, rig(port));

  await shows(`document.querySelectorAll('.sc-tile').length === 3`, 'the fixtures');
  await page.eval(`document.querySelectorAll('.sc-tile').forEach((tile, i) => tile.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: i > 0 })))`);
  await click(`document.querySelector('.tb-btn[title="Add Effect"]')`);
  await shows(`!!document.querySelector('.picker-item')`, 'the menu');
  await page.shot('palette-menu');
  await click(`[...document.querySelectorAll('.picker-item')].find((b) => b.textContent.startsWith('Color palette'))`);
  const made = await holds((e) => e.colors?.tones === 5, 'a palette of five');
  assert.deepEqual(made.colors.areas, [{ group: 1, x: 0, y: 0, width: 1, height: 1, columns: 0, rows: 1, reverse: false }], 'one row of lights, in the colors of the whole picture');
  assert.deepEqual((await bus.kv.fetch('dmx/group/1')).lines.length > 0, true, 'the fixtures became a group');
  assert.deepEqual([made.colors.steps, made.colors.fade, made.rows.map((r) => [r.group, r.channelType, r.color, r.direction])], ['even', 1, [[0, 1, 'red', 'still'], [0, 2, 'green', 'still'], [0, 3, 'blue', 'still']]]);

  // the frames, as the sampler sends them: five tones, the last without a share
  await bus.kv.put('dmx/effect/1/level', 1);
  await until(async () => (await bus.kv.fetch('dmx/effect/1/live'))?.running, { what: 'running' });
  const TONES = [[250, 0, 0], [0, 250, 0], [0, 0, 250], [250, 250, 0], [0, 250, 250]];
  const send = (shares) => bus.publish('dmx/effect/1/@rgb', Uint8Array.from(shares.flatMap((share, i) => [...TONES[i], share])), { qos: 'stream' });
  const lit = async (want, shares, what) => {
    await until(() => (send(shares), spell(colors(), TONES) === want), { interval: 60, what: `${what}: ${want}` }).catch((err) => assert.fail(`${err.message}, it is ${spell(colors(), TONES)} ${JSON.stringify(colors())}`));
  };
  const shares = [128, 51, 51, 25, 0];
  await lit('1122334455', shares, 'as many of each');
  await shows(`document.querySelector('.dmx-px canvas') && ${field('steps')}?.offsetWidth > 0`, 'its colors in the Inspector');
  assert.equal(await page.eval(`[...document.querySelectorAll('.dmx-insp .sc-field-label')].some((l) => l.textContent === 'Speed' && l.offsetWidth)`), false, 'what stands still has no speed');
  await page.shot('palette-inspector');

  // the strip in the picture: the first half of it is the first tone
  const at = (x, up) => page.eval(`(() => { const c = document.querySelector('.dmx-px canvas'); const w = Math.min(c.clientWidth, c.clientHeight * 16 / 9), h = w * 9 / 16; const k = devicePixelRatio || 1; return [...c.getContext('2d').getImageData(Math.round(((c.clientWidth - w) / 2 + ${x} * w) * k), Math.round(((c.clientHeight + h) / 2 - ${up}) * k), 1, 1).data].slice(0, 3); })()`);
  for (const [i, x] of [0.25, 0.6, 0.8, 0.95].entries()) {
    let rgb = null; // the page draws a frame in its own time, not when the lights have it; the canvas has a color space of its own
    await until(async () => (send(shares), (rgb = await at(x, 8)), TONES[i].every((v, c) => Math.abs(v - rgb[c]) < 6)), { timeout: 5000, interval: 40, what: 'the strip' }).catch((err) => assert.fail(`${err.message}: each as wide as its share: at ${x} it is ${rgb}`));
  }

  await set('steps', 'share');
  await holds((e) => e.colors.steps === 'share', 'by share');
  await lit('1111122334', shares, 'by share');
  await set('steps', 'even');
  await set('repeat', 5);
  await holds((e) => e.rows.every((r) => r.repeat === 5), 'every five lights, on all three channels');
  await lit('1234512345', shares, 'in turn');
  await set('whole', true);
  await holds((e) => e.rows.every((r) => r.whole), 'whole fixtures');
  await lit('1233333333', shares, 'a tone for each fixture');

  // without tones it is a map of pixels
  await set('tones', 0);
  await holds((e) => e.colors.tones === 0, 'no palette');
  assert.deepEqual(page.errors(), []);
});

test('the steps of an effect are its headings, and its colors a list typed there or a picture', { timeout: 60_000, skip }, async (t) => {
  const { port, colors } = await wires(t);
  const row = { group: 1, curve: 'sine', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 1, direction: 'forward', buddying: 1, wings: 1, swing: 0 };
  const { page, bus, shows, click, holds, field, set, headings } = await station(t, {
    ...rig(port),
    'config/ext/playout': { enabled: true },
    'playout/input/cam': { name: 'Cam', kind: 'color', color: '#00c000' },
    'dmx/group/1': { name: 'All', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 3 }] },
    'dmx/effect/1': { name: 'Wave', speedHz: 0.1, rows: COLORS.map((_, c) => ({ ...row, channelType: c + 1 })) },
    'dmx/effect/1/level': 1,
  });
  const effects = `document.querySelector('.tb-btn[title="Add Effect"]').closest('.pane')`;
  const label = (name) => `[...document.querySelectorAll('.dmx-insp .sc-field')].find((r) => r.offsetWidth && r.querySelector('.sc-field-label')?.textContent === '${name}')`;
  const seg = (name) => `[...document.querySelectorAll('.dmx-fx .sf-seg-btn')].find((b) => b.textContent.trim() === '${name}')`;
  await shows(`document.querySelectorAll('.sc-tile').length === 4`, 'the fixtures and the effect');
  await click(`${effects}.querySelector('.tb-btn[title="Table view"]')`);
  await click(`${effects}.querySelector('.sc-tbl-body > .sc-tbl-row [data-col="name"]')`);
  await shows(`!!${label('Speed')}`, 'the effect in the Inspector');
  assert.deepEqual(await headings(), ['Place', 'Time', 'Curve', 'Colors', 'Mix']);
  const listed = `document.querySelectorAll('.dmx-insp .sf-inline-row').length`;
  assert.equal(await page.eval(`!!${label('Source')}`), false, 'no list of colors for an effect that shows none');
  await page.shot('steps-plain');

  // a switch: every channel shows its own part of a list, which comes with it
  await set('color', true);
  const made = await holds((e) => e.colors?.list.length > 2, 'colors to begin with');
  assert.deepEqual([made.colors.source, made.colors.steps, made.rows.map((r) => r.color)], ['', 'ring', ['red', 'green', 'blue']]);
  await shows(`${listed} === ${made.colors.list.length} && !!${label('Source')} && !!${label('Speed')}`, 'the list in the Inspector, and it still moves');
  await page.shot('steps-colors');

  // of one channel it is a choice, and the form stays with that one
  await click(seg('Green'));
  await set('color', 'level');
  await holds((e) => String(e.rows.map((r) => r.color)) === 'red,level,blue', 'the brightness');
  await shows(`${seg('Green')}.getAttribute('aria-checked') === 'true' || ${seg('Green')}.getAttribute('aria-pressed') === 'true' || ${seg('Green')}.classList.contains('on')`, 'still green');
  await page.shot('steps-one');
  await set('color', 'green');
  await click(seg('All'));

  // typed colors on the wire, without a frame from anywhere
  const LIST = [[250, 0, 0], [0, 250, 0], [0, 0, 250]];
  await bus.kv.put('dmx/effect/1/level', 1);
  await bus.kv.put('dmx/effect/1', { colors: { ...made.colors, list: ['#fa0000', '#00fa00', '#0000fa'], steps: 'even' } }, { merge: true });
  await set('curve', 'ramp-down');
  await set('direction', 'still');
  const lit = (want, what) => until(() => spell(colors(), LIST) === want, { timeout: 5000, interval: 30, what }).catch((err) => assert.fail(`${err.message}: ${want}, it is ${spell(colors(), LIST)}`));
  await lit('1112222333', 'from the first to the last');
  await until(() => page.eval(`!${label('Speed')}`), { timeout: 4000, what: 'no speed for what stands still' });
  await set('wings', 2);
  await lit('1123333211', 'mirrored');
  await page.shot('steps-typed');

  // a picture instead: the whole of it for the group, and back
  await shows(`[...(${field('source')}?.options ?? [])].some((o) => o.value === 'input/cam' && o.text === 'Cam')`, 'the input among the sources');
  await set('source', 'input/cam');
  const pictured = await holds((e) => e.colors.source === 'input/cam', 'the picture');
  assert.deepEqual([pictured.rows.map((r) => r.group), pictured.colors.areas.map((a) => [a.group, a.width, a.height])], [[0, 0, 0], [[1, 1, 1]]]);
  await shows(`document.querySelectorAll('.dmx-insp .sf-rep-row.sf-tbl-row').length === 1 && ${field('frameRate')}?.closest('.sc-field').offsetWidth > 0`, 'its area and how often it comes');
  await page.shot('steps-picture');
  await set('source', '');
  const back = await holds((e) => e.colors.source === '', 'the list');
  assert.deepEqual([back.colors.list, back.colors.areas.length], [['#fa0000', '#00fa00', '#0000fa'], 1], 'as it was typed, on the same area');
  await lit('1123333211', 'the list again');
  assert.deepEqual(page.errors(), []);
});

test('the most common colors of a channel go to the lights', { timeout: 90_000, skip: skip ?? (fs.existsSync(ENGINE) ? undefined : `${ENGINE} not found; run make -C ext/gst/engine`) }, async (t) => {
  const { port, colors } = await wires(t);
  const shown = { source: 'main', frameRate: 30, fade: 0, gamma: 1, tones: 3, steps: 'share', areas: [{ group: 1, x: 0, y: 0, width: 1, height: 1, columns: 0, rows: 1, reverse: false }] };
  const rows = ['red', 'green', 'blue'].map((color, c) => ({ group: 0, channelType: c + 1, color, curve: 'ramp-down', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 1, direction: 'still', buddying: 1, wings: 1, swing: 0 }));
  const { page, bus, hub } = await startStation(t, {
    prefix: 'studio-palette-',
    layout: 'palette',
    seed: {
      ...rig(port),
      'config/ext/gst': { enabled: true },
      'config/ext/playout': { enabled: true },
      'dmx/group/1': { name: 'All', lines: [{ plus: true, target: 'fixture', from: 1, thru: true, to: 3 }] },
      'dmx/effect/1': { name: 'Palette', speedHz: 1, rows, colors: shown },
    },
    ready: (b) => until(async () => (await b.kv.fetch(`ext/playout/${b.server.name}`).catch(() => null))?.status === 'running' && (await compiled(b)), { timeout: 40_000, what: 'playout and the lighting engine' }),
  });
  await until(async () => (await bus.kv.keys('gst/*/channel/*/status')).length, { timeout: 30_000, what: `the channel\n${hub.logs().slice(-3000)}` });
  const box = (x, width) => ({ x, y: 0, width, height: 1, anchorX: 0, anchorY: 0, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, opacity: 1 });
  const layer = async (n, color, place) => {
    if (place) await bus.kv.put(`playout/main/layer/${n}/transform`, place);
    await bus.kv.put(`playout/main/layer/${n}/producer`, { type: 'color', color });
  };
  await layer(10, '#ff8000');
  await layer(20, '#0040ff', box(0.5, 0.3));
  await layer(30, '#00c000', box(0.8, 0.2));
  await bus.kv.put('dmx/effect/1/level', 1);
  const near = (c, want) => c && want.every((v, i) => Math.abs(c[i] - v) <= 12);
  const [orange, blue, green] = [[255, 128, 0], [0, 64, 255], [0, 192, 0]];
  const are = (counts, what) =>
    until(() => ((now) => counts.every(([color, n]) => now.filter((c) => near(c, color)).length === n))(colors()), { timeout: 20_000, interval: 20, what }).catch((err) => assert.fail(`${err.message}: ${JSON.stringify(colors())}\n${hub.logs().slice(-2000)}`));
  await are([[orange, 5], [blue, 3], [green, 2]], 'half, three tenths, a fifth');
  const [spec] = (await bus.kv.fetchAll('gst/*/sampler/*')).values();
  assert.deepEqual(spec?.areas ?? spec, spec?.areas ? [{ x: 0, y: 0, width: 1, height: 1, colors: 3 }] : spec);

  // the frames are as few bytes as there are tones, whatever the rig
  const frames = [];
  bus.subscribe('dmx/effect/1/@rgb', (rgb) => frames.push(rgb.length));
  await until(() => frames.length, { what: 'a frame' });
  assert.equal(frames[0], 12);

  await bus.kv.put('dmx/effect/1', { colors: { ...shown, fade: 2 } }, { merge: true });
  await wait(300);
  await layer(10, '#ff00c0');
  await until(() => colors().some((c) => c[2] > 40 && c[2] < 150 && c[0] > 200), { interval: 10, what: 'on the way from orange to pink' });
  await are([[[255, 0, 192], 5]], 'pink at the end');
  assert.deepEqual(page.errors(), []);
});
