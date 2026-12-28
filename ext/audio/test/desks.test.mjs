/**
 * Several desks at once on a real hub: a WING and an X32 on loopback and a mix of the real Playout backend.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/desks.test.mjs
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startDesk as startOsc } from './fake-osc.mjs';
import { startDesk as startWing } from './fake-wing.mjs';
import { WAIT, deskSeed, near } from './hub.mjs';

let wing;
let x32;
let hub;
let bus;
const get = (key) => bus.kv.fetch(key).catch(() => undefined);
const set = (key, value, opts) => bus.kv.put(key, value, opts);
const run = (id, arg) => bus.request(`audio/@command/${id}`, arg);
const state = (id, want) => until(async () => (await get(`audio/${id}/status`))?.state === want, { ...WAIT, timeout: 20_000, what: `${id} ${want}` });
const reads = (key, value) => until(async () => (await get(key)) === value, { ...WAIT, what: `${key} = ${value}` });
const refused = (promise, code) => assert.rejects(promise, (err) => err.code === code || assert.fail(`${err.code} instead of ${code}: ${err.message}`));
/** Whether a cue could set it, as the show check asks. */
const check = (key, value) => bus.request(`set/${key}`, value, { parameters: 'check' });

before(async () => {
  [wing, x32] = await Promise.all([startWing(), startOsc('x32')]);
  hub = await startHub({
    prefix: 'studio-audio-desks-',
    seed: {
      ...deskSeed({ foh: { type: 'wing', address: wing.address, name: 'FOH' }, mix: { type: 'playout', address: 'main', name: 'Playout' } }),
      'config/ext/playout': { enabled: true },
      'channel/playout/main': { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true },
      'playout/main/layer/10/label': 'Host',
      'playout/main/layer/20/label': 'Music',
    },
  });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  await Promise.all([state('foh', 'online'), state('mix', 'online')]);
});
after(async () => {
  bus?.close();
  await hub?.stop();
  await Promise.all([wing?.stop(), x32?.stop()]);
});

test('both are connected, and each has its own strips under the same names', async () => {
  const [foh, mix] = await Promise.all([get('audio/foh/about'), get('audio/mix/about')]);
  assert.equal(foh.strips.ch.count, 40);
  assert.deepEqual(mix.strips.ch.numbers, [10, 20]);
  assert.deepEqual([await get('audio/foh/main/1/name'), await get('audio/mix/main/1/name')], ['Main LR', 'Program']);
  assert.deepEqual(wing.sets, [], 'connecting writes nothing');
});

test('the same strip of two desks: a set goes to the one it names', async () => {
  await Promise.all([set('audio/foh/ch/10/fader', -7), set('audio/mix/ch/10/fader', -13), set('audio/mix/ch/20/mute', true)]);
  near(wing.get('/ch/10/fdr'), -7, 0.05); // the WING has steps
  await until(async () => Math.abs((await get('audio/foh/ch/10/fader')) + 7) <= 0.05, { ...WAIT, what: 'the fader at -7' }); // the KV's storage may answer before it has stored a set
  await reads('playout/main/layer/10/volume', -13);
  await reads('audio/mix/ch/10/fader', -13);
  assert.equal(wing.get('/ch/20/mute'), 0);
  await reads('playout/main/layer/20/mute', true);
  wing.change('/ch/10/fdr', -20);
  await reads('audio/foh/ch/10/fader', -20);
  assert.equal(await get('audio/mix/ch/10/fader'), -13);
});

test('VCAs, layers and meters belong to one desk', async () => {
  await set('audio/foh/vca/1/strips', ['ch/1', 'ch/2']);
  await set('audio/mix/vca/1/strips', ['ch/10', 'ch/20']);
  await set('audio/mix/vca/1/fader', -10);
  await reads('audio/mix/ch/10/fader', -23);
  await reads('audio/foh/vca/1/fader', 0);
  await refused(set('audio/mix/vca/2/strips', ['dca/1']), 'invalid'); // the WING has some, this one not
  await set('audio/foh/layer/band', { name: 'Band', strips: ['ch/1', 'ch/2'] });
  await until(async () => (await get('audio/foh/layer/band'))?.name === 'Band', { ...WAIT, what: 'the layer' });
  assert.equal(await get('audio/mix/layer/band'), undefined);
  const frames = { foh: 0, mix: 0 };
  const offs = Object.keys(frames).map((id) => bus.subscribe(`audio/${id}/@meter`, () => frames[id]++));
  const token = bus.token('audio/foh/@watch/test');
  await until(() => frames.foh > 0, { ...WAIT, what: 'the meters of the one that is watched' });
  assert.equal(frames.mix, 0);
  token();
  for (const off of offs) off();
});

test('commands and searches go to the desk they name, else to the first', async () => {
  await run('muteGroup', { n: 1, mute: true });
  assert.equal(wing.get('/mgrp/1/mute'), 1);
  await run('sceneRecall', { channel: 'foh', name: 'Sermon' });
  await until(async () => (await get('audio/foh/scenes')).active === 'Sermon', { ...WAIT, what: 'the scene' });
  await refused(run('sceneRecall', { channel: 'mix', name: 'Sermon' }), 'unsupported');
  await refused(run('sceneNext', { channel: 'nobody' }), 'not-found');
  await set('config/audio/presets/p1', { name: 'Warm', desk: 'wing', values: { 'eq/on': true } });
  await run('presetApply', { channel: 'mix', preset: 'Warm', strip: 'ch/20' });
  await until(async () => (await get('playout/main/layer/20/eq'))?.enabled === true, { ...WAIT, what: 'the equaliser on' });
  const items = async (name, value) => (await bus.request(`audio/@${name}`, { q: '', value })).items.map((x) => x.value);
  assert.deepEqual(await items('scenes'), ['Walk-in', 'Worship', 'Sermon', 'Outro']);
  assert.deepEqual(await items('scenes', { channel: 'mix' }), []);
  assert.deepEqual(await items('strips', { channel: 'mix' }), ['ch/10', 'ch/20', 'main/1']);
  assert.equal((await bus.request('audio/@schema', { address: 'audio/foh/ch/1/fader' })).schema.type, 'number');
});

test('a desk that does not answer holds up no other', async () => {
  wing.freeze();
  const stuck = set('audio/foh/ch/3/fader', -3).then(() => 'took it', (err) => err.code);
  const command = run('muteDca', { n: 1, mute: true }).catch((err) => err.code);
  const began = Date.now();
  for (let i = 0; i < 20; i++) await set('audio/mix/ch/10/fader', -i);
  const took = Date.now() - began;
  assert.ok(took < 1000, `20 sets on the other one took ${took} ms`);
  assert.equal(await Promise.race([stuck, wait(0).then(() => 'waits')]), 'waits', 'while the first was still waiting');
  assert.equal(await stuck, 'offline');
  await command;
  await state('foh', 'offline');
  await refused(set('audio/foh/ch/3/fader', 0), 'offline');
  await refused(check('audio/foh/ch/3/fader', 0), 'offline'); // the show check says so before GO
  assert.equal((await get('audio/mix/status')).state, 'online');
  assert.equal((await check('audio/mix/ch/10/fader', 0)).ok, true);
  wing.thaw();
  await state('foh', 'online');
  near(await get('audio/foh/ch/3/fader'), wing.get('/ch/3/fdr'), 0.005, 'read again: whatever the desk made of it is right');
});

test('a third desk comes and goes while the show runs; a name alone reconnects nobody', async () => {
  const clients = wing.clients;
  await set('channel/audio/foh', { name: 'Front of house' }, { merge: true });
  await set('channel/audio/monitors', { name: 'Monitors', order: 2, type: 'x32', address: x32.address });
  await state('monitors', 'online');
  await set('audio/monitors/ch/1/mute', true);
  assert.equal(wing.clients, clients);
  assert.equal(await get('audio/foh/ch/1/mute'), false);
  await refused(set('channel/audio/again', { name: 'Again', type: 'x32', address: x32.address }), 'exists'); // two of one desk would work against each other
  await refused(set('channel/audio/wrong', { name: 'Wrong', type: 'wing', address: 'not an address' }), 'invalid');
  await set('audio/monitors/layer/x', { name: 'X', strips: [] });

  await bus.kv.delete('channel/audio/monitors');
  await until(async () => (await bus.kv.fetchAll('audio/monitors/**')).size === 0, { ...WAIT, what: 'everything of it to go' }); // the storage may answer before it has deleted
  await refused(set('audio/monitors/ch/1/mute', false), 'not-found');
  await refused(check('audio/monitors/ch/1/mute', false), 'not-found');
  await wait(300);
  assert.deepEqual([...(await bus.kv.fetchAll('audio/monitors/**')).keys()], [], 'and stays gone');
  assert.deepEqual([(await get('audio/foh/status')).state, (await get('audio/mix/status')).state], ['online', 'online']);
});
