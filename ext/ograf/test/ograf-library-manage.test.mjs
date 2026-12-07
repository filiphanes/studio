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

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, { timeout = 10_000, interval = 50, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

async function startHub({ prepare = null } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-oglib-'));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await prepare?.(home);
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      LYRICS_ROOT: path.join(home, 'lenverse'),
      BIBLE_ROOT: path.join(home, 'bible'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port: PORT,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

// The Graphics panel's Rename and Delete are library state, never the graphic's files: a name replaces the
// manifest's everywhere (an empty one brings it back), and a deleted graphic is hidden like the Server API's DELETE.
test('graphics library: rename gives a graphic the operator\'s name, delete hides it, the files stay', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/ograf').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'ograf backend' });
  const list = () => bus.request('ograf/graphics', {});
  const g = await until(async () => (await list()).find((x) => x.file.endsWith('.ograf.json') && x.name), { what: 'the library' });
  const manifestFile = path.join(hub.home, 'files', 'ograf', g.file);
  const before = await fsp.readFile(manifestFile, 'utf8');
  const nameOf = async () => (await list()).find((x) => x.id === g.id)?.name;

  assert.deepEqual(await bus.request('ograf/graphicRename', { graphicId: g.id, name: '  Zq Lower  ' }), { graphicId: g.id, name: 'Zq Lower' });
  await until(async () => (await nameOf()) === 'Zq Lower', { what: 'the new name in the list' });
  const listed = await (await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics`)).json();
  assert.equal(listed.graphics.find((x) => x.id === g.id)?.name, 'Zq Lower', 'the Server API lists it by that name');
  const api = await (await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics/${encodeURIComponent(g.id)}`)).json();
  assert.equal(api.graphic.name, JSON.parse(before).name, 'its manifest stays what the file says');
  assert.equal(await fsp.readFile(manifestFile, 'utf8'), before, 'the manifest file is not touched');
  await bus.request('ograf/graphicRename', { graphicId: g.id, name: '' });
  await until(async () => (await nameOf()) === g.name, { what: 'the manifest\'s name back' });
  await assert.rejects(bus.request('ograf/graphicRename', { graphicId: '../../x', name: 'y' }), 'an unknown graphic');

  await bus.request('ograf/graphicDelete', { graphicId: g.id });
  await until(async () => !(await list()).some((x) => x.id === g.id), { what: 'the graphic hidden' });
  assert.deepEqual(await bus.kv.fetch('config/ograf/hidden'), [g.id]);
  assert.equal(await fsp.readFile(manifestFile, 'utf8'), before, 'its files stay');

  // The graphics folder is not managed (OGraf's manifest opens only media/ to other clients): a browser's delete or
  // rename there is refused, while the OGraf backend's own forced DELETE (its files token) still removes the file.
  const fileUrl = `http://127.0.0.1:${hub.port}/files/ograf/${g.file.split('/').map(encodeURIComponent).join('/')}`;
  assert.equal((await fetch(fileUrl, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(fileUrl, { method: 'PATCH', body: JSON.stringify({ name: 'x.ograf.json' }), headers: { 'content-type': 'application/json' } })).status, 403);
  assert.ok(fs.existsSync(manifestFile), 'refused: the file is still there');
  await bus.kv.put('config/ograf/hidden', []);
  await until(async () => (await list()).some((x) => x.id === g.id), { what: 'the graphic shown again' });
  const forced = await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics/${encodeURIComponent(g.id)}?force=true`, { method: 'DELETE' });
  assert.equal(forced.status, 200, await forced.text());
  await until(() => !fs.existsSync(manifestFile), { what: 'the backend removed the manifest' });
});
