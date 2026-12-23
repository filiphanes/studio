/**
 * The MIDI extension on a real hub with virtual ports: a device chosen by its name, what it sends on the bus and to a
 * rule, a fader thinned out, and a cable that is pulled and plugged in again.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/midi/test/midi.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';
import { noPorts, plugIn } from './device.mjs';

const SKIP = fs.existsSync(BIN) ? noPorts() : `${BIN} not found; run cargo dist`;
const FAST = { interval: 20, timeout: 8000 };

test('midi: a device feeds the bus and rules, and survives its cable', { timeout: 90_000, skip: SKIP }, async (t) => {
  const port = `Studio test ${process.pid}`; // other programs of this computer see it too
  const hub = await startHub({
    prefix: 'studio-midi-',
    env: { STUDIO_NAME: 'foh', STUDIO_DOMAINS: 'probe' },
    seed: {
      'config/ext/midi': { enabled: true },
      'config/agent/foh': { launch: ['midi', 'logic'] },
      'config/midi/pad': { name: 'Pad', machine: 'foh', input: port },
      'config/midi/other': { name: 'Other', machine: 'stage', input: port },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const status = () => bus.kv.fetch('midi/foh/status').catch(() => null);
  const state = (want) => until(async () => (await status())?.devices.pad?.input === want, { ...FAST, timeout: 20_000, what: `the pad is ${want}` }).catch((err) => assert.fail(`${err.message}\n${hub.logs().slice(-2500)}`));

  await state('missing');
  assert.deepEqual(Object.keys((await status()).devices), ['pad'], "another machine's device is not this one's");
  assert.deepEqual(await bus.request('midi/foh/@check'), [{ code: 'device-missing', machine: 'foh', device: 'Pad' }]);

  let pad = await plugIn(t, port);
  await state('open');
  assert.ok((await status()).inputs.includes(port));
  assert.deepEqual(await bus.request('midi/foh/@check'), []);

  const got = [];
  bus.subscribe('midi/@in/**', (value, key) => got.push([key.slice('midi/@in/'.length), value]));
  const calls = [];
  await standIn(bus, 'probe').ready;
  await bus.serve('probe/@command/go', (arg) => void calls.push(arg)).ready;
  await bus.kv.put('logic/rule/go', { name: 'go', enabled: true, once: true, in: { program: 'midi/@in/pad/program/1/5' }, then: [{ to: 'probe/@command/go', value: 'five' }] });
  // The two recipes of the README: a button, and a fader.
  await bus.kv.put('logic/rule/button', { name: 'button', enabled: true, once: true, in: { pad: 'midi/@in/pad/note/1/38' }, when: { all: [{ value: 'pad', is: '>', to: 0 }] }, then: [{ to: 'probe/@command/go', value: 'button' }] });
  await bus.kv.put('logic/rule/fader', { name: 'fader', enabled: true, in: { fader: 'midi/@in/pad/cc/1/9' }, then: [{ to: 'probe/level', from: 'fader', scale: { in: [0, 127], out: [0, 1], digits: 2 } }] });
  await until(async () => {
    const { rules } = await bus.request('logic/@status');
    return ['go', 'button', 'fader'].every((id) => rules[id]?.enabled);
  }, { ...FAST, what: 'the rules' });
  await wait(300);

  // Every message in its order; the same program twice is two; the clock is not passed on.
  pad.send([0x90, 36, 100], [0xf8], [0x80, 36, 64], [0xc0, 5], [0xc0, 5], [0xfa]);
  await until(() => got.length >= 7 && calls.length >= 2, { ...FAST, what: 'the messages' });
  await wait(150);
  assert.deepEqual(got.splice(0), [['pad/note/1/36', 100], ['pad/note/1/36', 0], ['pad/program/1', 5], ['pad/program/1/5', null], ['pad/program/1', 5], ['pad/program/1/5', null], ['pad/start', null]]);
  assert.deepEqual(calls.splice(0), ['five', 'five']);
  for (let i = 0; i < 3; i++) pad.send([0x90, 38, 100], [0x90, 38, 0]);
  await until(() => calls.length >= 3, { ...FAST, what: 'three presses' });
  pad.send([0xb0, 9, 64], [0xb0, 9, 127]);
  await until(async () => (await bus.kv.fetch('probe/level')) === 1, { ...FAST, what: 'the level' });
  await wait(150);
  assert.deepEqual(calls.splice(0), ['button', 'button', 'button'], 'a press is one, letting go is none');
  got.length = 0;

  // A fader is thinned out, and where it stopped arrives.
  for (let i = 1; i <= 100; i++) {
    pad.send([0xb0, 7, i]);
    await wait(3);
  }
  await until(() => got.at(-1)?.[1] === 100, { ...FAST, what: 'where the fader stopped' });
  assert.ok(got.length > 5 && got.length <= 40, `${got.length} of 100 passed on`);
  got.length = 0;

  // All notes off ends those of its channel.
  pad.send([0x90, 1, 90], [0x91, 2, 90], [0xb0, 123, 0]);
  await until(() => got.length >= 4, { ...FAST, what: 'all notes off' });
  assert.deepEqual(got.splice(0), [['pad/note/1/1', 90], ['pad/note/2/2', 90], ['pad/cc/1/123', 0], ['pad/note/1/1', 0]]);

  // The cable is pulled while a key is down: the key is let go. Plugged in again, it plays again.
  await pad.unplug();
  await state('missing');
  await until(() => got.length === 1, { ...FAST, what: 'the key let go' });
  assert.deepEqual(got.splice(0), [['pad/note/2/2', 0]]);
  pad = await plugIn(t, port);
  await state('open');
  pad.send([0x90, 40, 1], [0x90, 40, 0]);
  await until(() => got.length === 2, { ...FAST, what: 'it plays again' });
  assert.deepEqual(got.splice(0), [['pad/note/1/40', 1], ['pad/note/1/40', 0]]);

  // A new name does not interrupt a key that is down; no input, and no device, do.
  pad.send([0x90, 50, 1]);
  await until(() => got.length === 1, { ...FAST, what: 'a key down' });
  await bus.kv.put('config/midi/pad', { name: 'Drum pad', machine: 'foh', input: port });
  await wait(500);
  assert.equal(got.length, 1);
  await bus.kv.put('config/midi/pad', { name: 'Drum pad', machine: 'foh', input: '' });
  await state(undefined);
  assert.deepEqual(await bus.request('midi/foh/@check'), [{ code: 'device-incomplete', machine: 'foh', device: 'Drum pad' }]);
  assert.deepEqual(got.splice(0).at(-1), ['pad/note/1/50', 0]);
  await bus.kv.delete('config/midi/pad');
  await until(async () => !Object.keys((await status()).devices).length, { ...FAST, what: 'no device' });
  assert.deepEqual(await bus.request('midi/foh/@check'), []);
});
