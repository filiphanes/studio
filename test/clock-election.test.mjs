/**
 * The show clock election (core/src/clock.rs): every hub holds clock/<rank>/<zid>, the lowest rank serves
 * clock/time, and when it goes the next takes over; clients follow the master (public/bus-client.js).
 *
 *   HUB_BIN=dist/studio-agent node --test test/clock-election.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient, elected } from '../public/bus-client.js';
import { freePort, until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

test('the elected clock is the lowest rank, then the lowest zid', () => {
  assert.equal(elected(['clock/100/bb', 'clock/100/aa', 'clock/50/zz']), 'clock/50/zz');
  assert.equal(elected(['clock/100/bb', 'clock/100/aa']), 'clock/100/aa');
  assert.equal(elected(['clock/x/aa', 'clock/7']), null);
  assert.equal(elected([]), null);
  assert.equal(elected(['lead/playout/100/bb', 'lead/playout/20/cc']), 'lead/playout/20/cc');
});

async function startHub(t, env) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-clock-'));
  await fsp.mkdir(path.join(home, 'ext'));
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext'), STUDIO_WATCH_MS: '0', STUDIO_NAMESPACE: 'clock-test', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `hub HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const hub = {
    base,
    info,
    log: () => log,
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

test('the lowest rank serves clock/time, and the next takes over when it stops', { timeout: 90_000 }, async (t) => {
  const a = await startHub(t, { STUDIO_RANK: '50' });
  const b = await startHub(t, { STUDIO_RANK: '100', ZENOH_CONNECT: `tcp/127.0.0.1:${a.info.zenoh.port}` });
  const bus = new BusClient(null, { hub: b.base }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });
  const by = async () => (await bus.request('clock/time', null, { timeout: 2000 })).by;
  await until(async () => (await by()) === a.info.zenoh.zid, { what: 'A, the lower rank, is the clock' });
  const reply = await bus.request('clock/time', null);
  assert.ok(Math.abs(reply.t - Date.now()) < 1000, 'the master answers its wall clock');
  await until(() => bus.clock?.source === 'zenoh', { what: 'the client sampled it' });
  await until(() => /this hub is the show clock \(rank 50\)/.test(a.log()), { what: `A logs it\n${a.log()}` });

  await a.stop();
  await until(async () => (await by().catch(() => null)) === b.info.zenoh.zid, { what: `B takes over\n${b.log()}`, timeout: 30_000 });
  await until(() => /this hub is the show clock \(rank 100\)/.test(b.log()), { what: `B logs it\n${b.log()}` });
  assert.ok(Math.abs(bus.now() - Date.now()) < 1000, 'the client follows the new master');
});
