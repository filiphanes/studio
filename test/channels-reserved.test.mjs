import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { matchKey } from '../public/keyexpr.js';
import { createParams, reservedChannelIds } from '../sdk/node/params.js';

/** An in-memory stand-in for the owner's KV (sdk/node/host.js `ownerKv`): direct writes, removes, keys, a replay watch. */
function fakeKv() {
  const store = new Map();
  let rev = 0;
  return {
    stored: store,
    seed: (key, value) => store.set(key, structuredClone(value)),
    async store(key, value) {
      if (value === undefined) store.delete(key);
      else store.set(key, structuredClone(value));
      return { ok: true, revision: String(++rev) };
    },
    async keys(pattern) {
      return [...store.keys()].filter((k) => matchKey(pattern, k));
    },
    watch(pattern, fn) {
      const initial = [...store].filter(([k]) => matchKey(pattern, k));
      let resolve;
      const ready = new Promise((r) => (resolve = r));
      queueMicrotask(() => {
        for (const [k, v] of initial) fn(k, structuredClone(v), { operation: 'PUT', revision: '1', initial: true });
        resolve();
      });
      const off = () => {};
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
    'channel/ograf/*': { type: 'object' },
    'ograf/*/*/graphic': { type: 'string' },
    'ograf/*/*/data/*': { type: 'object' },
    'ograf/presets/*': { type: 'object' },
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
        'channel/playout/*': { type: 'object' },
        'playout/*/layer/*/volume': { type: 'number' },
        'playout/input/*': { type: 'object' },
        'playout/input/*/status': { type: 'object', readOnly: true },
        'playout/engine': { type: 'object', readOnly: true },
        'playout/thumb/*': { type: 'object' },
      },
    }),
    new Set(['input', 'engine', 'thumb']),
  );
  // Only the extension's own namespace counts: wildcards are never reserved, neither are channel/ or config/ keys.
  assert.deepEqual(reservedChannelIds({ id: 'demo', properties: { 'demo/*/file': {}, 'demo/**': {} } }), new Set());
  assert.deepEqual(reservedChannelIds({ id: 'demo', properties: { 'channel/demo/*': {}, 'config/demo/x': {}, 'demo/a/**': {} } }), new Set(['a']));
  assert.deepEqual(reservedChannelIds({}), new Set());
  assert.deepEqual(reservedChannelIds(undefined), new Set());
});

test('reservedChannelIds: the real ograf manifest reserves presets', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../ext/ograf/manifest.json', import.meta.url), 'utf8'));
  const reserved = reservedChannelIds(manifest);
  assert.equal(reserved.has('presets'), true);
  assert.equal(reserved.has('main'), false); // renderer ids are wildcards (`ograf/*/*/…`), not reserved here
});

test('channels: a request for channel/ograf/presets is refused and ograf/presets/* survives', async () => {
  const kv = fakeKv();
  kv.seed('ograf/presets/lower3', { name: 'Lower third' });
  const inst = createParams({ id: 'ograf', kv, properties: OGRAF.properties, warn: () => {} });
  const seen = [];
  inst.on('channel/ograf/*', (config, { key }) => seen.push([key.split('/')[2], config]));
  await inst.start();

  await assert.rejects(inst.request('channel/ograf/presets', { name: 'Presets' }), (err) => err.code === 'invalid' && /reserved/.test(err.message));
  await assert.rejects(inst.request('channel/ograf/presets', undefined), (err) => err.code === 'invalid');
  assert.deepEqual(seen, []); // refused before any listener runs
  assert.equal(kv.stored.has('channel/ograf/presets'), false);
  assert.deepEqual(kv.stored.get('ograf/presets/lower3'), { name: 'Lower third' }); // the collection survives
  await assert.rejects(inst.set('channel/ograf/presets', { name: 'Presets' }), (err) => err.code === 'invalid'); // the owner too
});

test('channels: a reserved record left in the storage is reported and removed, never purged with its collection', async () => {
  const kv = fakeKv();
  kv.seed('ograf/presets/lower3', { name: 'Lower third' });
  kv.seed('channel/ograf/presets', { name: 'Presets' });
  const [events, emit] = collector();
  const inst = createParams({ id: 'ograf', kv, properties: OGRAF.properties, events: emit, warn: () => {} });
  const seen = [];
  inst.on('channel/ograf/*', (config, { key }) => seen.push([key.split('/')[2], config]));
  await inst.start();
  assert.deepEqual(seen, []);
  assert.equal(kv.stored.has('channel/ograf/presets'), false);
  assert.deepEqual(kv.stored.get('ograf/presets/lower3'), { name: 'Lower third' }); // no purge of `<id>/<reserved>/**`
  assert.equal(events.length, 1);
  assert.equal(events[0].code, 'reserved');
  assert.equal(events[0].address, 'channel/ograf/presets');
});

test('channels: normal channels still work beside a reserved id', async () => {
  const kv = fakeKv();
  kv.seed('ograf/presets/lower3', { name: 'Lower third' });
  kv.seed('ograf/main/1/graphic', 'lower-third'); // a channel's parameters
  const [events, emit] = collector();
  const inst = createParams({ id: 'ograf', kv, properties: OGRAF.properties, events: emit, warn: () => {} });
  const seen = [];
  inst.on('channel/ograf/*', (config, { key, deleted }) => seen.push([key.split('/')[2], config?.name ?? null, deleted]));
  await inst.start();

  await inst.request('channel/ograf/main', { name: 'Main' });
  await inst.request('channel/ograf/presets2', { name: 'Not presets' }); // only the exact reserved id is refused
  assert.deepEqual(inst.entries('channel/ograf/').map(([key]) => key.split('/')[2]).sort(), ['main', 'presets2']);
  assert.deepEqual(seen.slice(0, 2), [
    ['main', 'Main', false],
    ['presets2', 'Not presets', false],
  ]);

  await inst.request('channel/ograf/main', undefined);
  assert.equal(kv.stored.has('ograf/main/1/graphic'), false); // a removed channel takes its parameters with it
  assert.deepEqual(kv.stored.get('ograf/presets/lower3'), { name: 'Lower third' });
  assert.equal(kv.stored.has('channel/ograf/presets2'), true); // an id that merely starts with one is fine
  assert.deepEqual(events, []);
});
