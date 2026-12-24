/**
 * The contribution point `playout.sampler`: which samplers run for the records of another extension, what they read, and
 * that an input runs while one reads it.
 *
 *   node --test ext/playout/test/playout-samplers.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { matchKey } from '../../../public/keyexpr.js';
import { createDerive, desiredKeys } from '../server/derive.js';
import { createSamplers, entriesOf, samplerOf } from '../server/samplers.js';

const DMX = JSON.parse(fs.readFileSync(new URL('../../dmx/manifest.json', import.meta.url), 'utf8'));
const settle = () => new Promise((r) => setTimeout(r, 5));

/** A KV that delivers on the next microtask, like the host's. */
function fakeKv() {
  const store = new Map();
  const watchers = new Set();
  const put = (key, value) => {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
    for (const w of watchers) if (matchKey(w.pattern, key)) queueMicrotask(() => watchers.has(w) && w.fn(key, value));
  };
  return {
    watchers,
    put,
    watch(pattern, fn) {
      const w = { pattern, fn };
      watchers.add(w);
      const off = () => watchers.delete(w);
      off.ready = Promise.resolve().then(() => {
        for (const [k, v] of store) if (matchKey(pattern, k)) fn(k, v);
      });
      return off;
    },
  };
}

const area = { fixture: 2, x: 0.25, y: 0, width: 0.5, height: 1, columns: 8, rows: 1, reverse: false };
const effect = (colors) => ({ name: 'Wall', master: 0, speedHz: 1, rows: [], ...(colors ? { colors: { source: 'main', frameRate: 25, gamma: 1, tones: 0, areas: [area], ...colors } } : {}) });

test('what an extension asks for becomes a sampler of a channel or an input', () => {
  const [entry, ...more] = entriesOf('dmx', DMX);
  assert.equal(more.length, 0);
  assert.deepEqual(samplerOf(entry, '3', effect({}).colors), {
    id: 'px=dmx=effect=3',
    target: { kind: 'channel', channel: 'main', path: 'main' },
    spec: { id: 'px=dmx=effect=3', owner: 'playout', source: 'ch=main', frames: 'dmx/effect/3/@rgb', rate: 25, areas: [{ x: 0.25, y: 0, width: 0.5, height: 1, columns: 8, rows: 1 }] },
  });
  assert.equal(samplerOf(entry, '3', effect({ source: 'input/cam1' }).colors).spec.source, 'prod=in=cam1');
  for (const none of [undefined, effect({ areas: [] }).colors, effect({ source: '' }).colors, effect({ source: 'main/2' }).colors, effect({ source: 'a b' }).colors]) assert.equal(samplerOf(entry, '3', none), null);
  assert.equal(samplerOf(entry, '3', effect({ frameRate: 500 }).colors).spec.rate, 60);
  const palette = samplerOf(entry, '3', effect({ tones: 5, fade: 1.5 }).colors).spec;
  assert.deepEqual([palette.fade, palette.areas], [1.5, [{ x: 0.25, y: 0, width: 0.5, height: 1, colors: 5 }]], 'the most common tones, not cells');
  const open = effect({ areas: [[0, 1], [1, 0], [3, 0], [0, 2], [0, 0], [8, 1], [0, 1]].map(([columns, rows]) => ({ ...area, columns, rows })) }).colors;
  const cut = samplerOf(entry, '3', open, [10, 5, 6, 8, 7, 8]).spec.areas.map((a) => [a.columns, a.rows]);
  assert.deepEqual(cut, [[10, 1], [1, 5], [3, 2], [4, 2], [7, 1], [8, 1], [1, 1]], 'cells that the extension counts');

  assert.deepEqual(entriesOf('x', { contributes: { 'playout.sampler': { a: { address: 'x/one' , frames: 'x/{id}/@rgb' }, b: { address: 'x/{id}' }, c: 'no', d: { address: 'x/{id}', on: 7, frames: 'x/{id}/@rgb' } } } }), []);
  assert.deepEqual(entriesOf('x', {}), []);
});

test('it runs while its record is on, and changes with it', async () => {
  const kv = fakeKv();
  let changes = 0;
  const samplers = createSamplers({ kv, onChange: () => changes++ });
  kv.put('dmx/effect/3', effect({ source: 'input/cam1' }));
  kv.put('dmx/effect/3/live', { running: true, cycles: 0, at: 0, speedHz: 1 });
  kv.put('catalog/dmx', { id: 'dmx', admitted: true, manifest: DMX });
  kv.put('catalog/other', { id: 'other', admitted: false });
  const off = samplers.watch();
  await off.ready;
  assert.deepEqual(samplers.running().map((s) => s.id), ['px=dmx=effect=3'], 'what runs when playout starts is known at once');
  assert.deepEqual(samplers.inputs(), ['cam1']);
  const at = changes;
  const put = async (key, value) => (kv.put(key, value), await settle(), changes);
  assert.equal(await put('dmx/effect/3/live', { running: true, cycles: 5, at: 9, speedHz: 1 }), at, 'the same samplers: nothing to do');
  assert.equal(await put('dmx/effect/4', effect({})), at, 'one that is stopped costs nothing');
  assert.equal(await put('dmx/effect/4/live', { running: true }), at + 1);
  assert.deepEqual(samplers.running().map((s) => s.spec.source).sort(), ['ch=main', 'prod=in=cam1']);
  assert.equal(await put('dmx/effect/3', effect({ source: 'input/cam1', areas: [{ ...area, x: 0.5 }] })), at + 2);
  assert.equal(await put('dmx/effect/3/live', { running: false }), at + 3);
  assert.deepEqual(samplers.inputs(), []);
  assert.equal(await put('dmx/effect/4', undefined), at + 4);
  assert.deepEqual(samplers.running(), []);

  await put('dmx/effect/3/live', { running: true });
  assert.equal(samplers.running().length, 1);
  await put('catalog/dmx', undefined);
  assert.deepEqual(samplers.running(), [], 'gone with its extension');
  assert.deepEqual([...kv.watchers].map((w) => w.pattern), ['catalog/*']);
  await put('catalog/dmx', { id: 'dmx', admitted: true, manifest: DMX });
  assert.equal(samplers.running().length, 1);
  off();
  assert.equal(kv.watchers.size, 0);
});

test('derive writes the sampler of a channel or an input that is there, and removes it', async () => {
  const [entry] = entriesOf('dmx', DMX);
  const snapshot = new Map([
    ['channel/playout/main', { value: { name: 'Main', width: 1280, height: 720, fps: 25 } }],
    ['playout/input/cam1', { value: { name: 'Cam 1', kind: 'stream', uri: 'srt://127.0.0.1:9001', mode: 'caller' } }],
  ]);
  const samplers = ['main', 'input/cam1', 'nowhere', 'input/gone'].map((source, i) => samplerOf(entry, String(i + 1), effect({ source }).colors));
  const { entries } = desiredKeys(snapshot, { activeInputs: ['cam1'], samplers });
  const own = [...entries.keys()].filter((k) => k.startsWith('gst/sampler/'));
  assert.deepEqual(own, ['gst/sampler/px=dmx=effect=1', 'gst/sampler/px=dmx=effect=2']);
  assert.ok(entries.has('gst/producer/in=cam1'), `its input runs: ${[...entries.keys()]}`);

  const store = new Map();
  let writes = 0;
  const kv = {
    keys: async (p) => [...store.keys()].filter((k) => matchKey(p, k)),
    get: async (k) => store.get(k),
    put: async (k, v) => (writes++, store.set(k, v)),
    write: async (k, v) => (writes++, store.set(k, v)),
    delete: async (k) => store.delete(k),
    remove: async (k) => store.delete(k),
    set: async (k, v) => (writes++, store.set(k, v)),
  };
  const derive = createDerive(kv, {});
  await derive.sync(snapshot, { samplers });
  assert.equal(store.get('gst/sampler/px=dmx=effect=1').owner, 'playout');
  const n = writes;
  await derive.sync(snapshot, { samplers });
  assert.equal(writes, n, 'the same again writes nothing');
  await derive.sync(snapshot, { samplers: [] });
  assert.deepEqual([...store.keys()].filter((k) => k.startsWith('gst/sampler/')), []);
});
