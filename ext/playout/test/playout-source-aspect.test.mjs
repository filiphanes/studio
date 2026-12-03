/**
 * The shared source-aspect helper: a producer's shape from its record, before the engine reports caps.
 *
 *   node --test ext/playout/test/playout-source-aspect.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceAspect } from '../source-aspect.js';

test('a text input keeps its frame aspect before it is live', () => {
  const aspect = sourceAspect(
    { type: 'input', input: 'card' },
    { input: () => ({ kind: 'text', width: 1280, height: 720 }) },
  );
  assert.equal(aspect, 16 / 9);
});
