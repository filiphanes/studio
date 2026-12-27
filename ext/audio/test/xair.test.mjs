/**
 * The X-Air driver against a desk on loopback (fake-osc.mjs) that loses datagrams, as one on Wi-Fi does.
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/xair.test.mjs
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { until } from '../../../test/helpers/browser-harness.mjs';
import { LAYOUTS } from '../drivers/osc-layout.js';
import { METERING, meterReader } from '../lib/model.js';
import { startDesk } from './fake-osc.mjs';
import { WAIT, near, startAudio } from './hub.mjs';

let desk;
let audio;
before(async () => {
  desk = await startDesk('xair', { loseEvery: 31 });
  desk.quiet('/lr/config/name', 'Main');
  desk.quiet('/-snap/02/name', 'Worship');
  desk.quiet('/-snap/05/name', 'Sermon');
  desk.quiet('/-snap/index', 2);
  audio = await startAudio('xair', desk.address);
});
after(async () => {
  await audio?.stop();
  await desk?.stop();
});

test('connecting reads the whole desk although datagrams are lost', async () => {
  const all = await audio.bus.kv.fetchAll('audio/desk/**');
  assert.deepEqual([all.get('audio/desk/main/1/name'), all.get('audio/desk/ch/16/fader'), all.get('audio/desk/aux/1/mute'), all.get('audio/desk/fxs/4/fader'), all.get('audio/desk/ch/16/send/fxs/4/level')], ['Main', 0, false, 0, -144]);
  const strips = [16, 1, 4, 6, 1].reduce((a, b) => a + b);
  assert.equal([...all.keys()].filter((k) => /^audio\/desk\/\w+\/\d+\/pan$/.test(k)).length, strips);
  assert.deepEqual(all.get('audio/desk/scenes'), { show: '', active: 'Worship', index: 2, list: [{ index: 2, name: 'Worship' }, { index: 5, name: 'Sermon' }] });
  assert.deepEqual([desk.sets, desk.unknown], [[], []]);
});

test('sets arrive although datagrams are lost, each at its own address', async () => {
  const levels = [-20, -12, -6, 0, 3, -30, -50, 6, -3, -9, -15, -25, -40, 1, 2, 5];
  for (const [i, db] of levels.entries()) near((await audio.set(`audio/desk/ch/${i + 1}/fader`, db)).value, db, 0.01);
  near(desk.get('/ch/04/mix/fader'), 0.75, 0.0001);
  await audio.set('audio/desk/main/1/fader', -10);
  assert.equal(desk.get('/lr/mix/fader'), 0.5);
  await audio.set('audio/desk/aux/1/mute', true);
  assert.equal(desk.get('/rtn/aux/mix/on'), 0);
  await audio.set('audio/desk/fx/2/send/bus/3/level', -10);
  assert.equal(desk.get('/rtn/2/mix/03/level'), 0.5);
  await audio.set('audio/desk/ch/1/send/fxs/2/level', -10);
  assert.equal(desk.get('/ch/01/mix/08/level'), 0.5);
  await audio.set('audio/desk/bus/6/solo', true);
  assert.equal(desk.get('/-stat/solosw/45'), 1);
  await audio.set('audio/desk/dca/4/solo', true);
  assert.equal(desk.get('/-stat/solosw/54'), 1);
  await audio.set('audio/desk/ch/3/input/gain', 24);
  assert.equal(desk.get('/headamp/01/gain'), 0.5, 'the preamp channel 3 is patched to in this desk');
});

test('a snapshot, and the meters', async () => {
  await audio.run('sceneNext');
  await until(async () => (await audio.get('audio/desk/scenes')).active === 'Sermon', { ...WAIT, what: 'the snapshot' });
  await audio.reads('audio/desk/ch/9/fader', -10);
  desk.level('/meters/1', 4, -18);
  desk.level('/meters/1', 17, -30);
  desk.level('/meters/5', 7, -3);
  for (const [at, db] of [[4, -40], [16 + 4, -7], [32 + 1, -5], [38, -2]]) desk.level('/meters/6', at, db);
  const read = meterReader(LAYOUTS.xair().desk);
  let last = null;
  const off = audio.bus.subscribe('audio/desk/@meter', (d) => (last = new DataView(d.buffer, d.byteOffset, d.byteLength)));
  const token = audio.bus.token('audio/desk/@watch/test');
  await until(() => last && read(last, 'main', 1).out === -3 && read(last, 'ch', 5).in === -18 && read(last, 'aux', 1).in === -30, { ...WAIT, what: 'the meters' });
  await until(() => read(last, 'main', 1).dyn === -2, { ...WAIT, what: 'what is taken away' });
  assert.deepEqual([read(last, 'ch', 5).gate, read(last, 'ch', 5).dyn, read(last, 'bus', 2).dyn, read(last, 'bus', 2).gate], [-40, -7, -5, null]);
  assert.equal(read(last, 'fx', 1).in, null);
  token();
  off();
});

test('the effect units’ meters: what goes in and comes out, and what a limiter takes away', async () => {
  for (const [at, db] of [[14, -12], [15, -14], [16, -1], [26, -20], [27, -22]]) desk.level('/meters/3', at, db);
  const read = meterReader(LAYOUTS.xair().desk, METERING.effects);
  let last = null;
  const off = audio.bus.subscribe('audio/desk/@fxmeter', (d) => (last = new DataView(d.buffer, d.byteOffset, d.byteLength)));
  const token = audio.bus.token('audio/desk/@watchfx/test');
  await until(() => last && read(last, 'rack', 2).inL === -12, { ...WAIT, what: 'the meters' });
  const { inL, inR, outL, outR, ...takes } = read(last, 'rack', 2);
  assert.deepEqual([inL, inR, outL, outR], [-12, -14, -20, -22]);
  assert.ok(Object.values(takes).every((v) => v === null), 'the model there takes nothing away');
  // The first two of its ten words, whole numbers: about ten for a dB.
  desk.level('/meters/3', 16, 100 / 256);
  desk.level('/meters/3', 17, 30 / 256);
  await audio.set('audio/desk/rack/2/model', 'LIM');
  await until(() => read(last, 'rack', 2).take2 !== null, { ...WAIT, what: 'the limiter' });
  near(read(last, 'rack', 2).take1, -9.77, 0.01);
  near(read(last, 'rack', 2).take2, -2.93, 0.01);
  token();
  off();
});

test('the graphic equaliser every bus has, and the four effect units', async () => {
  const token = audio.bus.token('audio/desk/@open/bus/2/test');
  const def = await until(() => audio.get('audio/desk/def/bus/2'), { ...WAIT, what: 'the definitions' });
  assert.equal(Object.keys(def).filter((leaf) => leaf.startsWith('geq/')).length, 31);
  assert.equal(await audio.get('audio/desk/bus/2/geq/31'), 0);
  await audio.set('audio/desk/bus/2/eq/mode', 'GEQ');
  await audio.set('audio/desk/bus/2/geq/31', -9);
  near(desk.get('/bus/2/geq/31.5'), 0.2, 0.0001);
  await audio.set('audio/desk/main/1/geq/12500', 3);
  near(desk.get('/lr/geq/12k5'), 0.6, 0.0001);
  token();
  await audio.set('audio/desk/rack/4/model', 'GEQ');
  await audio.set('audio/desk/rack/4/insert', true);
  await audio.set('audio/desk/bus/2/insert/effect', 'FX4A');
  assert.deepEqual([desk.get('/fx/4/type'), desk.get('/fx/4/insert'), desk.get('/bus/2/insert/sel')], [28, 1, 7]);
  const rack = audio.bus.token('audio/desk/@open/rack/4/test');
  await until(async () => (await audio.get('audio/desk/def/rack/4'))?.['par/geq/2500'], { ...WAIT, what: 'the new model’s bands' });
  await audio.set('audio/desk/rack/4/par/geq/2500', 6);
  rack();
  near(desk.get('/fx/4/par/22'), 0.7, 0.0001);
});

test('patches: the sockets of an XR18, by the numbers of the list', async () => {
  const token = audio.bus.token('audio/desk/@open/patch/2/test');
  const def = await until(() => audio.get('audio/desk/def/patch/2'), { ...WAIT, what: 'the aux outputs' });
  const sources = def['to/1/source'].enum;
  assert.deepEqual([sources.length, sources[0], sources[16], sources[18], sources[26], sources[32], sources[36], sources[38], sources[55]], [56, 'ch/1', 'aux/1 L', 'fx/1 L', 'bus/1', 'fxs/1', 'Main L', 'USB 1', 'USB 18']);
  await audio.set('audio/desk/patch/2/to/6/source', 'bus/6');
  await audio.set('audio/desk/patch/2/to/6/tap', 'POST');
  await audio.set('audio/desk/patch/1/to/2/source', 'USB 17+18');
  await audio.set('audio/desk/patch/4/to/18/source', 'Main R');
  assert.deepEqual(['aux/06/src', 'aux/06/pos', 'main/02/src', 'usb/18/src'].map((at) => desk.get(`/routing/${at}`)), [31, 10, 10, 37]);
  await audio.refused(audio.set('audio/desk/patch/4/to/1/source', 'USB 1'), 'invalid');
  token();
});

test('the spectrum of an X-Air has a table of its own', async () => {
  desk.band(90, -12);
  let last = null;
  const off = audio.bus.subscribe('audio/desk/@rta', (bytes) => (last = bytes));
  const token = audio.bus.token('audio/desk/@watchrta/test');
  await until(() => last?.[90] === 24, { ...WAIT, what: 'the spectrum' });
  assert.equal(last.length, 100);
  await audio.set('audio/desk/rta/1/source', 'fxs/1');
  assert.equal(desk.get('/-stat/rta/source'), 27);
  await audio.set('audio/desk/rta/1/source', 'main/1');
  assert.equal(desk.get('/-stat/rta/source'), 31);
  assert.equal(await audio.get('audio/desk/rta/1/now'), undefined);
  assert.deepEqual(desk.unknown, []);
  token();
  off();
});

test('found at its address, and refused as an X32', async () => {
  const { desks } = await audio.bus.request('audio/@discover', { address: desk.address });
  assert.deepEqual(desks, [{ type: 'xair', name: 'XR18-TEST', model: 'XR18', firmware: '1.18', serial: '', address: desk.address }]);
  await audio.bus.kv.put('channel/audio/desk', { type: 'x32', address: desk.address }, { merge: true });
  await until(async () => /this is a XR18/.test((await audio.get('audio/desk/status'))?.error ?? ''), { ...WAIT, what: 'the reason' });
  await audio.refused(audio.set('audio/desk/ch/1/fader', 0), 'offline');
});
