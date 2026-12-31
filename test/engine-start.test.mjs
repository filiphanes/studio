/**
 * A failed read is not an empty one (docs/MESH.md "KV"), for gst-host and dmx-host: the first time an engine reads its
 * keys, the storage answers with a part and an error; the second time, the link breaks after a part. The engine reads
 * them again until all have come, and is ready only then. Neither at the start nor later does it take a record that it was not
 * given for a deleted one. The storages of the engines' keys are the test's own, so that it can fail them.
 * And one gst engine runs per node name (docs/MESH.md "Several instances"), also when an engine cannot see at first who has it.
 *
 *   cargo dist && make -C ext/gst/engine && make -C ext/dmx/engine && node test/run.mjs test/engine-start.test.mjs
 *   (HUB_BIN, GST_HOST_BIN and DMX_HOST_BIN override the installed programs)
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { matchKey } from '../public/keyexpr.js';
import { decode, encodeJSON, JSON_ENCODING } from '../public/payload.js';
import { SampleKind, Timestamp, ZenohId } from '../public/zenoh-native/types.js';
import { NativeSession } from '../sdk/node/zenoh.js';
import { startHub, until, wait } from './helpers/browser-harness.mjs';
import { cable, SKIP, startEngine } from './helpers/engines.mjs';

const NAMESPACE = 'show-start';
const producer = (id) => ({ owner: 'test', id, pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false });
const cue = (name) => ({ name, image: '', fadeSec: 0, delaySec: 0, autoFollowSec: 0, timeSec: 0, values: [], effects: [] });
/** `reads`: how many key expressions the engine reads at its start. `records`: what is stored, in the engine's own spelling. */
const ENGINES = {
  gst: {
    pattern: 'gst/c/**',
    reads: 5,
    env: { STUDIO_GST_NODE: 'c' },
    records: { 'gst/c/producer/one': producer('one'), 'gst/c/producer/two': producer('two'), 'gst/c/producer/three': producer('three') },
  },
  dmx: {
    pattern: 'dmx/**',
    reads: 1,
    records: {
      'dmx/cuelist/1': { name: 'Main', mode: 'normal', tracking: 'none', fadeSec: 0, offFadeSec: 0, tcEnabled: false, tcOffset: 0 },
      'dmx/cue/1/1': cue('one'),
      'dmx/cue/1/2': cue('two'),
    },
  },
};

/**
 * A storage of engine `id`'s keys on the hub at `port`. Of `faults` each lasts until every key expression has been read once:
 * with 'error' the answer is one record and an error, with 'cut' one record before `cut()`. Then it answers in full, unless
 * `broken` is set.
 */
async function storageOf(t, { id, port, faults, cut }) {
  const { pattern, reads, records } = ENGINES[id];
  const session = await NativeSession.open(`tcp/127.0.0.1:${port}`, { namespace: NAMESPACE });
  t.after(() => session.close());
  const written = new Timestamp(new ZenohId(new Uint8Array(16).fill(7)), BigInt(Math.floor(Date.now() / 1000) - 60) << 32n);
  const stored = new Map(Object.entries(records).map(([key, value]) => [key, { payload: encodeJSON(value), timestamp: written }]));
  const asked = new Set();
  const storage = {
    broken: false,
    failed: 0, // answers in part
    whole: new Set(), // the key expressions answered in full
    /** The records there now, and those that were written again since the start. */
    left: () => Object.fromEntries([...stored].filter(([key]) => key in records).map(([key, { payload }]) => [key, decode(payload, JSON_ENCODING)])),
    rewritten: () => Object.keys(records).filter((key) => stored.get(key)?.timestamp !== written),
  };
  await session.declareSubscriber(pattern, {
    handler: (sample) => {
      if (sample.kind() === SampleKind.PUT) stored.set(String(sample.keyexpr()), { payload: sample.payload().toBytes(), timestamp: sample.timestamp() });
      else stored.delete(String(sample.keyexpr()));
    },
  });
  await session.declareQueryable(pattern, {
    complete: true,
    handler: (query) => {
      const fault = storage.broken ? 'error' : faults[0];
      const found = [...stored].filter(([key]) => matchKey(query.keyExpr(), key));
      for (const [key, { payload, timestamp }] of fault ? found.slice(0, 1) : found) query.reply(key, payload, { timestamp, encoding: JSON_ENCODING });
      if (fault === 'error') query.replyErr('the storage is broken');
      if (fault !== 'cut') query.finalize();
      if (!fault) return storage.whole.add(query.keyExpr());
      storage.failed++;
      if (storage.broken || asked.add(query.keyExpr()).size < reads) return;
      asked.clear();
      faults.shift();
      if (fault === 'cut') cut();
    },
  });
  return storage;
}

/** Engine `id` on the hub at `port`, once it is ready: then it has read everything from `storage()`, and knows it. Returns its log. */
async function start(t, { bus, id, port, storage }) {
  const { env, reads, records } = ENGINES[id];
  let ready = null; // how many reads had been answered in full by then
  bus.alive(`svc/${id}/*`, (_key, alive) => alive && (ready ??= storage().whole.size));
  const log = startEngine(t, { endpoint: `tcp/127.0.0.1:${port}`, namespace: NAMESPACE }, id, env);
  await until(() => ready != null, { timeout: 40_000, what: `${id} ready\n${log()}` });
  assert.equal(ready, reads, `${id} is ready once it has read everything\n${log()}`);
  for (const [key, value] of Object.entries(records)) {
    const has = await bus.request(`set/${key}`, {}, { parameters: 'merge;check' }).then((reply) => reply.value, (err) => err.message);
    assert.deepEqual(has, value, `${id} has ${key}\n${log()}`);
  }
  return log;
}

/** A hub without storages for the engines, in one show with the hub at `port`. */
async function join(t, name, port) {
  const env = (home) => ({ STUDIO_EXT_DIR: path.join(home, 'no-ext'), STUDIO_NAMESPACE: NAMESPACE, STUDIO_NAME: name, STUDIO_DOMAINS: '', ...(port && { ZENOH_CONNECT: `tcp/127.0.0.1:${port}` }) });
  const hub = await startHub({ env });
  t.after(() => hub.stop());
  const base = `http://127.0.0.1:${hub.port}`;
  return { base, port: (await (await fetch(`${base}/api/info`)).json()).zenoh.port };
}

/** Two hubs of one show, `b` behind a cable; `both()` waits until they are together. */
async function show(t) {
  const a = await join(t, 'agent-a');
  const link = await cable(t, a.port);
  const b = await join(t, 'agent-b', link.port);
  const bus = new BusClient(null, { hub: a.base, name: 'start-test' }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  const agents = new Set();
  bus.alive('svc/studio-agent/*', (key, alive) => (alive ? agents.add(key) : agents.delete(key)));
  const both = () => until(() => agents.size === 2, { timeout: 15_000, what: 'two hubs in the show' });
  await both();
  return { a, b, link, bus, both };
}

test('an engine whose first reads fail starts with the whole show, and deletes nothing that a failed read left out', { timeout: 120_000, skip: SKIP }, async (t) => {
  const { a, bus } = await show(t);
  const engines = await Promise.all(
    Object.keys(ENGINES).map(async (id) => {
      const link = await cable(t, a.port);
      const cut = () => setTimeout(() => (link.cut(), setTimeout(link.heal, 500)), 50); // the part of the answer arrives first
      const storage = await storageOf(t, { id, port: a.port, faults: ['error', 'cut'], cut });
      return { id, records: ENGINES[id].records, storage, log: await start(t, { bus, id, port: link.port, storage: () => storage }) };
    }),
  );
  await wait(2500); // an engine looks every second or two whether a hub has joined, which would get its keys again
  for (const { id, records, storage, log } of engines) {
    assert.deepEqual(storage.left(), records, `${id} deletes nothing\n${log()}`);
    assert.deepEqual(storage.rewritten(), [], `${id} writes nothing again: both hubs were there before it\n${log()}`);
  }

  // A hub joins: each engine compares its keys with what is stored, and gets a part of it.
  for (const { storage } of engines) Object.assign(storage, { broken: true, failed: 0 });
  await join(t, 'agent-c', a.port);
  await until(() => engines.every(({ storage }) => storage.failed), { timeout: 20_000, what: 'both engines look what is stored' });
  await wait(4000); // time for some more looks, one a second
  for (const { id, records, storage, log } of engines) assert.deepEqual(storage.left(), records, `${id} deletes nothing\n${log()}`);
});

test("another hub's storage was answering when the link between the hubs broke: the engine reads again, from its own hub", { timeout: 60_000, skip: SKIP }, async (t) => {
  const { a, b, link, bus, both } = await show(t);
  for (const id of Object.keys(ENGINES)) {
    await both();
    let near = null;
    const cut = async () => {
      near = await storageOf(t, { id, port: a.port, faults: [] });
      link.cut();
      setTimeout(link.heal, 300);
    };
    await storageOf(t, { id, port: b.port, faults: ['cut'], cut });
    await wait(300); // hub A knows of it
    await start(t, { bus, id, port: a.port, storage: () => near ?? { whole: new Set() } });
  }
});

/** gst engines that want one node name in the show of `bus`. `start(port, rank)` starts one, `decided()` waits until each runs or stays inert and returns the ranks of those that run. */
async function rivals(t, bus) {
  const engines = [];
  const up = new Set(); // the zids of the engines that are ready
  const off = bus.alive('svc/gst/*', (key, alive) => (alive ? up.add(key.split('/')[2]) : up.delete(key.split('/')[2])));
  t.after(off);
  await off.ready;
  const runs = ({ log }) => up.has(/Using ZID: (\w+)/.exec(log())?.[1]);
  return {
    start: (port, rank) => engines.push({ rank, log: startEngine(t, { endpoint: `tcp/127.0.0.1:${port}`, namespace: NAMESPACE }, 'gst', { STUDIO_GST_NODE: 'name', STUDIO_RANK: String(rank) }) }),
    async decided() {
      const logs = () => engines.map(({ rank, log }) => `rank ${rank}:\n${log()}`).join('\n');
      await until(() => engines.every((engine) => runs(engine) || /stays inert/.test(engine.log())), { timeout: 30_000, what: `every engine runs or is inert\n${logs()}` });
      return engines.filter(runs).map(({ rank }) => rank);
    },
  };
}
const LOOK = 'lead/gst/name'; // first sent to the hub with the question who has the name

test('a gst engine that cannot read who has its name does not take it for free', { timeout: 60_000, skip: SKIP }, async (t) => {
  const { a, b, bus } = await show(t);
  const engines = await rivals(t, bus);
  engines.start(b.port, 7);
  assert.deepEqual(await engines.decided(), [7]);
  // A newcomer of a better rank: its link breaks when it asks for the first time.
  const link = await cable(t, a.port, {
    seen: (data) => {
      if (link.connections > 1 || !data.includes(LOOK)) return;
      link.cut();
      setTimeout(link.heal, 500);
    },
  });
  engines.start(link.port, 3);
  assert.deepEqual(await engines.decided(), [7], 'the engine that has the name is the only one that runs');
  assert.equal(link.connections, 2, 'the link broke');
});

test('of two gst engines that start together under one name one runs', { timeout: 90_000, skip: SKIP }, async (t) => {
  const delay = 150; // what an engine declares takes a while to its hub, so another one that looks before finds nobody
  await t.test('both look first: the lower rank', async (t) => {
    const { a, b, bus } = await show(t);
    const engines = await rivals(t, bus);
    for (const [hub, rank] of [[a, 5], [b, 3]]) engines.start((await cable(t, hub.port, { delay })).port, rank);
    assert.deepEqual(await engines.decided(), [3]);
  });
  await t.test('one is quicker and runs before it can see the other, whose rank is better', async (t) => {
    const { a, b, bus } = await show(t);
    const engines = await rivals(t, bus);
    let asked = false;
    const link = await cable(t, a.port, { delay, seen: (data) => (asked ||= data.includes(LOOK)) });
    engines.start(link.port, 3);
    await until(() => asked, { timeout: 15_000, interval: 5, what: 'the first one looks who has the name' });
    await wait(delay + 5); // it has found nobody, and nobody sees it for a while
    engines.start(b.port, 5);
    assert.equal((await engines.decided()).length, 1);
  });
});
