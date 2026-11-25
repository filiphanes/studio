import assert from 'node:assert/strict';
import test from 'node:test';
import { coerce } from '../public/schema-registry.js';
import { matchSubject } from '../public/subject.js';
import { createChannels } from '../sdk/node/channels.js';
import { createParams } from '../sdk/node/params.js';

/** An in-memory stand-in for the bus KV: ordered asynchronous watch deliveries, revisions, replay. */
function fakeKv() {
  const store = new Map();
  const watchers = new Set();
  let rev = 0;
  const deliver = (key, value, revision) => {
    for (const w of watchers) if (matchSubject(w.pattern, key)) queueMicrotask(() => w.fn(key, value, { operation: value === undefined ? 'DEL' : 'PUT', revision, initial: false }));
  };
  return {
    store,
    async put(key, value, { expect } = {}) {
      if (expect === 0 && store.has(key)) throw new Error('key exists');
      store.set(key, structuredClone(value));
      deliver(key, structuredClone(value), ++rev);
      return { ok: true, revision: rev };
    },
    async delete(key) {
      const had = store.delete(key);
      deliver(key, undefined, ++rev);
      return { ok: true, deleted: had };
    },
    async get(key) {
      return store.get(key);
    },
    watch(pattern, fn) {
      const w = { pattern, fn };
      const initial = [...store].filter(([k]) => matchSubject(pattern, k));
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v] of initial) fn(k, structuredClone(v), { operation: 'PUT', revision: 0, initial: true });
        watchers.add(w);
        resolve();
      });
      const off = () => watchers.delete(w);
      off.ready = ready;
      return off;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test('coerce: types, rounding and clamping are corrected, blocking violations reported', () => {
  assert.deepEqual(coerce('3', { type: 'integer', minimum: -1 }), { value: 3, errors: [] });
  assert.deepEqual(coerce(2.6, { type: 'integer' }).value, 3);
  assert.deepEqual(coerce(1.4, { type: 'number', minimum: 0, maximum: 1 }).value, 1);
  assert.deepEqual(coerce('on', { type: 'boolean' }).value, true);
  assert.deepEqual(coerce(0, { type: 'boolean' }).value, false);
  assert.equal(coerce('x', { type: 'integer' }).errors[0].rule, 'type');
  assert.equal(coerce('c', { enum: ['a', 'b'] }).errors[0].rule, 'enum');
  assert.deepEqual(coerce(null, { type: ['string', 'null'] }).errors, []);
});

test('params: replay is initial, writes are applied in order, own writes are marked', async () => {
  const kv = fakeKv();
  await kv.put('demo.level', 0.5);
  const seen = [];
  const params = createParams({ id: 'demo', kv, properties: {} });
  params.on('demo.level', async (value, meta) => {
    await settle(); // a slow handler: the next write waits for it
    seen.push([value, meta.initial, meta.own]);
  });
  await params.start();
  assert.deepEqual(seen, [[0.5, true, false]]);
  await kv.put('demo.level', 0.7);
  await kv.put('demo.level', 0.7); // a write is a take: a repeated value is applied again
  await params.set('demo.level', 0.9);
  await settle();
  await settle();
  await settle();
  await settle();
  assert.deepEqual(seen.slice(1), [
    [0.7, false, false],
    [0.7, false, false],
    [0.9, false, true],
  ]);
  assert.equal(params.get('demo.level'), 0.9);
});

test('params: the manifest schema corrects coercible writes and rejects invalid ones', async () => {
  const kv = fakeKv();
  const events = [];
  const params = createParams({
    id: 'demo',
    kv,
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    properties: { 'demo.*.level': { type: 'number', minimum: 0, maximum: 1 }, 'demo.mode': { enum: ['a', 'b'] } },
    warn: () => {},
  });
  const seen = [];
  params.on('demo.>', (value, meta) => seen.push([meta.key, value]));
  await params.start();
  await kv.put('demo.ch1.level', 3); // clamped to 1 and written back silently
  await kv.put('demo.mode', 'a');
  await kv.put('demo.mode', 'z'); // rejected: 'a' is restored
  for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual(seen, [
    ['demo.ch1.level', 1],
    ['demo.mode', 'a'],
  ]);
  assert.equal(kv.store.get('demo.ch1.level'), 1);
  assert.equal(kv.store.get('demo.mode'), 'a');
  assert.equal(events.length, 1);
  assert.equal(events[0].address, 'demo.mode');
  assert.equal(events[0].code, 'invalid');
});

test('params: keys without a handler (outputs) are never touched', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo.live': { type: 'object', readOnly: true } } });
  params.on('demo.index', () => {});
  await params.start();
  await kv.put('demo.live', 'not an object');
  await settle();
  assert.equal(kv.store.get('demo.live'), 'not an object');
});

test('channels: seed only when none exist, watch replays and follows', async () => {
  const kv = fakeKv();
  const inst = createChannels({ id: 'demo', kv });
  const seen = [];
  inst.watch((id, config) => seen.push([id, config?.name ?? null]));
  assert.equal(await inst.seed({ main: { name: 'Main' } }), true);
  assert.equal(await inst.seed({ other: { name: 'Other' } }), false);
  await inst.put('b', { name: 'B' });
  await inst.delete('main');
  await settle();
  assert.deepEqual(seen, [
    ['main', 'Main'],
    ['b', 'B'],
    ['main', null],
  ]);
  assert.deepEqual(inst.list(), [['b', { name: 'B' }]]);
  assert.throws(() => inst.key('no spaces'), TypeError);
});

test('params: own writes are recognized by revision, not by value', async () => {
  const kv = fakeKv();
  const seen = [];
  const params = createParams({ id: 'demo', kv, properties: {} });
  params.on('demo.x', (value, meta) => seen.push([value, meta.own]));
  await params.start();
  // A client and the backend write the same value back to back: only the backend's revision is "own".
  const client = kv.put('demo.x', 5);
  const own = params.set('demo.x', 5);
  await Promise.all([client, own]);
  await params.delete('demo.x');
  for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual(seen, [
    [5, false],
    [5, true],
    [undefined, true],
  ]);
});
