/**
 * What the MIDI extension sends, on a real hub with virtual ports: a rule's lights and faders, a hand on a fader, a cue,
 * what is refused, a cable that comes back, and timecode for the lighting engine.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/midi/test/midi-out.test.mjs
 *
 * The timecode part needs the engine too, built from these sources (make -C ext/dmx/engine).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';
import { noPorts, plugIn } from './device.mjs';

const SKIP = fs.existsSync(BIN) ? noPorts() : `${BIN} not found; run cargo dist`;
const DMX = new URL(`../../dmx/bin/${process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}/dmx-host`, import.meta.url);
const FAST = { interval: 20, timeout: 8000 };

async function start(t, { launch, seed }) {
  const hub = await startHub({
    prefix: 'studio-midiout-',
    env: { STUDIO_NAME: 'foh', STUDIO_DOMAINS: 'probe' },
    seed: { ...Object.fromEntries(launch.map((id) => [`config/ext/${id}`, { enabled: true }])), 'config/agent/foh': { launch }, ...seed },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const states = (id, want) =>
    until(async () => JSON.stringify((await bus.kv.fetch('midi/foh/status').catch(() => null))?.devices[id]) === JSON.stringify(want), { ...FAST, timeout: 20_000, what: `${id} is ${JSON.stringify(want)}` }).catch((err) =>
      assert.fail(`${err.message}\n${hub.logs().slice(-2500)}`),
    );
  return { hub, bus, states };
}

test('midi out: rules and cues reach a device', { timeout: 90_000, skip: SKIP }, async (t) => {
  const port = `Studio out ${process.pid}`;
  let pad = await plugIn(t, port);
  const { bus, states } = await start(t, {
    launch: ['midi', 'logic'],
    seed: {
      'config/midi/pad': { name: 'Pad', machine: 'foh', input: port, output: port },
      'config/midi/ears': { name: 'Ears', machine: 'foh', input: port },
      'config/midi/far': { name: 'Far', machine: 'stage', output: port },
      'logic/rule/light': { name: 'light', enabled: true, in: { live: 'probe/live' }, then: [{ to: 'midi/@out/pad/note/1/36', from: 'live' }] },
      'logic/rule/motor': { name: 'motor', enabled: true, in: { level: 'probe/level' }, then: [{ to: 'midi/@out/pad/cc/1/7', from: 'level', scale: { in: [0, 1], out: [0, 127], digits: 0 } }] },
    },
  });
  const errors = [];
  bus.subscribe('event/midi/error', (e) => errors.push(e));
  await standIn(bus, 'probe').ready;
  await states('pad', { input: 'open', output: 'open' });
  assert.ok((await bus.kv.fetch('midi/foh/status')).outputs.includes(port));
  await until(async () => Object.values((await bus.request('logic/@status')).rules).filter((r) => r.enabled).length === 2, { ...FAST, what: 'the rules' });

  // A light, and a motor fader.
  await bus.kv.put('probe/live', true);
  await until(() => pad.got.length === 1, { ...FAST, what: 'the light' });
  await bus.kv.put('probe/level', 0.5);
  await until(() => pad.got.length === 2, { ...FAST, what: 'the fader' });
  assert.deepEqual(pad.got.splice(0), [[0x90, 36, 127], [0xb0, 7, 64]]);

  // Thinned out, and where it should stop arrives.
  for (let i = 1; i <= 100; i++) {
    bus.publish('midi/@out/pad/cc/1/8', i);
    await wait(3);
  }
  await until(() => pad.got.at(-1)?.[2] === 100, { ...FAST, what: 'the last one' });
  assert.ok(pad.got.length > 5 && pad.got.length <= 40, `${pad.got.length} of 100 sent`);
  pad.got.length = 0;

  // While a hand moves the fader it is not pulled; once the hand is still, it goes where it should be.
  pad.send([0xb0, 7, 40]);
  await wait(60);
  for (let i = 1; i <= 20; i++) {
    pad.send([0xb0, 7, 40 + i]);
    bus.publish('midi/@out/pad/cc/1/7', 20 + i);
    await wait(20);
  }
  assert.deepEqual(pad.got, []);
  await until(() => pad.got.length, { ...FAST, what: 'where it should be' });
  await wait(100);
  assert.deepEqual(pad.got.splice(0), [[0xb0, 7, 40]]);

  // A cue, and why one fails.
  const send = (device, message, value) => bus.request('midi/@command/send', { device, message, value });
  await send('pad', 'program/2/5');
  await send('pad', 'bend/1', 8192);
  await until(() => pad.got.length === 2, { ...FAST, what: 'the cue' });
  assert.deepEqual(pad.got.splice(0), [[0xc1, 5], [0xe0, 0, 64]]);
  await assert.rejects(send('nobody', 'start'), { code: 'not-found' });
  await assert.rejects(send('far', 'start'), { code: 'offline' });
  await assert.rejects(send('ears', 'start'), { code: 'invalid' });
  await assert.rejects(send('pad', 'light/1', 1), { code: 'invalid' });
  await assert.rejects(send('pad', 'cc/1/7'), { code: 'invalid' });
  assert.deepEqual(errors, [], 'a cue shows its own error');

  // A cue is newer than what a rule still has waiting for a hand.
  pad.send([0xb0, 9, 50]);
  await wait(60);
  bus.publish('midi/@out/pad/cc/1/9', 20);
  await wait(60);
  await send('pad', 'cc/1/9', 90);
  await wait(400);
  assert.deepEqual(pad.got.splice(0), [[0xb0, 9, 90]]);

  // What a rule gets wrong is said once.
  for (let i = 0; i < 5; i++) bus.publish('midi/@out/pad/light/1', 1);
  bus.publish('midi/@out/ears/note/1/1', 1);
  await until(() => errors.length === 2, { ...FAST, what: 'two refusals' });
  assert.deepEqual(errors.map((e) => e.code), ['invalid', 'invalid']);
  assert.match(errors[0].message, /Pad light\/1: .*no MIDI message/);

  // Back after its cable was pulled, it is told what it should show, also what changed meanwhile.
  await pad.unplug();
  await states('pad', { input: 'missing', output: 'missing' });
  await assert.rejects(send('pad', 'start'), { code: 'offline' });
  await bus.kv.put('probe/live', false);
  bus.publish('midi/@out/pad/start', null);
  await until(() => errors.length === 3, { ...FAST, what: 'a start that is lost' });
  assert.equal(errors[2].code, 'offline');
  pad = await plugIn(t, port);
  const last = (status, n) => pad.got.filter((m) => m[0] === status && m[1] === n).at(-1)?.[2];
  await until(() => last(0x90, 36) === 0 && last(0xb0, 7) === 40 && last(0xb0, 9) === 90, { ...FAST, what: `what it should show ${JSON.stringify(pad.got)}` });

  // The extension starts anew: the rules still know what the light and the fader should be.
  await bus.kv.put('probe/live', true);
  await until(() => last(0x90, 36) === 127, { ...FAST, what: 'the light again' });
  await bus.kv.put('config/ext/midi', { enabled: false });
  await until(async () => (await bus.request('midi/@command/send', { device: 'pad', message: 'start' }, { timeout: 1000 }).catch((e) => e.code)) === 'offline', { ...FAST, what: 'it is off' });
  await wait(300);
  pad.got.length = 0;
  await bus.kv.put('config/ext/midi', { enabled: true });
  await until(() => last(0x90, 36) === 127 && last(0xb0, 7) !== undefined, { ...FAST, timeout: 20_000, what: 'told after a new start' });
});

test('midi out: timecode runs the lighting, when it should', { timeout: 60_000, skip: SKIP || (!fs.existsSync(DMX) && 'dmx-host not built (make -C ext/dmx/engine)') }, async (t) => {
  const port = `Studio clock ${process.pid}`;
  const clock = await plugIn(t, port);
  const { bus, states } = await start(t, { launch: ['midi', 'dmx'], seed: { 'config/midi/clock': { name: 'Clock', machine: 'foh', input: port } } });
  await states('clock', { input: 'open' });
  const live = () => bus.kv.fetch('dmx/timecode/live');
  await until(async () => (await live())?.source === 'off', { ...FAST, timeout: 20_000, what: 'the lighting engine' });
  const heard = [];
  bus.subscribe('midi/@in/**', (_value, key) => heard.push(key));

  /** 25 frames a second from 01:02:03:00, eight quarter frames to an address. */
  const play = async (frames) => {
    for (let f = 0; f < frames; f += 2) {
      const nibbles = [f & 15, f >> 4, 3, 0, 2, 0, 1, 1 << 1];
      for (const [i, n] of nibbles.entries()) {
        clock.send([0xf1, (i << 4) | n]);
        await wait(10);
      }
    }
  };
  await play(4);
  await wait(300);
  assert.equal((await live()).source, 'off', 'not unless it was chosen');

  await bus.kv.put('config/midi/clock', { name: 'Clock', machine: 'foh', input: port, timecode: true });
  await wait(300);
  const playing = play(24);
  await until(async () => (await live()).running && (await live()).source === 'mtc', { ...FAST, what: 'the lighting clock' });
  await playing;
  const { h, m, s, fps } = await live();
  assert.deepEqual([h, m, fps], [1, 2, 25]);
  assert.ok(s === 3 || s === 4, `second ${s}`);
  assert.deepEqual(heard, [], 'timecode is not a message for rules');
  await until(async () => !(await live()).running, { ...FAST, what: 'it stops with the timecode' });
});
