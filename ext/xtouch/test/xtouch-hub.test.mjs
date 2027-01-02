/**
 * The X-Touch extension on a real hub and a simulated controller on loopback: discovery, bindings in both directions,
 * motor faders, strips, dials, buttons, commands, validation and refresh.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/xtouch/test/xtouch-hub.test.mjs
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { BIN, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';
import { packets } from '../xtouch.js';

const SKIP = fs.existsSync(BIN) ? undefined : `${BIN} not found; run cargo dist`;
const FAST = { interval: 25, timeout: 8000 };

async function freeUdp() {
  const s = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => s.once('error', reject).bind(0, '127.0.0.1', resolve));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function startController(t) {
  const sock = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => sock.once('error', reject).bind(0, '127.0.0.1', resolve));
  const got = [];
  sock.on('message', (message) => got.push(Buffer.from(message)));
  t.after(() => new Promise((resolve) => sock.close(resolve)));
  return {
    port: sock.address().port,
    got,
    send: (to, bytes) => sock.send(Buffer.from(bytes), to, '127.0.0.1'),
  };
}

const find = (got, test) => got.find((packet) => test(packet));

test('xtouch: bindings drive a surface and a surface drives values and commands', { timeout: 90_000, skip: SKIP }, async (t) => {
  const controller = await startController(t);
  const port = await freeUdp();
  const hub = await startHub({
    prefix: 'studio-xtouch-',
    env: { STUDIO_NAME: 'booth', STUDIO_NAMESPACE: 'show-xtouch', STUDIO_DOMAINS: 'probe' },
    seed: {
      'config/ext/xtouch': { enabled: true },
      'config/agent/booth': { launch: ['xtouch'], config: { xtouch: { port, host: '127.0.0.1', devicePort: controller.port } } },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus online' });
  const probe = standIn(bus, 'probe');
  t.after(() => probe());
  await probe.ready;
  const calls = [];
  await bus.serve('probe/@command/go', (arg) => void calls.push(arg)).ready;

  const status = () => bus.kv.fetch('xtouch/status').catch(() => null);
  await until(async () => (await status())?.state === 'listening' && (await status())?.port === port, { ...FAST, what: 'listening' }).catch((err) => assert.fail(`${err.message}\n${hub.logs().slice(-3000)}`));
  await until(async () => (await bus.kv.fetch('ext/xtouch/booth'))?.status === 'running', { ...FAST, what: 'the backend runs' });

  // The first probe is answered, and the controller is learned from it.
  controller.send(port, packets.PROBE);
  await until(() => controller.got.some((packet) => packet.equals(packets.PROBE_REPLY)), { ...FAST, what: 'the probe reply' });
  await until(async () => {
    const s = await status();
    return s?.state === 'connected' && s.address === '127.0.0.1';
  }, { ...FAST, what: 'connected status' });
  controller.got.length = 0;

  // Bindings: a fader with a range and label, a dial, a command button and a key button.
  await bus.kv.put('xtouch/bind/volume', { control: 'fader/1', key: 'probe/volume', min: 0, max: 10, digits: 1, label: 'Volume', color: 'green' });
  await bus.kv.put('xtouch/bind/pan', { control: 'dial/1', key: 'probe/pan', min: -1, max: 1, digits: 2, step: 0.1 });
  await bus.kv.put('xtouch/bind/play', { control: 'button/play', command: 'probe.go', arg: { scene: 2 } });
  await bus.kv.put('xtouch/bind/mute1', { control: 'button/mute/1', key: 'probe/mute' });
  await wait(100);

  // A value changed elsewhere moves the motor and fills the strip.
  await bus.kv.put('probe/volume', 2.5);
  await until(async () => (await bus.kv.fetch('probe/volume')) === 2.5, { ...FAST, what: 'the value' });
  await until(() => find(controller.got, (p) => p.length === 3 && p[0] === 0xe0), { ...FAST, what: 'the fader motor' });
  const motor = find(controller.got, (p) => p.length === 3 && p[0] === 0xe0);
  assert.equal(motor[1] + (motor[2] << 7), Math.round((2.5 / 10) * 16383));
  await until(() => controller.got.some((strip) =>
    strip[0] === 0xf0 && strip[4] === 0x58 && strip[5] === 0x20 &&
    strip.subarray(7, 14).toString('latin1').replace(/\0/g, '') === 'Volume' &&
    strip.subarray(14, 21).toString('latin1').replace(/\0/g, '') === '2.5' &&
    strip[6] === 2,
  ), { ...FAST, what: 'the scribble strip' });

  // The fader sends its value back, without the motor pulling against the hand.
  controller.got.length = 0;
  const half = Math.round(16383 / 2);
  controller.send(port, [0xe0, half & 0x7f, (half >> 7) & 0x7f]);
  await until(async () => (await bus.kv.fetch('probe/volume')) === 5, { ...FAST, what: 'the fader value' });
  await wait(150);
  assert.equal(find(controller.got, (p) => p.length === 3 && p[0] === 0xe0), undefined, 'no motor echo');

  // While touched, a change elsewhere waits; after release the motor goes there.
  controller.send(port, [0x90, 0x68, 0x7f]); // touch fader 1
  controller.got.length = 0;
  await bus.kv.put('probe/volume', 8);
  await wait(200);
  assert.equal(find(controller.got, (p) => p.length === 3 && p[0] === 0xe0), undefined, 'not pulled while touched');
  controller.send(port, [0x90, 0x68, 0x00]);
  await until(() => find(controller.got, (p) => p.length === 3 && p[0] === 0xe0), { ...FAST, what: 'the fader catches up' });
  const caught = find(controller.got, (p) => p.length === 3 && p[0] === 0xe0);
  assert.equal(caught[1] + (caught[2] << 7), Math.round((8 / 10) * 16383));

  // A dial steps its value and its ring follows, as a pan mark for a range through zero.
  controller.send(port, [0xb0, 0x10, 0x01]);
  await until(async () => (await bus.kv.fetch('probe/pan')) === 0.1, { ...FAST, what: 'the dial value' });
  // The newest one: the refresh of the whole board after the connection may have sent the ring as it was before.
  await until(() => {
    const ring = find(controller.got.toReversed(), (p) => p[0] === 0xb0 && p[1] === 0x30 && p[3] === 0x38);
    return ring && (ring[2] | (ring[4] << 7)) === 1 << 7;
  }, { ...FAST, what: 'the dial ring' });
  await bus.kv.put('probe/pan', -1);
  await until(() => {
    const ring = find(controller.got.toReversed(), (p) => p[0] === 0xb0 && p[1] === 0x30 && p[3] === 0x38);
    return ring && (ring[2] | (ring[4] << 7)) === 1;
  }, { ...FAST, what: 'the ring at the low end' });

  // A command button runs its command on press and lights while held.
  controller.got.length = 0;
  controller.send(port, [0x90, 94, 0x7f]); // play
  await until(() => calls.length === 1, { ...FAST, what: 'the command' });
  assert.deepEqual(calls[0], { scene: 2 });
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 94 && p[2] === 2), { ...FAST, what: 'the LED on press' });
  controller.send(port, [0x90, 94, 0x00]);
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 94 && p[2] === 0), { ...FAST, what: 'the LED on release' });

  // A key button toggles its value; external changes light and clear the LED.
  controller.got.length = 0;
  controller.send(port, [0x90, 16, 0x7f]); // mute 1
  await until(async () => (await bus.kv.fetch('probe/mute')) === true, { ...FAST, what: 'toggled true' });
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 16 && p[2] === 2), { ...FAST, what: 'the mute LED on' });
  controller.send(port, [0x90, 16, 0x00]);
  controller.send(port, [0x90, 16, 0x7f]);
  await until(async () => (await bus.kv.fetch('probe/mute')) === false, { ...FAST, what: 'toggled false' });
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 16 && p[2] === 0), { ...FAST, what: 'the mute LED off' });
  controller.send(port, [0x90, 16, 0x00]);

  // Bad bindings are refused before they can be used.
  await assert.rejects(bus.kv.put('xtouch/bind/dup', { control: 'fader/1', key: 'probe/other' }), (err) => err.code === 'exists');
  await assert.rejects(bus.kv.put('xtouch/bind/badcontrol', { control: 'button/nope', key: 'probe/other' }), (err) => err.code === 'invalid');
  await assert.rejects(bus.kv.put('xtouch/bind/badkey', { control: 'button/f2', key: 'not a key' }), (err) => err.code === 'invalid');
  await assert.rejects(bus.kv.put('xtouch/bind/badcmd', { control: 'fader/2', command: 'probe.go' }), (err) => err.code === 'invalid');
  await assert.rejects(bus.kv.put('xtouch/bind/nosuchcommand', { control: 'button/f2', command: 'lyrics.definitelyNotACommand' }), (err) => err.code === 'invalid');
  await assert.rejects(bus.kv.put('xtouch/bind/badrange', { control: 'fader/2', key: 'probe/x', min: 10, max: 0 }), (err) => err.code === 'invalid');

  // Raw input is published for Logic.
  const raw = [];
  const offRaw = bus.subscribe('xtouch/@in/**', (value, key) => raw.push([key, value]));
  t.after(offRaw);
  controller.send(port, [0xb0, 0x10, 0x01]);
  controller.send(port, [0x90, 32, 0x7f]); // encoder 1 press
  await until(() => raw.some(([key]) => key === 'xtouch/@in/dial/1' && raw.some(([, v]) => v === 1)), { ...FAST, what: 'raw dial' });
  await until(() => raw.some(([key, value]) => key === 'xtouch/@in/button/encoder/1' && value === true), { ...FAST, what: 'raw button' });

  // Removing a binding clears what it showed.
  controller.got.length = 0;
  await bus.kv.put('probe/mute', true);
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 16 && p[2] === 2), { ...FAST, what: 'LED on before removal' });
  await bus.kv.delete('xtouch/bind/mute1');
  await until(() => controller.got.some((p) => p.length === 3 && p[0] === 0x90 && p[1] === 16 && p[2] === 0), { ...FAST, what: 'LED cleared on removal' });

  // The refresh command resends bound controls and the clock.
  controller.got.length = 0;
  await bus.request('xtouch/@command/refresh');
  await until(() => find(controller.got, (p) => p.length === 3 && p[0] === 0xe0) && find(controller.got, (p) => p.length === 25 && p[0] === 0xb0 && p[1] === 0x60), { ...FAST, what: 'refresh' });
});
