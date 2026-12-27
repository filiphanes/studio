/**
 * Two hubs that run the show in turns (docs/MESH.md "Newest wins"): what was changed at B while A was off stays, whichever
 * is switched on first, for a backend's keys (rundown) and for a domain that no backend runs.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/newest-wins.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { startHub, until, wait } from './helpers/browser-harness.mjs';

const CUES = 'rundown/list/show/cues/';

async function turns(t, { backend, first }) {
  const launch = backend ? ['rundown'] : [];
  const seed = { 'config/agent/a': { launch }, 'config/agent/b': { launch } };
  const start = async (name, connect, home) => {
    const hub = await startHub({
      home,
      seed: home ? {} : seed,
      env: { STUDIO_NAMESPACE: `turns-${backend ? 'backend' : 'hub'}-${first}`, STUDIO_WATCH_MS: '0', STUDIO_NAME: name, STUDIO_RANK: name === 'a' ? '10' : '20', ...(connect && { ZENOH_CONNECT: `tcp/127.0.0.1:${connect}` }) },
    });
    t.after(() => hub.stop());
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(() => bus.close());
    await until(() => bus.status === 'online', { what: 'bus', timeout: 30_000 });
    return { ...hub, name, bus };
  };
  const put = (hub, key, value) => until(() => (backend ? hub.bus.kv.put(key, value) : hub.bus.kv.store(key, value)).then(() => true, () => false), { what: `${key} at ${hub.name}\n${hub.logs()}`, timeout: 20_000 });
  const cues = async (hub) => Object.fromEntries([...(await hub.bus.kv.fetchAll(`${CUES}*`))].map(([key, cue]) => [key.slice(CUES.length), cue.title]).sort());

  const a = await start('a');
  const b = await start('b', a.bus.server.zenoh.port);
  if (backend) await until(() => /standing by/.test(b.logs()), { what: `B stands by\n${b.logs()}`, timeout: 30_000 });
  await wait(2000);
  await put(a, 'rundown/list/show', { name: 'Show' });
  for (const [i, id] of ['kept', 'renamed', 'deleted'].entries()) await put(a, CUES + id, { order: i, title: 'at A' });
  await wait(2000);
  await a.stop({ keep: true });
  await put(b, `${CUES}renamed`, { order: 1, title: 'at B' });
  await put(b, `${CUES}added`, { order: 3, title: 'at B' });
  await (backend ? b.bus.kv.delete(`${CUES}deleted`) : b.bus.kv.store(`${CUES}deleted`, undefined));
  const want = { added: 'at B', kept: 'at A', renamed: 'at B' };
  await wait(1000);
  assert.deepEqual(await cues(b), want);
  await b.stop({ keep: true });

  const one = first === 'a' ? await start('a', undefined, a.home) : await start('b', undefined, b.home);
  await wait(3000);
  const two = first === 'a' ? await start('b', one.bus.server.zenoh.port, b.home) : await start('a', one.bus.server.zenoh.port, a.home);
  const all = async () => {
    for (const hub of [one, two]) if (JSON.stringify(await cues(hub)) !== JSON.stringify(want)) return false;
    return true;
  };
  const logs = () => [one, two].map((h) => `--- ${h.name}\n${h.logs()}`).join('\n');
  await until(all, { what: `the changes made at B\n${logs()}`, timeout: 30_000, interval: 250 }).catch(async (err) => {
    throw new Error(`${JSON.stringify([await cues(one), await cues(two)])}\n${err.message}`);
  });
  await wait(17_000); // the backend's second look, after Zenoh's 10 s interval
  assert.deepEqual([await cues(one), await cues(two)], [want, want], logs());
  if (backend) {
    // The leader holds them, and nothing keeps starting over.
    const leader = one.name === 'a' ? one : two;
    await put(leader, `${CUES}renamed`, { order: 1, title: 'again' });
    assert.ok((leader.logs().match(/starting over/g) ?? []).length <= 1, logs());
  }
}

for (const backend of [true, false])
  for (const first of ['a', 'b'])
    test(`${backend ? 'a backend' : 'no backend'}: B changed the show while A was off; ${first.toUpperCase()} is switched on first`, { timeout: 120_000 }, (t) => turns(t, { backend, first }));
