/**
 * dmx-host (the C backend) against a real hub: records compile, set requests are validated and refused,
 * playback commands, programmer keys, delete cascades, Art-Net output and a restart.
 * Show files and GDTF import are ext/dmx-files' (its own tests).
 *
 *   make -C ext/dmx/engine && node --test ext/dmx/test/host.test.mjs        (HUB_BIN=dist/studio-agent by default)
 *
 * The hub runs on spare ports with a temporary home (data, files) and an extensions folder that holds only a copy
 * of ext/dmx (manifest, demo show, the installed binary).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { NativeSession } from '../../../sdk/node/zenoh/session.js';
import { until, wait } from '../../../test/helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXT = path.join(ROOT, 'ext', 'dmx');
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const HOST_BIN = path.join(EXT, 'bin', `${GOOS}-${GOARCH}`, 'dmx-host');

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}


async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-dmx-'));
  const extDir = path.join(home, 'ext');
  await fsp.mkdir(extDir);
  // A copy without the engine sources (the hub does not follow a symlinked extension folder).
  await fsp.cp(EXT, path.join(extDir, 'dmx'), { recursive: true, filter: (src) => !src.startsWith(path.join(EXT, 'engine')) });
  const [port, zenohPort] = [await freeTcpPort(), await freeTcpPort()];
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: String(zenohPort),
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      STUDIO_DATA_DIR: path.join(home, 'data'),
      STUDIO_FILES_DIR: path.join(home, 'files'),
      STUDIO_EXT_DIR: extDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { timeout: 15_000, what: `hub HTTP\n${log}` });
  return {
    home,
    http: `http://127.0.0.1:${port}`,
    tcp: `tcp/127.0.0.1:${zenohPort}`,
    log: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

const RIG = {
  'dmx/family/1': { name: 'Dimmers', blend: 'htp', reactGm: true },
  'dmx/family/2': { name: 'Color', blend: 'ltp', reactGm: false },
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'htp', reactGm: true, defaultValue: 0 },
  'dmx/channel-type/2': { name: 'Red', family: 2, blend: 'ltp', reactGm: false, defaultValue: 0 },
  'dmx/channel-type/3': { name: 'Green', family: 2, blend: 'ltp', reactGm: false, defaultValue: 0 },
  'dmx/channel-type/4': { name: 'Blue', family: 2, blend: 'ltp', reactGm: false, defaultValue: 0 },
  'dmx/fixture-type/1': {
    name: 'Dimmer',
    image: '',
    gobos: [],
    channels: [{ channelType: 1, subId: 0, dmxChannel: 1, res: '8bit', invert: false, defaultValue: 0 }],
  },
  'dmx/fixture-type/2': {
    name: 'RGB',
    image: '',
    gobos: [],
    channels: [2, 3, 4].map((ct, i) => ({ channelType: ct, subId: 0, dmxChannel: i + 1, res: '8bit', invert: false, defaultValue: 0 })),
  },
  'dmx/fixture/1': { name: 'Dimmer A', fixtureType: 1, universe: 1, address: 1 },
  'dmx/fixture/2': { name: 'Spot', fixtureType: 2, universe: 1, address: 10 },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
  'dmx/cue/1/1': {
    name: 'half',
    fadeSec: 0,
    delaySec: 0,
    autoFollowSec: 0,
    timeSec: 0,
    values: [{ fixtureId: 1, subId: 0, channelType: 1, value: 0.5 }],
  },
  'dmx/cue/1/2': {
    name: 'full red',
    fadeSec: 0,
    delaySec: 0,
    autoFollowSec: 0,
    timeSec: 0,
    values: [
      { fixtureId: 1, subId: 0, channelType: 1, value: 1 },
      { fixtureId: 2, subId: 0, channelType: 2, value: 1 },
    ],
  },
};

test('dmx-host on a real hub', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  if (!fs.existsSync(HOST_BIN)) return t.skip(`${HOST_BIN} not found; run make -C ext/dmx/engine`);
  const hub = await startHub();
  const bus = new BusClient(hub.tcp, { hub: hub.http, name: 'dmx-test', service: { name: 'dmx-test' }, openSession: () => NativeSession.open(hub.tcp) }).connect();
  const artnet = dgram.createSocket('udp4');
  t.after(async () => {
    artnet.close();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus online' });

  // Watch everything the host writes, and its error events.
  const kv = new Map();
  const unwatch = bus.kv.watch('dmx/**', (key, value, { operation }) => (operation === 'DEL' ? kv.delete(key) : kv.set(key, value)));
  await unwatch.ready;
  const errors = [];
  bus.subscribe('event/dmx/error', (data) => errors.push(data));

  await bus.kv.put('config/ext/dmx', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/dmx/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `dmx running\n${hub.log()}` });
  await until(() => kv.get('dmx/status'), { what: 'dmx/status' });

  await t.test('records compile: dmx/status reports the patch', async () => {
    for (const [key, value] of Object.entries(RIG)) await bus.kv.put(key, value);
    await until(() => kv.get('dmx/status')?.compiled && kv.get('dmx/status')?.universes?.includes(1), { what: `compiled status ${JSON.stringify(kv.get('dmx/status'))}\n${hub.log()}` });
    assert.equal(kv.get('dmx/status').error, null);
    assert.equal(kv.get('dmx/status').tickHz, 44);
    await until(() => kv.get('dmx/cuelist/1/live')?.next === 1, { what: 'cuelist live record' });
    assert.deepEqual({ ...kv.get('dmx/cuelist/1/live'), startedAt: null }, { current: 0, next: 1, previous: 2, fading: false, startedAt: null });
    const svc = (await bus.services()).find((s) => s.name === 'dmx');
    assert.ok(svc?.endpoints.some((e) => e.key === 'dmx/@command/go'), JSON.stringify(svc));
  });

  await t.test('a refused request is the answer, and nothing is written', async () => {
    const before = await bus.kv.fetch('dmx/fixture/1');
    // a schema violation
    await assert.rejects(bus.kv.put('dmx/fixture/1', { name: 'X', fixtureType: 1, universe: 1, address: 'one' }), (err) => err.code === 'invalid' && /invalid/.test(err.message));
    assert.deepEqual(await bus.kv.fetch('dmx/fixture/1'), before);
    // a show violation: a type that does not exist
    await assert.rejects(bus.kv.put('dmx/fixture/3', { name: 'Unknown', fixtureType: 99, universe: 1, address: 20 }), (err) => err.code === 'invalid' && /fixture type 99/.test(err.message));
    assert.equal(await bus.kv.fetch('dmx/fixture/3'), undefined);
    // an output is read-only
    await assert.rejects(bus.kv.put('dmx/status', { compiled: false }), (err) => err.code === 'read-only');
    assert.equal((await bus.kv.fetch('dmx/status'))?.compiled, true);
    // create refuses a key that holds a value; merge patches it; any other parameter is unsupported
    await assert.rejects(bus.kv.put('dmx/fixture/1', before, { create: true }), (err) => err.code === 'exists');
    await assert.rejects(bus.request('set/dmx/fixture/1', before, { parameters: 'expect=1' }), (err) => err.code === 'unsupported');
    const merged = await bus.kv.put('dmx/fixture/1', { name: 'Renamed' }, { merge: true });
    assert.deepEqual(merged.value, { ...before, name: 'Renamed' });
    const res = await bus.kv.put('dmx/fixture/1', before);
    assert.deepEqual(res.value, before);
    assert.notEqual((await bus.kv.put('dmx/fixture/1', before)).revision, res.revision, 'the same value again is a new write');
  });

  await t.test('scenery is kept and checked like any record, and is nothing to the engine', async () => {
    const deck = { name: 'Deck', shape: 'box', color: '#808080', size: { x: 4, y: 2, z: 0.4 }, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 } };
    await bus.kv.put('dmx/scenery/1', deck);
    assert.deepEqual((await bus.kv.put('dmx/scenery/1', { position: { x: 1, y: 0, z: 0 } }, { merge: true })).value, { ...deck, position: { x: 1, y: 0, z: 0 } });
    for (const wrong of [{ shape: 'pyramid' }, { color: 'red' }, { size: { x: 0, y: 1, z: 1 } }]) await assert.rejects(bus.kv.put('dmx/scenery/1', { ...deck, ...wrong }), (err) => err.code === 'invalid', JSON.stringify(wrong));
    assert.equal(kv.get('dmx/status').error, null);
    await bus.kv.delete('dmx/scenery/1');
    assert.equal(await bus.kv.fetch('dmx/scenery/1'), undefined);
  });

  // Art-Net to an interface at 127.0.0.1:<port>: the latest frame of universe 1.
  let frame = null;
  let frames = 0;
  artnet.on('message', (msg) => {
    if (msg.toString('latin1', 0, 8) === 'Art-Net\0' && msg.readUInt16LE(8) === 0x5000) {
      frame = msg.subarray(18);
      frames++;
    }
  });
  artnet.bind(0, '127.0.0.1');
  await once(artnet, 'listening');
  const slot = (n) => frame?.[n - 1];

  await t.test('Art-Net: an enabled interface receives the universe', async () => {
    await bus.kv.put('dmx/interface/1', { name: 'Local', enabled: true, protocol: 'artnet', host: '127.0.0.1', port: artnet.address().port, net: 0, subnet: 0, artUniverse: 0, universe: 1 });
    await until(() => frame, { what: `an ArtDmx frame\n${hub.log()}` });
    assert.equal(frame.length, 512);
    assert.equal(slot(1), 0);
    await until(() => kv.get('dmx/status')?.outputs === 1, { what: 'outputs 1' });
  });

  await t.test('a universe is its number: the status lists those in use, also with a gap', async () => {
    await assert.rejects(bus.kv.put('dmx/universe/1', { name: 'One' }), 'there is no such record');
    const route = await bus.kv.fetch('dmx/interface/1');
    assert.deepEqual(kv.get('dmx/status').universes, [1]);
    await bus.kv.put('dmx/fixture/9', { name: 'Far', fixtureType: 1, universe: 3, address: 1 });
    await until(() => JSON.stringify(kv.get('dmx/status')?.universes) === '[1,3]', { what: `universes 1 and 3 (${JSON.stringify(kv.get('dmx/status'))})` });
    await bus.kv.put('dmx/interface/2', { ...route, name: 'Far', artUniverse: 2, universe: 3 });
    await until(() => kv.get('dmx/status')?.outputs === 2, { what: 'both interfaces' });
    await bus.kv.delete('dmx/interface/2');
    await bus.kv.delete('dmx/fixture/9');
    await until(() => JSON.stringify(kv.get('dmx/status')?.universes) === '[1]' && kv.get('dmx/status').outputs === 1, { what: 'universe 1 alone' });
  });

  await t.test('fixtures may share an address: the highest id drives it, whichever was patched last', async () => {
    const dimmer = { fixtureType: 1, universe: 1, address: 30 };
    for (const [id, value] of [[8, 0.2], [7, 0.8]]) {
      await bus.kv.put(`dmx/fixture/${id}`, { name: `Shared ${id}`, ...dimmer });
      await bus.kv.put(`dmx/programmer/${id}/0/1`, value);
    }
    await until(() => slot(30) === 51, { what: `fixture 8 on the wire (${slot(30)})` });
    await bus.kv.delete('dmx/fixture/8');
    await until(() => slot(30) === 204, { what: `fixture 7 alone (${slot(30)})` });
    await bus.kv.delete('dmx/fixture/7');
    await until(() => slot(30) === 0, { what: 'nothing there' });
  });

  await t.test('go / back / off write current and drive the output', async () => {
    assert.equal(await bus.request('dmx/@command/go', null), null);
    await until(() => kv.get('dmx/cuelist/1/current') === 1, { what: 'current 1' });
    await until(() => slot(1) === 128 || slot(1) === 127, { what: `dimmer at half (${slot(1)})` });
    await until(() => kv.get('dmx/cuelist/1/live')?.current === 1 && kv.get('dmx/cuelist/1/live')?.next === 2, { what: 'live after go' });
    assert.equal(typeof kv.get('dmx/cuelist/1/live').startedAt, 'number');

    await bus.request('dmx/@command/go', { cuelist: 1 });
    await until(() => kv.get('dmx/cuelist/1/current') === 2, { what: 'current 2' });
    await until(() => slot(1) === 255 && slot(10) === 255 && slot(11) === 0, { what: `cue 2 output (${slot(1)}, ${slot(10)})` });

    await bus.request('dmx/@command/back', null);
    await until(() => kv.get('dmx/cuelist/1/current') === 1, { what: 'back to 1' });
    await until(() => slot(1) <= 128 && slot(1) >= 127, { what: 'back output' });

    // a client write of current works like the command
    await bus.kv.put('dmx/cuelist/1/current', 2);
    await until(() => slot(10) === 255, { what: 'current written by a client' });

    await bus.request('dmx/@command/off', null);
    await until(() => kv.get('dmx/cuelist/1/current') === 0, { what: 'off' });
    await until(() => slot(1) === 0 && slot(10) === 0, { what: 'released output' });

    await assert.rejects(bus.request('dmx/@command/go', { cuelist: 9 }), (err) => err.code === 'not-found');
    await assert.rejects(bus.request('dmx/@command/go', { cuelist: 'x' }), (err) => err.code === 'invalid');

    // A scheduled GO (startAt, the hub clock) runs at that instant and replies then; frames keep flowing meanwhile.
    const at = bus.now() + 600;
    const sent = frames;
    await bus.request('dmx/@command/go', null, { parameters: `startAt=${at}`, timeout: 5000 });
    assert.ok(bus.now() >= at - 30, `the scheduled GO replied ${Math.round(at - bus.now())} ms early`);
    assert.ok(frames > sent + 5, 'Art-Net kept flowing while the GO waited');
    await until(() => kv.get('dmx/cuelist/1/current') === 1, { what: 'current 1 after the scheduled go' });
    await assert.rejects(bus.request('dmx/@command/go', null, { parameters: `startAt=${bus.now() + 600_000}` }), (err) => err.code === 'invalid' && /ahead/.test(err.message));
    await assert.rejects(bus.request('dmx/@command/go', null, { parameters: 'startAt=soon' }), (err) => err.code === 'invalid');
    await bus.request('dmx/@command/off', null);
    await until(() => kv.get('dmx/cuelist/1/current') === 0, { what: 'off again' });
  });

  await t.test('grand master and blackout', async () => {
    await bus.kv.put('dmx/cuelist/1/current', 2);
    await until(() => slot(1) === 255, { what: 'cue 2' });
    await bus.kv.put('dmx/gm', 0.5);
    await until(() => slot(1) >= 127 && slot(1) <= 128 && slot(10) === 255, { what: 'gm scales intensity only' });
    await bus.request('dmx/@command/blackout', true);
    await until(() => kv.get('dmx/blackout') === true && slot(1) === 0, { what: 'blackout' });
    await bus.request('dmx/@command/blackout', null);
    await until(() => kv.get('dmx/blackout') === false && slot(1) >= 127, { what: 'blackout toggled off' });
    await bus.kv.put('dmx/gm', 1);
    await bus.request('dmx/@command/off', { cuelist: 1 });
    await until(() => slot(1) === 0, { what: 'off again' });
  });

  await t.test('programmer keys set and release values', async () => {
    await bus.kv.put('dmx/programmer/2/0/3', 1);
    await until(() => slot(11) === 255, { what: 'programmer green' });
    await bus.kv.delete('dmx/programmer/2/0/3');
    await until(() => slot(11) === 0, { what: 'deleted programmer key releases' });
    await bus.kv.put('dmx/programmer/1/0/1', 0.2);
    await until(() => slot(1) === 51, { what: `programmer dimmer (${slot(1)})` });
    await bus.request('dmx/@command/release', null);
    await until(() => slot(1) === 0 && !kv.has('dmx/programmer/1/0/1'), { what: 'release clears the programmer' });
  });

  await t.test('dmx/@program takes many values in one request, or none', async () => {
    const program = (values) => bus.request('dmx/@program', { values });
    assert.deepEqual(await program({ '1/0/1': 0.2, '2/0/2': 1, '2/0/3': 7 }), { count: 3 });
    await until(() => slot(1) === 51 && slot(10) === 255 && slot(11) === 255 && kv.get('dmx/programmer/2/0/3') === 1, { what: 'three values, one clamped' });
    assert.deepEqual(await program({ '1/0/1': null, '2/0/2': 0.4, '9/0/9': null }), { count: 3 });
    await until(() => slot(1) === 0 && slot(10) === 102 && !kv.has('dmx/programmer/1/0/1'), { what: 'released and changed' });
    for (const bad of [{ '2/0/2': 0, '2/0/x': 1 }, { '2/0/2': 0, '2/0/3': 'full' }, null]) await assert.rejects(program(bad), { code: 'invalid' });
    // More than a full show holds is refused with one message, and nothing of it is applied.
    const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${1000 + (i >> 7)}/${i & 127}/1`, 0.5]));
    await assert.rejects(program({ '2/0/2': 0, ...many(8192) }), { code: 'too-large', message: /at most 8192/ });
    assert.equal(slot(10), 102);
    assert.equal(kv.get('dmx/programmer/2/0/2'), 0.4);
    const t0 = performance.now();
    assert.deepEqual(await program(many(2000)), { count: 2000 });
    await until(() => kv.has(`dmx/programmer/${1000 + (1999 >> 7)}/${1999 & 127}/1`), { what: 'the last of 2000 values' });
    t.diagnostic(`2000 values: ${Math.round(performance.now() - t0)} ms`);
    await bus.request('dmx/@command/release');
    await until(() => slot(10) === 0 && ![...kv.keys()].some((k) => k.startsWith('dmx/programmer/')), { what: 'all released' });
  });

  await t.test('many values of a cue change and go in one write', async () => {
    const values = Array.from({ length: 20 }, (_, i) => ({ fixtureId: 1, subId: i, channelType: 1, value: i / 20 }));
    const key = 'dmx/cue/1/9';
    const cue = { ...RIG['dmx/cue/1/1'], name: 'Long' };
    for (const list of [values, values.map((v) => ({ ...v, value: 1 })), values.slice(0, 1), [...values].reverse(), []]) {
      await bus.kv.put(key, { ...cue, values: list });
      assert.deepEqual((await bus.kv.fetch(key)).values, list);
    }
    await bus.kv.delete(key);
  });

  await t.test('a preset holds values by channel type and names no fixture', async () => {
    const key = 'dmx/preset/9';
    const preset = { name: 'Red', values: [{ channelType: 2, value: 1 }, { channelType: 3, value: 0 }] };
    await bus.kv.put(key, preset);
    assert.deepEqual(await bus.kv.fetch(key), preset);
    await assert.rejects(bus.kv.put(key, { name: 'Red', values: [{ value: 1 }] }), (err) => err.code === 'invalid' && /channelType/.test(err.message));
    assert.deepEqual(await bus.kv.fetch(key), preset);
    await bus.kv.delete(key);
    assert.equal(await bus.kv.fetch(key), undefined);
  });

  await t.test('an effect: moves the output, tells where it is, keeps its place when the speed changes', async () => {
    const row = { group: 5, channelType: 2, curve: 'ramp', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0.5, rate: 1, phase: 0, offset: 0, direction: 'forward', buddying: 1, wings: 1, swing: 0 };
    const effect = { name: 'Ramp', speedHz: 0.5, rows: [row] };
    await bus.kv.put('dmx/group/5', { name: 'Spot', lines: [{ plus: true, target: 'fixture', from: 2, thru: false, to: 2 }] });
    await bus.kv.put('dmx/effect/5', effect);
    await wait(150);
    assert.equal(slot(10), 0);
    assert.equal(kv.get('dmx/effect/5/live'), undefined, 'one that never ran has nothing to tell');
    await bus.kv.put('dmx/effect/5/level', 1);
    await until(() => kv.get('dmx/effect/5/live')?.running, { what: 'the running effect' });
    assert.ok(kv.get('dmx/effect/5/live').cycles < 0.05, 'from the beginning');
    /** What the ramp must be at now, from the live record: the browser's sum. */
    const place = () => {
      const { cycles, at, speedHz } = kv.get('dmx/effect/5/live');
      return (cycles + ((bus.now() - at) / 1000) * speedHz) % 1;
    };
    /** The output follows the record: at most `off` of a cycle apart (a frame, the network), measured in mid-ramp. */
    const follows = async (what) => {
      for (let i = 0; i < 5; i++) {
        await until(() => place() > 0.2 && place() < 0.6, { interval: 5, what: 'mid-ramp' });
        frame = null;
        await until(() => frame, { interval: 1, what: 'a frame' });
        const [is, want] = [slot(10) / 255, place()];
        assert.ok(Math.abs(is - want) < 0.08, `${what}: the output is at ${is.toFixed(3)}, the record says ${want.toFixed(3)}`);
        await wait(60);
      }
    };
    await follows('0.5 Hz');
    await until(() => place() > 0.2 && place() < 0.4, { interval: 5, what: 'mid-ramp' });
    const was = slot(10);
    await bus.kv.put('dmx/effect/5', { speedHz: 0.25 }, { merge: true });
    await until(() => kv.get('dmx/effect/5/live').speedHz === 0.25, { what: 'the new speed' });
    assert.ok(slot(10) - was >= 0 && slot(10) - was < 60, `no jump: ${was} → ${slot(10)}`);
    await follows('0.25 Hz');
    await bus.kv.put('dmx/bpm', 24);
    await bus.kv.put('dmx/effect/5', { tempo: true }, { merge: true });
    await until(() => Math.abs(kv.get('dmx/effect/5/live').speedHz - 0.4) < 1e-6, { what: 'the tempo' });
    await follows('24 BPM');
    // An edit that compiles the show again does not start it over.
    const cyclesNow = () => { const l = kv.get('dmx/effect/5/live'); return l.cycles + ((bus.now() - l.at) / 1000) * l.speedHz; };
    const before = cyclesNow();
    await bus.kv.put('dmx/effect/5', { rows: [{ ...row, wings: 2 }] }, { merge: true });
    await wait(300);
    assert.ok(cyclesNow() - before > 0.05 && cyclesNow() - before < 0.5, `goes on: ${before} → ${cyclesNow()}`);
    await follows('after a compile');
    await assert.rejects(bus.kv.put('dmx/effect/5/live', { running: false, cycles: 0, at: 0, speedHz: 1 }), (err) => err.code === 'read-only');
    await bus.kv.put('dmx/effect/5/level', 0);
    await until(() => slot(10) === 0 && kv.get('dmx/effect/5/live').running === false, { what: 'the stopped effect' });
    await bus.kv.delete('dmx/effect/5');
    await until(() => !kv.has('dmx/effect/5/live') && !kv.has('dmx/effect/5/level'), { what: 'its live keys gone' });
    await bus.kv.delete('dmx/group/5');
    await bus.kv.delete('dmx/bpm');
  });

  await t.test('fields of an effect follow values that are not stored, without a compile', async () => {
    const key = (field) => `dmx/effect/6/@follow/${field}`;
    // Always at the top of its curve, so the output is its size.
    const row = { group: 6, channelType: 2, curve: 'square-pwm', width: 1, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 0, direction: 'forward', buddying: 1, wings: 1, swing: 0 };
    const effect = { name: 'Wash', speedHz: 1, rows: [row] };
    const shows = (want, what) => until(() => slot(10) === want, { what: `${what}: ${want}` }).catch((err) => assert.fail(`${err.message}, not ${slot(10)}`));
    await bus.kv.put('dmx/group/6', { name: 'Spot', lines: [{ plus: true, target: 'fixture', from: 2, thru: false, to: 2 }] });
    await bus.kv.put('dmx/effect/6', effect);
    await bus.kv.put('dmx/effect/6/level', 1);
    await shows(255, 'as stored');
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled' });
    let writes = [];
    const count = bus.kv.watch('dmx/**', (k) => writes.push(k));
    await count.ready;
    await wait(300);
    writes = [];

    for (let i = 0; i <= 20; i++) bus.publish(key('size'), i / 100), await wait(5);
    await shows(51, 'the size it follows');
    bus.publish(key('size/6/2'), 0.4);
    await shows(102, "the channel's own");
    for (const [field, v] of [['size', 'x'], ['size', { v: 1 }], ['size/6', 1], ['size/6/2/1', 1], ['curve', 1], ['speedHz/6/2', 1]]) bus.publish(key(field), v);
    await wait(100);
    assert.equal(slot(10), 102, 'what is no value of a field that follows changes nothing');
    await bus.session.delete(key('size/6/2'));
    await shows(51, 'that of all channels again');
    assert.deepEqual(writes, [], 'nothing is stored, answered with a write, or compiled');
    // The speed is told to the browsers, which have the value it follows themselves: once a second while it moves.
    const until1s = Date.now() + 1000;
    for (let v = 1; Date.now() < until1s; v += 0.01) bus.publish(key('speedHz'), v), await wait(22);
    bus.publish(key('speedHz'), 3);
    await until(() => kv.get('dmx/effect/6/live')?.speedHz === 3, { what: 'the speed it follows' });
    assert.ok(writes.every((k) => k === 'dmx/effect/6/live') && writes.length <= 4, String(writes));
    count();

    // It stays through a compile, and an engine that starts asks for it.
    await bus.kv.put('dmx/effect/6', { rows: [{ ...row, wings: 2 }] }, { merge: true });
    await wait(300);
    await shows(51, 'after a compile');
    const answers = bus.serve(key('size'), () => 0.6);
    await answers.ready;
    await bus.request('hub/ext/restart', 'dmx');
    await shows(153, 'after a restart, as only the answer says');
    answers();
    await bus.session.delete(key('size'));
    await shows(255, 'the stored size again');
    assert.equal((await bus.kv.fetch('dmx/effect/6')).rows[0].size, 1);
    await bus.kv.delete('dmx/effect/6');
    await bus.kv.delete('dmx/group/6');
  });

  await t.test('an effect shows frames of colors while it runs', async () => {
    const area = { fixture: 2, x: 0.1, y: 0.1, width: 0.2, height: 0.2, columns: 1, rows: 1, reverse: false };
    const colors = { source: 'input/cam', frameRate: 30, gamma: 1, areas: [area] };
    const rows = ['red', 'green', 'blue'].map((color, i) => ({ group: 0, channelType: 2 + i, color, curve: 'ramp-down', width: 0.5, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0, rate: 1, phase: 0, offset: 1, direction: 'still', buddying: 1, wings: 1, swing: 0 }));
    const send = (...rgb) => bus.publish('dmx/effect/7/@rgb', Uint8Array.from(rgb), { qos: 'stream' });
    const lit = () => [slot(10), slot(11), slot(12)].join(' ');
    const shows = (want, what) => until(() => lit() === want, { what: `${what}: ${want} (${lit()})` });
    await assert.rejects(bus.kv.put('dmx/effect/7', { name: 'Wall', speedHz: 1, rows, colors: { ...colors, areas: [{ ...area, columns: 100, rows: 100 }] } }), (err) => err.code === 'invalid' && /10000 cells/.test(err.message));
    await bus.kv.put('dmx/effect/7', { name: 'Wall', speedHz: 1, rows, colors });
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled' });
    send(1, 2, 3);
    await wait(150);
    assert.equal(lit(), '0 0 0', 'stopped');
    await bus.kv.put('dmx/effect/7/level', 1);
    await until(() => kv.get('dmx/effect/7/live')?.running, { what: 'running' });
    send(200, 100, 0);
    await shows('200 100 0', 'the frame');
    send(0, 0); // not a frame of it
    send(10, 20, 30);
    await shows('10 20 30', 'the next one');
    // Where an area is, how it is cut and turned, and every setting of a step compile nothing: a small player follows a drag over wifi.
    // A compile waits 50 ms, longer than a frame: the status says each one.
    let compiles = 0;
    const count = bus.kv.watch('dmx/status', (_key, status) => (compiles += status?.compiled === false));
    await count.ready;
    compiles = 0;
    await bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [{ ...area, x: 0.5 }] } }, { merge: true });
    for (let columns = 40; columns >= 2; columns--) await bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [{ ...area, columns, reverse: columns % 2 > 0 }] } }, { merge: true });
    await wait(400);
    assert.equal(lit(), '10 20 30', 'the last frame stays until one of the new cut');
    send(0, 0, 0, 50, 60, 70);
    await shows('50 60 70', 'the middle cell');
    await bus.kv.put('dmx/effect/7', { colors: { ...colors, gamma: 2, areas: [{ ...area, columns: 2, reverse: true }] } }, { merge: true });
    await wait(100);
    send(0, 0, 0, 255, 0, 128);
    await shows('255 0 64', 'the gamma');
    await bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [{ ...area, columns: 2 }] } }, { merge: true });
    await wait(400);
    assert.equal(compiles, 0, 'nothing was compiled');
    send(0, 0, 0, 50, 60, 70);
    await shows('50 60 70', 'as before');
    await bus.kv.put('dmx/effect/7/level', 0.5);
    await shows('25 30 35', 'half of it');
    // A palette: tones with their shares, for as many lights as there are. Neither it nor how the lights are placed in it compiles anything.
    compiles = 0;
    const palette = { ...colors, tones: 2, steps: 'share', fade: 1, areas: [{ ...area, columns: 0 }] };
    await bus.kv.put('dmx/effect/7/level', 1);
    await bus.kv.put('dmx/effect/7', { colors: palette }, { merge: true });
    await wait(400);
    send(1, 2, 3); // of the cells before
    send(80, 0, 0, 100, 0, 90, 0, 155);
    await shows('0 90 0', 'the tone that has the most');
    await bus.kv.put('dmx/effect/7', { rows: rows.map((r) => ({ ...r, phase: 0.5 })), colors: { ...palette, steps: 'smooth' } }, { merge: true });
    await wait(100);
    send(80, 0, 0, 100, 0, 90, 0, 155);
    await shows('40 45 0', 'half way from one to the other');
    await bus.kv.put('dmx/effect/7', { rows: rows.map((r) => ({ ...r, wings: 2, buddying: 3, repeat: 4, shuffle: true, whole: true })), colors: { ...palette, steps: 'even' } }, { merge: true });
    await wait(100);
    send(80, 0, 0, 100, 0, 90, 0, 155);
    await shows('80 0 0', 'the first one');
    assert.equal(compiles, 0, 'nothing was compiled for a palette, nor for a place or a time');
    await assert.rejects(bus.kv.put('dmx/effect/7', { colors: { ...palette, tones: 17 } }, { merge: true }), (err) => err.code === 'invalid');
    await assert.rejects(bus.kv.put('dmx/effect/7', { colors: { ...palette, steps: 'spiral' } }, { merge: true }), (err) => err.code === 'invalid');
    await assert.rejects(bus.kv.put('dmx/effect/7', { colors: { ...palette, list: ['red'] } }, { merge: true }), (err) => err.code === 'invalid');
    // Colors of its own need no frames and no engine that sends them.
    await bus.kv.put('dmx/effect/7', { rows, colors: { source: '', list: ['#0a141e'], tones: 0, steps: 'even', areas: [area] } }, { merge: true });
    await shows('10 20 30', 'the color typed');
    assert.equal(compiles, 0, 'not for a list either');
    colors.tones = 0; // cells again: the writes below are merged into the record
    // An area of a group: the engine counts its fixtures, says how many cells that makes, and follows the group.
    await assert.rejects(bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [{ ...area, fixture: undefined }] } }, { merge: true }), (err) => err.code === 'invalid' && /area 1/.test(err.message));
    const line = (id) => ({ plus: true, target: 'fixture', from: id, thru: false, to: id });
    const cells = (want, what) => until(() => kv.get('dmx/effect/7/live')?.cells?.join() === want, { what: `${what}: ${want} (${JSON.stringify(kv.get('dmx/effect/7/live'))})` });
    await bus.kv.put('dmx/fixture/7', { name: 'Spot 2', fixtureType: 2, universe: 1, address: 200 });
    await bus.kv.put('dmx/group/7', { name: 'Wall', lines: [line(7)] });
    await bus.kv.put('dmx/effect/7/level', 1);
    const { fixture: _, ...open } = { ...area, group: 7, columns: 0 };
    await bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [open] } }, { merge: true });
    await cells('1', 'the group');
    await until(() => slot(10) === 0, { what: 'the fixture that is not in it' });
    await bus.kv.put('dmx/group/7', { name: 'Wall', lines: [line(7), line(2)] });
    await cells('2', 'a fixture came into the group');
    assert.ok(compiles > 0, 'other fixtures are');
    count();
    send(6, 5, 4, 9, 8, 7);
    await shows('9 8 7', 'it has the last cell: a group goes in its own order');
    assert.deepEqual([slot(200), slot(201), slot(202)], [6, 5, 4]);
    // Parts of fixtures and every nth
    await bus.kv.put('dmx/fixture-type/77', { name: 'Bar', image: '', gobos: [], channels: [1, 2, 3, 4].flatMap((subId) => [2, 3, 4].map((channelType, i) => ({ channelType, subId, dmxChannel: 3 * subId - 2 + i, res: '8bit', invert: false, defaultValue: 0 }))) });
    await bus.kv.put('dmx/fixture/77', { name: 'Bar', fixtureType: 77, universe: 1, address: 300 });
    await bus.kv.put('dmx/group/7', { name: 'Wall', lines: [{ ...line(77), subFrom: 4, subTo: 2 }] });
    await cells('3', 'three of its parts');
    await bus.kv.put('dmx/group/7', { name: 'Wall', lines: [{ ...line(77), subFrom: 1, subTo: 4, every: 2 }] });
    await cells('2', 'every second part');
    await bus.kv.put('dmx/group/7', { name: 'Wall', lines: [line(77)] });
    await cells('4', 'all of it');
    const bar = (want, what) => until(() => (send(1, 0, 0, 2, 0, 0, 3, 0, 0, 4, 0, 0), [300, 303, 306, 309].map(slot).join(' ') === want), { interval: 60, what: `${what}: ${want}` });
    await bar('1 2 3 4', 'a cell for each part');
    await bus.kv.put('dmx/effect/7', { colors: { ...colors, areas: [{ ...open, reverse: true }] } }, { merge: true });
    await bar('4 3 2 1', 'turned');
    await assert.rejects(bus.kv.put('dmx/group/7', { name: 'Wall', lines: [{ ...line(77), every: 0 }] }), (err) => err.code === 'invalid');
    await bus.kv.put('dmx/effect/7/level', 0);
    await shows('0 0 0', 'stopped again');
    await bus.kv.delete('dmx/effect/7');
    await bus.kv.delete('dmx/group/7');
    await bus.kv.delete('dmx/fixture/7');
    await bus.kv.delete('dmx/fixture/77');
  });

  await t.test('a cue starts and stops effects, over its fade', async () => {
    const row = { group: 6, channelType: 2, curve: 'square-pwm', width: 1, seed: 0, mode: 'absolute', size: 1, curveOrigin: 0.5, rate: 1, phase: 0, offset: 0, direction: 'forward', buddying: 1, wings: 1, swing: 0 };
    const cue = (more) => ({ name: '', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [], ...more });
    const level = () => kv.get('dmx/effect/6/level');
    await bus.kv.put('dmx/group/6', { name: 'Spot', lines: [{ plus: true, target: 'fixture', from: 2, thru: false, to: 2 }] });
    await bus.kv.put('dmx/effect/6', { name: 'On', speedHz: 1, rows: [row] }); // full while it runs
    await bus.kv.put('dmx/cuelist/6', { name: 'Fx', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 });
    await bus.kv.put('dmx/cue/6/1', cue({ fadeSec: 1, effects: [{ effect: 6, level: 1 }] }));
    await bus.kv.put('dmx/cue/6/2', cue());
    await bus.kv.put('dmx/cue/6/3', cue({ autoFollowSec: 0.3, effects: [{ effect: 6, level: 0.5 }] }));
    await assert.rejects(bus.kv.put('dmx/cue/6/4', cue({ effects: [{ effect: 6, level: 2 }] })), (err) => err.code === 'invalid');
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled' });

    const seen = [];
    const listen = (msg) => seen.push(msg[18 + 9]);
    artnet.on('message', listen);
    await bus.request('dmx/@command/go', { cuelist: 6 });
    await until(() => level() === 1 && kv.get('dmx/effect/6/live')?.running, { what: 'its level and state' });
    await until(() => slot(10) === 255, { what: `the effect in full (${slot(10)})` });
    artnet.off('message', listen);
    assert.ok(new Set(seen.filter((v) => v > 10 && v < 245)).size > 15, `faded in over a second: ${seen}`);
    assert.ok(seen.every((v, i) => !i || v >= seen[i - 1]), `without a dip: ${seen}`);

    await bus.kv.put('dmx/cuelist/6/level', 0.5); // the fader of the cuelist dims it
    await until(() => Math.abs(slot(10) - 128) <= 1, { what: `half (${slot(10)})` });
    await bus.kv.put('dmx/cuelist/6/level', 1);
    await bus.request('dmx/@command/go', { cuelist: 6 });
    await until(() => level() === 0 && slot(10) === 0 && !kv.get('dmx/effect/6/live').running, { what: 'stopped by the next cue' });
    await bus.request('dmx/@command/go', { cuelist: 6 }); // cue 3, which follows on to cue 1 by itself
    await until(() => level() === 0.5, { what: 'half' });
    await until(() => kv.get('dmx/cuelist/6/current') === 1 && level() === 1, { what: 'the auto-follow' });

    // the cue that runs is edited, then moves in the list, then goes
    await bus.kv.put('dmx/cue/6/1', { effects: [{ effect: 6, level: 0.4 }] }, { merge: true });
    await until(() => level() === 0.4 && Math.abs(slot(10) - 102) <= 1, { what: 'the edit, live' });
    await bus.kv.put('dmx/cue/6/0.5', cue({ values: [{ fixtureId: 2, subId: 0, channelType: 3, value: 1 }] }));
    await wait(300);
    assert.deepEqual([slot(10), slot(11), kv.get('dmx/cuelist/6/current')], [102, 0, 1], 'a new cue before it changes nothing');
    await bus.kv.delete('dmx/cue/6/1');
    await until(() => level() === 0 && slot(10) === 0 && kv.get('dmx/cuelist/6/current') === 0, { what: 'gone with its cue' });
    await bus.kv.put('dmx/cuelist/6/current', 3);
    await until(() => level() === 0.5, { what: 'cue 3' });
    await bus.kv.delete('dmx/cuelist/6');
    await until(() => level() === 0 && slot(10) === 0, { what: 'gone with its cuelist' });
    await bus.kv.delete('dmx/effect/6');
    await bus.kv.delete('dmx/group/6');
    await until(() => kv.get('dmx/status')?.compiled && !kv.has('dmx/effect/6/level'), { what: 'cleaned up' });
  });

  await t.test('deletes cascade', async () => {
    await bus.kv.put('dmx/cuelist/2', { name: 'Second', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 });
    await bus.kv.put('dmx/cue/2/1', { name: 'a', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [] });
    await bus.kv.put('dmx/cuelist/2/level', 0.5);
    await bus.request('dmx/@command/go', { cuelist: 2 });
    await until(() => kv.get('dmx/cuelist/2/current') === 1 && kv.get('dmx/cuelist/2/live'), { what: 'cuelist 2 live' });
    await bus.kv.delete('dmx/cuelist/2');
    await until(
      () => !['dmx/cue/2/1', 'dmx/cuelist/2/level', 'dmx/cuelist/2/current', 'dmx/cuelist/2/live'].some((k) => kv.has(k)),
      { what: `cuelist 2 keys gone: ${[...kv.keys()].filter((k) => k.includes('/2'))}` },
    );
    // a fixture takes its programmer values along
    await bus.kv.put('dmx/programmer/2/0/2', 1);
    await until(() => slot(10) === 255, { what: 'programmer red' });
    await bus.kv.delete('dmx/fixture/2');
    await until(() => !kv.has('dmx/programmer/2/0/2') && slot(10) === 0, { what: 'fixture delete cascades' });
    await bus.kv.put('dmx/fixture/2', RIG['dmx/fixture/2']);
    await until(() => kv.get('dmx/status')?.compiled, { what: 'recompiled' });
  });

  await t.test('a go before the restart', async () => {
    await bus.request('dmx/@command/go', null);
    await until(() => kv.get('dmx/cuelist/1/current') === 1 && slot(1) >= 127 && slot(1) <= 128, { what: `cue 1 plays (${slot(1)})` });
  });

  await t.test('timecode: a running manual clock publishes dmx/timecode/live', async () => {
    await bus.kv.put('dmx/timecode/source', 'manual');
    await bus.kv.put('dmx/timecode/running', true);
    await until(() => kv.get('dmx/timecode/live')?.running === true && kv.get('dmx/timecode/live').time > 0.2, { what: `running clock ${JSON.stringify(kv.get('dmx/timecode/live'))}` });
    assert.equal(kv.get('dmx/timecode/live').source, 'manual');
    await bus.kv.put('dmx/timecode/running', false);
    await until(() => kv.get('dmx/timecode/live')?.running === false, { what: 'stopped clock' });
    await bus.kv.put('dmx/timecode/source', 'off');
    await until(() => kv.get('dmx/timecode/live')?.source === 'off', { what: 'clock off' });
  });

  await t.test('a restarted host restores the show without acting', async () => {
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled before the restart' });
    const { pid } = await bus.kv.fetch(`ext/dmx/${bus.server.name}`);
    await bus.request('hub/ext/restart', 'dmx');
    await until(
      async () => {
        const st = await bus.kv.fetch(`ext/dmx/${bus.server.name}`);
        return st?.status === 'running' && st.pid && st.pid !== pid;
      },
      { timeout: 20_000, what: 'restarted' },
    );
    frame = null;
    await until(() => frame && slot(1) >= 127 && slot(1) <= 128, { timeout: 15_000, what: `restored output (${slot(1)})\n${hub.log().slice(-2000)}` });
    assert.equal(kv.get('dmx/cuelist/1/current'), 1);
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled after the restart' });
  });

  unwatch();
});
