import assert from 'node:assert/strict';
import test from 'node:test';
import { fail } from '../public/codes.js';
import { coerce } from '../public/schema-registry.js';
import { matchKey } from '../public/keyexpr.js';
import { createParams, setOptions } from '../sdk/node/params.js';
import { createPresenter } from '../sdk/node/presenter.js';

/**
 * An in-memory stand-in for the owner's KV (sdk/node/host.js `ownerKv`): direct writes and removes with
 * revisions, a key listing, and a watch whose initial read the pipelines replay at start.
 */
function fakeKv() {
  const store = new Map();
  const revs = new Map();
  let rev = 0;
  return {
    stored: store,
    revs,
    /** Seed a stored value, as an earlier run of the owner left it. */
    seed(key, value) {
      store.set(key, structuredClone(value));
      revs.set(key, String(++rev));
    },
    // With `revision`, a write made before: like a storage, it keeps the newer one (deletions too).
    async store(key, value, { revision = String(++rev) } = {}) {
      if (!(Number(revision) < Number(revs.get(key) ?? 0))) {
        if (value === undefined) store.delete(key);
        else store.set(key, structuredClone(value));
        revs.set(key, revision);
      }
      return { ok: true, revision };
    },
    async stamps(pattern) {
      return new Map([...store.keys()].filter((k) => matchKey(pattern, k)).map((k) => [k, { revision: revs.get(k), own: false }]));
    },
    async keys(pattern) {
      return [...store.keys()].filter((k) => matchKey(pattern, k));
    },
    watch(pattern, fn) {
      const initial = [...store].filter(([k]) => matchKey(pattern, k));
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v] of initial) fn(k, structuredClone(v), { operation: 'PUT', revision: revs.get(k), updated: 1, initial: true });
        resolve();
      });
      const off = () => {};
      off.ready = ready;
      return off;
    },
  };
}

/** Declares every key of the extension, for a test that is not about the declaration. */
const ANY = { 'demo/**': {}, 'channel/demo/*': {} };
const settle = () => new Promise((r) => setTimeout(r, 10));
const collect = () => {
  const events = [];
  return { events, sink: { error: (name, message, fields) => events.push({ name, message, ...fields }) } };
};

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

test('setOptions: delete, merge and create from a set request selector; any other parameter is unsupported', () => {
  assert.deepEqual(setOptions(''), { delete: false, merge: false, create: false });
  assert.deepEqual(setOptions('delete'), { delete: true, merge: false, create: false });
  assert.deepEqual(setOptions('merge;lead=ab12'), { delete: false, merge: true, create: false });
  assert.deepEqual(setOptions('create&lead=ab12'), { delete: false, merge: false, create: true });
  assert.throws(() => setOptions('expect=0'), (err) => err.code === 'unsupported');
  assert.throws(() => setOptions('delete;merge'), (err) => err.code === 'invalid');
});

test('params: replay is initial, requests are applied in order, own writes are marked', async () => {
  const kv = fakeKv();
  kv.seed('demo/level', 0.5);
  const seen = [];
  const params = createParams({ id: 'demo', kv, properties: ANY });
  params.on('demo/level', async (value, meta) => {
    await settle(); // a slow handler: the next request waits for it
    seen.push([value, meta.initial, meta.own]);
  });
  await params.start();
  assert.deepEqual(seen, [[0.5, true, false]]);
  const a = params.request('demo/level', 0.7);
  const b = params.request('demo/level', 0.7); // a write is a take: a repeated value is applied again
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.value, 0.7);
  assert.ok(Number(rb.revision) > Number(ra.revision), 'each request is written with its own revision');
  await params.set('demo/level', 0.9);
  await params.idle();
  assert.deepEqual(seen.slice(1), [
    [0.7, false, false],
    [0.7, false, false],
    [0.9, false, true],
  ]);
  assert.equal(params.get('demo/level'), 0.9);
  assert.equal(kv.stored.get('demo/level'), 0.9);
});

test('params: a request is coerced to the schema, or refused before anything is written', async () => {
  const kv = fakeKv();
  const { events, sink } = collect();
  const params = createParams({
    id: 'demo',
    kv,
    events: sink,
    properties: { 'demo/*/level': { type: 'number', minimum: 0, maximum: 1 }, 'demo/mode': { enum: ['a', 'b'] } },
    warn: () => {},
  });
  const seen = [];
  params.on('demo/**', (value, meta) => seen.push([meta.key, value]));
  await params.start();
  assert.deepEqual(await params.request('demo/ch1/level', 3), { ok: true, value: 1, revision: kv.revs.get('demo/ch1/level') });
  await params.request('demo/mode', 'a');
  await assert.rejects(params.request('demo/mode', 'z'), (err) => err.code === 'invalid' && /invalid value/.test(err.message));
  assert.deepEqual(seen, [
    ['demo/ch1/level', 1],
    ['demo/mode', 'a'],
  ]);
  assert.equal(kv.stored.get('demo/ch1/level'), 1);
  assert.equal(kv.stored.get('demo/mode'), 'a');
  assert.deepEqual(events, [], 'a refusal is the answer, not an event');
});

test('params: a $ref of the manifest is checked, at the top of a schema and inside it', async () => {
  const kv = fakeKv();
  kv.seed('demo/a/way', { style: 'nope' });
  kv.seed('demo/b/way', { style: 'cut' });
  const { events, sink } = collect();
  const params = createParams({
    id: 'demo',
    kv,
    events: sink,
    warn: () => {},
    properties: {
      'demo/*/way': { $ref: '#/$defs/way' },
      'demo/list': { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/$defs/way' } } } },
      'demo/level': { $ref: '#/$defs/level' },
      'demo/own': { type: 'array', items: { $ref: '#/$defs/one' }, $defs: { one: { type: 'integer' } } },
    },
    $defs: { way: { type: 'object', required: ['style'], properties: { style: { enum: ['cut', 'fade'] } } }, level: { type: 'number', minimum: 0, maximum: 1 } },
  });
  await params.start();
  assert.deepEqual(events.map(({ code, address }) => [code, address]), [['invalid', 'demo/a/way']], 'a stored one is reported and removed, as any invalid value');
  assert.equal(kv.stored.has('demo/a/way'), false);
  assert.deepEqual(params.get('demo/b/way'), { style: 'cut' });

  const invalid = (err) => err.code === 'invalid' && /invalid value/.test(err.message);
  await assert.rejects(params.request('demo/b/way', { style: 'nope' }), invalid);
  await assert.rejects(params.request('demo/b/way', 'cut'), invalid);
  await assert.rejects(params.request('demo/list', { items: [{ style: 'cut' }, { style: 'nope' }] }), invalid);
  await assert.rejects(params.request('demo/own', ['x']), invalid, "the schema's own $defs");
  await assert.rejects(params.set('demo/b/way', { style: 'nope' }), invalid, "the owner's own write");
  assert.deepEqual(kv.stored.get('demo/b/way'), { style: 'cut' });

  await params.request('demo/list', { items: [{ style: 'fade' }] });
  await params.request('demo/own', [1]);
  assert.equal((await params.request('demo/level', '7')).value, 1, 'coerced and clamped behind a $ref too');
});

test('params: keys outside the id are refused, keys without a handler are written and held', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo/index': {}, 'demo/list': { type: 'object' } } });
  params.on('demo/index', () => {});
  await params.start();
  await assert.rejects(params.request('other/x', 1), (err) => err.code === 'invalid');
  await params.request('demo/list', { items: [{ id: 'a' }] });
  assert.deepEqual(params.get('demo/list'), { items: [{ id: 'a' }] });
  assert.deepEqual(kv.stored.get('demo/list'), { items: [{ id: 'a' }] });
  await params.request('demo/list', undefined);
  assert.equal(kv.stored.has('demo/list'), false);
  assert.equal(params.get('demo/list'), undefined);
});

test('params: a throwing handler refuses the request and keeps the previous value', async () => {
  const kv = fakeKv();
  kv.seed('demo/level', 0.5);
  const { events, sink } = collect();
  const params = createParams({ id: 'demo', kv, events: sink, properties: ANY, warn: () => {} });
  params.on('demo/level', (value) => {
    if (value === 0.7) throw Object.assign(new Error('nope'), { code: 'busy' });
  });
  await params.start();
  await assert.rejects(params.request('demo/level', 0.7), (err) => err.code === 'busy' && /nope/.test(err.message));
  assert.equal(kv.stored.get('demo/level'), 0.5);
  assert.equal(params.get('demo/level'), 0.5);
  assert.deepEqual(events, []);
});

test("params: a handler's error keeps a code of the bus; any other is `failed`, as from a command", async () => {
  const params = createParams({ id: 'demo', kv: fakeKv(), properties: ANY, warn: () => {} });
  const errors = {
    invalid: fail('invalid', 'not this one'),
    plain: new Error('it broke'),
    bug: new TypeError('x is not a function'),
    system: Object.assign(new Error('no such file'), { code: 'ENOENT' }),
    status: Object.assign(new Error('gone'), { code: 404 }),
  };
  params.on('demo/*', (_value, { key }) => {
    throw errors[key.slice(5)];
  });
  params.on('demo/check/*', () => {}, { check: (_value, { key }) => Promise.reject(errors[key.slice(11)]) });
  await params.start();
  for (const [name, { message }] of Object.entries(errors)) {
    const code = name === 'invalid' ? 'invalid' : 'failed';
    const want = (err) => err.code === code && err.message === message;
    await assert.rejects(params.request(`demo/${name}`, 1), want, name);
    await assert.rejects(params.request(`demo/check/${name}`, 1, { check: true }), want, `${name}, checked only`);
  }
});

test('params: a throwing handler of an own write puts the previous value back and reports it', async () => {
  const kv = fakeKv();
  kv.seed('demo/level', 0.5);
  const { events, sink } = collect();
  const params = createParams({ id: 'demo', kv, events: sink, properties: ANY, warn: () => {} });
  params.on('demo/level', (value) => {
    if (value === 0.7) throw new Error('bad');
  });
  await params.start();
  await params.set('demo/level', 0.7);
  await params.idle();
  assert.equal(kv.stored.get('demo/level'), 0.5);
  assert.equal(params.get('demo/level'), 0.5);
  assert.equal(events.length, 1);
  assert.equal(events[0].address, 'demo/level');
});

test('params: an own write superseded before its turn never runs its handlers or overwrites', async () => {
  const kv = fakeKv();
  const seen = [];
  const params = createParams({ id: 'demo', kv, properties: ANY, warn: () => {} });
  params.on('demo/level', async (value) => {
    seen.push(value);
    await settle();
  });
  await params.start();
  const slow = params.request('demo/other', 1); // occupies nothing: other key, no handler
  await params.set('demo/level', 0.7);
  await params.set('demo/level', 0.9); // replaces 0.7 before its handlers run
  await slow;
  await params.idle();
  assert.deepEqual(seen, [0.9]);
  assert.equal(kv.stored.get('demo/level'), 0.9);
});

test('params: read-only keys refuse requests; the owner writes them', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo/live': { type: 'object', readOnly: true } }, warn: () => {} });
  await params.start();
  const p = await createPresenter({ bus: { now: () => 0 }, kv: { fetch: async (key) => kv.stored.get(key) }, params, id: 'demo', blank: false });
  p.update({ text: 'owner' });
  await settle();
  assert.equal(kv.stored.get('demo/live').text, 'owner');
  await assert.rejects(params.request('demo/live', { text: 'client' }), (err) => err.code === 'read-only');
  assert.equal(kv.stored.get('demo/live').text, 'owner');
});

test('a presenter does not start when what is on air cannot be read: its idle record would go over it', async () => {
  const kv = fakeKv();
  kv.seed('demo/live', { text: 'on air' });
  const params = createParams({ id: 'demo', kv, properties: { 'demo/live': { type: 'object', readOnly: true } } });
  await assert.rejects(createPresenter({ bus: { now: () => 0 }, kv: { fetch: async () => Promise.reject(fail('timeout', 'timed out')) }, params, id: 'demo', blank: false }), { code: 'timeout' });
  assert.deepEqual(kv.stored.get('demo/live'), { text: 'on air' });
});

test('params: create refuses a key that holds a value, merge patches the current value, every set is a write', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: ANY });
  await params.start();
  await params.request('demo/rec', { a: 1, b: { c: 1 } }, { create: true });
  await assert.rejects(params.request('demo/rec', { a: 2 }, { create: true }), (err) => err.code === 'exists');
  const merged = await params.request('demo/rec', { a: null, b: { d: 2 } }, { merge: true });
  assert.deepEqual(merged.value, { b: { c: 1, d: 2 } });
  assert.deepEqual(kv.stored.get('demo/rec'), { b: { c: 1, d: 2 } });
  await assert.rejects(params.request('demo/rec', [1], { merge: true }), (err) => err.code === 'invalid');
  const once = await params.request('demo/rec', { b: { c: 1, d: 2 } });
  const twice = await params.request('demo/rec', { b: { c: 1, d: 2 } });
  assert.notEqual(once.revision, twice.revision, 'the same value again is a new write');
});

test('params: the set queryables are declared after the replay, and parse their selector', async () => {
  const kv = fakeKv();
  kv.seed('demo/x', 1);
  const served = new Map();
  const serve = (key, fn) => {
    served.set(key, fn);
    const stop = () => served.delete(key);
    stop.ready = Promise.resolve();
    return stop;
  };
  const params = createParams({ id: 'demo', kv, properties: ANY, serve });
  assert.equal(served.size, 0);
  await params.start();
  assert.deepEqual([...served.keys()], ['set/demo/**', 'set/channel/demo/*']);
  const set = served.get('set/demo/**');
  assert.equal((await set(2, 'set/demo/x', { parameters: '' })).value, 2);
  await set(null, 'set/demo/x', { parameters: 'delete' });
  assert.equal(kv.stored.has('demo/x'), false);
  params.stop();
  assert.equal(served.size, 0);
});

test('params: reconcile puts back what a storage lacks, deletions too, each with its own time', async () => {
  const kv = fakeKv();
  kv.seed('demo/a', 1);
  const params = createParams({ id: 'demo', kv, properties: ANY });
  await params.start();
  await params.set('demo/b', 2);
  await params.set('demo/gone', 3);
  const saved = kv.revs.get('demo/gone');
  await params.delete('demo/gone');
  const revs = new Map(kv.revs);
  kv.stored.clear(); // a hub that restarted from an older save
  kv.revs.clear();
  kv.stored.set('demo/gone', 3);
  kv.revs.set('demo/gone', saved);
  assert.deepEqual(await params.reconcile({ all: true }), { newer: [], wrote: 2, removed: 1, missing: 2 });
  assert.deepEqual(Object.fromEntries(kv.stored), { 'demo/a': 1, 'demo/b': 2 });
  assert.deepEqual(kv.revs, revs, 'nothing became newer');
  assert.deepEqual(await params.reconcile(), { newer: [], wrote: 0, removed: 0, missing: 0 });
});

test('params: reconcile leaves what somebody else wrote or deleted later, and says so', async () => {
  const kv = fakeKv();
  for (const key of ['demo/a', 'demo/b', 'demo/c']) kv.seed(key, 1);
  const params = createParams({ id: 'demo', kv, properties: ANY });
  await params.start();
  await params.set('demo/c', 2);
  await kv.store('demo/a', 'later');
  await kv.store('demo/new', 'later');
  const before = Object.fromEntries(kv.stored);
  assert.deepEqual((await params.reconcile({ all: true })).newer.sort(), ['demo/a', 'demo/new']);
  assert.deepEqual(Object.fromEntries(kv.stored), before);

  // Deleted later: the storage only does not have it, so it is put again, twice, before that counts.
  const other = createParams({ id: 'demo', kv, properties: ANY });
  await other.start();
  await kv.store('demo/b', undefined);
  assert.deepEqual([await other.reconcile({ all: true }), await other.reconcile()].map((r) => [r.newer, r.missing]), [[[], 1], [[], 1]]);
  assert.deepEqual((await other.reconcile()).newer, ['demo/b']);
  assert.equal(kv.stored.has('demo/b'), false);
});

/** The channel records an instance holds: [[channel, record]]. */
const channelsOf = (params) => params.entries('channel/demo/').map(([key, record]) => [key.split('/')[2], record]);

test('channels: seeded only when there are none; the handlers get them at start and follow', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: ANY });
  const seen = [];
  params.on('channel/demo/*', (record, { key, initial }) => seen.push([key.split('/')[2], record?.name ?? null, initial]));
  params.seedChannels({ main: { name: 'Main' } });
  await params.start();
  assert.deepEqual(channelsOf(params), [['main', { name: 'Main' }]]);
  await params.set('channel/demo/b', { name: 'B' });
  await params.request('channel/demo/main', undefined);
  await settle();
  assert.deepEqual(seen, [
    ['main', 'Main', true],
    ['b', 'B', false],
    ['main', null, false],
  ]);
  assert.deepEqual(channelsOf(params), [['b', { name: 'B' }]]);
  await assert.rejects(params.set('channel/demo/no spaces', {}), (err) => err.code === 'invalid');

  const again = createParams({ id: 'demo', kv, properties: ANY });
  again.seedChannels({ other: { name: 'Other' } });
  await again.start();
  assert.deepEqual(channelsOf(again), [['b', { name: 'B' }]]);
});

test('channels: they come up before the parameters are replayed', async () => {
  const kv = fakeKv();
  kv.seed('demo/a/file', 'x.mp4');
  kv.seed('channel/demo/a', { name: 'A' });
  const params = createParams({ id: 'demo', kv, properties: ANY });
  const seen = [];
  params.on('demo/**', (_value, { key }) => seen.push(key));
  params.on('channel/demo/*', async (_record, { key }) => {
    await new Promise((r) => setTimeout(r, 5));
    seen.push(key);
  });
  await params.start();
  assert.deepEqual(seen, ['channel/demo/a', 'demo/a/file']);
});

test('channels: async handlers run one change at a time, in order, and hold up no parameter', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: ANY });
  const log = [];
  params.on('channel/demo/*', async (record, { key }) => {
    const id = key.split('/')[2];
    log.push(`start ${id} ${record ? 'up' : 'down'}`);
    await new Promise((r) => setTimeout(r, record ? 20 : 1)); // bringing up is slower than taking down
    log.push(`end ${id}`);
  });
  await params.start();
  const up = params.request('channel/demo/a', { name: 'A' });
  const down = params.request('channel/demo/a', undefined);
  await params.request('demo/level', 1).then(() => log.push('level'));
  await Promise.all([up, down]);
  assert.deepEqual(log, ['start a up', 'level', 'end a', 'start a down', 'end a']);
});

test('channels: a removed channel takes its parameters with it; a handler can refuse the removal', async () => {
  const kv = fakeKv();
  kv.seed('demo/a/file', 'x.mp4');
  kv.seed('demo/a/volume', 50);
  kv.seed('demo/keep/file', 'y.mp4');
  kv.seed('demo/ab/file', 'z.mp4'); // another channel whose id starts the same
  for (const id of ['a', 'ab', 'keep']) kv.seed(`channel/demo/${id}`, { name: id });
  const params = createParams({ id: 'demo', kv, properties: ANY });
  params.on('channel/demo/*', (record, { key }) => {
    if (key === 'channel/demo/keep' && record === undefined) throw Object.assign(new Error('still in use'), { code: 'busy' });
  });
  await params.start();
  await params.request('channel/demo/a', undefined);
  await assert.rejects(params.request('channel/demo/keep', undefined), (err) => err.code === 'busy');
  assert.equal(kv.stored.has('demo/a/file'), false);
  assert.equal(kv.stored.has('demo/a/volume'), false);
  assert.equal(params.get('demo/a/file'), undefined);
  assert.equal(kv.stored.get('demo/ab/file'), 'z.mp4');
  assert.equal(kv.stored.get('demo/keep/file'), 'y.mp4');
  assert.deepEqual(kv.stored.get('channel/demo/keep'), { name: 'keep' });
  await params.delete('channel/demo/ab'); // the backend's own deletion does the same
  await settle();
  assert.equal(kv.stored.has('demo/ab/file'), false);
});

test('channels: an invalid record is refused against the manifest schema', async () => {
  const kv = fakeKv();
  const params = createParams({
    id: 'demo',
    kv,
    properties: {
      'channel/demo/*': {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, width: { type: 'integer', minimum: 16, maximum: 7680 } },
      },
    },
    warn: () => {},
  });
  const seen = [];
  params.on('channel/demo/*', (record, { key }) => seen.push([key, record]));
  await params.start();
  await params.request('channel/demo/main', { name: 'Main', width: 1920 });
  await assert.rejects(params.request('channel/demo/main', { name: 'Main', width: 'wide' }), (err) => err.code === 'invalid');
  assert.deepEqual(kv.stored.get('channel/demo/main'), { name: 'Main', width: 1920 });
  assert.deepEqual(seen, [['channel/demo/main', { name: 'Main', width: 1920 }]]);
});

test('channels: an invalid stored record is reported and removed at start', async () => {
  const kv = fakeKv();
  kv.seed('channel/demo/main', 'not a record');
  const { events, sink } = collect();
  const params = createParams({ id: 'demo', kv, properties: { 'channel/demo/*': { type: 'object', required: ['name'] } }, events: sink, warn: () => {} });
  await params.start();
  assert.equal(kv.stored.has('channel/demo/main'), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].code, 'invalid');
});

test('params: a check runs the schema and the handlers\' checks, applies nothing and waits for no other request', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo/level': { type: 'number', minimum: 0, maximum: 1 }, 'demo/song': {} } });
  const applied = [];
  let release;
  const busy = new Promise((resolve) => (release = resolve));
  params.on('demo/song', async (value) => (applied.push(value), busy), {
    check: (value, meta) => {
      if (value === 'gone') throw Object.assign(new Error(`no ${value} at ${meta.key}`), { code: 'not-found' });
    },
  });
  await params.start();
  const slow = params.request('demo/song', 'first'); // its handler is still at work
  assert.deepEqual(await params.request('demo/song', 'second', { check: true }), { ok: true, value: 'second', revision: null });
  await assert.rejects(params.request('demo/song', 'gone', { check: true }), (err) => err.code === 'not-found' && /no gone at demo\/song/.test(err.message));
  assert.deepEqual(await params.request('demo/level', 7, { check: true }), { ok: true, value: 1, revision: null }, 'the value as it would be applied');
  release();
  await slow;
  // A write runs the check first: refused, its handler never runs.
  await assert.rejects(params.request('demo/song', 'gone'), (err) => err.code === 'not-found');
  assert.deepEqual(applied, ['first']);
  assert.deepEqual([...kv.stored], [['demo/song', 'first']]);

  // A stored value was accepted when it was written: the replay at start does not check it again.
  const later = fakeKv();
  later.seed('demo/song', 'gone');
  const again = createParams({ id: 'demo', kv: later, properties: ANY });
  const replayed = [];
  again.on('demo/song', (value, { initial }) => replayed.push([value, initial]), { check: () => { throw new Error('checked'); } });
  await again.start();
  assert.deepEqual(replayed, [['gone', true]]);
});

test('params: a set request with startAt is applied at that instant and stamped with it, one instant in arrival order', async () => {
  const kv = fakeKv();
  let served = null;
  const serve = (_key, fn) => {
    served = fn;
    return Object.assign(() => {}, { ready: Promise.resolve() });
  };
  const now = () => 1_000_000 + performance.now(); // the show clock, not this machine's
  const params = createParams({ id: 'demo', kv, properties: ANY, serve, now });
  const applied = [];
  params.on('demo/*', (value, { updated }) => void applied.push({ value, updated, at: now() }));
  await params.start();
  const set = (value, parameters) => served(value, 'set/demo/x', { parameters });

  const at = now() + 80;
  await Promise.all([set('later', `startAt=${at + 20}`), set('first', `startAt=${at}`), set('second', `startAt=${at}`), set('now', '')]);
  assert.deepEqual(applied.map((a) => a.value), ['now', 'first', 'second', 'later']);
  assert.deepEqual(applied.slice(1).map((a) => a.updated), [at, at, at + 20], 'the start time is the time of the take');
  assert.ok(applied.slice(1).every((a) => a.at >= a.updated && a.at < a.updated + 50), 'never early');

  const past = now();
  await set('past', `startAt=${past - 5000}`);
  assert.ok(applied.at(-1).updated >= past, 'a time already past is now');
  await assert.rejects(set('far', `startAt=${now() + 120_000}`), (err) => err.code === 'invalid' && /ahead/.test(err.message));
  await assert.rejects(set('bad', 'startAt=soon'), (err) => err.code === 'invalid');
  assert.equal(params.get('demo/x'), 'past');
});

test('params: requests of different lanes do not wait for each other, those of one lane do', async () => {
  const params = createParams({ id: 'audio', kv: fakeKv(), properties: { 'audio/**': {} }, warn: () => {} });
  params.lanes((key) => key.split('/')[1]);
  const slow = Promise.withResolvers();
  const done = [];
  params.on('audio/**', async (value, { key, initial }) => {
    if (initial) return;
    if (value === 'slow') await slow.promise;
    done.push(key);
  });
  await params.start();
  const first = params.request('audio/wing/a', 'slow');
  const behind = params.request('audio/wing/b', 1);
  await params.request('audio/mix/a', 1);
  await settle();
  assert.deepEqual(done, ['audio/mix/a'], 'the other lane went on, and nothing overtook in its own');
  slow.resolve();
  await Promise.all([first, behind, params.idle()]);
  assert.deepEqual(done, ['audio/mix/a', 'audio/wing/a', 'audio/wing/b']);
});

test('params: a key that the manifest does not declare is refused, for a client and for the backend; a deletion passes', async () => {
  const kv = fakeKv();
  const params = createParams({ id: 'demo', kv, properties: { 'demo/level': {}, 'demo/rec/*/name': {} }, warn: () => {} });
  const applied = [];
  params.on('demo/**', (value, { key }) => applied.push(key));
  await params.start();
  const undeclared = (key) => (err) => err.code === 'invalid' && err.message.startsWith(`${key} is not a key of demo`);
  for (const key of ['demo/levle', 'demo/level/x', 'demo/rec/a', 'demo/rec/a/nmae', 'channel/demo/main', 'demo/rec/a b/name', 'demo/rec/a%b/name']) {
    await assert.rejects(params.request(key, 1), key.includes(' ') ? { code: 'invalid' } : undeclared(key), key);
    await assert.rejects(params.request(key, 1, { check: true }), { code: 'invalid' }, `${key}, checked only`);
    await assert.rejects(params.request(key, { a: 1 }, { merge: true }), { code: 'invalid' }, `${key}, merged`);
    await assert.rejects(params.set(key, 1), { code: 'invalid' }, `${key}, written by the backend`);
  }
  assert.deepEqual([...kv.stored], [], 'nothing is stored');
  assert.deepEqual(applied, [], 'and no handler ran');

  await params.set('demo/rec/a/name', 'A');
  kv.seed('demo/rec/a/nmae', 'left by an older version');
  await params.request('demo/rec/a/nmae', undefined);
  assert.deepEqual([...kv.stored], [['demo/rec/a/name', 'A']], 'what should not be there can go');
});

test('params: a stored key that the manifest does not declare is reported once, not applied and not deleted', async () => {
  const kv = fakeKv();
  for (const key of ['demo/a', 'demo/old/1', 'demo/old/2', 'channel/demo/main']) kv.seed(key, 1);
  const { events, sink } = collect();
  const warnings = [];
  const params = createParams({ id: 'demo', kv, properties: { 'demo/a': {} }, events: sink, warn: (text) => warnings.push(text) });
  const applied = [];
  params.on('demo/**', (_value, { key }) => applied.push(key));
  params.on('channel/demo/*', (_value, { key }) => applied.push(key));
  await params.start();
  assert.deepEqual(applied, ['demo/a']);
  assert.deepEqual(warnings, ['3 stored key(s) that the manifest does not declare are left as they are: channel/demo/main, demo/old/1, demo/old/2']);
  assert.deepEqual(events, []);
  assert.equal(params.get('demo/old/1'), undefined);
  const before = Object.fromEntries(kv.stored);
  assert.deepEqual(await params.reconcile(), { newer: [], wrote: 0, removed: 0, missing: 0 }, 'nobody wrote them since: no reason to start over');
  assert.deepEqual(Object.fromEntries(kv.stored), before);
});

/** The function that answers `set/demo/**`, once the backend has started. */
async function served(options) {
  const fns = new Map();
  const serve = (key, fn) => (fns.set(key, fn), Object.assign(() => {}, { ready: Promise.resolve() }));
  const params = createParams({ id: 'demo', kv: fakeKv(), properties: ANY, serve, ...options });
  await params.start();
  return { params, set: fns.get('set/demo/**') };
}

test('params: a request whose turn comes after its sender has stopped waiting is refused, not applied late', async () => {
  const { params, set } = await served();
  const applied = [];
  const busy = Promise.withResolvers();
  params.on('demo/*', async (value) => {
    applied.push(value);
    if (value === 'slow') await busy.promise;
  });
  const slow = set('slow', 'set/demo/x', { parameters: '', timeout: 5000 });
  const late = set('late', 'set/demo/x', { parameters: '', timeout: 20 });
  const patient = set('patient', 'set/demo/x', { parameters: '', timeout: 5000 });
  const unsaid = set('unsaid', 'set/demo/x', { parameters: '', timeout: null });
  const refused = assert.rejects(late, { code: 'timeout' });
  await new Promise((r) => setTimeout(r, 40));
  busy.resolve();
  await Promise.all([slow, refused, patient, unsaid]);
  assert.deepEqual(applied, ['slow', 'patient', 'unsaid']);
});

test('params: a handler that takes long is reported while it runs, with the key and how many changes wait', async (t) => {
  const warnings = [];
  const { params } = await served({ warn: (text) => warnings.push(text) });
  const busy = Promise.withResolvers();
  params.on('demo/device', () => busy.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const all = [params.request('demo/device', 1), params.request('demo/a', 1), params.request('demo/b', 1)];
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(1999);
  assert.deepEqual(warnings, []);
  t.mock.timers.tick(60_000);
  assert.deepEqual(warnings, ['demo/device: its handler has been running for 2 s, and 2 more change(s) wait for it'], 'said once');
  busy.resolve();
  await Promise.all(all);
  t.mock.timers.tick(60_000);
  assert.equal(warnings.length, 1, 'what is done in time says nothing');
});
