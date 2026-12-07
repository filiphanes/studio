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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-songs-'));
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

// Rename and delete in the Songs library: only inside the songs folder, a rename stays in its folder and keeps the
// file's format, and the cues that load a renamed song (or a song in a renamed folder) follow it.
test('songs library: rename and delete stay inside the songs folder, cues and the loaded song follow a rename', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    async prepare(home) {
      const songs = path.join(home, 'lenverse', 'songs');
      await fsp.mkdir(path.join(songs, 'Worship', 'Sub'), { recursive: true });
      await fsp.writeFile(path.join(songs, 'Worship', 'Amazing.txt'), '[V1]\nAmazing grace\n\n[V2]\nHow sweet the sound\n');
      await fsp.writeFile(path.join(songs, 'Worship', 'Two.txt'), 'Second song\n');
      await fsp.writeFile(path.join(songs, 'Worship', 'Sub', 'x.txt'), 'Deep song\n');
      await fsp.writeFile(path.join(home, 'lenverse', 'secret.txt'), 'outside the songs folder\n');
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const songs = path.join(hub.home, 'lenverse', 'songs');
  const exists = (rel) => fs.existsSync(path.join(songs, rel));
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/lyrics').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'lyrics backend' });
  await until(async () => (await bus.kv.fetch('ext/rundown').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown backend' });
  await until(async () => (await bus.request('lyrics/folder', 'Worship')).length === 2, { what: 'the library indexed' });
  await bus.kv.put('rundown/list/set', {
    id: 'set',
    name: 'Set',
    items: [
      { id: 'c-1', title: 'Amazing', actions: [{ address: 'lyrics/song', value: 'Worship/Amazing.txt' }] },
      { id: 'c-2', title: 'Deep', actions: [{ address: 'lyrics/song', value: 'Worship/Sub/x.txt' }] },
      { id: 'c-3', title: 'Amazing', actions: [{ address: 'bible/ref', value: 'Worship/Amazing.txt' }] },
    ],
  });
  await bus.kv.put('lyrics/song', 'Worship/Amazing.txt');
  await until(async () => (await bus.kv.fetch('lyrics/current'))?.path === 'Worship/Amazing.txt', { what: 'the song loaded' });

  // A song's new title: the file keeps its .txt and its folder; the cue, its title and the loaded song follow.
  assert.deepEqual(await bus.request('lyrics/rename', { path: 'Worship/Amazing.txt', name: 'Amazing Grace' }), { path: 'Worship/Amazing Grace.txt', from: 'Worship/Amazing.txt' });
  assert.ok(exists('Worship/Amazing Grace.txt') && !exists('Worship/Amazing.txt'));
  assert.deepEqual((await bus.request('lyrics/folder', 'Worship')).map((s) => s.title).sort(), ['Amazing Grace', 'Two']);
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Worship/Amazing Grace.txt', 'the loaded song parameter follows');
  assert.equal((await bus.kv.fetch('lyrics/current')).path, 'Worship/Amazing Grace.txt');
  const cues = async () => (await bus.kv.fetch('rundown/list/set')).items.map((c) => `${c.title}=${c.actions[0].value}`);
  await until(async () => (await cues()).join() === 'Amazing Grace=Worship/Amazing Grace.txt,Deep=Worship/Sub/x.txt,Amazing=Worship/Amazing.txt', { what: 'the song cue follows (not another address)' });

  // Nothing leaves the songs folder, hides a file or replaces another song.
  const refused = async (op, arg) => assert.rejects(bus.request(`lyrics/${op}`, arg), `${op} ${JSON.stringify(arg)} is refused`);
  for (const name of ['../x', '../../secret', 'a/b', 'a\\b', '.hidden', '..', '', 'Two', 'Two.txt']) await refused('rename', { path: 'Worship/Amazing Grace.txt', name });
  for (const p of ['../secret.txt', 'Worship/../../secret.txt', '/etc/hosts', '', '.', 'Worship/missing.txt']) {
    await refused('rename', { path: p, name: 'z' });
    await refused('delete', { path: p });
  }
  assert.ok(exists('Worship/Amazing Grace.txt') && exists('Worship/Two.txt') && fs.existsSync(path.join(hub.home, 'lenverse', 'secret.txt')), 'a refused request changes nothing');

  // A folder renames in place, with everything in it; the cues of its songs follow.
  assert.equal((await bus.request('lyrics/rename', { path: 'Worship', name: 'Praise' })).path, 'Praise');
  assert.ok(exists('Praise/Sub/x.txt') && !exists('Worship'));
  await until(async () => (await cues()).join() === 'Amazing Grace=Praise/Amazing Grace.txt,Deep=Praise/Sub/x.txt,Amazing=Worship/Amazing.txt', { what: 'the cues follow the folder' });
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Praise/Amazing Grace.txt');

  // Delete: a song, then a folder with its songs.
  await bus.request('lyrics/delete', { path: 'Praise/Two.txt' });
  assert.ok(!exists('Praise/Two.txt'));
  await bus.request('lyrics/delete', { path: 'Praise/Sub' });
  assert.ok(!exists('Praise/Sub') && exists('Praise/Amazing Grace.txt'));
  assert.deepEqual((await bus.request('lyrics/folders')).map((f) => f.folder), ['Praise']);
});
