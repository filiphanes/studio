/**
 * canon() (ext/playout/server/canon.js): the canonical JSON the derive step and the layer machine compare
 * records by. It must equal JSON.stringify of a key-sorted copy for every JSON-like value.
 *
 *   node test/run.mjs ext/playout/test/playout-canon.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { canon } from '../server/canon.js';

/** The reference: a key-sorted copy, then JSON.stringify (the definition canon.js used to run). */
function reference(value) {
  const sorted = (v) => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v == null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v).sort().map((key) => [key, sorted(v[key])]));
  };
  return JSON.stringify(sorted(value));
}

test('canon sorts keys at every depth and keeps array order', () => {
  assert.equal(canon({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(canon({ a: 1, b: 2 }), canon({ b: 2, a: 1 }));
});

test('canon follows JSON for the values JSON drops or rewrites', () => {
  const cases = [
    undefined,
    null,
    0,
    -0,
    1e21,
    1.5e-7,
    NaN,
    Infinity,
    '',
    'é "q" \\ \n  ',
    true,
    [],
    {},
    [undefined, () => 1, Symbol('s'), NaN],
    { a: undefined, b: () => 1, c: Symbol('s'), d: null, 10: 1, 2: 2, é: 3 },
  ];
  for (const value of cases) assert.equal(canon(value), reference(value), `canon(${String(reference(value))})`);
});

test('canon matches the reference on random records', () => {
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const leaves = () => [null, true, false, rand() * 1e6 - 5e5, Math.floor(rand() * 100), `s${Math.floor(rand() * 50)}`, undefined];
  const gen = (depth) => {
    const r = rand();
    if (depth > 3 || r < 0.3) {
      const choices = leaves();
      return choices[Math.floor(rand() * choices.length)];
    }
    if (r < 0.6) return Array.from({ length: Math.floor(rand() * 5) }, () => gen(depth + 1));
    const out = {};
    for (let i = Math.floor(rand() * 6); i > 0; i -= 1) out[`k${Math.floor(rand() * 20)}`] = gen(depth + 1);
    return out;
  };
  for (let i = 0; i < 2000; i += 1) {
    const value = gen(0);
    assert.equal(canon(value), reference(value));
  }
});
