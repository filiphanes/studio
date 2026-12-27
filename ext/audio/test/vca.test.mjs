/**
 * VCAs and linked faders: the balance by itself, then on a desk on loopback through a real hub.   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/vca.test.mjs
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { createBalance } from '../lib/vca.js';
import { startDesk } from './fake-osc.mjs';
import { WAIT, near, startAudio } from './hub.mjs';

const OFF = -144;
/** A balance over a desk that takes every level. */
function model(vcas, faders) {
  const b = createBalance(() => vcas);
  for (const [strip, db] of Object.entries(faders)) b.heard(strip, db);
  const move = (n, db) => {
    for (const [strip, to] of b.targets(n, db)) (faders[strip] = to), b.put(strip, to);
    b.setLevel(n, db);
  };
  return { b, faders, move, desk: (strip, db) => ((faders[strip] = db), b.heard(strip, db)), drag: (strip, db) => ((to) => to && move(to.n, to.db))(b.follow(strip, db)) };
}

test('a VCA keeps the balance: down to nothing and back, over the top and back', () => {
  const vcas = [{ n: 1, strips: ['ch/1', 'ch/2', 'ch/3'], link: false }, { n: 2, strips: ['ch/2'], link: false }];
  const { b, faders, move, desk } = model(vcas, { 'ch/1': -5, 'ch/2': 0, 'ch/3': OFF });
  move(1, -10);
  assert.deepEqual(faders, { 'ch/1': -15, 'ch/2': -10, 'ch/3': OFF });
  move(1, OFF);
  assert.deepEqual(faders, { 'ch/1': OFF, 'ch/2': OFF, 'ch/3': OFF });
  move(2, -3); // under one that is down: heard when that comes back
  assert.equal(faders['ch/2'], OFF);
  move(1, 0);
  assert.deepEqual(faders, { 'ch/1': -5, 'ch/2': -3, 'ch/3': OFF });
  move(1, 9);
  assert.deepEqual(faders, { 'ch/1': 4, 'ch/2': 6, 'ch/3': OFF });
  move(2, 6);
  assert.equal(faders['ch/2'], 10, 'as far as a fader goes');
  move(2, 0);
  move(1, 0);
  assert.deepEqual(faders, { 'ch/1': -5, 'ch/2': 0, 'ch/3': OFF });

  // Moved on the desk: another level of its own, under the VCA as it stands.
  move(1, -10);
  desk('ch/1', -20);
  move(1, 0);
  assert.equal(faders['ch/1'], -10);
  // Who comes and goes does not move a fader.
  move(1, -6);
  b.keep(() => vcas.splice(0, 1, { n: 1, strips: ['ch/1', 'ch/4'], link: false }));
  desk('ch/4', -12);
  assert.deepEqual(b.targets(1, -6), [['ch/1', -16], ['ch/4', -12]]);
  assert.deepEqual(b.targets(2, 0), [['ch/2', -6]]);
  assert.deepEqual(b.targets(1, 0), [['ch/1', -10], ['ch/4', -6]]);
  // Nor does a VCA that starts again.
  b.reset(1);
  assert.deepEqual([b.level(1), b.targets(1, 0)], [0, [['ch/1', -16], ['ch/4', -12]]]);
});

test('linked faders: the same way for all, past the end of the VCA too', () => {
  const vcas = [{ n: 3, strips: ['ch/1', 'ch/2', 'ch/3'], link: true }];
  const { b, faders, drag } = model(vcas, { 'ch/1': -20, 'ch/2': -30, 'ch/3': OFF });
  drag('ch/1', -15);
  assert.deepEqual([faders, b.level(3)], [{ 'ch/1': -15, 'ch/2': -25, 'ch/3': OFF }, 5]);
  drag('ch/1', 0);
  assert.deepEqual([faders, b.level(3)], [{ 'ch/1': 0, 'ch/2': -10, 'ch/3': OFF }, 10]);
  drag('ch/2', OFF);
  assert.deepEqual(faders, { 'ch/1': OFF, 'ch/2': OFF, 'ch/3': OFF });
  drag('ch/2', -12);
  assert.deepEqual(faders, { 'ch/1': -2, 'ch/2': -12, 'ch/3': OFF });
  assert.equal(b.follow('ch/3', -10), null, 'one that was off comes up alone');
  assert.equal(b.follow('ch/9', -10), null);
});

test('linked faders at −∞: nobody jumps up or down to join one that was raised alone', () => {
  const at = () => model([{ n: 1, strips: ['ch/1', 'ch/2', 'ch/3'], link: true }], { 'ch/1': -5, 'ch/2': -10, 'ch/3': OFF });
  const one = at();
  const alone = (strip, db) => (assert.equal(one.b.follow(strip, db), null), one.desk(strip, db));
  one.drag('ch/1', OFF);
  alone('ch/3', -60);
  alone('ch/3', -55);
  assert.deepEqual(one.faders, { 'ch/1': OFF, 'ch/2': OFF, 'ch/3': -55 });
  const two = at();
  two.drag('ch/1', OFF);
  two.desk('ch/2', -6);
  assert.equal(two.b.follow('ch/1', -60), null, 'one that is heard is not pulled down');
  two.desk('ch/2', OFF);
  two.drag('ch/1', -5);
  assert.deepEqual(two.faders, { 'ch/1': -5, 'ch/2': -6, 'ch/3': OFF }, 'all of them down again: up as they went, at the level the desk gave');
});

test('a VCA opens only what it closed', () => {
  const vcas = [{ n: 1, strips: ['ch/1', 'ch/2'], link: false }, { n: 2, strips: ['ch/2', 'ch/3'], link: false }];
  const { b } = model(vcas, { 'ch/1': 0, 'ch/2': 0, 'ch/3': 0 });
  const mutes = new Set(['ch/1']);
  const press = (n, on) => {
    for (const s of b.toMute(n, on, (one) => mutes.has(one))) mutes[on ? 'add' : 'delete'](s), b.hold(s, on);
    b.setMuted(n, on);
    return [...mutes].sort();
  };
  assert.deepEqual(press(1, true), ['ch/1', 'ch/2']);
  assert.deepEqual(press(2, true), ['ch/1', 'ch/2', 'ch/3']);
  assert.deepEqual(press(1, false), ['ch/1', 'ch/2', 'ch/3'], 'the other one still holds it');
  assert.deepEqual(press(2, false), ['ch/1']);
});

let desk;
let audio;
const RAW = (db) => (db <= -90 ? 0 : db < -60 ? (db + 90) / 480 : db < -30 ? (db + 70) / 160 : db < -10 ? (db + 50) / 80 : (db + 30) / 40); // the document's "Fader"
const fader = (n) => `/ch/${String(n).padStart(2, '0')}/mix/fader`;
const on = (n) => fader(n).replace('fader', 'on');
const level = (n, db) => near(desk.get(fader(n)), RAW(db), 0.001, `channel ${n}`);
before(async () => {
  desk = await startDesk('x32');
  for (const [n, db] of [[1, -5], [2, -10], [3, -20], [4, 0]]) desk.quiet(fader(n), RAW(db));
  audio = await startAudio('x32', desk.address);
});
after(async () => {
  await audio?.stop();
  await desk?.stop();
});

test('on a desk: assigning changes nothing, the fader moves the members, a mute leaves alone what was muted', async () => {
  const { get, set, reads, nears, refused } = audio;
  assert.deepEqual((await get('audio/desk/about')).strips.vca, { count: 8, has: ['name', 'fader', 'mute'] });
  assert.equal(await get('audio/desk/vca/1/fader'), undefined);
  await refused(set('audio/desk/vca/1/fader', -3), 'not-found');
  await refused(set('audio/desk/vca/1/strips', ['vca/2']), 'invalid');
  await refused(set('audio/desk/vca/1/strips', ['mgrp/2']), 'invalid');
  await set('audio/desk/vca/1/name', 'Band');
  await set('audio/desk/vca/1/strips', ['ch/1', 'ch/2', 'ch/3']);
  await reads('audio/desk/vca/1/fader', 0);
  await reads('audio/desk/vca/1/mute', false);
  assert.deepEqual(desk.sets, []);

  await set('audio/desk/vca/1/fader', -10);
  level(1, -15), level(2, -20), level(3, -30), level(4, 0);
  await nears('audio/desk/ch/2/fader', -20, 0.05);
  await set('audio/desk/vca/1/fader', -144);
  assert.deepEqual([1, 2, 3].map((n) => desk.get(fader(n))), [0, 0, 0]);
  await refused(set('audio/desk/vca/1/fader', 11), 'invalid');

  desk.change(on(2), 0);
  await reads('audio/desk/ch/2/mute', true);
  await set('audio/desk/vca/1/mute', true);
  assert.deepEqual([1, 2, 3, 4].map((n) => desk.get(on(n))), [0, 0, 0, 1]);
  await set('audio/desk/vca/1/mute', false);
  assert.deepEqual([1, 2, 3, 4].map((n) => desk.get(on(n))), [1, 0, 1, 1]);
});

test('a backend that starts again still knows the mix under a VCA that is down', async () => {
  const { bus, set, get, state } = audio;
  desk.sets.length = 0;
  await bus.kv.put('config/ext/audio', { enabled: false });
  await until(async () => (await get('audio/desk/status'))?.state !== 'online', { ...WAIT, what: 'the backend gone' });
  await bus.kv.put('config/ext/audio', { enabled: true });
  await state('online');
  await audio.reads('audio/desk/vca/1/fader', -144);
  assert.deepEqual(desk.sets, [], 'nothing is sent by coming back');
  await set('audio/desk/vca/1/fader', 0);
  level(1, -5), level(2, -10), level(3, -20);
});

test('a drag is heard step by step, and one moved on the desk keeps its new place', async () => {
  const { set, get } = audio;
  for (let db = 0; db >= -12; db -= 0.5) await set('audio/desk/vca/1/fader', db);
  for (let db = -12; db <= -6; db += 0.5) await set('audio/desk/vca/1/fader', db);
  level(1, -11), level(2, -16), level(3, -26);
  desk.change(fader(3), RAW(-10));
  await until(async () => Math.abs((await get('audio/desk/ch/3/fader')) + 10) < 0.1, { ...WAIT, what: 'the change' });
  await set('audio/desk/vca/1/fader', 0);
  level(1, -5), level(3, -4);
  desk.change(fader(3), RAW(-20));
  await until(async () => Math.abs((await get('audio/desk/ch/3/fader')) + 20) < 0.1, { ...WAIT, what: 'the change' });
});

test('linked: a fader moved here takes the others along, one moved on the desk does not', async () => {
  const { set, get, reads, refused, bus } = audio;
  await set('audio/desk/vca/1/link', true);
  desk.sets.length = 0;
  await set('audio/desk/ch/1/fader', -8);
  level(1, -8), level(2, -13), level(3, -23);
  await until(async () => Math.abs((await get('audio/desk/vca/1/fader')) + 3) < 0.1, { ...WAIT, what: 'the VCA at -3' });
  desk.change(fader(1), RAW(-20));
  await until(async () => (await get('audio/desk/ch/1/fader')) < -19, { ...WAIT, what: 'the change' });
  await wait(100);
  level(2, -13);
  // Copied settings, a preset or an undo are of one strip.
  await bus.request('audio/desk/@apply', { strip: 'ch/1', values: { fader: -8 } });
  level(1, -8), level(2, -13);
  await set('audio/desk/vca/2/strips', ['ch/3', 'ch/4']);
  await refused(set('audio/desk/vca/2/link', true), 'exists');
  await set('audio/desk/vca/2/strips', []);
  await reads('audio/desk/vca/2/fader', undefined);
});

test('linked sends: the same send of all by as many dB, there and back, and no other mix', async () => {
  const { set, get, reads, nears, refused, bus } = audio;
  const send = (n, to) => `/ch/0${n}/mix/${String(to).padStart(2, '0')}/level`;
  const sent = (to, ...want) => want.forEach((db, i) => near(desk.get(send(i + 1, to)), RAW(db), 0.001, `channel ${i + 1} to bus ${to}`));
  const settle = async (n, to, db) => {
    desk.change(send(n, to), RAW(db));
    await until(async () => Math.abs((await get(`audio/desk/ch/${n}/send/bus/${to}/level`)) - Math.max(db, -144)) < 0.2, { ...WAIT, what: `channel ${n} to bus ${to}` });
  };
  for (const [n, db] of [[1, -10], [2, 0], [3, OFF], [4, -20]]) await settle(n, 3, db), await settle(n, 5, db);
  await set('audio/desk/ch/1/send/bus/3/level', -12);
  sent(3, -12, 0, OFF, -20);
  await set('audio/desk/vca/1/linkSends', true);
  await reads('audio/desk/vca/1/link', true);
  desk.sets.length = 0;
  const main = [1, 2, 3].map((n) => desk.get(fader(n)));
  // A drag past the top: who is there waits, and the balance is back on the way down.
  for (const db of [-8, 0, 6, -6]) await set('audio/desk/ch/1/send/bus/3/level', db);
  sent(3, -6, 6, OFF, -20);
  await nears('audio/desk/ch/2/send/bus/3/level', 6, 0.1);
  await set('audio/desk/ch/1/send/bus/3/level', OFF);
  sent(3, OFF, OFF, OFF, -20);
  await set('audio/desk/ch/2/send/bus/3/level', -2);
  sent(3, -14, -2, OFF, -20);
  await set('audio/desk/ch/3/send/bus/3/level', -30);
  sent(3, -14, -2, -30, -20);
  await set('audio/desk/ch/3/send/bus/3/level', -25);
  sent(3, -9, 3, -25, -20);
  sent(5, -10, 0, OFF, -20);
  assert.deepEqual([1, 2, 3].map((n) => desk.get(fader(n))), main, 'no main fader');

  // The desk moves one, and it has another level of its own; a copy or an undo is of one strip.
  await settle(2, 3, -20);
  sent(3, -9, -20, -25, -20);
  await set('audio/desk/ch/1/send/bus/3/level', -10);
  sent(3, -10, -21, -26, -20);
  await bus.request('audio/desk/@apply', { strip: 'ch/1', values: { 'send/bus/3/level': -15 } });
  sent(3, -15, -21, -26, -20);
  // All taken to nothing here, two raised on the desk: those are followed from where they stand, and the third stays off.
  await set('audio/desk/ch/1/send/bus/3/level', OFF);
  await settle(1, 3, -5);
  await settle(2, 3, -8);
  await set('audio/desk/ch/1/send/bus/3/level', -7);
  sent(3, -7, -10, OFF, -20);

  // One that does not follow is named; a strip follows one VCA.
  desk.deaf.add(send(2, 3));
  await assert.rejects(set('audio/desk/ch/1/send/bus/3/level', -20), (err) => err.code === 'failed' && /CH 2/.test(err.message) && !/CH 1/.test(err.message));
  desk.deaf.clear();
  await set('audio/desk/vca/2/strips', ['ch/3', 'ch/4']);
  await refused(set('audio/desk/vca/2/linkSends', true), 'exists');
  await set('audio/desk/vca/2/strips', []);
  await set('audio/desk/vca/1/linkSends', false);
  await set('audio/desk/ch/2/send/bus/3/level', -3);
  near(desk.get(send(2, 3)), RAW(-3), 0.001);
  near(desk.get(send(1, 3)), RAW(-20), 0.001);
});

test('a scene puts the members where it wants them: the VCA starts again, and the desk hears nothing', async () => {
  const { get, reads, nears, run } = audio;
  desk.quiet('/-show/showfile/scene/003/hasdata', 1);
  desk.quiet('/-show/showfile/scene/003/name', 'Worship');
  assert.notEqual(await get('audio/desk/vca/1/fader'), 0);
  desk.sets.length = 0;
  await run('sceneRecall', { name: 'Worship' });
  await reads('audio/desk/vca/1/fader', 0);
  await nears('audio/desk/ch/1/fader', -10, 0.1);
  assert.deepEqual(desk.sets.map((s) => s.address), ['/-action/goscene']);
  await audio.set('audio/desk/vca/1/fader', -5);
  level(1, -15), level(2, -15);
});

test('a member that does not follow is named, and a desk that is away takes nothing', async () => {
  const { set, get, state } = audio;
  desk.deaf.add(fader(2)).add(on(3));
  await assert.rejects(set('audio/desk/vca/1/fader', -10), (err) => err.code === 'failed' && /CH 2/.test(err.message) && !/CH 1/.test(err.message));
  assert.equal(await get('audio/desk/vca/1/fader'), -5);
  level(1, -20), level(2, -15);
  await assert.rejects(set('audio/desk/vca/1/mute', true), /CH 3/);
  assert.equal(await get('audio/desk/vca/1/mute'), false, 'not muted while one is heard');
  desk.deaf.clear();
  await set('audio/desk/vca/1/mute', true);
  await set('audio/desk/vca/1/mute', false);
  assert.deepEqual([1, 2, 3].map((n) => desk.get(on(n))), [1, 0, 1]);
  await set('audio/desk/vca/1/fader', -5);
  level(1, -15), level(2, -15);

  desk.freeze();
  await state('offline');
  await audio.refused(set('audio/desk/vca/1/fader', 0), 'offline');
  desk.quiet(fader(2), RAW(-3)); // moved while nobody was listening
  desk.thaw();
  await state('online');
  await audio.reads('audio/desk/vca/1/fader', 0);
  level(1, -15), level(2, -3);
  assert.deepEqual(desk.unknown, []);
});
