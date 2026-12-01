/**
 * Stinger planning (STROM.md ST09, PLAYOUT.md T50): the record, its validation, the cut-point rule and the take
 * plan. Pure: no hub, no NATS and no clock, so the timing rules are checked on fixed durations.
 *
 *   node --test test/playout-stinger.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createSchemas, writeProblem } from '../ext/playout/server/interface.js';
import {
  planStinger,
  STINGER_BUS_LAYER,
  STINGER_LAYER,
  stingerProducer,
  stingerRecordProblem,
  stingerRelative,
  StingerError,
} from '../ext/playout/server/stinger.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../ext/playout/manifest.json', import.meta.url), 'utf8'));
const schemas = createSchemas(manifest);

const record = (over = {}) => ({ file: 'stingers/classic.mov', ...over });
const throwsCode = (fn, code) => assert.throws(fn, (err) => err instanceof StingerError && err.code === code);

test('stinger: the reserved layer and the bus layer', () => {
  assert.equal(STINGER_LAYER, 2000);
  assert.equal(STINGER_BUS_LAYER, 10);
});

test('stinger paths: a relative path or a /files/ URL, never traversal or an absolute path', () => {
  assert.equal(stingerRelative('stingers/classic.mov'), 'stingers/classic.mov');
  assert.equal(stingerRelative('/files/stingers/classic%20a.mov'), 'stingers/classic a.mov');
  for (const bad of ['', '/etc/passwd', 'C:/clip.mov', '../clip.mov', 'a/../../clip.mov', 'a//b.mov', 'a/./b.mov']) {
    throwsCode(() => stingerRelative(bad), 400);
  }
});

test('stinger records: file is required; cutPoint, mix, layer and beneath are checked', () => {
  assert.equal(stingerRecordProblem(record()), null);
  assert.equal(stingerRecordProblem(record({ cutPoint: 500, mix: 200, layer: 9, beneath: null })), null);
  assert.equal(stingerRecordProblem(record({ beneath: { type: 'color', color: '#102030' } })), null);
  assert.equal(stingerRecordProblem(undefined), 'a stinger is an object with a "file"');
  assert.match(stingerRecordProblem({}), /needs "file"/);
  assert.match(stingerRecordProblem(record({ file: '../clip.mov' })), /files folder/);
  assert.match(stingerRecordProblem(record({ cutPoint: 1.5 })), /cutPoint/);
  assert.match(stingerRecordProblem(record({ cutPoint: -1 })), /cutPoint/);
  assert.match(stingerRecordProblem(record({ mix: -1 })), /mix/);
  assert.match(stingerRecordProblem(record({ layer: 0 })), /layer/);
  assert.match(stingerRecordProblem(record({ layer: STINGER_LAYER })), /reserved/);
  assert.match(stingerRecordProblem(record({ beneath: { type: 'media' } })), /beneath/);
  assert.match(stingerRecordProblem(record({ beneath: { type: 'gif' } })), /beneath/);
  // The removed analysis fields are not part of the record any more.
  assert.equal(writeProblem(schemas, 'playout.main.stinger', record({ layout: 'auto' })), null, 'unknown fields are ignored');
  assert.equal(writeProblem(schemas, 'playout.main.stinger', record({ beneath: null, layer: 10 })), null);
});

test('producer: a media producer whose own take is a cut', () => {
  assert.deepEqual(stingerProducer('stingers/a.mov'), { type: 'media', file: 'stingers/a.mov', transition: { style: 'cut', duration: 0, easing: 'linear' } });
});

test('plan: the middle of the clip is the default cut, on the bus layer', () => {
  const plan = planStinger(record({ beneath: { type: 'color', color: '#102030' } }), { durationMs: 2000, startedAt: 1000 });
  assert.equal(plan.durationMs, 2000);
  assert.equal(plan.cutPoint, 1000);
  assert.equal(plan.mix, 0);
  assert.equal(plan.cutAt, 2000);
  assert.equal(plan.endAt, 3000);
  assert.deepEqual(plan.transition, { style: 'cut', duration: 0, easing: 'linear' });
  assert.equal(plan.layer, STINGER_BUS_LAYER);
  assert.deepEqual(plan.beneath, { type: 'color', color: '#102030' });
  assert.equal(plan.producer.type, 'media');
  assert.deepEqual(plan.producer.transition, { style: 'cut', duration: 0, easing: 'linear' });
});

test('plan: an explicit cut point and mix are clamped to the clip', () => {
  const plan = planStinger(record({ cutPoint: 250, mix: 300 }), { durationMs: 1000, startedAt: 500 });
  assert.equal(plan.cutPoint, 250);
  assert.equal(plan.mix, 300);
  assert.deepEqual(plan.transition, { style: 'mix', duration: 300, easing: 'linear' });
  assert.equal(plan.cutAt, 750);
  assert.equal(plan.endAt, 1500);
  const clamped = planStinger(record({ cutPoint: 5000, mix: 900 }), { durationMs: 1000, startedAt: 0 });
  assert.equal(clamped.cutPoint, 999);
  assert.equal(clamped.mix, 1, 'the mix ends with the clip');
  assert.equal(planStinger(record({ layer: 9, beneath: null }), { durationMs: 1000, startedAt: 0 }).layer, 9);
  assert.equal(planStinger(record({ beneath: null }), { durationMs: 1000, startedAt: 0 }).beneath, null);
});

test('plan: a missing file path or an unknown duration is refused before anything is taken', () => {
  throwsCode(() => planStinger(record({ file: '../x.mov' }), { durationMs: 1000, startedAt: 0 }), 400);
  throwsCode(() => planStinger(record(), { durationMs: 0, startedAt: 0 }), 422);
  throwsCode(() => planStinger(record(), { startedAt: 0 }), 422);
  throwsCode(() => planStinger(record(), { durationMs: 1000 }), 422);
});
