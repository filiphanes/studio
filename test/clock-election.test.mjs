/**
 * The show clock election (core/src/clock.rs): every hub holds clock/<rank>/<zid>, the lowest rank serves
 * clock/time, and when it goes the next takes over; clients follow the master (public/bus-client.js).
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/clock-election.test.mjs
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient, elected } from '../public/bus-client.js';
import { startHub as startHarnessHub, until } from './helpers/browser-harness.mjs';


test('the elected clock is the lowest rank, then the lowest zid', () => {
  assert.equal(elected(['clock/100/bb', 'clock/100/aa', 'clock/50/zz']), 'clock/50/zz');
  assert.equal(elected(['clock/100/bb', 'clock/100/aa']), 'clock/100/aa');
  assert.equal(elected(['clock/x/aa', 'clock/7']), null);
  assert.equal(elected([]), null);
  assert.equal(elected(['lead/playout/100/bb', 'lead/playout/20/cc']), 'lead/playout/20/cc');
});

async function startHub(t, env) {
  const hub = await startHarnessHub({
    prefix: 'studio-clock-',
    env: (home) => ({
      STUDIO_EXT_DIR: path.join(home, 'ext'),
      STUDIO_WATCH_MS: '0',
      STUDIO_NAMESPACE: 'clock-test',
      ...env,
    }),
    setup: async (home) => {
      await fsp.mkdir(path.join(home, 'ext'));
    },
  });
  const base = `http://127.0.0.1:${hub.port}`;
  const info = await (await fetch(`${base}/api/info`)).json();
  const stop = () => hub.stop({ keep: true });
  t.after(async () => {
    await stop();
    await fsp.rm(hub.home, { recursive: true, force: true });
  });
  return { base, info, log: hub.logs, stop };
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
