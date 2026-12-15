/**
 * dmx-files beside dmx-host on a real hub: save, list and load show files (the demo too), and GDTF import.
 *
 *   node ext/dmx/install.mjs && node --test ext/dmx-files/test/files.test.mjs        (HUB_BIN=dist/studio-agent by default)
 *
 * The hub runs on spare ports with a temporary home and an extensions folder holding copies of ext/dmx (without
 * its engine sources) and ext/dmx-files; public/ and sdk/ are linked beside it, as the backend imports them.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { GDTF_XML, PNG, zip } from './gdtf-fixture.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const GOOS = { darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const HOST_BIN = path.join(ROOT, 'ext', 'dmx', 'bin', `${GOOS}-${GOARCH}`, 'dmx-host');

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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-dmx-files-'));
  const extDir = path.join(home, 'ext');
  await fsp.mkdir(extDir);
  const dmx = path.join(ROOT, 'ext', 'dmx');
  const files = path.join(ROOT, 'ext', 'dmx-files');
  await fsp.cp(dmx, path.join(extDir, 'dmx'), { recursive: true, filter: (src) => !src.startsWith(path.join(dmx, 'engine')) });
  await fsp.cp(files, path.join(extDir, 'dmx-files'), { recursive: true, filter: (src) => !src.startsWith(path.join(files, 'test')) });
  for (const dir of ['public', 'sdk']) await fsp.symlink(path.join(ROOT, dir), path.join(home, dir));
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
  await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`).catch(() => ({}))).ok, { timeout: 15_000, what: `hub HTTP\n${log}` });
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
  'dmx/channel-type/1': { name: 'Intensity', family: 1, blend: 'htp', reactGm: true, defaultValue: 0 },
  'dmx/fixture-type/1': { name: 'Dimmer', image: '', gobos: [], channels: [{ channelType: 1, subId: 0, dmxChannel: 1, res: '8bit', invert: false, defaultValue: 0 }] },
  'dmx/fixture/1': { name: 'Dimmer A', fixtureType: 1, universe: 1, address: 1 },
  'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
  'dmx/cue/1/1': { name: 'half', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [{ fixtureId: 1, subId: 0, channelType: 1, value: 0.5 }] },
};

test('dmx-files on a real hub', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(BIN)) return t.skip(`${BIN} not found; run cargo dist`);
  if (!fs.existsSync(HOST_BIN)) return t.skip(`${HOST_BIN} not found; run node ext/dmx/install.mjs`);
  const hub = await startHub();
  const bus = new BusClient(hub.tcp, { hub: hub.http, name: 'dmx-files-test', service: { name: 'dmx-files-test' }, openSession: () => NativeSession.open(hub.tcp) }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus online' });
  const kv = new Map();
  const unwatch = bus.kv.watch('dmx/**', (key, value, { operation }) => (operation === 'DEL' ? kv.delete(key) : kv.set(key, value)));
  await unwatch.ready;

  await bus.kv.put('config/ext/dmx', { enabled: true });
  await bus.kv.put('config/ext/dmx-files', { enabled: true });
  for (const id of ['dmx', 'dmx-files']) {
    await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `${id} running\n${hub.log()}` });
  }
  await until(() => kv.get('dmx/status'), { what: 'dmx/status' });
  await until(async () => bus.request('dmx-files/@shows', null, { timeout: 1000 }).then(() => true, () => false), { what: `dmx-files serving\n${hub.log()}` });
  for (const [key, value] of Object.entries(RIG)) await bus.kv.put(key, value);
  await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled' });

  await t.test('save writes the show; @shows lists it and the demo', async () => {
    assert.equal(await bus.request('dmx-files/@command/save', { name: 'roundtrip' }), null);
    const file = path.join(hub.home, 'files', 'dmx', 'shows', 'roundtrip.show.json');
    const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
    assert.equal(saved.format, 1);
    for (const [key, value] of Object.entries(RIG)) assert.deepEqual(saved.records[key.slice(4)], value, key);
    assert.equal(saved.records.status, undefined);
    assert.equal(saved.records['cuelist/1/live'], undefined);
    const { shows } = await bus.request('dmx-files/@shows', null);
    assert.ok(shows.some((s) => s.name === 'roundtrip' && s.file === 'shows/roundtrip.show.json' && s.size > 0 && s.modified > 0), JSON.stringify(shows));
    assert.ok(shows.some((s) => s.name === 'demo' && s.bundled));
    await assert.rejects(bus.request('dmx-files/@command/save', { name: '.hidden' }), (err) => err.code === 'invalid');
  });

  await t.test('load replaces the show: the demo, then the saved one back', async () => {
    const saved = JSON.parse(await fsp.readFile(path.join(hub.home, 'files', 'dmx', 'shows', 'roundtrip.show.json'), 'utf8')).records;
    await bus.request('dmx-files/@command/load', { name: 'demo' }, { timeout: 60_000 });
    const demo = JSON.parse(await fsp.readFile(path.join(ROOT, 'ext', 'dmx', 'demo.show.json'), 'utf8')).records;
    await until(() => Object.keys(demo).every((k) => kv.has(`dmx/${k}`)), { what: 'demo records' });
    await until(() => kv.get('dmx/status')?.compiled && kv.get('dmx/status').outputs === 0, { what: `demo compiled ${JSON.stringify(kv.get('dmx/status'))}` });
    assert.equal(kv.get('dmx/interface/1')?.enabled, false, 'the demo ships its interfaces disabled');

    await bus.request('dmx-files/@command/load', { name: 'roundtrip' }, { timeout: 60_000 });
    await until(() => Object.keys(saved).every((k) => JSON.stringify(kv.get(`dmx/${k}`)) === JSON.stringify(saved[k])), { what: 'roundtrip records back' });
    const extra = [...kv.keys()].filter((k) => !(k.slice(4) in saved) && !/\/live$|^dmx\/status$/.test(k));
    assert.deepEqual(extra, []);
    await until(() => kv.get('dmx/status')?.compiled, { what: 'roundtrip compiled' });

    await assert.rejects(bus.request('dmx-files/@command/load', { name: 'missing' }), (err) => err.code === 'not-found' && /no agent has/.test(err.message));
    await fsp.writeFile(path.join(hub.home, 'files', 'dmx', 'shows', 'broken.show.json'), '{"format":2}');
    await assert.rejects(bus.request('dmx-files/@command/load', { name: 'broken' }), (err) => err.code === 'invalid');
  });

  await t.test('@import: a GDTF file becomes fixture-type records, its artwork media files', async () => {
    const gdtf = zip({ 'description.xml': GDTF_XML, 'thumb.png': PNG, 'wheels/goboa.png': PNG });
    await fsp.mkdir(path.join(hub.home, 'files', 'dmx', 'gdtf'), { recursive: true });
    await fsp.writeFile(path.join(hub.home, 'files', 'dmx', 'gdtf', 'acme-spot.gdtf'), gdtf);
    const res = await bus.request('dmx-files/@import', { file: 'gdtf/acme-spot.gdtf' }, { timeout: 10_000 });
    assert.equal(res.fixtureTypes.length, 1);
    const ft = await until(() => kv.get(`dmx/fixture-type/${res.fixtureTypes[0]}`), { what: 'fixture-type record' });
    assert.equal(ft.name, 'Acme Test Spot');
    assert.equal(ft.channels.length, 2);
    assert.match(ft.image, /^\/files\/dmx\/media\/.+\.png$/);
    assert.ok(ft.gobos.some((g) => g.name === 'Gobo A' && /^\/files\/dmx\/media\/.+\.png$/.test(g.image)), JSON.stringify(ft.gobos));
    const img = await fetch(`${hub.http}${ft.image}`);
    assert.equal(img.status, 200);
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
    for (const ch of ft.channels) assert.ok(kv.get(`dmx/channel-type/${ch.channelType}`), `channel type ${ch.channelType}`);
    await until(() => kv.get('dmx/status')?.compiled, { what: 'compiled with the import' });
    await assert.rejects(bus.request('dmx-files/@import', { file: '../secret.gdtf' }), (err) => err.code === 'invalid');
    await assert.rejects(bus.request('dmx-files/@import', { file: 'missing.gdtf' }), (err) => err.code === 'not-found');
  });

  unwatch();
});
