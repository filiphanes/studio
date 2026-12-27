/**
 * A mix of Playout as a desk: the names and numbers by themselves, then the real Playout backend on a real hub.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/playout.test.mjs
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';
import driver, { describe } from '../drivers/playout.js';
import { bandsOf, curve, positionToHz, shapeOf } from '../lib/eq.js';
import { abilityOf, check, hasStrip, meterFrame, meterReader, mirrorOf, stripsOf, took } from '../lib/model.js';
import { WAIT, near, startAudio } from './hub.mjs';

const { properties } = JSON.parse(await readFile(new URL('../../playout/manifest.json', import.meta.url), 'utf8'));
const OFF = -144;
const color = (value) => ({ type: 'color', color: value });

test('a desk whose strips have gaps: they are listed, mirrored and metered by their own numbers', () => {
  const desk = { type: 'playout', mix: 'main', strips: { ch: { numbers: [10, 20], has: ['fader'] }, main: { count: 1, has: ['fader'] } }, colors: [] };
  assert.deepEqual(stripsOf(desk), [['ch', 10], ['ch', 20], ['main', 1]]);
  assert.deepEqual(mirrorOf(desk), ['ch/10/fader', 'ch/20/fader', 'main/1/fader']);
  assert.deepEqual([hasStrip(desk, 'ch', 10), hasStrip(desk, 'ch', 1), hasStrip(desk, 'bus', 1), hasStrip(null, 'ch', 1)], [true, false, false, false]);
  const frame = meterFrame(desk);
  frame.set('ch', 20, { out: -12 });
  frame.set('ch', 11, { out: 0 });
  const bytes = frame.bytes();
  const read = meterReader(desk);
  const view = new DataView(bytes.buffer);
  assert.deepEqual([read(view, 'ch', 20).out, read(view, 'ch', 10).out, read(view, 'ch', 11)], [-12, null, null]);
  // A strip is the same one while others come and go, and another one in another mix.
  const more = { ...desk, strips: { ...desk.strips, ch: { ...desk.strips.ch, numbers: [10, 15, 20] } } };
  assert.equal(abilityOf(desk, 'ch', 10), abilityOf(more, 'ch', 10));
  assert.notEqual(abilityOf(desk, 'ch', 10), abilityOf({ ...desk, mix: 'aux' }, 'ch', 10));
  assert.equal(abilityOf(desk, 'ch', 15), null);
});

test('every parameter comes back as it was set, and touches nothing beside it', () => {
  const { layer, master, records } = describe(properties);
  const stored = (spec, held) => (records[spec.key] ? { ...records[spec.key], ...held } : held);
  for (const [leaf, spec] of [...layer, ...master]) {
    const { schema } = spec;
    if (schema.readOnly) continue;
    // The two thresholds of a gate end at the same −120 dB, where they come together.
    const { minimum, maximum } = { ...schema, ...{ 'gate/threshold': { minimum: -110 }, 'gate/hysteresis': { maximum: 80 } }[leaf] };
    const values = schema.enum ?? (schema.type === 'boolean' ? [true, false] : schema.type === 'string' ? ['Host'] : [minimum, maximum, (minimum + maximum) / 2]);
    for (const value of values) {
      check(leaf, schema, value);
      const before = stored(spec, undefined);
      const change = spec.write(value, before);
      const after = records[spec.key] ? { ...before, ...change } : change;
      assert.ok(took(schema, value, spec.read(after)), `${leaf}: ${JSON.stringify(value)} came back as ${JSON.stringify(spec.read(after))}`);
      // Every other parameter of the same key says what it said.
      for (const [other, its] of spec.key === '' ? [] : [...layer, ...master]) {
        if (its === spec || its.key !== spec.key || other === 'silenced') continue;
        assert.deepEqual(its.read(after), its.read(before), `${leaf} = ${JSON.stringify(value)} changed ${other}`);
      }
    }
  }
});

test('levels, thresholds and bands mean the same on both sides', () => {
  const { layer, records } = describe(properties);
  const fader = layer.get('fader');
  assert.deepEqual([fader.read(undefined), fader.read(-200), fader.read(-6.02), fader.write(OFF), fader.write(-6)], [0, OFF, -6.02, -200, -6]);
  assert.deepEqual([layer.get('silenced').read(undefined), layer.get('silenced').read(false)], [false, true]);
  // The threshold takes the one it closes at along, and the hysteresis moves only that.
  assert.deepEqual(layer.get('gate/threshold').write(-60, records.gate), { openThreshold: -60, closeThreshold: -70 });
  assert.deepEqual(layer.get('gate/hysteresis').write(3, records.gate), { closeThreshold: -43 });
  assert.deepEqual(layer.get('gate/range').write(40, records.gate), { reduction: -40 });
  // A layer without an equaliser has four flat peaks here, so the first band that is moved is heard.
  assert.equal(layer.get('eq/2/type').read(records.eq), 'PEQ');
  const lifted = layer.get('eq/2/gain').write(6, records.eq).bands;
  assert.deepEqual([lifted[1], lifted[0]], [{ enabled: true, type: 'peaking', frequency: 500, gain: 6, q: 1 }, { enabled: true, type: 'peaking', frequency: 100, gain: 0, q: 1 }]);
  // Off keeps the type for Playout's own switch.
  assert.deepEqual(layer.get('eq/2/type').write('OFF', { ...records.eq, bands: lifted }).bands[1], { ...lifted[1], enabled: false });

  const def = Object.fromEntries([...layer].map(([leaf, { schema }]) => [leaf, schema]));
  assert.deepEqual(bandsOf(def, 'eq/').map((b) => b.id), ['1', '2', '3', '4']);
  // Every type has a curve that does what its name says.
  const at = (type, gain = 0) => curve([{ shape: shapeOf('2', type), freq: 1000, gain, q: 2 }], 201);
  const mid = Array.from({ length: 201 }, (_, i) => positionToHz(i / 200)).findIndex((hz) => hz >= 1000);
  for (const type of def['eq/2/type'].enum) {
    const c = at(type, 6);
    const flat = c.every((db) => Math.abs(db) < 0.01);
    assert.equal(flat, ['OFF', 'APass'].includes(type), `${type} is ${flat ? 'flat' : 'not flat'}`);
  }
  near(at('PEQ', 6)[mid], 6, 0.1);
  assert.ok(at('Notch')[mid] < -15 && Math.abs(at('Notch')[0]) < 0.5);
  assert.ok(Math.abs(at('BPeak')[mid]) < 0.1 && at('BPeak')[0] < -20);
  near(at('BPass')[mid], 6, 0.1, 'a band pass with fixed skirts is as high as its Q');
});

test('the address is the id of a mix', () => {
  assert.deepEqual([driver.target(' main '), driver.target('aux_2'), driver.target('192.168.1.62'), driver.target('')], [{ host: 'main' }, { host: 'aux_2' }, null, null]);
});

// ── on a hub ──

let audio;
let bus;
let get;
let set;
let reads;
let refused;
const desk = () => get('audio/desk/about');
const mix = (name, order) => ({ name, order, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: order === 0 });

before(async () => {
  audio = await startAudio('playout', 'main', {
    'config/ext/playout': { enabled: true },
    'channel/playout/main': mix('Program', 0),
    'channel/playout/aux': mix('Aux', 1),
    'playout/main/layer/10/label': 'Host',
    'playout/main/layer/10/volume': -6,
    'playout/main/layer/20/producer': color('#102030'),
    'playout/main/master': -3,
  });
  ({ bus, get, set, reads, refused } = audio);
});
after(() => audio?.stop());

test('a mix is connected like a desk, with its layers as channels', async () => {
  const status = await get('audio/desk/status');
  assert.deepEqual([status.type, status.address, status.name, status.model], ['playout', 'main', 'Program', 'Playout']);
  const { strips, scenes, effects, patches, rta } = await desk();
  assert.deepEqual(strips.ch.numbers, [10, 20]);
  assert.deepEqual(Object.keys(strips), ['ch', 'main', 'vca']);
  assert.deepEqual([scenes, effects, patches, rta], [undefined, undefined, undefined, undefined]);
  await reads('audio/desk/ch/10/name', 'Host');
  await reads('audio/desk/ch/10/fader', -6);
  await reads('audio/desk/ch/20/fader', 0);
  await reads('audio/desk/ch/20/mute', false);
  await reads('audio/desk/main/1/fader', -3);
  await reads('audio/desk/main/1/name', 'Program');
});

test('what is set here is in Playout, and what is set there is here', async () => {
  await set('audio/desk/ch/10/fader', -12.5);
  await reads('playout/main/layer/10/volume', -12.5);
  await set('audio/desk/ch/10/fader', OFF);
  await reads('playout/main/layer/10/volume', -200);
  await reads('audio/desk/ch/10/fader', OFF);
  await set('audio/desk/ch/10/mute', true);
  await reads('playout/main/layer/10/mute', true);
  await set('audio/desk/main/1/mute', true);
  await reads('playout/main/masterMute', true);
  await set('audio/desk/main/1/mute', false);
  await set('audio/desk/ch/20/name', 'Music');
  await reads('playout/main/layer/20/label', 'Music');

  await bus.kv.put('playout/main/layer/10/volume', 12);
  await reads('audio/desk/ch/10/fader', 12);
  await bus.kv.put('playout/main/layer/10/mute', false);
  await reads('audio/desk/ch/10/mute', false);
  await bus.kv.put('playout/main/layer/20/on', false);
  await reads('audio/desk/ch/20/silenced', true);
  await bus.kv.put('playout/main/layer/20/on', true);
  await reads('audio/desk/ch/20/silenced', false);
  await bus.kv.put('playout/main/master', 0);
  await reads('audio/desk/main/1/fader', 0);
});

test('a set the mix has no place for is refused and changes nothing', async () => {
  await refused(set('audio/desk/ch/30/fader', -6), 'not-found');
  await refused(set('audio/desk/ch/10/pan', 0), 'not-found');
  await refused(set('audio/desk/ch/20/silenced', true), 'read-only');
  await refused(set('audio/desk/main/1/name', 'Other'), 'read-only');
  await refused(set('audio/desk/ch/10/gate/threshold', 3), 'invalid');
  await refused(audio.run('sceneNext'), 'unsupported');
  await refused(audio.run('sceneRecall', { name: 'Intro' }), 'unsupported');
  await refused(audio.run('muteDca', { n: 1 }), 'not-found');
  assert.equal(await get('playout/main/layer/30/volume'), undefined, 'a set never makes a layer');
});

test('a strip opened: gate, compressor and equaliser are fields of three records, set at once without losing one', async () => {
  const close = bus.token('audio/desk/@open/ch/10/test');
  const def = await until(() => get('audio/desk/def/ch/10'), { ...WAIT, what: 'the definitions' });
  assert.deepEqual(def['gate/threshold'], { type: 'number', minimum: -120, maximum: 0, 'x-ui': { step: 0.5, unit: 'dB' } });
  await reads('audio/desk/ch/10/eq/3/freq', 2000);
  const values = { 'gate/on': true, 'gate/threshold': -30, 'gate/range': 40, 'gate/release': 300, 'dyn/on': true, 'dyn/threshold': -18, 'dyn/ratio': 3, 'eq/on': true, 'eq/1/type': 'LCut', 'eq/1/freq': 90, 'eq/2/gain': -4, 'eq/3/q': 2, 'eq/4/type': 'HShv', 'eq/4/gain': 3 };
  const { set: count, refused: left } = await bus.request('audio/desk/@apply', { strip: 'ch/10', values });
  assert.deepEqual([count, left], [Object.keys(values).length, []]);
  const [gate, comp, eq] = await Promise.all(['gate', 'comp', 'eq'].map((name) => get(`playout/main/layer/10/${name}`)));
  assert.deepEqual(gate, { enabled: true, mode: 'gate', openThreshold: -30, closeThreshold: -40, attack: 5, hold: 50, release: 300, reduction: -40, ratio: 1 });
  assert.deepEqual([comp.enabled, comp.threshold, comp.ratio, comp.release], [true, -18, 3, 100]);
  assert.deepEqual(eq.bands.map((b) => [b.enabled, b.type, b.frequency, b.gain, b.q]), [[true, 'highPass', 90, 0, 1], [true, 'peaking', 500, -4, 1], [true, 'peaking', 2000, 0, 2], [true, 'highShelf', 8000, 3, 1]]);
  // Sets from everywhere at once, as two hands make them.
  await Promise.all([['gate/attack', 7], ['gate/hold', 80], ['gate/ratio', 2], ['eq/1/q', 0.7], ['eq/2/freq', 640], ['eq/4/freq', 9000]].map(([leaf, value]) => set(`audio/desk/ch/10/${leaf}`, value)));
  const [after, bands] = await Promise.all([get('playout/main/layer/10/gate'), get('playout/main/layer/10/eq').then((r) => r.bands)]);
  assert.deepEqual([after.attack, after.hold, after.ratio, after.release], [7, 80, 2, 300]);
  assert.deepEqual([bands[0].q, bands[1].frequency, bands[1].gain, bands[3].frequency, bands[3].gain], [0.7, 640, -4, 9000, 3]);
  // From Playout's Inspector.
  await bus.kv.put('playout/main/layer/10/gate', { mode: 'expander', reduction: -12 }, { merge: true });
  await reads('audio/desk/ch/10/gate/mode', 'EXP');
  await reads('audio/desk/ch/10/gate/range', 12);
  close();
});

test('the master has its loudness processor', async () => {
  const close = bus.token('audio/desk/@open/main/1/test');
  await until(() => get('audio/desk/def/main/1'), { ...WAIT, what: 'the definitions' });
  await set('audio/desk/main/1/loudness/preset', 'speech');
  await set('audio/desk/main/1/loudness/on', true);
  await set('audio/desk/main/1/loudness/gain', 2.5);
  await until(async () => (await get('playout/main/masterProcessor'))?.inputGain === 2.5, { ...WAIT, what: 'the gain' });
  assert.deepEqual(await get('playout/main/masterProcessor'), { enabled: true, preset: 'speech', inputGain: 2.5 });
  close();
});

test('layers come and go: the desk has other strips, and what belonged to one that is gone goes too', async () => {
  const close = bus.token('audio/desk/@open/ch/30/test');
  await bus.kv.put('playout/main/layer/30/volume', -20);
  await reads('audio/desk/ch/30/fader', -20);
  assert.deepEqual((await desk()).strips.ch.numbers, [10, 20, 30]);
  await until(() => get('audio/desk/def/ch/30'), { ...WAIT, what: 'the definitions of a strip opened before it was there' });
  await set('audio/desk/ch/30/eq/1/gain', 3);
  await bus.request('playout/@command/clear', { channel: 'main', layer: 30 });
  await until(async () => (await desk()).strips.ch.numbers.join() === '10,20', { ...WAIT, what: 'the strip gone' });
  await until(async () => !(await bus.kv.keys('audio/desk/ch/30/**')).length && !(await get('audio/desk/def/ch/30')), { ...WAIT, what: 'nothing of it left' });
  assert.equal((await get('audio/desk/status')).state, 'online');
  close();
  // The layers Playout keeps for its stingers are none of ours.
  assert.deepEqual((await desk()).strips.ch.numbers, [10, 20]);
});

test('a VCA works on layers, and survives one that goes away', async () => {
  await set('audio/desk/ch/10/fader', -10);
  await set('audio/desk/ch/20/fader', -20);
  await set('audio/desk/vca/1/strips', ['ch/10', 'ch/20']);
  await set('audio/desk/vca/1/fader', -5);
  await reads('playout/main/layer/10/volume', -15);
  await reads('playout/main/layer/20/volume', -25);
  await set('audio/desk/vca/1/mute', true);
  await reads('playout/main/layer/10/mute', true);
  await reads('playout/main/layer/20/mute', true);
  await set('audio/desk/vca/1/mute', false);
  await bus.kv.put('playout/main/layer/40/volume', 0);
  await reads('audio/desk/ch/40/fader', 0);
  await reads('audio/desk/vca/1/fader', -5);
  await set('audio/desk/vca/1/fader', 0);
  await reads('playout/main/layer/10/volume', -10);
  await reads('playout/main/layer/20/volume', -20);
  await bus.request('playout/@command/clear', { channel: 'main', layer: 40 });
  await set('audio/desk/vca/1/strips', []);
});

test('meters: the level behind each fader, by the layers that have a picture', async () => {
  const frames = [];
  const off = bus.subscribe('audio/desk/@meter', (data) => frames.push(new Uint8Array(data)));
  const watch = bus.token('audio/desk/@watch/test');
  const about = await desk();
  const read = meterReader(about);
  const outs = () => {
    const last = frames.at(-1);
    return last && [['ch', 10], ['ch', 20], ['main', 1]].map(([kind, n]) => read(new DataView(last.buffer, last.byteOffset, last.byteLength), kind, n).out);
  };
  // Layer 10 has no picture, so a frame is layer 20 and the master.
  const publish = (bytes) => bus.publish('playout/main/@meter', new Uint8Array(bytes));
  await until(() => (publish([255, 128, 0, 0, 64, 0, 0, 0]), outs()?.[2] > -50), { ...WAIT, what: 'levels' });
  const [ten, twenty, main] = outs();
  assert.equal(ten, null);
  near(twenty, 0, 0.01);
  near(main, (64 / 255) * 60 - 60, 0.01);
  // One with another number of layers is from before a change: only the master is certain.
  await until(() => (publish([10, 10, 0, 0, 20, 20, 0, 0, 255, 0, 0, 0]), outs()[2] === 0), { ...WAIT, what: 'the master' });
  near(outs()[1], 0, 0.01, 'the layer keeps its last level, not one of another');
  // The engine stopped: the last level is no signal.
  await until(() => outs()[1] === null && outs()[2] === null, { ...WAIT, what: 'no level' });
  watch();
  off();
});

test('the hub lists its mixes without asking the network, and another one is another desk', async () => {
  const { desks } = await bus.request('audio/@discover', { here: true });
  assert.deepEqual(desks.map(({ type, name, address }) => [type, name, address]), [['playout', 'Program', 'main'], ['playout', 'Aux', 'aux']]);
  await bus.kv.put('channel/audio/desk', { type: 'playout', address: 'aux' }, { merge: true });
  await until(async () => (await get('audio/desk/status'))?.name === 'Aux', { ...WAIT, what: 'the other mix' });
  await until(async () => (await desk()).strips.ch.numbers.length === 0 && (await get('audio/desk/ch/10/fader')) === undefined, { ...WAIT, what: 'nothing of the first' });
  await set('audio/desk/main/1/fader', -9);
  await reads('playout/aux/master', -9);
  assert.equal(await get('playout/main/master'), 0);
  await bus.kv.put('channel/audio/desk', { type: 'playout', address: 'nothere' }, { merge: true });
  await until(async () => /no mix nothere/.test((await get('audio/desk/status'))?.error), { ...WAIT, what: 'why there is none' });
  await bus.kv.put('channel/audio/desk', { type: 'playout', address: 'main' }, { merge: true });
  await audio.state('online');
});

test('Playout stops: every set is refused at once, and nothing of it is sent when it is back', async () => {
  await bus.kv.put('config/ext/playout', { enabled: false });
  await audio.state('offline');
  assert.match((await get('audio/desk/status')).error, /not running/);
  await refused(set('audio/desk/ch/10/fader', 0), 'offline');
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await get('audio/desk/status'))?.state === 'online', { ...WAIT, timeout: 30_000, what: 'the mix back' });
  await reads('audio/desk/ch/10/fader', -10);
  await wait(200);
  assert.equal(await get('playout/main/layer/10/volume'), -10);
});
