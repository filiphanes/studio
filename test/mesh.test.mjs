/**
 * Hubs as agents of one mesh (docs/MESH.md "Rule 3", "Discovery"): two hubs of one show (namespace) replicate their KV, so one
 * keeps the state when the other stops; a hub whose saved state is past the retention window starts without it
 * when another hub is up; and the show file carries the saved key space from one hub to another.
 *
 *   HUB_BIN=dist/studio-agent node --test test/mesh.test.mjs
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
import { writeState } from './helpers/state.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const DAY = 86_400_000;

/** A hub with no extensions and the `probe` domain; stop() ends it cleanly, rm() also removes its home. */
async function startHub(t, { home, env = {} } = {}) {
  home ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await fsp.mkdir(path.join(home, 'ext'), { recursive: true });
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_DOMAINS: 'probe', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext'), STUDIO_WATCH_MS: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `hub HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base }).connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  const hub = {
    home,
    info,
    bus,
    log: () => log,
    endpoint: `tcp/127.0.0.1:${info.zenoh.port}`,
    async stop() {
      bus.close();
      if (proc.exitCode == null) {
        proc.kill('SIGINT');
        await Promise.race([once(proc, 'exit'), wait(10_000)]);
        if (proc.exitCode == null) proc.kill('SIGKILL');
      }
    },
  };
  t.after(async () => {
    await hub.stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  return hub;
}

test('two hubs of one show replicate their KV: the second keeps the state when the first stops', { timeout: 120_000 }, async (t) => {
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show1', STUDIO_NAME: 'a' } });
  await a.bus.kv.write('probe/r', { n: 1 });
  await a.bus.kv.put('layout/mesh', { id: 'mesh', name: 'Mesh' });
  const b = await startHub(t, {
    env: { STUDIO_NAMESPACE: 'show1', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint, RUST_LOG: 'info,zenoh_plugin_storage_manager::replication::core::aligner_reply=debug' },
  });
  // B's storages align with A's (an empty replica's initial alignment; a domain added at runtime aligns with the
  // next digest, within Zenoh's 10 s interval), then A goes away.
  const aligned = (expr) => new RegExp(`storage="${expr.replace(/[*/]/g, '\\$&')}"[^\n]*Performing initial alignment`).test(b.log().replace(/\x1b\[[0-9;]*m/g, ''));
  await until(() => aligned('layout/**') && aligned('probe/**'), { what: `B's initial alignment\n${b.log()}`, timeout: 30_000 });
  // Alignment then asks for intervals, sub-intervals and values, which takes a few seconds and logs no end. An
  // initial alignment that found no replica yet (A's aligner not routed to B) is repaired by the next digest, within
  // Zenoh's 10 s interval. A read cannot tell: it may be answered by A's storage.
  await wait(14_000);
  // A write made while both are up reaches B's storage at once (both subscribe to the domain).
  await a.bus.kv.write('probe/live', 2);
  await wait(500);
  await a.stop();
  assert.equal(await until(async () => b.bus.kv.fetch('probe/live').catch(() => undefined), { what: 'B holds probe/live' }), 2);
  assert.deepEqual(await until(async () => b.bus.kv.fetch('probe/r').catch(() => undefined), { what: `B holds probe/r\n${b.log().replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((l) => l.includes('probe')).join('\n')}`, timeout: 30_000 }), { n: 1 });
  assert.deepEqual(await b.bus.kv.fetch('layout/mesh'), { id: 'mesh', name: 'Mesh' });
});

test('a hub past the retention window sets its state aside when another hub is up, and keeps it when none is', { timeout: 90_000 }, async (t) => {
  const seed = async (home) => {
    await writeState(home, { 'probe/old': 1 });
    await fsp.writeFile(path.join(home, 'data', 'state', 'alive'), String(Date.now() - 3 * DAY));
  };
  const alone = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await seed(alone);
  const solo = await startHub(t, { home: alone, env: { STUDIO_RETENTION_DAYS: '2', STUDIO_NAMESPACE: 'show2' } });
  assert.equal(await solo.bus.kv.fetch('probe/old'), 1, 'the only copy is restored');
  assert.match(solo.log(), /no other hub is up: restoring it/);
  await solo.stop();

  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show3', STUDIO_NAME: 'a' } });
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await seed(home);
  const b = await startHub(t, { home, env: { STUDIO_RETENTION_DAYS: '2', STUDIO_NAMESPACE: 'show3', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  assert.match(b.log(), /another hub is up: starting without it/);
  assert.equal(await b.bus.kv.fetch('probe/old'), undefined);
  assert.ok((await fsp.readdir(path.join(home, 'data', 'state'))).includes('probe.cbor.stale'));
});

test('the show file carries the saved key space to another hub', { timeout: 60_000 }, async (t) => {
  const a = await startHub(t);
  await a.bus.kv.put('layout/show', { id: 'show', name: 'Show' });
  await a.bus.kv.write('probe/cue/1', { go: true });
  const file = await a.bus.request('hub/show/export', null);
  assert.equal(file['studio-show'], 1);
  assert.deepEqual(file.keys['layout/show'], { id: 'show', name: 'Show' });
  assert.deepEqual(file.keys['probe/cue/1'], { go: true });
  assert.ok(!Object.keys(file.keys).some((k) => k.startsWith('ext/') || k.startsWith('catalog/')), 'nothing derived');

  const b = await startHub(t);
  await assert.rejects(b.bus.request('hub/show/import', { keys: {} }), /not a show file/);
  const res = await b.bus.request('hub/show/import', file);
  assert.equal(res.keys, Object.keys(file.keys).length);
  assert.deepEqual(await until(() => b.bus.kv.fetch('probe/cue/1'), { what: 'imported' }), { go: true });
  assert.deepEqual(await b.bus.kv.fetch('layout/show'), { id: 'show', name: 'Show' });
});

test("an agent that leaves the show takes its status records with it: the others delete them", { timeout: 120_000 }, async (t) => {
  // A deletes a departed agent's records after STUDIO_DEPARTED_MS (60 s by default; short here).
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-departed', STUDIO_NAME: 'a', STUDIO_DEPARTED_MS: '1500' } });
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await fsp.mkdir(path.join(home, 'ext', 'solo'), { recursive: true });
  await fsp.writeFile(path.join(home, 'ext', 'solo', 'manifest.json'), JSON.stringify({ id: 'solo', name: 'Solo' }));
  const b = await startHub(t, { home, env: { STUDIO_NAMESPACE: 'show-departed', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });

  // B's record names B's session, and stays while B is up.
  await until(async () => (await a.bus.kv.fetch('ext/solo/b').catch(() => null))?.zid === b.info.zenoh.zid, { what: `B's record at A\n${b.log()}`, timeout: 30_000 });
  await wait(3000);
  assert.equal((await a.bus.kv.fetch('ext/solo/b'))?.zid, b.info.zenoh.zid, 'a live agent keeps its record');

  // B leaves: A removes what B wrote.
  await b.stop();
  await until(async () => (await a.bus.kv.fetch('ext/solo/b').catch(() => null)) === undefined, { what: `B's record removed\n${a.log()}`, timeout: 20_000 });
  assert.match(a.log(), /removed ext\/solo\/b \(agent b has left the show\)/);
});
