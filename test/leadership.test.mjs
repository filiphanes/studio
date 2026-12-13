/**
 * Controller leadership (sdk/node/host.js, docs/MESH.md "Controller leadership"): two hubs of one show have the same
 * extension; only the lower rank's instance activates, the other stands by, and it takes over when the leader goes.
 * A hub that stops its own standby does not stop the other hub's leader (the shutdown put names its process).
 *
 *   HUB_BIN=dist/studio-agent node --test test/leadership.test.mjs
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

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

async function writeExtension(dir) {
  await fsp.mkdir(dir, { recursive: true });
  const manifest = { id: 'probe1', name: 'Probe', version: '1.0.0', enabled: true, backend: 'backend.js', properties: { 'probe1/active': { type: 'string' } } };
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await fsp.writeFile(
    path.join(dir, 'backend.js'),
    "export async function activate(ctx) {\n  await ctx.params.set('probe1/active', `${process.env.STUDIO_NAME}:${process.pid}`);\n  console.log('probe1 active');\n}\n",
  );
}

async function startHub(t, name, env) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), `studio-lead-${name}-`));
  await writeExtension(path.join(home, 'ext', 'probe1'));
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext'), STUDIO_WATCH_MS: '0', STUDIO_NAMESPACE: 'lead-test', STUDIO_NAME: name, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `hub ${name} HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const hub = {
    base,
    info,
    log: () => log.replace(/\x1b\[[0-9;]*m/g, ''),
    async stop() {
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

test('one instance of an extension leads a show; the standby takes over when it goes', { timeout: 120_000 }, async (t) => {
  const a = await startHub(t, 'agent-a', { STUDIO_RANK: '50' });
  const bus = new BusClient(null, { hub: a.base }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });
  const active = () => bus.kv.fetch('probe1/active').catch(() => null);
  const leaderA = await until(async () => (await active())?.startsWith('agent-a:') && (await active()), { what: `A's instance active\n${a.log()}` });

  // B joins with a higher rank: its instance stands by and writes nothing.
  const connect = { ZENOH_CONNECT: `tcp/127.0.0.1:${a.info.zenoh.port}` };
  let b = await startHub(t, 'agent-b', { STUDIO_RANK: '100', ...connect });
  await until(() => /standing by: lead\/probe1\/50\//.test(b.log()), { what: `B stands by\n${b.log()}`, timeout: 30_000 });
  await wait(1000);
  assert.equal(await active(), leaderA, 'the standby wrote nothing');
  assert.doesNotMatch(b.log(), /probe1 active/);

  // B stops, and stops its own standby: A's leader is not stopped with it.
  await b.stop();
  await wait(1500);
  const alive = await new Promise((resolve) => {
    const keys = [];
    const off = bus.alive('lead/probe1/*/*', (key) => keys.push(key));
    off.ready.then(() => {
      off();
      resolve(keys);
    });
  });
  assert.deepEqual(alive.map((k) => k.split('/')[2]), ['50'], 'only A\'s instance is left, still up');
  assert.doesNotMatch(a.log(), /\[probe1\].*(stopped|exited|crashed)/i);

  // B again, then A goes: B's standby takes over.
  b = await startHub(t, 'agent-b', { STUDIO_RANK: '100', ...connect });
  const busB = new BusClient(null, { hub: b.base }).connect();
  t.after(() => busB.close());
  await until(() => /standing by/.test(b.log()), { what: `B stands by again\n${b.log()}`, timeout: 30_000 });
  // At once: B's own storage of the domain may still be in its initial alignment, so B's first write reaches only
  // A's storage, which is going away. B writes its keys again once its replica is up.
  await a.stop();
  await until(() => /taking over/.test(b.log()), { what: `B takes over\n${b.log()}\n--- A ---\n${a.log()}`, timeout: 30_000 });
  await until(async () => (await busB.kv.fetch('probe1/active').catch(() => null))?.startsWith('agent-b:'), { what: "B's instance active", timeout: 30_000 }).catch(async (err) => {
    err.message += `\nvalue: ${JSON.stringify(await busB.kv.fetch('probe1/active').catch((e) => e.message))}\n${b.log()}`;
    throw err;
  });
});

test('an agent at a remote site serves operators only: no clock, no backend, no domain of its own', { timeout: 90_000 }, async (t) => {
  const a = await startHub(t, 'venue-a', { STUDIO_RANK: '100' });
  // A lower rank, which would win both elections if it took part.
  const r = await startHub(t, 'home-1', { STUDIO_RANK: '1', STUDIO_SITE: 'home', ZENOH_CONNECT: `tcp/127.0.0.1:${a.info.zenoh.port}` });
  assert.equal(r.info.site, 'home');
  await until(() => /site home: remote operators only/.test(r.log()), { what: `the remote agent's log\n${r.log()}` });
  const bus = new BusClient(null, { hub: r.base }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });
  // The operator at home sees the venue's state through its own agent.
  await until(async () => (await bus.kv.fetch('probe1/active').catch(() => null))?.startsWith('venue-a:'), { what: 'the venue instance, read from home' });
  const tokens = (pattern) =>
    new Promise((resolve) => {
      const keys = [];
      const off = bus.alive(pattern, (key) => keys.push(key));
      off.ready.then(() => {
        off();
        resolve(keys);
      });
    });
  assert.deepEqual((await tokens('clock/*/*')).map((k) => k.split('/')[1]), ['100'], 'only the venue is in the clock election');
  assert.deepEqual((await tokens('lead/probe1/*/*')).map((k) => k.split('/')[2]), ['100'], 'no instance runs at home');
  assert.equal((await bus.request('clock/time', null)).by, a.info.zenoh.zid);
  assert.doesNotMatch(r.log(), /\[probe1\]/, 'the remote agent started no backend');
});
