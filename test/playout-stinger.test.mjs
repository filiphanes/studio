/**
 * Stinger planning (STROM.md ST09, PLAYOUT.md T50): the record, its validation, the layout and cut-point rules
 * and the take plan. Pure: no hub, no NATS and no clock, so the timing rules are checked on fixed analyses.
 *
 *   node --test test/playout-stinger.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createSchemas, writeProblem } from '../ext/playout/server/interface.js';
import {
  planStinger,
  resolveCutPoint,
  resolveStingerLayout,
  STINGER_BUS_LAYER,
  STINGER_LAYER,
  stingerProducer,
  stingerRecordProblem,
  stingerRelative,
  stingerTransform,
  StingerError,
} from '../ext/playout/server/stinger.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../ext/playout/manifest.json', import.meta.url), 'utf8'));
const schemas = createSchemas(manifest);

/** A `gst.stinger.analyze` reply (`StingerClipInfo`), override what a case cares about. */
function info(over = {}) {
  return {
    width: 1920,
    height: 1080,
    framerateNum: 50,
    framerateDen: 1,
    frames: 100,
    durationMs: 2000,
    hasAlpha: true,
    detectedLayout: 'classic',
    coverPeakMs: 700,
    coverPeak: 1,
    matteMidpointMs: null,
    matteStartMs: null,
    matteEndMs: null,
    analysisMs: 1,
    ...over,
  };
}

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

test('stinger records: file is required; layout, cutPoint, mix, layer and beneath are checked', () => {
  assert.equal(stingerRecordProblem(record()), null);
  assert.equal(stingerRecordProblem(record({ layout: 'auto', cutPoint: 500, mix: 200, layer: 9, beneath: null })), null);
  assert.equal(stingerRecordProblem(record({ beneath: { type: 'color', color: '#102030' } })), null);
  assert.equal(stingerRecordProblem(undefined), 'a stinger is an object with a "file"');
  assert.match(stingerRecordProblem({}), /needs "file"/);
  assert.match(stingerRecordProblem(record({ file: '../clip.mov' })), /files folder/);
  assert.match(stingerRecordProblem(record({ layout: 'zoom' })), /layout/);
  assert.match(stingerRecordProblem(record({ cutPoint: 1.5 })), /cutPoint/);
  assert.match(stingerRecordProblem(record({ cutPoint: -1 })), /cutPoint/);
  assert.match(stingerRecordProblem(record({ mix: -1 })), /mix/);
  assert.match(stingerRecordProblem(record({ layer: 0 })), /layer/);
  assert.match(stingerRecordProblem(record({ layer: STINGER_LAYER })), /reserved/);
  assert.match(stingerRecordProblem(record({ beneath: { type: 'media' } })), /beneath/);
  assert.match(stingerRecordProblem(record({ beneath: { type: 'gif' } })), /beneath/);
  // The manifest's schema catches the record's own types and lets a null beneath through; the backend calls
  // stingerRecordProblem for the per-type producer fields.
  assert.equal(writeProblem(schemas, 'playout.main.stinger', record({ layout: 'zoom' }))?.code, 'invalid');
  assert.equal(writeProblem(schemas, 'playout.main.stinger', record({ beneath: null, layer: 10 })), null);
});

test('layout: auto reads the analysis; classic and matte are explicit overrides', () => {
  assert.equal(resolveStingerLayout('auto', info()), 'classic');
  assert.equal(resolveStingerLayout(undefined, info({ detectedLayout: 'side_by_side' })), 'matte');
  assert.equal(resolveStingerLayout('auto', info({ detectedLayout: 'stacked' })), 'matte');
  assert.equal(resolveStingerLayout('auto', info({ detectedLayout: 'mask_only' })), 'matte');
  assert.equal(resolveStingerLayout('classic', info({ detectedLayout: 'side_by_side' })), 'classic');
  assert.equal(resolveStingerLayout('matte', info()), 'matte');
});

test('cut point: the cover peak for classic, the matte midpoint for matte, explicit wins and clamps', () => {
  assert.equal(resolveCutPoint(info(), 'classic', undefined, 2000), 700);
  assert.equal(resolveCutPoint(info({ coverPeak: 0.3, coverPeakMs: 200 }), 'classic', undefined, 2000), 1000, 'no cover: the middle');
  assert.equal(resolveCutPoint(info({ detectedLayout: 'side_by_side', matteMidpointMs: 800 }), 'matte', undefined, 2000), 800);
  assert.equal(resolveCutPoint(info({ matteMidpointMs: 800 }), 'matte', undefined, 2000), 800);
  assert.equal(resolveCutPoint(info({ matteMidpointMs: null }), 'matte', undefined, 2000), 700, 'the cover peak, then the middle');
  assert.equal(resolveCutPoint(info(), 'classic', 5000, 2000), 1999, 'inside the clip');
  assert.equal(resolveCutPoint(info(), 'classic', 0, 2000), 0);
});

test('transform: a track-matte clip crops its graphic half out, a single picture is the full frame', () => {
  assert.deepEqual(stingerTransform(info()).crop, { left: 0, top: 0, right: 0, bottom: 0 });
  assert.deepEqual(stingerTransform(info({ detectedLayout: 'side_by_side' })).crop, { left: 0, top: 0, right: 0.5, bottom: 0 });
  assert.deepEqual(stingerTransform(info({ detectedLayout: 'stacked' })).crop, { left: 0, top: 0, right: 0, bottom: 0.5 });
  const full = stingerTransform(info());
  assert.deepEqual([full.x, full.y, full.width, full.height, full.opacity], [0, 0, 1, 1, 1]);
});

test('producer: a media producer whose own take is a cut', () => {
  assert.deepEqual(stingerProducer('stingers/a.mov'), { type: 'media', file: 'stingers/a.mov', transition: { style: 'cut', duration: 0, easing: 'linear' } });
});

test('plan: a classic clip cuts at the cover peak, full frame, on the bus layer', () => {
  const plan = planStinger(record({ beneath: { type: 'color', color: '#102030' } }), info());
  assert.equal(plan.layout, 'classic');
  assert.equal(plan.detectedLayout, 'classic');
  assert.equal(plan.durationMs, 2000);
  assert.equal(plan.cutPoint, 700);
  assert.equal(plan.mix, 0);
  assert.deepEqual(plan.transition, { style: 'cut', duration: 0, easing: 'linear' });
  assert.equal(plan.layer, STINGER_BUS_LAYER);
  assert.deepEqual(plan.beneath, { type: 'color', color: '#102030' });
  assert.equal(plan.producer.type, 'media');
  assert.deepEqual(plan.producer.transition, { style: 'cut', duration: 0, easing: 'linear' });
  assert.deepEqual(plan.transform.crop, { left: 0, top: 0, right: 0, bottom: 0 });
});

test('plan: a matte clip cuts at the matte midpoint, crops its graphic half and clamps the mix', () => {
  const plan = planStinger(record({ layout: 'auto', mix: 400 }), info({ detectedLayout: 'side_by_side', durationMs: 1000, matteMidpointMs: 800 }));
  assert.equal(plan.layout, 'matte');
  assert.equal(plan.cutPoint, 800);
  assert.equal(plan.mix, 200, 'the mix ends with the clip');
  assert.deepEqual(plan.transition, { style: 'mix', duration: 200, easing: 'linear' });
  assert.deepEqual(plan.transform.crop, { left: 0, top: 0, right: 0.5, bottom: 0 });
  const stacked = planStinger(record(), info({ detectedLayout: 'stacked', matteMidpointMs: 600 }));
  assert.equal(stacked.layout, 'matte');
  assert.equal(stacked.cutPoint, 600);
  assert.deepEqual(stacked.transform.crop, { left: 0, top: 0, right: 0, bottom: 0.5 });
});

test('plan: an explicit layer and cut point are used, and a mask-only clip is refused', () => {
  const plan = planStinger(record({ layer: 9, cutPoint: 250, mix: 300 }), info());
  assert.equal(plan.layer, 9);
  assert.equal(plan.cutPoint, 250);
  assert.equal(plan.mix, 300);
  throwsCode(() => planStinger(record(), info({ detectedLayout: 'mask_only' })), 422);
  throwsCode(() => planStinger(record({ file: '../x.mov' }), info()), 400);
  throwsCode(() => planStinger(record(), undefined), 422);
  throwsCode(() => planStinger(record(), info({ durationMs: 0 })), 422);
  assert.equal(planStinger(record({ beneath: null }), info()).beneath, null);
});
