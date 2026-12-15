/**
 * dmx-host (the C backend) against a real hub: records compile, set requests are validated and refused,
 * playback commands, programmer keys, delete cascades, Art-Net output and a restart.
 * Show files and GDTF import are ext/dmx-files' (its own tests).
 *
 *   node ext/dmx/install.mjs && node --test ext/dmx/test/host.test.mjs        (HUB_BIN=dist/studio-agent by default)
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
  if (!fs.existsSync(HOST_BIN)) return t.skip(`${HOST_BIN} not found; run node ext/dmx/install.mjs`);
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
    // a show violation: overlapping the spot at 10..12
    await assert.rejects(bus.kv.put('dmx/fixture/3', { name: 'Overlap', fixtureType: 2, universe: 1, address: 11 }), (err) => err.code === 'invalid' && /overlaps/.test(err.message));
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
