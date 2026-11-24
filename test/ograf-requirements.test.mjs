import assert from 'node:assert/strict';
import test from 'node:test';
import { numberMatches, requirementMatches, requirementsMet, sourceWarnings } from '../ext/ograf/requirements.js';

const renderer = { width: 1920, height: 1080, frameRate: 50, renderType: 'realtime' };

test('number constraints honour exact/min/max and ignore ideal', () => {
  assert.equal(numberMatches({ exact: 50 }, 50), true);
  assert.equal(numberMatches({ exact: 50 }, 25), false);
  assert.equal(numberMatches({ min: 25, max: 60 }, 50), true);
  assert.equal(numberMatches({ min: 25, max: 60 }, 24), false);
  assert.equal(numberMatches({ min: 25, max: 60 }, 61), false);
  assert.equal(numberMatches({ ideal: 60 }, 25), true);
  assert.equal(numberMatches({}, 25), true);
});

test('renderRequirements are alternatives, each entry a conjunction', () => {
  const manifest = {
    renderRequirements: [
      { resolution: { width: { exact: 4096 }, height: { exact: 2160 } }, frameRate: { exact: 50 } },
      { resolution: { width: { exact: 1920 }, height: { exact: 1080 } }, frameRate: { exact: 50 } },
    ],
  };
  assert.equal(requirementsMet(manifest, renderer), true);
  assert.equal(requirementMatches(manifest.renderRequirements[0], renderer), false);
  assert.equal(requirementMatches(manifest.renderRequirements[1], renderer), true);
  assert.equal(requirementsMet({ renderRequirements: [{ frameRate: { min: 60 } }] }, renderer), false);
  assert.equal(requirementsMet({}, renderer), true);
});

test('internet and engine constraints are checked', () => {
  assert.equal(requirementMatches({ accessToPublicInternet: { exact: true } }, { ...renderer, accessToPublicInternet: true }), true);
  assert.equal(requirementMatches({ accessToPublicInternet: { exact: false } }, { ...renderer, accessToPublicInternet: true }), false);
  assert.equal(requirementMatches({ engine: [{ type: 'CEF', version: { min: '139' } }] }, { ...renderer, engine: { type: 'CEF', version: 140 } }), true);
  assert.equal(requirementMatches({ engine: [{ type: 'CEF', version: { min: '139' } }] }, { ...renderer, engine: { type: 'CEF', version: 138 } }), false);
});

test('source warnings report render type and unmet requirements', () => {
  assert.deepEqual(sourceWarnings({ supportsRealTime: true, supportsNonRealTime: false }, renderer), []);
  assert.deepEqual(sourceWarnings({ supportsRealTime: false, supportsNonRealTime: true }, renderer), [{ code: 'renderType', type: 'realtime' }]);
  assert.deepEqual(sourceWarnings({ supportsRealTime: true, supportsNonRealTime: true }, { ...renderer, renderType: 'non-realtime' }), []);
  assert.deepEqual(
    sourceWarnings({ supportsRealTime: true, supportsNonRealTime: false }, { ...renderer, renderType: 'non-realtime' }),
    [{ code: 'renderType', type: 'non-realtime' }],
  );
  assert.deepEqual(sourceWarnings({ supportsRealTime: true, renderRequirements: [{ frameRate: { exact: 25 } }] }, renderer), [{ code: 'requirements' }]);
});
