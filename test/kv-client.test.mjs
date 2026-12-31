/**
 * What the KV client (public/kv.js) refuses, and what it never hides: a read that failed is no empty answer, a document is
 * never replaced by a part of it, and a key that the hub would not keep is not written. No hub: a session over a storage in memory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { Kv } from '../public/kv.js';
import { decode, encodeJSON, JSON_ENCODING } from '../public/payload.js';
import { SampleKind } from '../public/zenoh.js';

const bytes = (data) => ({ toBytes: () => data });
const sampleOf = (key, data, { encoding = JSON_ENCODING, timestamp }) => ({ keyexpr: () => key, kind: () => SampleKind.PUT, payload: () => bytes(data), encoding: () => encoding, timestamp: () => timestamp });
const errorOf = (text) => ({ payload: () => bytes(new TextEncoder().encode(text)), encoding: () => 'text/plain' });

/**
 * A client on a session whose storage is `stored` (key → sample). `answer(samples, reply, done)` is how it answers a get:
 * `reply` takes a sample or an error. `lag`: what is written gets into the storage only with `arrive()`.
 */
function clientOf({ answer = (samples, reply, done) => (samples.forEach(reply), done()), lag = false } = {}) {
  const stored = new Map();
  const sent = [];
  let late = [];
  const write = (fn) => (lag ? late.push(fn) : fn());
  const hub = { answer, gets: 0 };
  const session = {
    put: async (key, data, opts) => (sent.push([key, decode(data, opts.encoding)]), write(() => stored.set(key, sampleOf(key, data, opts)))),
    delete: async (key) => (sent.push([key, undefined]), write(() => stored.delete(key))),
    get: async (pattern, { handler: [onReply, onDone] }) => {
      hub.gets++;
      const samples = [...stored].filter(([key]) => key === pattern || (pattern.endsWith('/**') && key.startsWith(pattern.slice(0, -2)))).map(([, sample]) => sample);
      hub.answer(samples, (r) => onReply({ result: () => r }), onDone);
    },
    declareSubscriber: async () => ({ undeclare: async () => {} }),
  };
  const requests = [];
  const kv = new Kv({ whenOnline: async () => {}, request: async (key, value, { parameters }) => (requests.push([key, value, parameters]), { ok: true, value, revision: '1' }) });
  kv.attach(session);
  return { kv, hub, sent, requests, stored, arrive: () => late.splice(0).forEach((fn) => fn()) };
}

/** setTimeout and performance.now under the test's hand: `pass(ms)`. */
function clockOf(t) {
  let now = 1000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const turn = () => new Promise((r) => setImmediate(r));
  return async (ms) => {
    await turn(); // what was asked for just before is on its way
    for (let left = ms; left > 0; left -= 100) {
      now += 100;
      t.mock.timers.tick(100);
      await turn();
    }
  };
}

const READS = {
  fetch: (kv) => kv.fetch('config/a'),
  fetchEntry: (kv) => kv.fetchEntry('config/a'),
  fetchAll: (kv) => kv.fetchAll('config/**'),
  fetchEntries: (kv) => kv.fetchEntries('config/**'),
  keys: (kv) => kv.keys('config/**'),
  stamps: (kv) => kv.stamps('config/**'),
};

test('a read that the hub does not answer rejects: undefined and an empty Map say that there is nothing', async (t) => {
  const pass = clockOf(t);
  const silent = clientOf({ answer: () => {} });
  for (const [name, read] of Object.entries(READS)) {
    const failed = assert.rejects(read(silent.kv), (err) => err.code === 'timeout' && /^reading "config\/.*" timed out$/.test(err.message), name);
    await pass(5000);
    await failed;
  }
  const { kv } = clientOf();
  assert.equal(await kv.fetch('config/a'), undefined);
  assert.deepEqual(await kv.fetchAll('config/**'), new Map());
  assert.deepEqual(await kv.keys('config/**'), []);
});

test('a read of which only a part came rejects too, and an error of the storage keeps its text', async () => {
  const { kv, hub } = clientOf();
  await kv.put('config/a', 1);
  await kv.put('config/b', 2);
  hub.answer = (samples, reply, done) => (reply(samples[0]), reply(errorOf('Timeout')), done());
  for (const [name, read] of Object.entries(READS)) await assert.rejects(read(kv), { code: 'timeout' }, name);
  hub.answer = (_samples, reply, done) => (reply(errorOf('disk gone')), done());
  await assert.rejects(kv.fetch('config/a'), { code: 'failed', message: 'disk gone' });
});

test('a read that goes on is waited for, however long all of it takes', async (t) => {
  const { kv, hub } = clientOf();
  for (const id of ['a', 'b', 'c', 'd']) await kv.put(`config/${id}`, id);
  const pass = clockOf(t);
  hub.answer = (samples, reply, done) => {
    samples.forEach((sample, i) => setTimeout(() => reply(sample), 4000 * (i + 1)));
    setTimeout(done, 4000 * (samples.length + 1));
  };
  const all = kv.fetchAll('config/**');
  await pass(20_000);
  assert.deepEqual([...(await all).values()], ['a', 'b', 'c', 'd']);
});

test('a watch whose read failed says nothing and is not ready; it reads again, and reports nothing as deleted', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { kv, hub } = clientOf();
  await kv.put('config/a', 1);
  const pass = clockOf(t);
  const answer = hub.answer;
  const seen = [];
  let ready = false;
  hub.answer = () => {};
  const off = kv.watch('config/**', (key, value) => seen.push([key, value]));
  off.ready.then(() => (ready = true));
  await pass(6000);
  assert.deepEqual([seen, ready], [[], false]);
  hub.answer = answer;
  await pass(2000);
  assert.deepEqual([seen, ready], [[['config/a', 1]], true]);

  // The same hub after a lost link, and no answer: the keys are not known to be gone.
  hub.answer = () => {};
  kv.attach(kv._session);
  await pass(6000);
  assert.deepEqual(seen, [['config/a', 1]]);
  assert.equal(kv.get('config/a'), 1);
  off();
});

test('a document takes no option that needs an owner: it would be replaced by the part', async () => {
  const { kv, sent, requests } = clientOf();
  await kv.put('config/a', { name: 'A', on: true });
  sent.length = 0;
  for (const opts of [{ merge: true }, { create: true }, { settle: 100 }, { startAt: 1 }, { latest: true, merge: true }]) {
    const name = Object.keys(opts).at(-1);
    await assert.rejects(kv.put('config/a', { on: false }, opts), (err) => err.code === 'unsupported' && err.message.includes(`"${name}"`) && err.message.includes('kv.edit'), JSON.stringify(opts));
  }
  await assert.rejects(kv.delete('layout/x', { startAt: 1 }), { code: 'unsupported' });
  assert.deepEqual(sent, [], 'nothing is written');
  await kv.put('config/a', 1, { merge: undefined, create: false, latest: false, startAt: undefined }); // not asked for
  assert.deepEqual(sent, [['config/a', 1]]);

  await kv.put('demo/a', { x: 1 }, { merge: true });
  assert.deepEqual(requests, [['set/demo/a', { x: 1 }, 'merge']], 'an owner merges');
  await assert.rejects(kv.put('demo/a', { x: 1 }, { merge: true, latest: true }), { code: 'unsupported' }, 'the latest value goes alone: it would replace the record');
  assert.equal(requests.length, 1);
});

test('kv.edit changes part of a document and keeps the rest', async () => {
  const { kv, sent, stored } = clientOf();
  const valueOf = (key) => decode(stored.get(key).payload().toBytes(), JSON_ENCODING);
  await kv.put('config/a', { name: 'A', way: { style: 'fade', ms: 5 }, old: 1 });
  const { ok, revision, value } = await kv.edit('config/a', { way: { ms: 9 }, old: null });
  assert.deepEqual([ok, value], [true, { name: 'A', way: { style: 'fade', ms: 9 } }]);
  assert.deepEqual(valueOf('config/a'), value);
  assert.equal(revision, stored.get('config/a').timestamp().getNtp64().toString());
  await kv.edit('config/a', (now) => ({ ...now, list: [...(now.list ?? []), 'x'] }));
  assert.deepEqual(valueOf('config/a').list, ['x']);
  await kv.edit('config/new', { on: true });
  assert.deepEqual(valueOf('config/new'), { on: true }, 'one that is not there begins empty');

  sent.length = 0;
  await assert.rejects(kv.edit('demo/a', { x: 1 }), { code: 'unsupported' }, 'an owned key is merged by its owner');
  for (const change of [undefined, null, 1, 'x', [1]]) await assert.rejects(kv.edit('config/a', change), { code: 'invalid' }, JSON.stringify(change));
  await assert.rejects(kv.edit('config/a', () => { throw new Error('no'); }), { message: 'no' });
  assert.deepEqual(sent, []);
});

test('kv.edit writes nothing when the document cannot be read', async () => {
  const { kv, hub, sent } = clientOf();
  await kv.put('config/a', { name: 'A' });
  sent.length = 0;
  const { answer } = hub;
  hub.answer = (_samples, reply, done) => (reply(errorOf('Timeout')), done());
  await assert.rejects(kv.edit('config/a', { on: true }), { code: 'timeout' });
  assert.deepEqual(sent, []);
  hub.answer = answer;
  assert.deepEqual((await kv.edit('config/a', { on: true })).value, { name: 'A', on: true }, 'the next one is not held up');
});

test('the edits of one client follow each other, each on what the last one wrote, also while the storage does not have that yet', async () => {
  const { kv, arrive } = clientOf({ lag: true });
  await kv.put('config/a', { n: 0 });
  await Promise.all([kv.edit('config/a', { x: 1 }), kv.edit('config/a', { y: 2 }), kv.edit('config/a', (now) => ({ ...now, n: now.n + 1 }))]);
  arrive();
  assert.deepEqual(await kv.fetch('config/a'), { n: 1, x: 1, y: 2 });
  await kv.delete('config/a');
  assert.deepEqual((await kv.edit('config/a', { z: 3 })).value, { z: 3 }, 'one that was just deleted is gone');
});

test('a key that the hub would not keep is refused; what is there already can be deleted', async () => {
  const { kv, sent } = clientOf();
  for (const key of ['layout/my layout', 'layout/Žalm', 'config/a%b', 'config/a:b', 'layout/*', 'lyrics/@search', 'set/lyrics/index', 'layout/', '']) {
    await assert.rejects(kv.put(key, 1), { code: 'invalid' }, `put ${key}`);
    await assert.rejects(kv.store(key, 1), { code: 'invalid' }, `store ${key}`);
  }
  assert.deepEqual(sent, []);
  await assert.rejects(kv.put('layout/Žalm', 1), /a chunk has only letters, digits and - _ = \./);
  await kv.delete('layout/Žalm');
  assert.deepEqual(sent, [['layout/Žalm', undefined]]);
  await assert.rejects(kv.delete('layout/*'), { code: 'invalid' });
});

test('a message does not go out on a state key: a storage would take it for a write', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const bus = new BusClient('ws://127.0.0.1:1');
  const sent = [];
  Object.assign(bus, { status: 'online', session: { put: async (key) => sent.push(key) } });
  assert.equal(bus.publish('lyrics/index', 3), false);
  assert.equal(bus.publish('config/ext/lyrics', {}), false);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /"lyrics\/index" is state/);
  assert.equal(bus.publish('lyrics/@verse', 3), true);
  assert.equal(bus.publish('event/lyrics/changed', {}), true);
  assert.deepEqual(sent, ['lyrics/@verse', 'event/lyrics/changed']);
});
