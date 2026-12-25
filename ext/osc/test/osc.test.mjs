/**
 * The OSC extension on real hubs and real UDP sockets on loopback: messages in (streams, values, commands, Logic
 * rules), messages out (streams, the command, a cue, a control in somebody's hand), a port that is taken, and two
 * machines.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/osc/test/osc.test.mjs
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { decode, encode } from '../../../sdk/node/osc.js';
import { BIN, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';

const SKIP = fs.existsSync(BIN) ? undefined : `${BIN} not found; run cargo dist`;
const FAST = { interval: 20, timeout: 8000 };

/** A device on loopback: `got` is what it was sent, `send` sends to a port from its own. */
async function startDevice(t, port = 0) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => socket.once('error', reject).bind(port, '127.0.0.1', resolve));
  const got = [];
  socket.on('message', (bytes, from) => got.push({ ...decode(bytes), hex: bytes.toString('latin1'), from: from.port, at: performance.now() }));
  let open = true;
  const close = () => open && ((open = false), new Promise((resolve) => socket.close(resolve)));
  t.after(close);
  return { got, port: socket.address().port, close, send: (to, address, ...args) => socket.send(encode(address, args), to, '127.0.0.1') };
}

async function freeUdp(t) {
  const device = await startDevice(t);
  await device.close();
  return device.port;
}

/** A hub named `name` with OSC on, listening on a port of its own. */
async function startAgent(t, name, { env = {}, seed = {} } = {}) {
  const port = await freeUdp(t);
  const hub = await startHub({
    prefix: 'studio-osc-',
    env: { STUDIO_NAME: name, STUDIO_NAMESPACE: 'show-osc', STUDIO_DOMAINS: 'probe', ...env },
    seed: { 'config/ext/osc': { enabled: true }, [`config/agent/${name}`]: { launch: ['osc', 'logic', 'rundown'], config: { osc: { port, host: '127.0.0.1' } } }, ...seed },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const status = () => bus.kv.fetch(`osc/${name}/status`).catch(() => null);
  await until(async () => (await status())?.state === 'listening', { what: `OSC on ${name}`, timeout: 30_000 }).catch((err) => assert.fail(`${err.message}\n${hub.logs().slice(-3000)}`));
  await until(async () => (await bus.kv.fetch(`ext/osc/${name}`))?.status === 'running', { what: `${name} runs OSC` });
  return { hub, bus, port, status };
}

test('osc: messages set values, run commands and feed rules', { timeout: 90_000, skip: SKIP }, async (t) => {
  const { hub, bus, port } = await startAgent(t, 'foh');
  const pad = await startDevice(t);
  await standIn(bus, 'probe').ready;
  const streams = [];
  const errors = [];
  const calls = [];
  bus.subscribe('osc/@in/**', (value, key) => streams.push([key, value]));
  bus.subscribe('event/osc/error', (e) => errors.push(e));
  await bus.serve('probe/@command/go', (arg) => void calls.push(arg)).ready;
  await wait(200);

  pad.send(port, '/1/fader1', ['f', 0.825]);
  pad.send(port, '/xy', ['f', 0.25], ['f', 0.5]);
  pad.send(port, '/go');
  await until(() => streams.length === 3, { ...FAST, what: 'three messages' });
  assert.deepEqual(streams.splice(0), [['osc/@in/1/fader1', 0.825], ['osc/@in/xy', [0.25, 0.5]], ['osc/@in/go', null]]);

  // A value, a document's field aside; then what cannot be set.
  pad.send(port, '/set/probe/level', ['f', 0.25]);
  await until(async () => (await bus.kv.fetch('probe/level')) === 0.25, { ...FAST, what: 'the value' });
  pad.send(port, '/set/probe/level');
  await until(() => errors.length === 1, { ...FAST, what: 'a refusal' });
  assert.match(errors[0].message, /\/set\/probe\/level: needs a value/);
  for (let i = 0; i < 5; i++) pad.send(port, '/set/nobody/home', ['i', 1]);
  await until(() => errors.length === 2, { ...FAST, what: 'nobody owns it' });
  assert.equal(errors[1].code, 'offline');

  // A button: pressed and let go is one command.
  for (const v of [1, 0, 1, 0]) pad.send(port, '/command/probe/go', ['f', v]);
  await until(() => calls.length === 2, { ...FAST, what: 'two presses' });
  await wait(200);
  assert.deepEqual(calls.splice(0), [null, null]);
  pad.send(port, '/command/probe/go', ['s', 'stage']);
  await until(() => calls.length === 1, { ...FAST, what: 'an argument' });
  assert.deepEqual(calls.splice(0), ['stage']);
  assert.equal(errors.length, 2, 'five refusals of one kind are one event');

  // A rule: the same message again fires it again.
  await bus.kv.put('logic/rule/go', { name: 'go', enabled: true, once: true, in: { go: 'osc/@in/cue/go' }, then: [{ to: 'probe/@command/go', value: 'rule' }] });
  await until(async () => (await bus.request('logic/@status')).rules.go?.enabled, { ...FAST, what: 'the rule' });
  await wait(200);
  pad.send(port, '/cue/go');
  pad.send(port, '/cue/go');
  await until(() => calls.length === 2, { ...FAST, what: 'the rule fired twice' });

  // A fader is thinned out, and where it stopped arrives.
  streams.length = 0;
  for (let i = 1; i <= 100; i++) {
    pad.send(port, '/1/fader1', ['f', i / 128]);
    await wait(3);
  }
  await until(() => streams.at(-1)?.[1] === 100 / 128, { ...FAST, what: 'where the fader stopped' });
  assert.ok(streams.length > 5 && streams.length <= 40, `${streams.length} of 100 passed on`);

  // Bytes that are not OSC harm nothing.
  const raw = dgram.createSocket('udp4');
  t.after(() => raw.close());
  raw.send(Buffer.from('GET / HTTP/1.1\r\n'), port, '127.0.0.1');
  await until(() => /not OSC/.test(hub.logs()), { ...FAST, what: 'a line in the log' });
  streams.length = 0;
  pad.send(port, '/still', ['i', 1]);
  await until(() => streams.length === 1, { ...FAST, what: 'it still listens' });
});

test('osc: messages to a device', { timeout: 90_000, skip: SKIP }, async (t) => {
  const pad = await startDevice(t);
  const device = (more) => ({ name: 'iPad', machine: 'foh', host: '127.0.0.1', port: pad.port, numbers: 'auto', ...more });
  const { bus, port, status } = await startAgent(t, 'foh', { seed: { 'config/osc/ipad': device() } });
  await until(async () => (await bus.kv.fetch('ext/rundown/foh'))?.status === 'running', { what: 'the rundowns' });
  const send = (arg, opts) => bus.request('osc/@command/send', arg, opts);

  await send({ device: 'ipad', address: '/led', args: [1, 0.5, 'on'] });
  await until(() => pad.got.length === 1, { ...FAST, what: 'a message' });
  assert.deepEqual(pad.got[0].args, [1, 0.5, 'on']);
  assert.match(pad.got[0].hex, /,ifs/);
  assert.equal(pad.got[0].from, port, 'sent from the port it listens on, where many devices answer to');
  await send({ device: 'ipad', address: '/led', args: [1], types: 'f' });
  await until(() => /,f/.test(pad.got[1]?.hex), { ...FAST, what: 'a float' });
  await assert.rejects(send({ device: 'nobody', address: '/led' }), (err) => err.code === 'not-found');
  await assert.rejects(send({ device: 'ipad', address: 'led' }), (err) => err.code === 'invalid');
  await assert.rejects(send({ device: 'ipad', address: '/led', args: [1], types: 'ff' }), (err) => err.code === 'invalid');

  // A cue: two messages in their order, then one that cannot be sent, which the operator is told.
  const cueErrors = [];
  bus.subscribe('event/rundown/error', (e) => cueErrors.push(e));
  const message = (value) => ({ op: 'get', key: 'osc/@command/send', value });
  await bus.kv.put('rundown/list/show', { name: 'Show' });
  await bus.kv.put('rundown/list/show/cues/one', { order: 1, title: 'One', enabled: true, continue: 'manual', actions: [message({ device: 'ipad', address: '/a', args: [1] }), message({ device: 'ipad', address: '/b' }), message({ device: 'nobody', address: '/c' })] });
  await bus.kv.put('rundown/active', 'show');
  await wait(200);
  pad.got.length = 0;
  await bus.request('rundown/@command/go');
  await until(() => pad.got.length === 2 && cueErrors.length === 1, { ...FAST, what: 'the cue' });
  assert.deepEqual(pad.got.map((m) => [m.address, ...m.args]), [['/a', 1], ['/b']]);
  assert.match(JSON.stringify(cueErrors[0]), /nobody/);

  // Streams; a device that takes only floats.
  pad.got.length = 0;
  bus.publish('osc/@out/ipad/1/toggle1', true);
  await until(() => pad.got.length === 1, { ...FAST, what: 'a stream' });
  assert.deepEqual([pad.got[0].address, pad.got[0].args], ['/1/toggle1', [1]]);
  await bus.kv.put('config/osc/ipad', device({ numbers: 'float' }));
  await until(async () => {
    bus.publish('osc/@out/ipad/x', 1);
    await wait(50);
    return /,f/.test(pad.got.at(-1).hex);
  }, { ...FAST, what: 'floats' });

  // A fader in somebody's hand is not pulled at: the newest value comes once it rests.
  pad.got.length = 0;
  let last;
  for (let i = 1; i <= 20; i++) {
    pad.send(port, '/1/fader1', ['f', i / 32]);
    last = performance.now();
    await wait(10);
    bus.publish('osc/@out/ipad/1/fader1', i / 32);
  }
  await until(() => pad.got.length > 0, { ...FAST, what: 'the fader follows' });
  assert.ok(pad.got[0].at - last > 200, `${Math.round(pad.got[0].at - last)} ms after the hand`);
  assert.deepEqual(pad.got.map((m) => m.args[0]), [20 / 32]);

  // The show check, and a name nobody knows.
  assert.deepEqual(await bus.request('osc/foh/@check'), []);
  await bus.kv.put('config/osc/ipad', device({ host: 'no-such-host.invalid' }));
  await until(async () => (await bus.request('osc/foh/@check', null, { timeout: 10_000 }))[0]?.code === 'device-unknown', { ...FAST, what: 'the check finds it' });
  await assert.rejects(send({ device: 'ipad', address: '/led' }, { timeout: 10_000 }), /no address for/);

  // A port that is taken: said, and taken over once it is free.
  const taken = await startDevice(t);
  await bus.kv.put('config/agent/foh', { launch: ['osc', 'logic', 'rundown'], config: { osc: { port: taken.port, host: '127.0.0.1' } } });
  await until(async () => (await status())?.error === 'port-in-use', { what: 'the port is taken', timeout: 20_000 });
  assert.equal((await bus.request('osc/foh/@check')).find((p) => p.code === 'not-listening')?.port, taken.port);
  await bus.kv.put('config/osc/ipad', device());
  await wait(200);
  pad.got.length = 0;
  await send({ device: 'ipad', address: '/led' });
  await until(() => pad.got.length === 1, { ...FAST, what: 'it still sends' });
  await taken.close();
  await until(async () => (await status())?.state === 'listening', { what: 'the port is free', timeout: 15_000 });
});

test('osc: each machine listens for itself and sends to its own devices', { timeout: 120_000, skip: SKIP }, async (t) => {
  const pad = await startDevice(t);
  const a = await startAgent(t, 'foh');
  const { zenoh } = await (await fetch(`http://127.0.0.1:${a.hub.port}/api/info`)).json();
  const b = await startAgent(t, 'stage', { env: { ZENOH_CONNECT: `tcp/127.0.0.1:${zenoh.port}` } });
  await until(async () => (await a.bus.kv.fetch('ext/osc/stage').catch(() => null))?.status === 'running', { what: 'one show' });
  await a.bus.kv.put('config/osc/amp', { name: 'Amp', machine: 'stage', host: '127.0.0.1', port: pad.port });
  await a.bus.kv.put('config/osc/lost', { name: 'Lost', machine: 'attic', host: '127.0.0.1', port: pad.port });
  await wait(500);

  const start = performance.now();
  await a.bus.request('osc/@command/send', { device: 'amp', address: '/on' });
  assert.ok(performance.now() - start < 900, 'the machine that sends answers at once');
  a.bus.publish('osc/@out/amp/stream', 1);
  await until(() => pad.got.length === 2, { ...FAST, what: 'both messages' });
  await wait(1200);
  assert.deepEqual(pad.got.map((m) => m.address), ['/on', '/stream'], 'once each');
  assert.deepEqual([...new Set(pad.got.map((m) => m.from))], [b.port], 'from the machine it names');
  await assert.rejects(a.bus.request('osc/@command/send', { device: 'lost', address: '/on' }), (err) => err.code === 'offline');

  // What one machine receives, the whole show hears, once.
  const heard = [];
  a.bus.subscribe('osc/@in/**', (value, key) => heard.push([key, value]));
  await wait(200);
  pad.send(b.port, '/from/stage', ['i', 7]);
  await until(() => heard.length > 0, { ...FAST, what: 'the message on the other machine' });
  await wait(200);
  assert.deepEqual(heard, [['osc/@in/from/stage', 7]]);
});
