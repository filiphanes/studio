/**
 * The SQ driver against a desk on loopback (fake-sq.mjs), through a real hub.   HUB_BIN=dist/studio-agent node --test ext/audio/test/sq.test.mjs
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { until } from '../../../test/helpers/browser-harness.mjs';
import sq, { LAWS, createParser, numbers } from '../drivers/sq/index.js';
import { startSq } from './fake-sq.mjs';
import { WAIT, near, startAudio } from './hub.mjs';

let desk;
let audio;
const at = (msb, lsb) => msb * 128 + lsb;
before(async () => {
  desk = await startSq({ channel: 4 });
  audio = await startAudio('sq', desk.address);
});
after(async () => {
  await audio?.stop();
  await desk?.stop();
});

test('parameter numbers, against the examples and corners of the document’s tables', () => {
  const of = new Map([...numbers()].map(([param, number]) => [param, `${(number >> 7).toString(16)} ${(number & 127).toString(16)}`.toUpperCase()]));
  const printed = {
    'ch/1/mute': '0 0', 'main/1/mute': '0 44', 'mgrp/4/mute': '4 3', 'dca/8/mute': '2 7', 'fx/8/mute': '0 43', 'bus/12/mute': '0 50', 'fxs/4/mute': '0 54', 'mtx/3/mute': '0 57',
    'ch/40/fader': '40 27', 'grp/5/fader': '40 34', 'ch/40/send/bus/5/level': '44 1C', 'grp/4/send/bus/8/level': '45 2F', 'fx/2/send/bus/3/level': '46 22', 'ch/48/send/bus/12/level': '45 3',
    'ch/36/send/fxs/3/level': '4D 22', 'grp/12/send/fxs/4/level': '4E 3', 'fx/8/send/fxs/4/level': '4E 23', 'main/1/send/mtx/3/level': '4E 26', 'grp/9/send/mtx/3/level': '4E 65',
    'main/1/fader': '4F 0', 'bus/8/fader': '4F 8', 'fxs/4/fader': '4F 10', 'mtx/3/fader': '4F 13', 'dca/8/fader': '4F 27',
    'ch/24/pan': '50 17', 'ch/24/send/bus/5/pan': '52 5C', 'grp/3/send/bus/2/pan': '55 1D', 'ch/37/send/bus/8/pan': '53 7B', 'main/1/send/mtx/3/pan': '5E 26', 'bus/5/send/mtx/1/pan': '5E 33',
    'ch/1/send/main/1/on': '60 0', 'fx/1/send/bus/7/on': '66 1A', 'grp/1/send/bus/3/on': '65 6', 'grp/2/send/mtx/2/on': '6E 4F', 'fx/2/send/fxs/3/on': '6E A', 'ch/48/send/grp/12/on': '6B 33', 'fx/8/send/grp/12/on': '6C 13',
  };
  for (const [param, number] of Object.entries(printed)) assert.equal(of.get(param), number, param);
  assert.ok(!of.has('grp/12/send/bus/1/level') && of.has('grp/11/send/bus/1/level'));
  assert.equal(new Set([...numbers()].map(([, n]) => n)).size, of.size, 'no number twice');
});

// By its table: the document's own example of −12 dB (6B 06) is not on it.
test('both fader laws have the levels of the document', () => {
  for (const [db, msb, lsb] of [[10, 0x7f, 0x7f], [4, 0x7a, 0x37], [0, 0x76, 0x5c], [-12, 0x6b, 0x4b], [-20, 0x64, 0x16], [-45, 0x4c, 0x7d], [-70, 0x35, 0x65], [-144, 0, 0]]) {
    near(LAWS.linear.to(db), at(msb, lsb), 30, `linear ${db} dB`);
    near(LAWS.linear.from(at(msb, lsb)), db, 0.25);
  }
  for (const [db, msb, lsb] of [[10, 0x7f, 0x40], [0, 0x62, 0], [-12, 0x3b, 0], [-20, 0x2e, 0x40], [-144, 0, 0]]) assert.deepEqual([LAWS.audio.to(db), LAWS.audio.from(at(msb, lsb))], [at(msb, lsb), db]);
});

test('messages in pieces, in running status, with a clock between', () => {
  const got = [];
  const parse = createParser((...m) => got.push(m), (...m) => got.push(m));
  for (const b of [0xb0, 0x63, 0x40, 0x62, 0xf8, 0x00, 0xfe, 0xb0, 0x06, 0x76, 0xf0, 0x7f, 0x01, 0xf7, 0xc2, 0x07]) parse([b]);
  assert.deepEqual(got, [[0, 0x63, 0x40], [0, 0x62, 0], [0, 0x06, 0x76], [2, 7]]);
});

test('connecting finds the channel and the law, reads the desk and writes nothing', async () => {
  const all = await audio.bus.kv.fetchAll('audio/desk/**');
  assert.deepEqual([all.get('audio/desk/ch/1/fader'), all.get('audio/desk/ch/48/mute'), all.get('audio/desk/dca/8/fader'), all.get('audio/desk/ch/3/pan'), all.get('audio/desk/ch/3/send/bus/12/level')], [0, false, 0, 0, -144]);
  assert.equal(all.get('audio/desk/ch/1/name'), undefined, 'the protocol has no names');
  assert.deepEqual(all.get('audio/desk/scenes'), { show: '', active: '', list: [] });
  assert.deepEqual(desk.sets, []);
});

test('changes both ways', async () => {
  desk.change('40 00', [0x64, 0x16]);
  desk.change('00 01', [0, 1]);
  await audio.reads('audio/desk/ch/1/fader', -20);
  await audio.reads('audio/desk/ch/2/mute', true);
  await audio.set('audio/desk/ch/40/send/bus/5/level', -20);
  near(desk.get('44 1C'), at(0x64, 0x16), 2);
  await audio.set('audio/desk/ch/1/pan', -100);
  assert.equal(desk.get('50 00'), 0);
  await audio.set('audio/desk/ch/1/pan', 0);
  assert.equal(desk.get('50 00'), at(0x3f, 0x7f));
  await audio.run('muteGroup', { n: 4 });
  assert.equal(desk.get('04 03'), 1);
  await audio.refused(audio.set('audio/desk/ch/1/solo', true), 'not-found');
});

test('scenes by number', async () => {
  await audio.run('sceneRecall', { index: 264 });
  await until(() => desk.scenes.at(-1) === 264, { ...WAIT, what: 'the scene' });
  await audio.run('sceneNext');
  await until(() => desk.scenes.at(-1) === 265, { ...WAIT, what: 'the next' });
  desk.scene(7);
  await until(async () => (await audio.get('audio/desk/scenes')).index === 7, { ...WAIT, what: 'a scene recalled on the desk' });
  await audio.refused(audio.run('sceneRecall', { index: 301 }), 'not-found');
});

test('somebody changes the fader law: no level is taken for another', async () => {
  const { port } = desk;
  await desk.stop();
  await audio.state('offline');
  await audio.refused(audio.set('audio/desk/ch/1/fader', 0), 'offline');
  desk = await startSq({ port, channel: 9, law: 'audio', running: true });
  await audio.state('online');
  await audio.reads('audio/desk/ch/1/fader', 0);
  await audio.set('audio/desk/ch/1/fader', -12);
  assert.equal(desk.get('40 00'), at(0x3b, 0x00));
  assert.equal(desk.sets.length, 1);
});

test('a desk whose levels are all down shows and takes none, until one is up', async (t) => {
  const own = await startSq({});
  t.after(() => own.stop());
  for (const [, number, kind] of numbers()) if (kind === 'level') own.change(`${(number >> 7).toString(16).toUpperCase().padStart(2, '0')} ${(number & 127).toString(16).toUpperCase().padStart(2, '0')}`, [0, 0]);
  const reports = new Map();
  const session = await sq.connect({ host: '127.0.0.1', port: own.port, onReport: (p, v) => reports.set(p, v), onEvent() {}, onClose() {} });
  await session.sync(['ch/1/fader', 'ch/1/mute']);
  assert.equal(reports.get('ch/1/mute'), false);
  assert.ok(![...reports.keys()].some((param) => param.endsWith('/fader')));
  assert.throws(() => session.write('ch/1/fader', 0), { code: 'busy' });
  own.change('40 00', [0x64, 0x16]);
  await until(() => reports.get('ch/1/fader') === -20, { ...WAIT, what: 'the law' });
  await session.write('ch/1/fader', 0);
  near(own.get('40 00'), at(0x76, 0x5c), 1);
  session.close();
});
