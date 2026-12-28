/**
 * The backend with the WING driver against a desk on loopback (fake-wing.mjs), through a real hub: what is read, what a set does, what a desk
 * that goes away and comes back gets to hear, which is nothing. No test here reaches another machine: every address is
 * 127.0.0.1, and discovery is asked for that address. NEVER send `{ network: true }` from a test: it broadcasts, and a
 * live desk may be listening.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/wing.test.mjs
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import test, { after, before } from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { connect } from '../drivers/wing-link.js';
import { DESK } from '../drivers/wing-tree.js';
import { METERING, meterReader } from '../lib/model.js';
import { startDesk } from './fake-wing.mjs';
import { deskSeed } from './hub.mjs';

const WAIT = { timeout: 8000, interval: 25 };
let desk;
let hub;
let bus;

const get = (key) => bus.kv.fetch(key).catch(() => undefined);
const set = (key, value) => bus.kv.put(key, value);
const reads = async (key, value, what = `${key} = ${value}`) => until(async () => (await get(key)) === value, { ...WAIT, what });
const state = (want) => until(async () => (await get('audio/desk/status'))?.state === want, { ...WAIT, timeout: 15_000, what: `the desk ${want}` });
const refused = (promise, code) => assert.rejects(promise, (err) => err.code === code || assert.fail(`${err.code} instead of ${code}: ${err.message}`));

before(async () => {
  desk = await startDesk({ chunk: 7 });
  hub = await startHub({
    prefix: 'studio-audio-',
    seed: deskSeed({ desk: { type: 'wing', address: desk.address } }),
  });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  await state('online');
});
after(async () => {
  bus?.close();
  await hub?.stop();
  await desk?.stop();
});

test('connecting reads the desk and writes nothing to it', async () => {
  const all = await bus.kv.fetchAll('audio/desk/**');
  assert.ok(all.size > 3500 && all.size < 4000, `${all.size} keys`);
  assert.equal(all.get('audio/desk/ch/1/name'), 'Kick');
  assert.equal(all.get('audio/desk/ch/1/fader'), -144);
  assert.equal(all.get('audio/desk/ch/1/mute'), false);
  assert.equal(all.get('audio/desk/ch/2/pan'), 0);
  assert.equal(all.get('audio/desk/main/1/name'), 'Main LR');
  assert.equal(all.get('audio/desk/dca/16/fader'), 0);
  assert.equal(all.get('audio/desk/ch/40/send/mtx/8/on'), false);
  assert.ok(!all.has('audio/desk/bus/3/send/bus/3/level') && !all.has('audio/desk/ch/1/eq/on'));
  assert.deepEqual(all.get('audio/desk/status'), { state: 'online', type: 'wing', address: desk.address, name: 'FOH', model: 'ngc-full', firmware: '3.0.5', serial: 'TEST0001', locked: false, error: '' });
  assert.deepEqual(all.get('audio/desk/scenes'), { show: 'I:SUNDAY', active: '', list: ['Walk-in', 'Worship', 'Sermon', 'Outro'].map((name, i) => ({ index: i + 1, name })) });
  assert.deepEqual(desk.sets, []);
  assert.deepEqual([...new Set(desk.tokens)].sort(), ['define', 'read'], 'nothing but questions');
});

test('a change on the desk appears here', async () => {
  desk.change('/ch/1/fdr', -10);
  desk.change('/ch/2/mute', 1);
  desk.change('/ch/2/fdr', -5.5);
  desk.change('/ch/3/name', 'Žalm');
  await reads('audio/desk/ch/1/fader', -10);
  await reads('audio/desk/ch/2/mute', true);
  await reads('audio/desk/ch/2/silenced', true);
  await reads('audio/desk/ch/2/fader', -5.5);
  await reads('audio/desk/ch/3/name', 'Žalm');
  assert.deepEqual(desk.sets, []);
});

test('a set goes to the desk, and the key holds what the desk made of it', async () => {
  const res = await set('audio/desk/ch/1/fader', -6.03);
  assert.ok(Math.abs(desk.get('/ch/1/fdr') + 6.03) < 0.05);
  assert.equal(res.value, Math.round(desk.get('/ch/1/fdr') * 100) / 100);
  await reads('audio/desk/ch/1/fader', res.value);
  assert.equal((await set('audio/desk/ch/2/mute', false)).value, false);
  assert.equal(desk.get('/ch/2/mute'), 0);
  await set('audio/desk/ch/2/solo', true);
  assert.equal(desk.get('/ch/2/$solo'), 1);
  await set('audio/desk/ch/5/send/mtx/2/level', -12);
  assert.equal(desk.get('/ch/5/send/MX2/lvl'), -12);
  await set('audio/desk/bus/3/send/bus/4/on', true);
  assert.equal(desk.get('/bus/3/send/4/on'), 1);
});

test('a value the desk would not take is refused, and reaches neither the desk nor the key', async () => {
  const sent = desk.sets.length;
  await refused(set('audio/desk/ch/1/fader', 12), 'invalid');
  await refused(set('audio/desk/ch/1/fader', 'loud'), 'invalid');
  await refused(set('audio/desk/ch/1/pan', 101), 'invalid');
  await refused(set('audio/desk/ch/41/fader', 0), 'not-found');
  await refused(set('audio/desk/ch/1/nothing', 0), 'not-found');
  await refused(set('audio/desk/ch/1/silenced', true), 'read-only');
  await refused(set('audio/desk/nothing', 1), 'unsupported');
  await refused(set('audio/desk/status', {}), 'read-only');
  await refused(bus.kv.delete('audio/desk/ch/1/fader'), 'unsupported');
  assert.equal(desk.sets.length, sent);
  assert.ok(Math.abs((await get('audio/desk/ch/1/fader')) + 6.03) < 0.05);
});

test('a drag ends on its last value while the desk moves another fader', async () => {
  for (let i = 0; i <= 60; i++) {
    bus.kv.put('audio/desk/ch/7/fader', -60 + i, { latest: true }).catch(() => {});
    if (i % 3 === 0) desk.change('/ch/8/fdr', -i);
    await wait(4);
  }
  await reads('audio/desk/ch/8/fader', -60);
  await until(() => Math.abs(desk.get('/ch/7/fdr')) < 0.05, { ...WAIT, what: 'the last value of the drag on the desk' });
  await until(async () => Math.abs(await get('audio/desk/ch/7/fader')) < 0.05, { ...WAIT, what: 'the last value of the drag here' });
});

test('a desk locked for remote control refuses, and says so', async () => {
  desk.change('/$syscfg/tcplock', 1);
  await until(async () => (await get('audio/desk/status')).locked === true, { ...WAIT, what: 'the lock in the status' });
  await refused(set('audio/desk/ch/1/mute', true), 'busy');
  desk.change('/$syscfg/tcplock', 0);
  await until(async () => (await get('audio/desk/status')).locked === false, { ...WAIT, what: 'the lock to go' });
  // A lock the desk did not report: the read-back shows it kept its value.
  desk.quiet('/$syscfg/tcplock', 1);
  await refused(set('audio/desk/ch/1/mute', true), 'failed');
  assert.equal(await get('audio/desk/ch/1/mute'), false);
  desk.quiet('/$syscfg/tcplock', 0);
});

test('an open strip has all its parameters and definitions, and a model change replaces them', async () => {
  const token = bus.token('audio/desk/@open/ch/4/test');
  const def = await until(() => get('audio/desk/def/ch/4'), { ...WAIT, what: 'the definitions' });
  assert.deepEqual(def['eq/1/freq'], { title: '1f', 'x-ui': { scale: 'log', unit: 'Hz' }, type: 'number', minimum: 20, maximum: 20000 });
  assert.deepEqual(def['input/phantom'].type, 'boolean');
  assert.equal(def['input/_mode'].readOnly, true);
  assert.equal(def['dyn/ratio'].gddOptions.labels['1.1'], '1.1:1');
  assert.equal(await get('audio/desk/ch/4/eq/1/freq'), 1000);
  assert.equal(await get('audio/desk/ch/4/gate/ratio'), '1:3');
  await set('audio/desk/ch/4/dyn/ratio', 1.5);
  assert.ok(Math.abs(desk.get('/ch/4/dyn/ratio') - 1.5) < 1e-6);
  await set('audio/desk/ch/4/eq/model', 'SOUL');
  await until(async () => (await get('audio/desk/def/ch/4'))?.['eq/lmg'], { ...WAIT, what: 'the parameters of the new model' });
  await reads('audio/desk/ch/4/eq/lmf', 400);
  assert.equal(await get('audio/desk/ch/4/eq/1/freq'), undefined, 'the old model’s are gone');
  await set('audio/desk/ch/4/eq/lmg', 3);
  assert.ok(Math.abs(desk.get('/ch/4/eq/lmg') - 3) < 0.11);
  token();
  await until(async () => (await get('audio/desk/def/ch/4')) === undefined, { ...WAIT, what: 'the definitions to go' });
  assert.equal(await get('audio/desk/ch/4/eq/lmg'), undefined);
  assert.notEqual(await get('audio/desk/ch/4/fader'), undefined, 'the mixer’s keys stay');
});

test('a cue may set a parameter no view has open', async () => {
  await set('audio/desk/ch/9/eq/on', true);
  assert.equal(desk.get('/ch/9/eq/on'), 1);
  desk.change('/ch/9/eq/on', 0);
  await reads('audio/desk/ch/9/eq/on', false);
  const { schema } = await bus.request('audio/@schema', { address: 'audio/desk/ch/9/dyn/threshold' });
  assert.deepEqual([schema.minimum, schema.maximum], [-60, 0]);
});

test('mute commands state or toggle, one at a time', async () => {
  await bus.request('audio/@command/muteGroup', { n: 1, mute: true });
  assert.equal(desk.get('/mgrp/1/mute'), 1);
  await reads('audio/desk/mgrp/1/mute', true);
  await bus.request('audio/@command/muteGroup', { n: 1, mute: true });
  assert.equal(desk.get('/mgrp/1/mute'), 1);
  await Promise.all([bus.request('audio/@command/muteDca', { n: 2 }), bus.request('audio/@command/muteDca', { n: 2 })]);
  assert.equal(desk.get('/dca/2/mute'), 0, 'two presses are two changes');
  await refused(bus.request('audio/@command/muteDca', { n: 17 }), 'invalid');
  assert.equal(desk.get('/dca/16/mute'), 0);
});

test('scenes: recall by name or number, next, previous, and everything they change', async () => {
  await bus.request('audio/@command/sceneRecall', { name: 'Sermon' });
  await until(async () => (await get('audio/desk/scenes')).active === 'Sermon', { ...WAIT, what: 'the active scene' });
  await reads('audio/desk/ch/30/fader', -15); // the desk reported none of the levels
  await bus.request('audio/@command/sceneNext', null);
  await until(async () => (await get('audio/desk/scenes')).index === 4, { ...WAIT, what: 'the next scene' });
  await bus.request('audio/@command/scenePrev', null);
  await reads('audio/desk/ch/30/fader', -15);
  await bus.request('audio/@command/sceneRecall', { index: 1 });
  await reads('audio/desk/ch/30/fader', -5);
  await refused(bus.request('audio/@command/sceneRecall', { name: 'Encore' }), 'not-found');
  await refused(bus.request('audio/@command/sceneRecall', { index: 9 }), 'not-found');
  assert.equal(desk.get('/$ctl/lib/$actidx'), 1);
});

test('a strip is silenced by a mute group, and by a DCA, which only its level says', async () => {
  desk.change('/ch/21/fdr', -5);
  await reads('audio/desk/ch/21/fader', -5);
  await reads('audio/desk/ch/21/silenced', false);
  desk.change('/ch/21/$fdr', -144);
  await reads('audio/desk/ch/21/silenced', true);
  desk.change('/ch/21/$fdr', -12);
  await reads('audio/desk/ch/21/silenced', false);
  desk.change('/ch/21/$mute', 1);
  await reads('audio/desk/ch/21/silenced', true);
  desk.change('/ch/21/$mute', 0);
  await reads('audio/desk/ch/21/silenced', false);
  desk.change('/ch/21/fdr', -144);
  await reads('audio/desk/ch/21/fader', -144);
  await reads('audio/desk/ch/21/silenced', false);
});

test('a channel that shows its source’s name is named there, and one without a source by itself', async () => {
  desk.change('/ch/20/in/conn/in', 20);
  desk.change('/ch/20/clink', 1);
  await reads('audio/desk/ch/20/name', 'Jack 20');
  await set('audio/desk/ch/20/name', 'Flute');
  await set('audio/desk/ch/20/color', 9);
  assert.deepEqual([desk.get('/io/in/LCL/20/name'), desk.get('/io/in/LCL/20/col'), desk.get('/ch/20/clink')], ['Flute', 9, 1]);
  await reads('audio/desk/ch/20/name', 'Flute');
  desk.change('/ch/20/in/conn/grp', 'OFF');
  await reads('audio/desk/ch/20/name', '');
  await set('audio/desk/ch/20/name', 'Spare');
  await reads('audio/desk/ch/20/name', 'Spare');
  assert.deepEqual([desk.get('/ch/20/clink'), desk.get('/ch/20/$col'), desk.get('/io/in/LCL/20/name')], [0, 1, 'Flute']);
});

test('meters are asked for while somebody watches, and renewed', async () => {
  assert.equal(desk.meters.requests, 0);
  desk.level(2, -18);
  desk.level(76 * 8, -30);
  let last = null;
  const off = bus.subscribe('audio/desk/@meter', (data) => (last = data));
  await wait(200);
  assert.equal(last, null, 'a subscriber alone asks for nothing');
  const token = bus.token('audio/desk/@watch/test');
  await until(() => last, { ...WAIT, what: 'the first meters' });
  const levels = meterReader(DESK);
  await until(() => levels(new DataView(last.buffer, last.byteOffset, last.byteLength), 'ch', 1).out === -18, { ...WAIT, what: 'the level' });
  assert.equal(levels(new DataView(last.buffer, last.byteOffset, last.byteLength), 'dca', 1).in, -30);
  // Half a word's 1.0 on a gate of 60 dB and a compressor of 20.
  desk.level(5, 0.5);
  desk.level(7, 0.5);
  await until(() => levels(new DataView(last.buffer, last.byteOffset, last.byteLength), 'ch', 1).gate === -30, { ...WAIT, what: 'the gate' });
  assert.equal(levels(new DataView(last.buffer, last.byteOffset, last.byteLength), 'ch', 1).dyn, -10);
  await until(() => desk.meters.renewals >= 1, { ...WAIT, what: 'a renewal' });
  assert.equal(desk.meters.requests, 1);
  token();
  await wait(300);
  const seen = desk.meters.renewals;
  await wait(2500);
  assert.equal(desk.meters.renewals, seen, 'nobody watches: no renewal');
  off();
});

test('discovery answers with the desk it finds', async () => {
  await refused(bus.request('audio/@discover', null), 'invalid');
  await refused(bus.request('audio/@discover', { address: 'not an address' }), 'invalid');
  const { desks } = await bus.request('audio/@discover', { address: desk.address });
  assert.deepEqual(desks, [{ type: 'wing', address: desk.address, name: 'FOH', model: 'ngc-full', serial: 'TEST0001', firmware: '3.0.5' }]);
});

test('a desk that closes the connection is read again, and hears nothing it did not ask for', async () => {
  await set('audio/desk/ch/1/fader', -20);
  const { port } = desk;
  await desk.stop();
  await state('offline');
  await refused(set('audio/desk/ch/1/fader', 5), 'offline');
  await refused(bus.request('audio/@command/muteGroup', { n: 1, mute: false }), 'offline');
  await refused(bus.request('audio/@command/sceneNext', null), 'offline');
  assert.equal(await get('audio/desk/ch/1/fader'), -20, 'the last known level stays on show');
  // The same address, but not the state it had: whatever this desk says now is right.
  desk = await startDesk({ port, shallow: true });
  await state('online');
  await reads('audio/desk/ch/1/fader', -144);
  await wait(300);
  assert.deepEqual(desk.sets, []);
  assert.deepEqual([...new Set(desk.tokens)].sort(), ['define', 'read']);
});

test('a desk that goes silent is noticed; a set it never answered fails and is not repeated', async () => {
  desk.freeze();
  const pending = set('audio/desk/ch/6/fader', 3);
  await refused(pending, 'offline');
  await state('offline');
  await refused(set('audio/desk/ch/6/fader', 3), 'offline');
  const { port } = desk;
  await desk.stop();
  desk = await startDesk({ port });
  await state('online');
  await wait(300);
  assert.equal(desk.get('/ch/6/fdr'), -144);
  assert.deepEqual(desk.sets, []);
  // Idle, it still notices.
  desk.freeze();
  await state('offline');
  desk.thaw();
  await state('online');
  assert.deepEqual(desk.sets, []);
});

test('an idle connection is kept: the desk closes one after ten seconds', async () => {
  await desk.stop();
  desk = await startDesk({ port: desk.port, idleMs: 3500 });
  await state('online');
  await wait(5000);
  assert.equal((await get('audio/desk/status')).state, 'online');
  assert.equal(desk.clients, 1);
});

test('no address, a wrong address, something that is not a desk', async () => {
  for (const address of ['', 'not an address']) await refused(bus.kv.put('channel/audio/desk', { type: 'wing', address }, { merge: true }), 'invalid');
  await set('audio/desk/ch/1/fader', -144); // it is still there
  desk.sets.length = 0;
  const talker = net.createServer((s) => s.on('error', () => {}) && s.write('HTTP/1.1 400 Bad Request\r\n\r\n')).listen(0, '127.0.0.1');
  await until(() => talker.address(), { what: 'the other server' });
  await bus.kv.put('channel/audio/desk', { type: 'wing', address: `127.0.0.1:${talker.address().port}` }, { merge: true });
  await until(async () => (await get('audio/desk/status')).error, { ...WAIT, what: 'the reason' });
  assert.notEqual((await get('audio/desk/status')).state, 'online');
  await until(() => desk.clients === 0, { ...WAIT, what: 'the desk to be left alone' });
  await refused(set('audio/desk/ch/1/fader', 0), 'offline');
  await bus.kv.put('channel/audio/desk', { type: 'wing', address: desk.address }, { merge: true });
  await state('online');
  talker.close();
  assert.deepEqual(desk.sets, []);
});

test('the link: a report between a request and its answer, and an unanswered request, do not mix up answers', async () => {
  const own = await startDesk({ echo: true });
  const reports = [];
  const link = await connect({ host: '127.0.0.1', port: own.port, onReport: (path, value) => reports.push([path, value]), onClose: () => {} });
  await link.define('/ch/1/fdr');
  const answers = [];
  for (let i = 0; i < 200; i++) {
    answers.push(link.read(`/ch/${(i % 40) + 1}/$name`), link.read('/ch/1/fdr'), link.read('/no/such'));
    if (i % 20 === 0) own.change('/ch/1/fdr', -i / 20);
  }
  const got = await Promise.all(answers);
  for (let i = 0; i < 200; i++) {
    assert.equal(got[i * 3], own.get(`/ch/${(i % 40) + 1}/$name`));
    assert.equal(typeof got[i * 3 + 1], 'number');
    assert.equal(got[i * 3 + 2], undefined);
  }
  assert.equal(await link.read('/ch/1/fdr'), -9);
  assert.equal(await link.write('/ch/1/mute', true), true);
  assert.deepEqual(reports.at(-1), ['/ch/1/mute', true]);
  link.close();
  await assert.rejects(link.read('/ch/1/fdr'), { code: 'offline' });
  await assert.rejects(link.write('/ch/1/mute', false), { code: 'offline' });
  await wait(50);
  assert.equal(own.get('/ch/1/mute'), 1);
  await own.stop();
});

test('settings of another processor model: the model first, then its own parameters; undo brings the old one back', async () => {
  desk.quiet('/ch/11/eq/1g', 5);
  desk.sets.length = 0;
  const asked = { 'eq/on': true, 'eq/model': 'SOUL', 'eq/lmg': 3, 'eq/lmf': 500, 'eq/1/gain': 2 };
  const { refused: left, before } = await bus.request('audio/desk/@apply', { strip: 'ch/11', values: asked }, { timeout: 10_000 });
  assert.deepEqual(left, ['eq/1/gain'], 'this model has no such band');
  assert.deepEqual(desk.sets.map((s) => s.path), ['/ch/11/eq/mdl', '/ch/11/eq/lmg', '/ch/11/eq/lmf', '/ch/11/eq/on']);
  assert.deepEqual([before['eq/model'], before['eq/1/gain'], before['eq/on']], ['STD', 5, false]);
  const undone = await bus.request('audio/desk/@apply', { strip: 'ch/11', values: before }, { timeout: 10_000 });
  assert.deepEqual(undone.refused, []);
  assert.deepEqual([desk.get('/ch/11/eq/mdl'), desk.get('/ch/11/eq/1g'), desk.get('/ch/11/eq/on')], ['STD', 5, 0]);
});

test('effect units: a graphic equaliser by its frequencies, a preset of one, and where each is inserted', async () => {
  assert.deepEqual([await get('audio/desk/rack/1/model'), await get('audio/desk/rack/2/model'), await get('audio/desk/rack/16/model')], ['HALL', 'GEQ', 'NONE']);
  const token = bus.token('audio/desk/@open/rack/2/test');
  const def = await until(() => get('audio/desk/def/rack/2'), { ...WAIT, what: 'the definitions' });
  assert.equal(Object.keys(def).filter((leaf) => /^par\/geq\/\d+$/.test(leaf)).length, 31);
  assert.deepEqual([def['par/geq/31'].minimum, def.mix.maximum, def._a_chn.readOnly, !!def['par/type']], [-15, 100, true, true]);
  await set('audio/desk/rack/2/par/geq/1250', -3);
  await set('audio/desk/rack/2/par/geq/level', 1);
  assert.deepEqual([desk.get('/fx/2/1k25'), desk.get('/fx/2/TRIM')], [-3, 1]);
  desk.change('/fx/2/31', 4);
  await reads('audio/desk/rack/2/par/geq/31', 4);

  // Another model on the surface, and back with everything it had by one request.
  const { before } = await bus.request('audio/desk/@apply', { strip: 'rack/2', values: { model: 'HALL', 'par/dcy': 2.5 } }, { timeout: 10_000 });
  await until(async () => (await get('audio/desk/def/rack/2'))['par/dcy'], { ...WAIT, what: 'the reverb' });
  assert.equal(await get('audio/desk/rack/2/par/geq/31'), undefined);
  assert.ok(Math.abs(desk.get('/fx/2/dcy') - 2.5) < 0.001);
  const back = await bus.request('audio/desk/@apply', { strip: 'rack/2', values: before }, { timeout: 10_000 });
  assert.deepEqual([back.refused, desk.get('/fx/2/mdl'), desk.get('/fx/2/31'), desk.get('/fx/2/1k25'), desk.get('/fx/2/TRIM')], [[], 'GEQ', 4, -3, 1]);
  token();

  await set('audio/desk/ch/10/insert/1/effect', 'FX1');
  assert.equal(desk.get('/ch/10/preins/ins'), 'FX1');
  desk.change('/ch/11/preins/ins', 'FX2');
  await reads('audio/desk/ch/11/insert/1/effect', 'FX2'); // mirrored though nobody has the strip open
  await refused(set('audio/desk/rack/17/model', 'NONE'), 'not-found');
});

test('a parameter a cue set goes when its effect does', async () => {
  desk.change('/fx/3/mdl', 'HALL');
  await until(() => set('audio/desk/rack/3/par/size', 40).then(() => true, () => false), { ...WAIT, what: 'the reverb' });
  await reads('audio/desk/rack/3/par/size', 40);
  desk.change('/fx/3/mdl', 'PIA');
  await reads('audio/desk/rack/3/par/size', undefined);
});

test('patches: an output takes its group and number together, and is off between them', async () => {
  const apply = (values, strip = 'patch/1') => bus.request('audio/desk/@apply', { strip, values }, { timeout: 10_000 });
  const token = bus.token('audio/desk/@open/patch/1/test');
  const def = await until(() => get('audio/desk/def/patch/1'), { ...WAIT, what: 'the outputs' });
  assert.deepEqual([Object.keys(def).length, def['to/8/input'].maximum], [16, 64]);
  for (const group of def['to/1/group'].enum) assert.ok(group === 'OFF' || DESK.groups[group].count > 0, group);
  const sent = (from) => desk.sets.slice(from).filter((s) => s.path.startsWith('/io/')).map((s) => [s.path.slice(8), s.value]);

  await apply({ 'to/3/group': 'BUS', 'to/3/input': 5 });
  assert.deepEqual([desk.get('/io/out/LCL/3/grp'), desk.get('/io/out/LCL/3/in')], ['BUS', 5]);
  let from = desk.sets.length;
  const { set: count, refused: not, before } = await apply({ 'to/3/group': 'MAIN', 'to/3/input': 2 });
  assert.deepEqual([count, not, before], [2, [], { 'to/3/group': 'BUS', 'to/3/input': 5 }]);
  assert.deepEqual(sent(from), [['LCL/3/grp', 'OFF'], ['LCL/3/in', 2], ['LCL/3/grp', 'MAIN']]);
  await reads('audio/desk/patch/1/to/3/group', 'MAIN');

  // The same group, another number: nothing is switched off. A group that is not there: neither.
  from = desk.sets.length;
  await apply({ 'to/3/group': 'MAIN', 'to/3/input': 1 });
  assert.deepEqual(sent(from), [['LCL/3/in', 1]]);
  from = desk.sets.length;
  assert.deepEqual((await apply({ 'to/3/group': 'BUS', 'to/3/input': 65 })).refused, ['to/3/group', 'to/3/input']);
  assert.deepEqual([sent(from), await get('audio/desk/patch/1/to/3/group')], [[], 'MAIN']);

  await apply(before);
  assert.deepEqual([desk.get('/io/out/LCL/3/grp'), desk.get('/io/out/LCL/3/in')], ['BUS', 5]);

  // A number the desk does not take once the output is off: back to what it had, and named.
  desk.deaf.add('/io/out/LCL/3/in');
  const failed = await apply({ 'to/3/group': 'MAIN', 'to/3/input': 2, 'to/5/group': 'MTX', 'to/5/input': 3 });
  desk.deaf.clear();
  assert.deepEqual([failed.set, failed.refused], [2, ['to/3/group', 'to/3/input']]);
  assert.deepEqual([desk.get('/io/out/LCL/3/grp'), desk.get('/io/out/LCL/3/in'), desk.get('/io/out/LCL/5/grp')], ['BUS', 5, 'MTX']);
  await reads('audio/desk/patch/1/to/3/group', 'BUS');

  desk.change('/io/out/LCL/4/grp', 'MTX');
  await reads('audio/desk/patch/1/to/4/group', 'MTX');
  token();
  const inputs = `patch/${DESK.patches.length}`;
  await apply({ alt: true }, inputs);
  assert.equal(desk.get('/io/altsw'), 1);
  await refused(set('audio/desk/patch/13/alt', true), 'not-found');
});

test('the spectrum and the meters come at the same time, and end each by itself', async () => {
  const { requests } = desk.meters;
  desk.band(47, -21);
  let bands = null;
  let levels = null;
  const offs = [bus.subscribe('audio/desk/@rta', (b) => (bands = b)), bus.subscribe('audio/desk/@meter', (b) => (levels = b))];
  const meters = bus.token('audio/desk/@watch/both');
  await until(() => levels, { ...WAIT, what: 'the meters' });
  const spectrum = bus.token('audio/desk/@watchrta/both');
  await until(() => bands?.[47] === 42, { ...WAIT, what: 'the spectrum' });
  desk.level(15 * 4 + 76 * 8, -11);
  await until(() => meterReader(DESK)(new DataView(levels.buffer, levels.byteOffset, levels.byteLength), 'dca', 16).in === -11, { ...WAIT, what: 'the meters beside it' });
  assert.equal(bands.length, 120);
  await wait(4500);
  assert.deepEqual([desk.meters.requests - requests, desk.meters.spectrum], [2, 1], 'renewed, not asked for anew');
  meters();
  await wait(200);
  desk.band(47, -30);
  await until(() => bands[47] === 60, { ...WAIT, what: 'the spectrum without the meters' });

  await set('audio/desk/rta/1/source', 'bus/2');
  assert.equal(desk.get('/cfg/rta/rtasrc'), 50);
  await reads('audio/desk/rta/1/now', 'bus/2');
  const token = bus.token('audio/desk/@open/rta/1/test');
  const def = await until(() => get('audio/desk/def/rta/1'), { ...WAIT, what: 'its settings' });
  assert.deepEqual(Object.keys(def).sort(), ['decay', 'detector', 'now', 'nowTap', 'source', 'tap']);
  assert.deepEqual([def.source.enum.length, def.source.enum[76], def.now.readOnly], [77, 'mtx/8', true]);
  token();
  spectrum();
  for (const off of offs) off();
});

test('the effect units’ meters, and what the bands of one take away', async () => {
  for (const [at, word] of [[0, -6 * 256], [1, -7 * 256], [2, -9 * 256], [3, -10 * 256], [4, 1024], [8, 2048], [9, 77]]) desk.effect(5, at, word), desk.effect(6, at, word);
  await set('audio/desk/rack/5/model', 'C5-CMB');
  const read = meterReader(DESK, METERING.effects);
  let last = null;
  const off = bus.subscribe('audio/desk/@fxmeter', (d) => (last = new DataView(d.buffer, d.byteOffset, d.byteLength)));
  const token = bus.token('audio/desk/@watchfx/test');
  await until(() => last && read(last, 'rack', 5).take1 === -3, { ...WAIT, what: 'the meters' });
  const { inL, inR, outL, outR, take5 } = read(last, 'rack', 5);
  assert.deepEqual([inL, inR, outL, outR, take5], [-6, -7, -9, -10, -6]);
  assert.deepEqual([read(last, 'rack', 6).outR, read(last, 'rack', 6).take1], [-10, null], 'another model: only in and out');
  assert.equal(desk.meters.effects, 1);
  await set('audio/desk/rack/5/model', 'HALL');
  await until(() => read(last, 'rack', 5).take1 === null, { ...WAIT, what: 'no bands of another model' });
  token();
  off();
});
