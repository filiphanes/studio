import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { matchSubject } from '../public/subject.js';
import { createChannels, reservedChannelIds } from '../sdk/node/channels.js';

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

/** An ograf-shaped manifest: `presets` is a literal second segment, everything else is a wildcard. */
const OGRAF = {
  id: 'ograf',
  properties: {
    'channel.ograf.*': { type: 'object' },
    'ograf.*.*.graphic': { type: 'string' },
    'ograf.*.*.data.*': { type: 'object' },
    'ograf.presets.*': { type: 'object' },
  },
};

const collector = () => {
  const events = [];
  return [events, { error: (name, message, fields) => events.push({ name, message, ...fields }) }];
};

test('reservedChannelIds: a literal second segment under <id> reserves the id', () => {
  assert.deepEqual(reservedChannelIds(OGRAF), new Set(['presets']));
  // A synthetic key layout reserves its literal second segments (input, engine, thumb), nothing else does.
  assert.deepEqual(
    reservedChannelIds({
      id: 'playout',
      properties: {
        'channel.playout.*': { type: 'object' },
        'playout.*.layer.*.volume': { type: 'number' },
        'playout.input.*': { type: 'object' },
        'playout.input.*.status': { type: 'object', readOnly: true },
        'playout.engine': { type: 'object', readOnly: true },
        'playout.thumb.*': { type: 'object' },
      },
    }),
    new Set(['input', 'engine', 'thumb']),
  );
  // Only the extension's own namespace counts: wildcards are never reserved, neither are channel./config. keys.
  assert.deepEqual(reservedChannelIds({ id: 'demo', properties: { 'demo.*.file': {}, 'demo.>': {} } }), new Set());
  assert.deepEqual(reservedChannelIds({ id: 'demo', properties: { 'channel.demo.*': {}, 'config.demo.x': {}, 'demo.a.>': {} } }), new Set(['a']));
  assert.deepEqual(reservedChannelIds({}), new Set());
  assert.deepEqual(reservedChannelIds(undefined), new Set());
});

test('reservedChannelIds: the real ograf manifest reserves presets', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../ext/ograf/manifest.json', import.meta.url), 'utf8'));
  const reserved = reservedChannelIds(manifest);
  assert.equal(reserved.has('presets'), true);
  assert.equal(reserved.has('main'), false); // renderer ids are wildcards (`ograf.*.*.…`), not reserved here
});

test('channels: a write to channel.ograf.presets is rejected and ograf.presets.* survives', async () => {
  const kv = fakeKv();
  await kv.put('ograf.presets.lower3', { name: 'Lower third' });
  const [events, emit] = collector();
  const inst = createChannels({ id: 'ograf', kv, properties: OGRAF.properties, events: emit, warn: () => {} });
  const seen = [];
  inst.watch((id, config) => seen.push([id, config]));
  await inst.ready();

  await kv.put('channel.ograf.presets', { name: 'Presets' }); // any client's write
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(seen, []); // rejected before any listener runs
  assert.equal(kv.store.has('channel.ograf.presets'), false); // never had a good value: removed
  assert.deepEqual(kv.store.get('ograf.presets.lower3'), { name: 'Lower third' }); // the collection survives
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'error');
  assert.equal(events[0].code, 'reserved');
  assert.equal(events[0].address, 'channel.ograf.presets');
  assert.match(String(events[0].message), /reserved/);
});

test('channels: a reserved record is never purged with its collection', async () => {
  const kv = fakeKv();
  await kv.put('ograf.presets.lower3', { name: 'Lower third' });
  const [events, emit] = collector();
  const inst = createChannels({ id: 'ograf', kv, properties: OGRAF.properties, events: emit, warn: () => {} });
  const seen = [];
  inst.watch((id, config) => seen.push([id, config]));
  await inst.ready();

  await kv.put('channel.ograf.presets', { name: 'Presets' });
  await kv.delete('channel.ograf.presets'); // a client cleans the garbage record up again
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(seen, []);
  assert.deepEqual(kv.store.get('ograf.presets.lower3'), { name: 'Lower third' }); // no purge of `<id>.<reserved>.>`
  assert.equal(events.length, 1); // only the write reports; the deletion is the desired state
  assert.equal(events[0].code, 'reserved');
});

test('channels: normal channels still work beside a reserved id', async () => {
  const kv = fakeKv();
  await kv.put('ograf.presets.lower3', { name: 'Lower third' });
  const [events, emit] = collector();
  const inst = createChannels({ id: 'ograf', kv, properties: OGRAF.properties, events: emit, warn: () => {} });
  const seen = [];
  inst.watch((id, config, meta) => seen.push([id, config?.name ?? null, meta.deleted]));
  await inst.ready();

  await kv.put('ograf.main.1.graphic', 'lower-third'); // a channel's parameters
  await inst.put('main', { name: 'Main' });
  await inst.put('presets2', { name: 'Not presets' }); // only the exact reserved id is refused
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(inst.list().map(([id]) => id).sort(), ['main', 'presets2']);
  assert.deepEqual(seen.slice(0, 2), [
    ['main', 'Main', false],
    ['presets2', 'Not presets', false],
  ]);

  await inst.delete('main');
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(kv.store.has('ograf.main.1.graphic'), false); // a deleted channel takes its parameters with it
  assert.deepEqual(kv.store.get('ograf.presets.lower3'), { name: 'Lower third' });
  assert.equal(kv.store.has('channel.ograf.presets2'), true); // an id that merely starts with one is fine
  assert.deepEqual(events, []);
});
