/**
 * KV watch resync against a real hub: after a reconnect a watch replays the last value of every key, and a
 * listener that was already following must get only what changed meanwhile (a replayed unchanged parameter
 * would be a second take: a cue fired again, a verse taken again).
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/kv-resync.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { exited, freePort, until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));



async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-resync-'));
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_DOMAINS: 'resync', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext') },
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
        await exited(hub);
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

  await writer.kv.store('resync/a', 1);
  await writer.kv.store('resync/b', 2);
  await writer.kv.store('resync/gone', true);
  await until(async () => (await writer.kv.keys('resync/**')).length === 3, { what: 'the three stored' });

  const seen = [];
  const off = reader.kv.watch('resync/**', (key, value, meta) => seen.push({ key, value, initial: meta.initial }));
  await off.ready;
  assert.deepEqual(seen.map((e) => [e.key, e.initial]).sort(), [['resync/a', true], ['resync/b', true], ['resync/gone', true]]);

  // The reader goes away; meanwhile one key changes, one is added and one is deleted.
  seen.length = 0;
  const s = reader.kv._session;
  reader.kv.detach();
  await writer.kv.store('resync/b', 3);
  await writer.kv.store('resync/c', 4);
  await writer.kv.store('resync/gone', undefined);
  reader.kv.attach(s);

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

// A restarted hub has only what was saved: a status is back once its owner has written it again. Until then it is
// missing, not deleted; a key nobody writes again is reported deleted in the end.
test('a key missing from a hub just met keeps its value until its owner has had time to write it again', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const reader = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const writer = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    reader.close();
    writer.close();
    await hub.stop();
  });
  await until(() => reader.status === 'online' && writer.status === 'online', { what: 'bus' });
  await writer.kv.store('resync/status', 'playing');
  await writer.kv.store('resync/dead', 'playing');
  await until(async () => (await writer.kv.keys('resync/**')).length === 2, { what: 'both stored' });
  const seen = [];
  await reader.kv.watch('resync/**', (key, value) => seen.push([key, value])).ready;
  seen.length = 0;

  const s = reader.kv._session;
  reader.kv.detach();
  await writer.kv.store('resync/status', undefined);
  await writer.kv.store('resync/dead', undefined);
  await until(async () => (await writer.kv.keys('resync/**')).length === 0, { what: 'both gone from the storage' });
  await wait(300); // and no delete still on its way to the reader
  const met = Date.now();
  reader.kv.attach(s, 'another hub');
  await wait(1000);
  assert.deepEqual(seen, [], 'nothing is reported deleted');
  assert.equal(reader.kv.get('resync/status'), 'playing');
  await writer.kv.store('resync/status', 'paused');
  await until(() => seen.some(([key]) => key === 'resync/dead'), { timeout: 15_000, what: 'the key nobody wrote again' });
  assert.ok(Date.now() - met > 8000, 'only after the grace');
  assert.deepEqual(seen, [['resync/status', 'paused'], ['resync/dead', undefined]]);

  // From now on this hub's word counts: a key it misses after a reconnect is deleted.
  reader.kv.detach();
  await writer.kv.store('resync/status', undefined);
  await until(async () => (await writer.kv.keys('resync/**')).length === 0, { what: 'gone from the storage' });
  await wait(300);
  reader.kv.attach(s, 'another hub');
  await until(() => seen.length === 3, { timeout: 3000, what: 'the deletion, at once' });
});

// A panel behind another one: `ready` promises that the listener knows what there is, so it waits for that.
test('a watch that is inactive from the start is ready once it has been given its values', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await bus.kv.store('resync/a', 1);
  await bus.kv.store('resync/b', 2);
  await until(async () => (await bus.kv.keys('resync/**')).length === 2, { what: 'both stored' });

  /** The first watch of the pattern reads the storage; one that joins it is given what the cache holds. */
  const paused = () => {
    const w = { active: false, ready: false, seen: [] };
    w.off = bus.kv.watch('resync/**', (key, value, { initial }) => w.seen.push([key, value, initial]), { active: () => w.active });
    w.off.ready.then(() => (w.ready = true));
    return w;
  };
  const first = paused();
  await bus.kv.watch('resync/**', () => {}).ready; // another listener of the same watch: it has been read
  const joined = paused();
  const ended = paused();
  await wait(100);
  for (const w of [first, joined, ended]) assert.deepEqual([w.ready, w.seen], [false, []]);
  for (const w of [first, joined]) {
    w.active = true;
    w.off.refresh();
    assert.deepEqual(w.seen.sort(), [['resync/a', 1, true], ['resync/b', 2, true]]);
  }
  ended.off(); // nothing waits for ever
  await wait(0);
  assert.deepEqual([first.ready, joined.ready, ended.ready], [true, true, true]);
  await bus.kv.store('resync/a', 5);
  await until(() => first.seen.length === 3, { what: 'the change' });
  assert.deepEqual(first.seen.at(-1), ['resync/a', 5, false], 'from here on a change is a live one');
});

test('the echo of an earlier write does not take back the one after it', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  const { kv } = bus;
  // Echoes come when the test lets them.
  const echoes = [];
  const onSample = kv._onSample.bind(kv);
  kv._onSample = (...args) => echoes.push(args);
  const seen = [];
  const map = kv.map('config/resync/*', (_id, value) => seen.push(value));
  await map.ready;
  const key = 'config/resync/a';
  const record = { name: 'iPad', host: '' };
  await kv.put(key, record);
  record.host = 'changed later';
  assert.deepEqual(kv.get(key), { name: 'iPad', host: '' }, 'a copy');
  await kv.put(key, { name: 'iPad', host: '127.0.0.1' });
  await until(() => echoes.length === 2, { what: 'both echoes' });
  onSample(...echoes[0]);
  assert.equal(map.get('a').host, '127.0.0.1');
  onSample(...echoes[1]);
  assert.deepEqual(seen, [{ name: 'iPad', host: '127.0.0.1' }], 'reported once');

  // A write that could not be sent leaves what was there.
  const put = kv._session.put;
  kv._session.put = () => Promise.reject(new Error('closed'));
  await assert.rejects(kv.put(key, { name: 'lost' }), /closed/);
  kv._session.put = put;
  assert.equal(kv.get(key).name, 'iPad');
});
