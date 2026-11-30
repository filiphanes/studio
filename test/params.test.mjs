import assert from 'node:assert/strict';
import test from 'node:test';
import { coerce } from '../public/schema-registry.js';
import { matchSubject } from '../public/subject.js';
import { createChannels } from '../sdk/node/channels.js';
import { createParams } from '../sdk/node/params.js';
import { createPresenter } from '../sdk/node/presenter.js';

/** An in-memory stand-in for the bus KV: ordered asynchronous watch deliveries, revisions, replay, CAS. */
function fakeKv() {
  const store = new Map();
  const revs = new Map(); // key → revision of its last put or delete (a delete leaves a tombstone)
  const watchers = new Set();
  let rev = 0;
  const revisionOf = (key) => revs.get(key) ?? 0;
  const mismatch = (key, expect) => new Error(`revision mismatch on "${key}" (expected ${expect})`);
  const deliver = (key, value, revision) => {
    for (const w of watchers) if (matchSubject(w.pattern, key)) queueMicrotask(() => w.fn(key, value, { operation: value === undefined ? 'DEL' : 'PUT', revision, initial: false }));
  };
  return {
    store,
    async put(key, value, { expect } = {}) {
      if (expect === 0) {
        if (store.has(key)) throw new Error('key exists');
      } else if (expect != null && revisionOf(key) !== expect) throw mismatch(key, expect);
      store.set(key, structuredClone(value));
      const revision = ++rev;
      revs.set(key, revision);
      deliver(key, structuredClone(value), revision);
      return { ok: true, revision };
    },
    async delete(key, { expect } = {}) {
      if (expect != null && revisionOf(key) !== expect) throw mismatch(key, expect);
      const had = store.delete(key);
      const revision = ++rev;
      revs.set(key, revision);
      deliver(key, undefined, revision);
      return { ok: true, deleted: had };
    },
    async get(key) {
      return store.get(key);
    },
    async keys(pattern) {
      return [...store.keys()].filter((k) => matchSubject(pattern, k));
    },
    watch(pattern, fn) {
      const w = { pattern, fn };
      const initial = [...store].filter(([k]) => matchSubject(pattern, k)).map(([k, v]) => [k, v, revisionOf(k)]);
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v, revision] of initial) fn(k, structuredClone(v), { operation: 'PUT', revision, initial: true });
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

test('params: keys without a handler are cached but not applied', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo.live': { type: 'object' } } });
  params.on('demo.index', () => {});
  await params.start();
  // No handler and no readOnly: the value is neither validated nor applied, but params.get has it.
  await kv.put('demo.live', 'not an object');
  await kv.put('demo.list', { items: [{ id: 'a' }] });
  await settle();
  assert.equal(kv.store.get('demo.live'), 'not an object');
  assert.equal(params.get('demo.live'), 'not an object');
  assert.deepEqual(params.get('demo.list'), { items: [{ id: 'a' }] });
});

test('params: a throwing handler restores the previous value and emits one error', async () => {
  const kv = fakeKv();
  await kv.put('demo.level', 0.5);
  const events = [];
  const params = createParams({
    id: 'demo',
    kv,
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    properties: {},
    warn: () => {},
  });
  params.on('demo.level', (value) => {
    if (value === 0.7) throw new Error('nope');
  });
  await params.start();
  await kv.put('demo.level', 0.7);
  await settle();
  await settle();
  assert.equal(kv.store.get('demo.level'), 0.5);
  assert.equal(params.get('demo.level'), 0.5);
  assert.equal(events.length, 1);
  assert.equal(events[0].address, 'demo.level');
  assert.match(String(events[0].message?.message ?? events[0].message), /nope/);
});

test('params: a failed write never restores over a newer write', async () => {
  const kv = fakeKv();
  await kv.put('demo.level', 0.5);
  const params = createParams({ id: 'demo', kv, properties: {}, warn: () => {} });
  params.on('demo.level', async (value) => {
    if (value === 0.7) {
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('bad');
    }
  });
  await params.start();
  await kv.put('demo.level', 0.7); // its handler fails while the next write is already in KV
  await params.set('demo.level', 0.9);
  await settle();
  await settle();
  assert.equal(kv.store.get('demo.level'), 0.9);
  assert.equal(params.get('demo.level'), 0.9);
});

test('params: read-only outputs accept the owner and revert clients', async () => {
  const kv = fakeKv();
  const events = [];
  const params = createParams({
    id: 'demo',
    kv,
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    properties: { 'demo.live': { type: 'object', readOnly: true } },
    warn: () => {},
  });
  await params.start();
  const p = await createPresenter({ bus: { kv: { get: (key) => kv.get(key) } }, params, id: 'demo', blank: false });
  p.update({ text: 'owner' });
  await settle();
  await settle();
  assert.equal(kv.store.get('demo.live').text, 'owner');
  assert.equal(params.get('demo.live').text, 'owner');

  // A client write to the output is put back and reported; the presenter's own update still goes through.
  await kv.put('demo.live', { text: 'client' });
  await settle();
  await settle();
  assert.equal(kv.store.get('demo.live').text, 'owner');
  assert.equal(params.get('demo.live').text, 'owner');
  assert.equal(events.length, 1);
  assert.equal(events[0].code, 'read-only');
  assert.equal(events[0].address, 'demo.live');
  p.update({ text: 'owner again' });
  await settle();
  await settle();
  assert.equal(kv.store.get('demo.live').text, 'owner again');
});

test('params: a read-only output never uses the coalescing latest path', async () => {
  const base = fakeKv();
  let sets = 0;
  const kv = { ...base, async set(key, value) { sets += 1; return base.put(key, value); } };
  const events = [];
  const params = createParams({
    id: 'demo',
    kv,
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    properties: {
      'demo.live': { type: 'object', readOnly: true },
      'demo.speed': { type: 'number' },
    },
    warn: () => {},
  });
  await params.start();
  await params.set('demo.live', { text: 'owner' }, { latest: true });
  await settle();
  await settle();
  assert.equal(sets, 0, 'a read-only owner write is a plain put: its echo revision must be exact');
  assert.equal(kv.store.get('demo.live').text, 'owner');
  assert.deepEqual(events, []);
  await params.set('demo.speed', 0.5, { latest: true });
  await settle();
  await settle();
  assert.equal(sets, 1, 'a writable fast parameter still coalesces');
  assert.equal(kv.store.get('demo.speed'), 0.5);
});

test('channels: seed only when none exist, watch replays and follows', async () => {
  const kv = fakeKv();
  const inst = createChannels({ id: 'demo', kv });
  const seen = [];
  inst.watch((id, config) => seen.push([id, config?.name ?? null]));
  assert.deepEqual(await inst.seed({ main: { name: 'Main' } }), [['main', { name: 'Main' }]]);
  assert.deepEqual(await inst.seed({ other: { name: 'Other' } }), [['main', { name: 'Main' }]]);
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

test('channels: async listeners run one change at a time, in order', async () => {
  const kv = fakeKv();
  const inst = createChannels({ id: 'demo', kv });
  const log = [];
  inst.watch(async (id, config) => {
    log.push(`start ${id} ${config ? 'up' : 'down'}`);
    await new Promise((r) => setTimeout(r, config ? 20 : 1)); // bringing up is slower than taking down
    log.push(`end ${id}`);
  });
  await inst.ready();
  await inst.put('a', { name: 'A' });
  await inst.delete('a');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(log, ['start a up', 'end a', 'start a down', 'end a']);
});

test('channels: a deleted channel takes its parameters with it, unless a listener keeps it', async () => {
  const kv = fakeKv();
  const inst = createChannels({ id: 'demo', kv });
  await kv.put('demo.a.file', 'x.mp4');
  await kv.put('demo.a.volume', 50);
  await kv.put('demo.keep.file', 'y.mp4');
  await kv.put('demo.ab.file', 'z.mp4'); // another channel whose id starts the same
  await inst.put('a', { name: 'A' });
  await inst.put('keep', { name: 'Keep' });
  inst.watch(async (id, config, meta) => {
    if (id === 'keep' && config === undefined && !meta.initial) await inst.put('keep', { name: 'Keep' }); // refuse
  });
  await inst.ready();
  await inst.delete('a');
  await inst.delete('keep');
  await settle();
  assert.equal(kv.store.has('demo.a.file'), false);
  assert.equal(kv.store.has('demo.a.volume'), false);
  assert.equal(kv.store.get('demo.ab.file'), 'z.mp4');
  assert.equal(kv.store.get('demo.keep.file'), 'y.mp4');
  assert.deepEqual(kv.store.get('channel.demo.keep'), { name: 'Keep' });
});

test('channels: an invalid record is rejected against the manifest schema and restored', async () => {
  const kv = fakeKv();
  const events = [];
  const inst = createChannels({
    id: 'demo',
    kv,
    properties: {
      'channel.demo.*': {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 7680 } },
      },
    },
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    warn: () => {},
  });
  const seen = [];
  inst.watch((instanceId, config) => seen.push([instanceId, config]));
  await inst.ready();
  await inst.put('main', { name: 'Main', width: 1920 });
  await settle();
  assert.deepEqual(kv.store.get('channel.demo.main'), { name: 'Main', width: 1920 });

  await kv.put('channel.demo.main', { name: 'Main', width: 'wide' }); // width is not a number: blocking type error
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(kv.store.get('channel.demo.main'), { name: 'Main', width: 1920 });
  assert.deepEqual(seen, [['main', { name: 'Main', width: 1920 }]]); // no invalid record, no restore echo
  assert.equal(events.length, 1);
  assert.equal(events[0].address, 'channel.demo.main');
  assert.equal(events[0].code, 'invalid');
});

test('channels: a listener that throws on deletion puts the record back and keeps its parameters', async () => {
  const kv = fakeKv();
  await kv.put('demo.main.file', 'clip.mp4');
  await kv.put('demo.main.volume', 50);
  const events = [];
  const inst = createChannels({
    id: 'demo',
    kv,
    properties: { 'channel.demo.*': { type: 'object', properties: { name: { type: 'string' } } } },
    events: { error: (name, message, fields) => events.push({ name, message, ...fields }) },
    warn: () => {},
  });
  inst.watch((_id, config, meta) => {
    if (!meta.initial && config === undefined) throw new Error('still open');
  });
  await inst.ready();
  await inst.put('main', { name: 'Main' });
  await settle();

  await kv.delete('channel.demo.main');
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(kv.store.get('channel.demo.main'), { name: 'Main' });
  assert.equal(kv.store.get('demo.main.file'), 'clip.mp4');
  assert.equal(kv.store.get('demo.main.volume'), 50);
  assert.equal(events.length, 1);
  assert.equal(events[0].address, 'channel.demo.main');
  assert.match(String(events[0].message), /still open/);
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
