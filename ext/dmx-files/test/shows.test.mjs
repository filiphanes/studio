/**
 * server/shows.js against DMX Lighting's real manifest: which keys a show holds, and the order a load writes in.
 *
 *   node --test ext/dmx-files/test/shows.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { plan, rank, recordsOf, savable, snapshot, validName } from '../server/shows.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../../dmx/manifest.json', import.meta.url), 'utf8'));

test('a show holds the writable, persisted keys only', () => {
  const keep = savable(manifest);
  for (const k of ['dmx/family/1', 'dmx/cue/1/2.5', 'dmx/cuelist/1/current', 'dmx/gm', 'dmx/interface/3', 'dmx/scenery/1', 'dmx/timecode/source']) assert.ok(keep(k), k);
  for (const k of ['dmx/status', 'dmx/cuelist/1/live', 'dmx/timecode/live', 'dmx/timecode/position', 'dmx/programmer/1/0/2', 'dmx/fixture', 'dmx/family/1/x', 'other/family/1']) {
    assert.ok(!keep(k), k);
  }
});

test('snapshot: format 1, keys without dmx/, dependency order', () => {
  const stored = new Map([
    ['dmx/cue/1/1', { name: 'a' }],
    ['dmx/status', { compiled: true }],
    ['dmx/family/1', { name: 'Dimmers' }],
    ['dmx/cuelist/1/current', 1],
    ['dmx/cuelist/1', { name: 'Main' }],
    ['dmx/programmer/1/0/1', 0.5],
  ]);
  const doc = snapshot(stored, manifest);
  assert.equal(doc.format, 1);
  assert.deepEqual(Object.keys(doc.records), ['family/1', 'cuelist/1', 'cue/1/1', 'cuelist/1/current']);
});

test('plan: deletes dependents first, writes in rank order, skips equal values and foreign keys', () => {
  const stored = new Map([
    ['dmx/family/1', { name: 'Dimmers', blend: 'htp', reactGm: true }],
    ['dmx/family/9', { name: 'Old' }],
    ['dmx/fixture/9', { name: 'Old' }],
    ['dmx/cue/9/1', { name: 'Old' }],
    ['dmx/status', { compiled: true }],
  ]);
  const records = {
    'cuelist/1/current': 1,
    'cue/1/1': { name: 'half' },
    'cuelist/1': { name: 'Main' },
    'family/1': { reactGm: true, blend: 'htp', name: 'Dimmers' },
    status: { compiled: false },
  };
  const { deletes, puts, skipped } = plan(stored, records, manifest);
  assert.deepEqual(deletes, ['dmx/cue/9/1', 'dmx/fixture/9', 'dmx/family/9']);
  assert.deepEqual(puts.map(([k]) => k), ['dmx/cuelist/1', 'dmx/cue/1/1', 'dmx/cuelist/1/current']);
  assert.deepEqual(skipped, ['dmx/status']);
  assert.ok(rank('dmx/family/1') < rank('dmx/channel-type/1') && rank('dmx/channel-type/1') < rank('dmx/fixture-type/1'));
});

test('recordsOf refuses what is not a show file; names', () => {
  assert.deepEqual(recordsOf({ format: 1, records: { gm: 1 } }), { gm: 1 });
  for (const bad of [null, {}, { format: 2, records: {} }, { format: 1, records: [] }]) assert.throws(() => recordsOf(bad), (e) => e.code === 'invalid');
  assert.ok(validName('my show_1.v2'));
  for (const bad of ['', '.hidden', 'a/b', 'x'.repeat(65), 7]) assert.ok(!validName(bad), String(bad));
});
