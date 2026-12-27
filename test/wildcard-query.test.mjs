/**
 * A query on a wildcard key is a read (core/src/services.rs, public/services.js): it reaches the endpoints that only
 * read, and never runs one that acts. `GET /**` on the REST port matches hub/ext/reload too, which takes an empty
 * payload and restarts every extension.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/wildcard-query.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

test('a wildcard query runs no endpoint that acts', { timeout: 120_000 }, async (t) => {
  const restPort = await freePort();
  const hub = await startHub({ prefix: 'studio-wildcard-', env: { ZENOH_REST_PORT: String(restPort), STUDIO_WATCH_MS: '0' } });
  t.after(() => hub.stop());
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });

  /** `<id>=<pid>` of every backend that runs. */
  const pids = async () => [...(await bus.kv.fetchAll('ext/*/*'))].filter(([, rec]) => rec?.pid).map(([key, rec]) => `${key.split('/')[1]}=${rec.pid}`).sort();
  let before = [];
  await until(
    async () => {
      const last = before.join();
      before = await pids();
      const starting = [...(await bus.kv.fetchAll('ext/*/*')).values()].some((rec) => rec?.status === 'starting');
      return before.length && !starting && before.join() === last;
    },
    { what: 'the extensions run', timeout: 45_000, interval: 1000 },
  );
  const unchanged = async (what) => {
    await wait(3000); // a restart is not over when the query is
    assert.deepEqual(await pids(), before, `${what} restarted extensions`);
  };

  await t.test('GET /** on the REST port restarts nothing', async () => {
    const res = await fetch(`http://127.0.0.1:${restPort}/**`);
    assert.equal(res.status, 200);
    const keys = (await res.json()).map((r) => r.key);
    await unchanged('GET /**');
    assert.ok(keys.some((k) => k.startsWith('hub/agent/')), 'an endpoint that only reads answers');
    assert.ok(!keys.some((k) => k.startsWith('hub/ext/')), String(keys.filter((k) => k.startsWith('hub/ext/'))));
  });

  await t.test('nor does a wildcard query on the bus; endpoints that read answer it', async () => {
    assert.equal((await bus.requestAll('hub/ext/*')).size, 0);
    assert.equal((await bus.requestAll('hub/agent/*')).size, 1);
    assert.ok((await bus.requestAll('hub/show/*')).has('hub/show/export'));
    await unchanged('hub/ext/*');
  });

  await t.test('the same for what a client serves', async () => {
    const calls = [];
    const stops = [
      bus.serve('probe/@command/go', () => void calls.push('go')),
      bus.serve('set/probe/**', (_value, key) => void calls.push(key)),
      bus.serve('probe/@info', () => 'about', { reads: true }),
    ];
    await Promise.all(stops.map((stop) => stop.ready));
    assert.equal((await bus.requestAll('probe/@command/*')).size, 0);
    assert.equal((await bus.requestAll('set/probe/*')).size, 0);
    assert.deepEqual([...(await bus.requestAll('*/@info'))].filter(([key]) => key.startsWith('probe/')), [['probe/@info', 'about']]);
    assert.deepEqual(calls, []);
    await bus.request('probe/@command/go');
    await bus.request('set/probe/a', 1);
    assert.deepEqual(calls, ['go', 'set/probe/a']);
    for (const stop of stops) stop();
  });

  await t.test('hub/ext/reload by its own key still restarts them', async () => {
    await bus.request('hub/ext/reload', null, { timeout: 30_000 });
    await until(async () => {
      const now = await pids();
      return now.length === before.length && now.some((p) => !before.includes(p));
    }, { what: 'other pids', timeout: 30_000 });
  });
});
