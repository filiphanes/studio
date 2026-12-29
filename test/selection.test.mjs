/** Pure tests for public/selection.js: what is current, what is remembered, and what a reload of the page finds again. */
import assert from 'node:assert/strict';
import test from 'node:test';

const kept = new Map();
Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) } });
let page = 0;
/** The module as a newly loaded page has it. */
const load = () => import(`../public/selection.js?page=${++page}`);

const cue = { kind: 'dmx.cue', id: '1/2', cuelist: 1, cue: 2 };
const fixtures = { kind: 'dmx.fixture', id: 3, ids: [3, 4], parts: { 4: [1] } };
const layer = { kind: 'playout.layer', channel: 'main', id: 10 };

test('the last item of every extension and kind stays beside the current one', async () => {
  const s = (await load()).selectionFor('memory');
  const heard = [];
  s.on((item, { ext }) => heard.push(`${ext}: ${item.kind}`));
  s.set(fixtures);
  s.set(cue);
  s.set(layer);
  assert.deepEqual([s.get().kind, s.get('dmx').kind, s.get('dmx.fixture').ids, s.get('rundown').kind], ['playout.layer', 'dmx.cue', [3, 4], null]);
  s.clear('dmx.fixture');
  assert.deepEqual([s.get().kind, s.get('dmx').kind, s.get('dmx.fixture').kind], ['playout.layer', 'dmx.cue', null], 'a kind goes alone');
  s.clear('dmx');
  assert.deepEqual([s.get().kind, s.get('dmx').kind, s.get('dmx.cue').kind], ['playout.layer', null, null], 'an extension with all its kinds');
  s.clear();
  assert.equal(s.get().kind, null);
  s.clear();
  assert.deepEqual(heard, ['dmx: dmx.fixture', 'dmx: dmx.cue', 'playout: playout.layer', 'dmx: playout.layer', 'dmx: playout.layer', 'playout: null'], 'one call for each change');
});

test('clearing the kind that is current leaves nothing of its extension selected', async () => {
  const s = (await load()).selectionFor('current');
  s.set(cue);
  s.set(fixtures);
  s.clear('dmx.fixture');
  assert.deepEqual([s.get().kind, s.get('dmx').kind, s.get('dmx.cue').cue], [null, null, 2]);
});

test('an item may bring another one that is remembered, in one change', async () => {
  const s = (await load()).selectionFor('beside');
  let calls = 0;
  s.on(() => calls++);
  s.set({ kind: 'dmx.effect', id: 3, areas: [0] }, fixtures);
  assert.deepEqual([s.get().kind, s.get('dmx').kind, s.get('dmx.fixture').ids, calls], ['dmx.effect', 'dmx.effect', [3, 4], 1]);
});

test('an item that is noted is remembered, not selected', async () => {
  const s = (await load()).selectionFor('noted');
  const heard = [];
  s.set(layer);
  s.on((item, { ext }) => heard.push([item.kind, ext]));
  s.note({ kind: 'media.player', channel: 'foyer' });
  assert.deepEqual([s.get().kind, s.get('media.player').channel, heard], ['playout.layer', 'foyer', [['playout.layer', 'media']]]);
});

test('a reload of the page finds the selection of each layout again', async () => {
  const before = (await load()).selectionFor('layout:a');
  before.set(fixtures);
  before.set(cue);
  before.set(layer);
  before.clear('playout');
  const { selectionFor } = await load();
  const after = selectionFor('layout:a');
  assert.deepEqual([after.get().kind, after.get('dmx'), after.get('dmx.fixture')], [null, before.get('dmx'), before.get('dmx.fixture')]);
  assert.deepEqual(after.get('dmx.fixture').parts, { 4: [1] });
  assert.equal(selectionFor('layout:b').get('dmx').kind, null, 'another layout has its own');
  after.set(cue);
  assert.equal((await load()).selectionFor('layout:a').get().kind, 'dmx.cue');
});

test('what cannot be read is no selection', async () => {
  for (const text of ['{', 'null', '[]', '{"current":{"kind":"x"},"last":[["dmx",null],["dmx",5]]}']) {
    kept.set('studio.selection.broken', text);
    const s = (await load()).selectionFor('broken');
    assert.deepEqual([s.get().kind, s.get('dmx').kind], [null, null], text);
    s.set(cue);
    assert.equal(s.get('dmx').cue, 2);
  }
});
