/**
 * KV watch resync against a real hub: after a reconnect a watch replays the last value of every key, and a
 * listener that was already following must get only what changed meanwhile (a replayed unchanged parameter
 * would be a second take: a cue fired again, a verse taken again).
 *
 *   HUB_BIN=dist/studio-hub node --test test/kv-resync.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

async function until(fn, { timeout = 15_000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await wait(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-resync-'));
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { what: `hub HTTP\n${log}` });
  return {
    port,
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

test('a KV resync reports only the keys that changed while the client was away', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const reader = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const writer = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    reader.close();
    writer.close();
    await hub.stop();
  });
  await until(() => reader.status === 'online' && writer.status === 'online', { what: 'bus' });

  await writer.kv.put('resync/a', 1);
  await writer.kv.put('resync/b', 2);
  await writer.kv.put('resync/gone', true);

  const seen = [];
  const off = reader.kv.watch('resync/**', (key, value, meta) => seen.push({ key, value, initial: meta.initial }));
  await off.ready;
  assert.deepEqual(seen.map((e) => [e.key, e.initial]).sort(), [['resync/a', true], ['resync/b', true], ['resync/gone', true]]);

  // The reader goes away; meanwhile one key changes, one is added and one is deleted.
  seen.length = 0;
  const s = reader.kv._session;
  const p = reader.kv.prefix;
  reader.kv.detach();
  await writer.kv.put('resync/b', 3);
  await writer.kv.put('resync/c', 4);
  await writer.kv.delete('resync/gone');
  reader.kv.attach(s, p);

  await until(() => seen.some((e) => e.key === 'resync/c') && seen.some((e) => e.key === 'resync/gone'), { what: 'resync' });
  await wait(300);
  assert.deepEqual(
    seen.sort((x, y) => x.key.localeCompare(y.key)),
    [
      { key: 'resync/b', value: 3, initial: false },
      { key: 'resync/c', value: 4, initial: false },
      { key: 'resync/gone', value: undefined, initial: false },
    ],
    'the unchanged resync/a is not reported again',
  );
  assert.equal(reader.kv.get('resync/a'), 1);
  assert.equal(reader.kv.get('resync/b'), 3);

  // A second watcher joining after the resync still gets the full current state.
  const late = [];
  const off2 = reader.kv.watch('resync/**', (key, value, meta) => late.push([key, value, meta.initial]));
  await off2.ready;
  await wait(50);
  assert.deepEqual(late.sort(), [['resync/a', 1, true], ['resync/b', 3, true], ['resync/c', 4, true]]);
  off();
  off2();
});
