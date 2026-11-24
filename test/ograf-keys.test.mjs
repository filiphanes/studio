import assert from 'node:assert/strict';
import test from 'node:test';
import { slugify, uniqueKey } from '../ext/ograf/keys.js';

test('layer keys are stable slugs, never pure numbers', () => {
  assert.equal(slugify('Texty'), 'texty');
  assert.equal(slugify('Lead  vocals!'), 'lead-vocals');
  assert.equal(slugify('Živý text'), 'zivy-text');
  assert.equal(slugify('2024'), 'layer-2024');
  assert.equal(slugify('---'), 'layer');
});

test('duplicate names get a numbered key', () => {
  assert.equal(uniqueKey('Texty', []), 'texty');
  assert.equal(uniqueKey('Texty', ['texty']), 'texty-2');
  assert.equal(uniqueKey('Texty', ['texty', 'texty-2']), 'texty-3');
});
