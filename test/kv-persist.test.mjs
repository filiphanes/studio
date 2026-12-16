/**
 * Saved state across hub restarts (core/src/persist.rs): a restored key keeps the revision it was written at, a
 * deleted key stays deleted, and without replication state older than the retention window is restored anyway
 * (test/mesh.test.mjs covers setting it aside when another hub is up).
 *
 *   HUB_BIN=dist/studio-agent node --test test/kv-persist.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { freePort, until, wait } from './helpers/browser-harness.mjs';
import { readState, writeState } from './helpers/state.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const DAY = 86_400_000;

/** Runs a hub on `home` with `env` until `body(bus)` returns, then stops it cleanly (which flushes its state). */
async function withHub(home, env, body) {
  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_DOMAINS: 'keep', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${port}` });
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`).catch(() => ({}))).ok, { what: `hub HTTP\n${log}` });
    bus.connect();
    await until(() => bus.status === 'online', { what: 'bus' });
    return await body(bus, () => log);
  } finally {
    bus.close();
    if (hub.exitCode == null) {
      hub.kill('SIGINT');
      await Promise.race([once(hub, 'exit'), wait(10_000)]);
      if (hub.exitCode == null) hub.kill('SIGKILL');
    }
  }
}

test('the core domains are saved in core.cbor, the colour palette included', { timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-persist-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const env = { STUDIO_KV_REPLICATE: '0' };
  const docs = { 'palette/colors': ['#ff0000', '#00ff00'], 'config/agent/video-a': { launch: ['gst'] }, 'config/domain/keep': { hosts: ['a'] }, 'config/hub/dev': { enabled: false } };
  await withHub(home, env, async (bus) => {
    for (const [key, value] of Object.entries(docs)) await bus.kv.put(key, value);
  });
  const files = (await fsp.readdir(path.join(home, 'data', 'state'))).filter((n) => n.endsWith('.cbor'));
  for (const name of ['palette', 'agent', 'domain', 'hub', 'catalog']) assert.ok(!files.includes(`${name}.cbor`), `no ${name}.cbor: ${files}`);
  const state = await readState(home);
  for (const [key, value] of Object.entries(docs)) assert.deepEqual(state[key], value, key);
  await withHub(home, env, async (bus) => {
    assert.deepEqual(await bus.kv.fetch('palette/colors'), docs['palette/colors'], 'the palette survives a restart');
    assert.deepEqual(await bus.kv.fetch('config/agent/video-a'), docs['config/agent/video-a']);
  });
});

test('a core key saved in a file of its own before is moved into core.cbor, and that file goes', { timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-persist-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  await writeState(home, { 'config/agent/video-a': { launch: ['gst'] } }, { file: 'agent' });
  await withHub(home, { STUDIO_KV_REPLICATE: '0' }, async (bus) => {
    assert.deepEqual(await bus.kv.fetch('config/agent/video-a'), { launch: ['gst'] });
  });
  const files = (await fsp.readdir(path.join(home, 'data', 'state'))).filter((n) => n.endsWith('.cbor'));
  assert.ok(!files.includes('agent.cbor'), `agent.cbor removed: ${files}`);
  assert.deepEqual((await readState(home))['config/agent/video-a'], { launch: ['gst'] });
});

for (const replicate of [false, true]) {
  test(`a restored key keeps its revision and a deleted one stays deleted${replicate ? ' (replicas)' : ''}`, { timeout: 60_000 }, async (t) => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-persist-'));
    t.after(() => fsp.rm(home, { recursive: true, force: true }));
    const env = replicate ? {} : { STUDIO_KV_REPLICATE: '0' };
    const written = await withHub(home, env, async (bus) => {
      const { revision } = await bus.kv.write('keep/a', { n: 1 });
      await bus.kv.write('keep/gone', true);
      await bus.kv.remove('keep/gone');
      await until(async () => (await bus.kv.keys('keep/**')).length === 1, { what: 'the deletion' });
      return revision;
    });
    const saved = Object.entries(await readState(home)).filter(([k]) => k.startsWith('keep/'));
    assert.deepEqual(saved, [['keep/a', { n: 1 }]]);
    await withHub(home, env, async (bus) => {
      const entry = await bus.kv.fetchEntry('keep/a');
      assert.deepEqual(entry, { value: { n: 1 }, revision: written }, 'the value with the revision it was written at');
      assert.deepEqual(await bus.kv.keys('keep/**'), ['keep/a']);
      assert.deepEqual([...(await bus.kv.fetchAll('keep/**'))], [['keep/a', { n: 1 }]], 'one read brings every value, once per key');
    });
  });
}

test('without replicas, state older than the retention window is restored all the same', { timeout: 60_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-retention-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const state = path.join(home, 'data', 'state');
  await writeState(home, { 'keep/old': 1 });
  await fsp.writeFile(path.join(state, 'alive'), String(Date.now() - 3 * DAY));
  await withHub(home, { STUDIO_KV_REPLICATE: '0', STUDIO_RETENTION_DAYS: '2' }, async (bus) => {
    assert.equal(await bus.kv.fetch('keep/old'), 1, 'the files are the only copy');
  });
  const alive = Number(await fsp.readFile(path.join(state, 'alive'), 'utf8'));
  assert.ok(Date.now() - alive < 60_000, 'marked current again');
});
