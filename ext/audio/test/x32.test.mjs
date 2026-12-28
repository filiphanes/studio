/**
 * The X32 driver against a desk on loopback (fake-osc.mjs), through a real hub.   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/x32.test.mjs
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import { LAYOUTS } from '../drivers/osc-layout.js';
import { decode, encode } from '@studio/node/osc';
import { METERING, meterReader } from '../lib/model.js';
import { startDesk } from './fake-osc.mjs';
import { WAIT, near, startAudio } from './hub.mjs';

let desk;
let audio;
before(async () => {
  desk = await startDesk('x32');
  desk.quiet('/ch/01/config/name', 'Kick');
  desk.quiet('/-show/showfile/scene/000/hasdata', 1);
  desk.quiet('/-show/showfile/scene/000/name', 'Default');
  for (const [n, name] of [['003', 'Worship'], ['007', 'Sermon']]) desk.quiet(`/-show/showfile/scene/${n}/hasdata`, 1), desk.quiet(`/-show/showfile/scene/${n}/name`, name);
  audio = await startAudio('x32', desk.address);
});
after(async () => {
  await audio?.stop();
  await desk?.stop();
});

test('messages as the document prints them', () => {
  assert.equal(encode('/ch/01/mix/fader', [['f', 0.825]]).toString('hex'), '2f63682f30312f6d69782f6661646572000000002c6600003f533333');
  assert.equal(encode('/ch/02/mix/pan', [['f', 0.75]]).toString('hex'), '2f63682f30322f6d69782f70616e00002c6600003f400000');
  assert.equal(encode('/meters', [['s', '/meters/6'], ['i', 16]]).toString('hex'), '2f6d6574657273002c7369002f6d65746572732f3600000000000010');
  const blob = decode(Buffer.from('2f6d65746572732f360000002c6200000000001404000000fd1d2137fdff7f3f0000803f6ebbd534', 'hex'));
  assert.equal(blob.address, '/meters/6');
  assert.equal(blob.args[0].length, 20);
  for (const bad of ['', '2f61', '2f6100002c620000ffffffff', '00']) assert.equal(decode(Buffer.from(bad, 'hex')), null, bad);
});

test('every parameter of the driver is one the document lists, with its type', async () => {
  for (const type of ['x32', 'xair']) {
    const own = type === 'x32' ? desk : await startDesk(type);
    for (const [param, { address, codec }] of LAYOUTS[type]().specs) {
      const held = (() => {
        try {
          return own.get(address);
        } catch {
          return assert.fail(`${param}: ${address} is not in the document`);
        }
      })();
      assert.equal(typeof held === 'string', codec.type === 's', `${param}: ${address}`);
    }
    if (own !== desk) await own.stop();
  }
});

test('connecting reads the desk and writes nothing to it', async () => {
  const all = await audio.bus.kv.fetchAll('audio/desk/**');
  assert.deepEqual([all.get('audio/desk/ch/1/name'), all.get('audio/desk/ch/1/fader'), all.get('audio/desk/ch/1/mute'), all.get('audio/desk/ch/2/pan')], ['Kick', 0, false, 0]);
  assert.equal(all.get('audio/desk/ch/32/send/bus/16/level'), -144);
  assert.equal(all.get('audio/desk/main/2/fader'), 0);
  assert.equal(all.get('audio/desk/mgrp/6/mute'), false);
  assert.ok(!all.has('audio/desk/ch/1/eq/on'));
  assert.deepEqual(all.get('audio/desk/status'), { state: 'online', type: 'x32', address: desk.address, name: 'X32-TEST', model: 'X32', firmware: '4.06', serial: '', locked: false, error: '' });
  assert.deepEqual(all.get('audio/desk/scenes'), { show: 'SUNDAY', active: 'Default', index: 0, list: [{ index: 0, name: 'Default' }, { index: 3, name: 'Worship' }, { index: 7, name: 'Sermon' }] });
  assert.deepEqual(desk.sets, []);
  assert.deepEqual(desk.unknown, [], 'every question was one the desk knows');
});

test('changes both ways, in the units of every desk', async () => {
  desk.change('/ch/01/mix/fader', 0.5);
  desk.change('/ch/02/mix/on', 0);
  desk.change('/dca/3/on', 0);
  await audio.reads('audio/desk/ch/1/fader', -10);
  await audio.reads('audio/desk/ch/2/mute', true);
  await audio.reads('audio/desk/dca/3/mute', true);
  assert.equal((await audio.set('audio/desk/ch/1/fader', 3)).value, 3);
  near(desk.get('/ch/01/mix/fader'), 0.825, 0.0001, 'the document’s position of 3 dB');
  await audio.set('audio/desk/ch/1/fader', -144);
  assert.equal(desk.get('/ch/01/mix/fader'), 0);
  await audio.set('audio/desk/ch/1/mute', true);
  assert.equal(desk.get('/ch/01/mix/on'), 0);
  await audio.set('audio/desk/ch/5/pan', 50);
  assert.equal(desk.get('/ch/05/mix/pan'), 0.75);
  await audio.set('audio/desk/bus/12/solo', true);
  assert.equal(desk.get('/-stat/solosw/60'), 1);
  await audio.set('audio/desk/ch/4/send/bus/9/level', -30);
  assert.equal(desk.get('/ch/04/mix/09/level'), 0.25);
  await audio.set('audio/desk/ch/4/name', 'Snare');
  assert.equal(desk.get('/ch/04/config/name'), 'Snare');
  assert.ok(desk.sets.every((s) => typeof s.value !== 'number' || s.type !== 'f' || (s.value >= 0 && s.value <= 1)));
});

test('a set is answered with its own value, though the desk answers the next question before it has applied it', async () => {
  desk.sets.length = 0;
  for (let i = 0; i < 20; i++) {
    const dB = -30 + i;
    near((await audio.set('audio/desk/ch/9/fader', dB)).value, dB, 0.1);
    await audio.nears('audio/desk/ch/9/fader', dB, 0.1);
  }
  assert.equal(desk.sets.length, 20, 'and is sent once');

  // One that is lost is sent again, but not over a hand on the desk.
  desk.deaf.add('/ch/09/mix/fader');
  const set = audio.set('audio/desk/ch/9/fader', -3);
  await until(() => desk.sets.length === 21, { interval: 1, what: 'the set' });
  desk.change('/ch/09/mix/fader', 0.5);
  await set.catch(() => {});
  await audio.reads('audio/desk/ch/9/fader', -10);
  assert.equal(desk.sets.length, 21);
  desk.deaf.delete('/ch/09/mix/fader');
});

test('what the desk would not take is refused', async () => {
  const sent = desk.sets.length;
  await audio.refused(audio.set('audio/desk/ch/1/fader', 12), 'invalid');
  await audio.refused(audio.set('audio/desk/ch/33/fader', 0), 'not-found');
  await audio.refused(audio.set('audio/desk/ch/1/name', 'much too long for it'), 'invalid');
  await audio.refused(audio.set('audio/desk/ch/1/dyn/ratio', 6), 'invalid');
  await audio.refused(audio.bus.kv.delete('audio/desk/ch/1/fader'), 'unsupported');
  assert.equal(desk.sets.length, sent);
});

test('an open strip has its processing, its groups, and the preamp it is patched to', async () => {
  const token = audio.bus.token('audio/desk/@open/ch/4/test');
  const def = await until(() => audio.get('audio/desk/def/ch/4'), { ...WAIT, what: 'the definitions' });
  assert.deepEqual([def['eq/2/freq'].minimum, def['eq/2/freq'].maximum, def['eq/2/freq']['x-ui'].scale], [20, 20000, 'log']);
  assert.equal(await audio.get('audio/desk/ch/4/eq/2/freq'), 632);
  await audio.set('audio/desk/ch/4/eq/2/freq', 1000);
  near(desk.get('/ch/04/eq/2/f'), 0.5663, 0.001);
  await audio.set('audio/desk/ch/4/eq/2/q', 2);
  near(desk.get('/ch/04/eq/2/q'), 0.459, 0.001, 'narrow is low');
  await audio.set('audio/desk/ch/4/dyn/ratio', 4);
  assert.equal(desk.get('/ch/04/dyn/ratio'), 6);
  await audio.set('audio/desk/ch/4/dcas', [1, 3]);
  assert.equal(desk.get('/ch/04/grp/dca'), 0b101);
  await audio.set('audio/desk/ch/4/input/gain', 24);
  assert.equal(desk.get('/headamp/003/gain'), 0.5);
  await audio.set('audio/desk/ch/4/input/phantom', true);
  assert.equal(desk.get('/headamp/003/phantom'), 1);
  // Patched to another preamp on the desk: gain and phantom are that one's now.
  desk.quiet('/-ha/03/index', 40);
  desk.quiet('/headamp/040/gain', 1);
  desk.change('/ch/04/config/source', 9);
  await audio.reads('audio/desk/ch/4/input/gain', 60);
  await audio.set('audio/desk/ch/4/input/phantom', true);
  assert.equal(desk.get('/headamp/040/phantom'), 1);
  // Patched to nothing.
  desk.quiet('/-ha/03/index', -1);
  desk.change('/ch/04/config/source', 0);
  await until(async () => !(await audio.get('audio/desk/def/ch/4'))['input/gain'], { ...WAIT, what: 'no preamp' });
  await audio.refused(audio.set('audio/desk/ch/4/input/gain', 10), 'not-found');
  token();
  await until(async () => (await audio.get('audio/desk/def/ch/4')) === undefined, { ...WAIT, what: 'the definitions to go' });
  assert.equal(await audio.get('audio/desk/ch/4/eq/on'), undefined);
});

test('scenes by name, number, next and previous, over the empty slots', async () => {
  await audio.run('sceneRecall', { name: 'Sermon' });
  await until(async () => (await audio.get('audio/desk/scenes')).index === 7, { ...WAIT, what: 'the scene' });
  await audio.reads('audio/desk/ch/20/fader', -10); // the desk reported none of the levels
  await audio.run('scenePrev');
  await until(async () => (await audio.get('audio/desk/scenes')).active === 'Worship', { ...WAIT, what: 'the one before' });
  await audio.run('sceneRecall', { index: 0 });
  await until(async () => (await audio.get('audio/desk/scenes')).active === 'Default', { ...WAIT, what: 'scene 0' });
  await audio.refused(audio.run('sceneRecall', { index: 5 }), 'not-found');
  await audio.refused(audio.run('scenePrev'), 'not-found');
  assert.deepEqual(desk.sets.filter((s) => s.address === '/-action/goscene').map((s) => s.value), [7, 3, 0]);
});

test('a scene recalled on the desk is noticed also while its scene page shows cues, which scene it is then not', async () => {
  const scene = (index, active) => until(async () => ((s) => s.index === index && s.active === active)(await audio.get('audio/desk/scenes')), { ...WAIT, what: `scene ${index} ${active}` });
  desk.quiet('/-prefs/show_control', 0);
  await audio.run('sceneRecall', { index: 3 });
  await scene(3, 'Worship');
  await audio.set('audio/desk/ch/20/fader', -30);
  desk.change('/-action/goscene', 7);
  await scene(undefined, '');
  await audio.reads('audio/desk/ch/20/fader', -10);
  desk.quiet('/-prefs/show_control', 1);
  desk.change('/-action/goscene', 0);
  await scene(0, 'Default');
});

test('mute groups and DCAs by command', async () => {
  await audio.run('muteGroup', { n: 2 });
  assert.equal(desk.get('/config/mute/2'), 1);
  await audio.run('muteDca', { n: 1, mute: true });
  assert.equal(desk.get('/dca/1/on'), 0);
  await audio.refused(audio.run('muteGroup', { n: 7 }), 'not-found');
});

test('meters while somebody watches', async () => {
  desk.level('/meters/1', 0, 0.5);
  desk.level('/meters/1', 64, 0.25);
  desk.level('/meters/2', 22, 1);
  desk.level('/meters/13', 33, 0.1);
  await wait(200);
  assert.equal(desk.meters.requests, 0);
  const read = meterReader(LAYOUTS.x32().desk);
  let last = null;
  const off = audio.bus.subscribe('audio/desk/@meter', (d) => (last = new DataView(d.buffer, d.byteOffset, d.byteLength)));
  const token = audio.bus.token('audio/desk/@watch/test');
  await until(() => last && read(last, 'main', 1).out === 0 && read(last, 'aux', 2).in !== null && read(last, 'ch', 1).in !== null, { ...WAIT, what: 'the meters' });
  near(read(last, 'ch', 1).in, -6.02, 0.01);
  near(read(last, 'ch', 1).dyn, -12.04, 0.01);
  near(read(last, 'aux', 2).in, -20, 0.01);
  assert.equal(read(last, 'dca', 1).in, null, 'a DCA has no meter there');
  token();
  off();
});

test('the effect units’ meters are asked for by themselves, and end by themselves', async () => {
  const before = { ...desk.meters };
  desk.level('/meters/9', 8, 0.5); // the third unit's first send, and its second return
  desk.level('/meters/9', 11, 0.1);
  const read = meterReader(LAYOUTS.x32().desk, METERING.effects);
  let last = null;
  let frames = 0;
  const off = audio.bus.subscribe('audio/desk/@fxmeter', (d) => (frames++, (last = new DataView(d.buffer, d.byteOffset, d.byteLength))));
  const token = audio.bus.token('audio/desk/@watchfx/test');
  await until(() => last && read(last, 'rack', 3).inL > -7, { ...WAIT, what: 'the meters' });
  near(read(last, 'rack', 3).inL, -6.02, 0.01);
  near(read(last, 'rack', 3).outR, -20, 0.01);
  assert.deepEqual([read(last, 'rack', 3).inR, read(last, 'rack', 8).outL, read(last, 'rack', 3).take1], [-127, -127, null]);
  assert.equal(read(last, 'ch', 1), null);
  assert.deepEqual([desk.meters['/meters/9'], desk.meters['/meters/1']], [1, before['/meters/1']], 'nothing of the strips');
  frames = 0;
  await wait(1500);
  assert.ok(frames >= 1 && frames <= 3, `levels that stand still are sent once a second, not ${frames} times`);
  token();
  await wait(300);
  frames = 0;
  desk.level('/meters/9', 8, 1);
  await wait(300);
  assert.equal(frames, 0);
  off();
});

test('a desk that goes silent is noticed, and hears nothing of what was asked meanwhile', async () => {
  desk.freeze();
  await audio.refused(audio.set('audio/desk/ch/6/fader', 5), 'failed');
  await audio.state('offline');
  await audio.refused(audio.set('audio/desk/ch/6/fader', 5), 'offline');
  const sent = desk.sets.length;
  desk.thaw();
  await audio.state('online');
  await wait(300);
  assert.equal(desk.sets.length, sent);
  assert.notEqual(desk.get('/ch/06/mix/fader'), 0.875);
});

const apply = (strip, values) => audio.bus.request('audio/desk/@apply', { strip, values });

test('settings put on a strip: only what differs is sent, switches off first and on last, and undo is the same again', async () => {
  desk.quiet('/ch/05/gate/on', 1);
  desk.quiet('/ch/05/dyn/on', 0);
  desk.sets.length = 0;
  const values = { 'gate/on': false, 'dyn/on': true, 'dyn/threshold': -18, 'dyn/ratio': 4, 'eq/2/freq': 400, 'eq/2/gain': -6 };
  const { set, refused, before } = await apply('ch/5', values);
  assert.deepEqual([set, refused], [6, []]);
  const order = desk.sets.map((s) => s.address);
  assert.equal(order[0], '/ch/05/gate/on');
  assert.equal(order.at(-1), '/ch/05/dyn/on');
  assert.ok(order.every((address) => address.startsWith('/ch/05/')));
  assert.equal(before['gate/on'], true);
  assert.ok('gate/hold' in before && 'eq/4/type' in before && !('fader' in before), 'all of the touched parts, and none of the others');
  desk.sets.length = 0;
  assert.equal((await apply('ch/5', values)).set, 0, 'a strip that has it all hears nothing');
  assert.deepEqual(desk.sets, []);
  assert.equal((await apply('ch/5', before)).set, 6);
  assert.deepEqual([desk.get('/ch/05/gate/on'), desk.get('/ch/05/dyn/on')], [1, 0]);
  assert.equal(await audio.get('audio/desk/ch/5/dyn/threshold'), undefined, 'a strip nobody has open is not mirrored for it');
});

test('what must not travel does not, and what the desk lacks is named', async () => {
  desk.sets.length = 0;
  const { set, refused } = await apply('ch/6', { 'input/phantom': true, mute: true, solo: true, 'source/input': 'In 09', 'insert/on': true, 'eq/on': true, 'eq/2/gain': 40, 'eq/9/gain': 3, 'eq/1/type': 'SOUL', 'dyn/mode': 7 });
  assert.equal(set, 1);
  assert.deepEqual(refused, ['dyn/mode', 'eq/1/type', 'eq/2/gain', 'eq/9/gain']);
  assert.deepEqual([...new Set(desk.sets.map((s) => s.address))], ['/ch/06/eq/on']);
  for (const [strip, code] of [['dca/1', 'not-found'], ['ch/33', 'not-found'], ['ch', 'invalid'], ['ch/1/eq', 'invalid']]) await audio.refused(apply(strip, { 'eq/on': true }), code);
  await audio.refused(audio.bus.request('audio/desk/@apply', { strip: 'ch/1' }), 'invalid');
});

test('a preset in a cue, also one saved on another make', async () => {
  await audio.bus.kv.put('config/audio/presets/p1', { name: 'Vocal', desk: 'wing', values: { 'filter/lowcut': true, 'filter/lowcutFreq': 120, 'eq/model': 'STD', 'eq/1/gain': 3, 'filter/tilt': 1 } });
  assert.deepEqual((await audio.bus.request('audio/@presets', { q: 'voc' })).items, [{ value: 'Vocal' }]);
  assert.ok((await audio.bus.request('audio/@strips', { q: 'kick' })).items.some(({ value, label }) => value === 'ch/1' && label === 'CH 1 · Kick'));
  await audio.run('presetApply', { preset: 'Vocal', strip: 'ch/7' });
  assert.equal(desk.get('/ch/07/preamp/hpon'), 1);
  await audio.refused(audio.run('presetApply', { preset: 'Nobody', strip: 'ch/7' }), 'not-found');
  await audio.refused(audio.run('presetApply', { preset: 'Vocal', strip: 'dca/1' }), 'invalid');
});

test('an effect unit: its parameters are its model’s, and go with it', async () => {
  assert.equal(await audio.get('audio/desk/rack/1/model'), 'HALL');
  assert.equal(await audio.get('audio/desk/rack/5/model'), 'GEQ2', 'the second half numbers its models otherwise');
  const token = audio.bus.token('audio/desk/@open/rack/1/test');
  const def = await until(() => audio.get('audio/desk/def/rack/1'), { ...WAIT, what: 'the definitions' });
  assert.equal(def.model.enum.length, 61);
  assert.equal(def.model.gddOptions.labels.HALL, 'Hall Reverb');
  assert.deepEqual(Object.keys(def).filter((leaf) => leaf.startsWith('par/')).slice(0, 3), ['par/preDelay', 'par/decay', 'par/size']);
  assert.equal(await audio.get('audio/desk/rack/1/par/preDelay'), 100);
  await audio.set('audio/desk/rack/1/par/preDelay', 40);
  near(desk.get('/fx/1/par/01'), 0.2, 0.0001);
  await audio.set('audio/desk/rack/1/source/left', 'MIX13');
  assert.equal(desk.get('/fx/1/source/l'), 13);
  desk.change('/fx/1/par/02', 0);
  await audio.reads('audio/desk/rack/1/par/decay', 0.2);

  // Another model on the surface: other parameters, and the old ones gone.
  desk.change('/fx/1/type', 10);
  await until(async () => (await audio.get('audio/desk/def/rack/1'))['par/factorLeft'], { ...WAIT, what: 'the delay' });
  await audio.reads('audio/desk/rack/1/par/time', 1501); // half way, on its grid of 1 ms
  assert.equal(await audio.get('audio/desk/rack/1/par/preDelay'), undefined);
  await audio.refused(audio.set('audio/desk/rack/1/par/preDelay', 40), 'not-found');
  await audio.set('audio/desk/rack/1/par/factorLeft', '1/2');
  assert.equal(desk.get('/fx/1/par/04'), 2);

  // And one set from here.
  await audio.set('audio/desk/rack/1/model', 'LEC');
  await until(async () => (await audio.get('audio/desk/def/rack/1'))['par/peakReduction'], { ...WAIT, what: 'the compressor' });
  assert.equal(desk.get('/fx/1/type'), 44);
  await audio.refused(audio.set('audio/desk/rack/5/model', 'HALL'), 'invalid');
  token();
});

test('what the dynamics among the effects take away, a combinator’s while its meter shows it', async () => {
  const read = meterReader(LAYOUTS.x32().desk, METERING.effects);
  let last = null;
  const off = audio.bus.subscribe('audio/desk/@fxmeter', (d) => (last = new DataView(d.buffer, d.byteOffset, d.byteLength)));
  const tokens = ['audio/desk/@watchfx/test', 'audio/desk/@open/rack/1/test'].map((key) => audio.bus.token(key));
  desk.level('/meters/14', 0, 0.625 * 10 ** (-6 / 13)); // half of what the needle of a Leisure Comp rests at
  await until(() => last && Math.abs(read(last, 'rack', 1).take1 + 6) < 0.05, { ...WAIT, what: 'the needle' });
  assert.deepEqual([read(last, 'rack', 1).take2, read(last, 'rack', 2).take1], [null, null]);
  await audio.set('audio/desk/rack/1/model', 'CMB');
  await until(async () => (await audio.get('audio/desk/rack/1/par/meter')) === 'GR', { ...WAIT, what: 'the switch' });
  for (const [at, v] of [[0, 0.5], [2, 1], [8, 0.25]]) desk.level('/meters/14', at, v);
  const takes = () => [1, 2, 3, 4, 5, 6].map((n) => read(last, 'rack', 1)[`take${n}`]).map((v) => v && Math.round(v * 10) / 10);
  await until(() => takes().join() === '-3,-6,0,0,-1.5,', { ...WAIT, what: 'the bands' });
  desk.change('/fx/1/par/29', 2); // on the desk: PEAK
  await until(() => takes().every((v) => v === null), { ...WAIT, what: 'no bands' });
  for (const end of [...tokens, off]) end();
  assert.deepEqual(desk.unknown, []);
});

test('a graphic equaliser: 31 bands a side, by their frequency', async () => {
  await audio.set('audio/desk/rack/5/par/b/geq/1000', -6);
  near(desk.get('/fx/5/par/50'), 0.3, 0.0001);
  await audio.set('audio/desk/rack/5/par/a/geq/31', 3);
  near(desk.get('/fx/5/par/03'), 0.6, 0.0001);
  await audio.set('audio/desk/rack/5/par/a/geq/level', -1.5);
  near(desk.get('/fx/5/par/32'), 0.45, 0.0001);
  await audio.refused(audio.set('audio/desk/rack/5/par/a/geq/31', 16), 'invalid');
  await audio.refused(audio.set('audio/desk/rack/5/par/a/geq/33', 0), 'not-found');
});

test('an effect put on another unit, and undone', async () => {
  const eq = { model: 'GEQ', 'par/geq/100': -9, 'par/geq/20000': 3, 'source/left': 'MIX2' };
  const { set, refused, before } = await audio.bus.request('audio/desk/@apply', { strip: 'rack/6', values: eq });
  assert.deepEqual([set, refused, before.model, desk.get('/fx/6/type')], [3, [], 'GEQ2', 1]);
  near(desk.get('/fx/6/par/08'), 0.2, 0.0001);
  near(desk.get('/fx/6/par/31'), 0.6, 0.0001);
  await audio.bus.request('audio/desk/@apply', { strip: 'rack/6', values: before });
  assert.equal(desk.get('/fx/6/type'), 0);
  near(desk.get('/fx/6/par/64'), 0.5, 0.0001);
  // A model this unit does not take: nothing of it lands on the one that stays, though both have a level.
  const sent = desk.sets.length;
  const answer = await audio.bus.request('audio/desk/@apply', { strip: 'rack/6', values: { model: 'HALL', 'par/level': 3, 'par/a/geq/100': 6 } });
  assert.deepEqual([answer.set, answer.refused, desk.sets.length], [0, ['model', 'par/a/geq/100', 'par/level'], sent]);
  await audio.refused(audio.bus.request('audio/desk/@apply', { strip: 'rack/9', values: eq }), 'not-found');
  assert.deepEqual(desk.unknown, []);
});

test('patches: what an output gets, the desk’s blocks, and the preamps behind them', async () => {
  const token = audio.bus.token('audio/desk/@open/patch/1/test');
  const def = await until(() => audio.get('audio/desk/def/patch/1'), { ...WAIT, what: 'the outputs' });
  assert.equal(Object.keys(def).length, 16 * 5);
  const sources = def['to/1/source'].enum;
  assert.deepEqual([sources.length, sources[0], sources[1], sources[3], sources[4], sources[20], sources[26], sources[58], sources[66], sources[76]], [77, 'OFF', 'Main L', 'main/2', 'bus/1', 'mtx/1', 'ch/1', 'aux/1', 'fx/1', 'Talkback']);
  await audio.set('audio/desk/patch/1/to/7/source', 'bus/3');
  assert.equal(desk.get('/outputs/main/07/src'), 6);
  desk.change('/outputs/main/07/pos', 0);
  await audio.reads('audio/desk/patch/1/to/7/tap', 'IN/LC');
  await audio.refused(audio.set('audio/desk/patch/1/to/17/source', 'OFF'), 'not-found');
  await audio.refused(audio.set('audio/desk/patch/1/to/7/source', 'bus/17'), 'invalid');

  // Many at once, and only those back again.
  const values = { 'to/7/source': 'bus/4', 'to/8/source': 'ch/32', 'to/8/invert': true, 'to/8/delay': 12, 'to/99/source': 'OFF' };
  const { set, refused, before } = await audio.bus.request('audio/desk/@apply', { strip: 'patch/1', values });
  assert.deepEqual([set, refused, before], [4, ['to/99/source'], { 'to/7/source': 'bus/3', 'to/8/source': 'OFF', 'to/8/invert': false, 'to/8/delay': 0.3 }]);
  assert.deepEqual([desk.get('/outputs/main/08/src'), desk.get('/outputs/main/08/invert')], [57, 1]);
  near(desk.get('/outputs/main/08/delay/time'), 11.7 / 499.7, 0.0001);
  await audio.bus.request('audio/desk/@apply', { strip: 'patch/1', values: before });
  assert.deepEqual([desk.get('/outputs/main/07/src'), desk.get('/outputs/main/08/src')], [6, 0]);
  token();

  // The last value of every list is the last number the document gives it.
  const { specs } = LAYOUTS.x32();
  const last = { 'patch/6/to/48/source': [208, 'Monitor R'], 'patch/7/to/32/source': [168, 'Talkback ext.'], 'patch/8/to/in-25-32/source': [23, 'User in 25–32'], 'patch/8/to/in-aux/source': [15, 'User in 1–6'], 'patch/8/to/aes50b-41-48/source': [35, 'User in 25–32'], 'patch/8/to/out-1-4/source': [35, 'User in 25–28'], 'patch/8/to/out-13-16/source': [35, 'User in 29–32'], 'patch/3/to/16/tap': [8, 'POST'] };
  for (const [param, [raw, value]] of Object.entries(last)) assert.deepEqual([specs.get(param).codec.schema.enum.length - 1, specs.get(param).codec.from(raw)], [raw, value], param);
  assert.deepEqual([4, 20, 22].map((raw) => specs.get('patch/8/to/out-1-4/source').codec.from(raw)), ['AES50 A 1–4', 'Output 1–4', 'P16 1–4']);
  assert.deepEqual([129, 161, 169, 185, 201].map((raw) => specs.get('patch/6/to/1/source').codec.from(raw)), ['Card 1', 'Aux in 1', 'Output 1', 'P16 1', 'Aux 1']);

  // Another block behind the inputs: the channel that is open has another preamp.
  const ch = audio.bus.token('audio/desk/@open/ch/2/test');
  await until(async () => (await audio.get('audio/desk/def/ch/2'))?.['input/gain'], { ...WAIT, what: 'the preamp' });
  desk.quiet('/headamp/033/gain', 1);
  desk.quiet('/-ha/01/index', 33);
  await audio.set('audio/desk/patch/8/to/in-1-8/source', 'AES50 A 1–8');
  assert.equal(desk.get('/config/routing/IN/1-8'), 4);
  await audio.reads('audio/desk/ch/2/input/gain', 60);
  desk.quiet('/-ha/01/index', 1);
  desk.change('/config/userrout/in/02', 2);
  await audio.reads('audio/desk/ch/2/input/gain', 24);
  ch();
  await audio.set('audio/desk/patch/8/alt', true);
  assert.equal(desk.get('/config/routing/routswitch'), 1);
  assert.deepEqual(desk.unknown, []);
});

test('the spectrum: the desk’s bytes while somebody looks, and what the analyser listens to', async () => {
  const frames = [];
  const off = audio.bus.subscribe('audio/desk/@rta', (bytes) => frames.push(bytes));
  desk.band(0, -64);
  desk.band(99, -0.5);
  await wait(300);
  assert.deepEqual([desk.meters['/meters/15'], frames.length], [undefined, 0], 'nobody looks: nothing asked for');
  const token = audio.bus.token('audio/desk/@watchrta/test');
  const [first] = await until(() => frames.length && frames, { ...WAIT, what: 'a spectrum' });
  assert.deepEqual([first.length, first[0], first[1], first[99]], [100, 128, 255, 1]);
  await wait(1500);
  assert.ok(frames.length <= 4, `a spectrum that stays the same is not sent 20 times a second: ${frames.length}`);
  const still = frames.length;
  for (let i = 0; i < 10; i++) desk.band(50, -20 - i), await wait(60);
  assert.ok(frames.length - still >= 6, 'one that moves is');

  // What is set, and what the desk listens to in truth, which its own screens move.
  await audio.set('audio/desk/rta/1/source', 'bus/3');
  assert.equal(desk.get('/-prefs/rta/source'), 52);
  await audio.reads('audio/desk/rta/1/now', 'bus/3');
  await audio.set('audio/desk/rta/1/tap', 'POST EQ');
  await audio.reads('audio/desk/rta/1/nowTap', 'POST EQ');
  assert.equal(desk.get('/-stat/rtasource'), 50 + 98, 'the preference alone moves the analyser only on its own page');
  desk.quiet('/-stat/rtasource', 7);
  await audio.reads('audio/desk/rta/1/now', 'ch/8');
  assert.equal(await audio.get('audio/desk/rta/1/source'), 'bus/3');
  await audio.refused(audio.set('audio/desk/rta/1/source', 'dca/1'), 'invalid');
  token();
  await wait(400);
  frames.length = 0;
  desk.band(3, -10);
  await wait(300);
  assert.equal(frames.length, 0, 'nobody looks any more');
  off();
  const { specs } = LAYOUTS.x32();
  for (const [raw, id] of [[0, 'OFF'], [1, 'Monitor'], [2, 'ch/1'], [34, 'aux/1'], [42, 'fx/1'], [50, 'bus/1'], [66, 'mtx/1'], [72, 'main/1'], [73, 'main/2']]) assert.equal(specs.get('rta/1/source').codec.from(raw), id);
  for (const [raw, id] of [[0, 'ch/1'], [48, 'bus/1'], [71, 'main/2'], [72, 'Monitor'], [98, 'ch/1'], [146, 'bus/1'], [170, 'Monitor'], [80, undefined]]) assert.equal(specs.get('rta/1/now').codec.from(raw), id);
  assert.deepEqual(desk.unknown, []);
});
