/** Key expressions: the cases of the core (core/src/keyexpr.rs), which has the same rules, and what only JavaScript asks. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { commandIdOf, commandKey, followKey, idFrom, intersects, isFollowKey, isStateKey, isValidKey, isValidKvKey, keyKind, keyOfSet, matchKey, ownerOf, setKey } from '../public/keyexpr.js';

test('what is a key, and what a pattern', () => {
  for (const key of ['a', 'a/b', 'lyrics/index', 'media/main/live', 'a-b_c/d.e', 'a/@s', 'x'.repeat(1024)]) assert.equal(isValidKey(key), true, key);
  for (const key of ['', 'a//b', '/a', 'a/', 'a b', 'a\tb', 'a/*', 'a/**', 'a$b', 'a?b', 'a#b', 'x'.repeat(1025), null, undefined, 7]) assert.equal(isValidKey(key), false, String(key));
  for (const pattern of ['*', '**', 'a/*', 'a/**', 'a/*/c', '**/c', 'a/**/c', '**/a/**']) assert.equal(isValidKey(pattern, true), true, pattern);
  for (const pattern of ['a*', 'a/b*', '***', '**/**', 'a/**/**']) assert.equal(isValidKey(pattern, true), false, pattern);
});

test('what the hub keeps under a key: the alphabet of core/src/keyexpr.rs is_valid_kv_key', () => {
  for (const key of ['layout/worship', 'ograf/main/lower-third/data/name', 'gst/main/producer/ly=main=10=a', 'a.b/C_d-e', `a/${'x'.repeat(255)}`]) assert.equal(isValidKvKey(key), true, key);
  for (const key of ['layout/wor ship', 'layout/*', 'a/b%c', 'a/@s', 'layout/žalm', 'a/b\n', 'a/b:c', 'a//b', '/a', 'a/', '', `a/${'x'.repeat(256)}`, null, 7]) assert.equal(isValidKvKey(key), false, String(key));
});

test('a pattern matches as in the core, and never a verbatim chunk by a wildcard', () => {
  const cases = [
    ['a/*', 'a/b', true], ['a/*', 'a/b/c', false], ['a/*', 'a', false], ['a/**', 'a/b/c', true], ['a/**', 'a', true], ['**', 'x/y', true],
    ['a/**/c', 'a/c', true], ['a/**/c', 'a/b/x/c', true], ['a/**/c', 'a/b/x/d', false], ['*/b', 'a/b', true], ['a/b', 'a/b/c', false],
    ['a/**', 'a/@s', false], ['a/**', 'a/b/@m', false], ['**', 'a/@s', false], ['a/*', 'a/@s', false], ['a/**/c', 'a/@x/c', false],
    ['a/*/@m', 'a/b/@m', true], ['a/@s', 'a/@s', true], ['a/@command/*', 'a/@command/next', true], ['a/@command/**', 'a/@command/x/y', true], ['a/@command/**', 'a/@command/@x', false],
  ];
  for (const [pattern, key, want] of cases) {
    assert.equal(matchKey(pattern, key), want, `${pattern} ~ ${key}`);
    assert.equal(intersects(pattern, key), want, `a key is a pattern of one: ${pattern} ∩ ${key}`);
  }
});

test('two patterns meet exactly when some key matches both', () => {
  const chunks = ['a', 'b', '@c'];
  const keys = chunks.flatMap((x) => [x, ...chunks.flatMap((y) => [`${x}/${y}`, ...chunks.map((z) => `${x}/${y}/${z}`)])]);
  const parts = ['a', 'b', '@c', '*', '**'];
  const patterns = parts.flatMap((x) => [x, ...parts.map((y) => `${x}/${y}`)]).filter((p) => isValidKey(p, true));
  for (const p of patterns)
    for (const q of patterns) {
      const want = keys.some((key) => matchKey(p, key) && matchKey(q, key));
      assert.equal(intersects(p, q), want, `${p} ∩ ${q}`);
    }
});

test('what a key names, and who may write it', () => {
  for (const [key, kind, owner] of [
    ['lyrics/index', 'kv', 'lyrics'], ['layout/worship', 'kv', null], ['config/ext/dmx', 'kv', null], ['channel/media/main', 'kv', 'media'], ['channel/media', 'kv', null],
    ['playback/rundown/sunday.c1', 'kv', 'rundown'], ['held/media/main/volume', 'kv', 'media'],
    ['lyrics/@command/next', 'command', 'lyrics'], ['lyrics/@command/a/b', 'bus', 'lyrics'], ['lyrics/@search', 'bus', 'lyrics'], ['event/lyrics/changed', 'bus', 'event'], ['set/lyrics/index', 'bus', 'set'],
  ]) {
    assert.equal(keyKind(key), kind, key);
    assert.equal(isStateKey(key), kind === 'kv', key);
    if (kind === 'kv') assert.equal(ownerOf(key), owner, key);
  }
  assert.equal(keyOfSet(setKey('lyrics/index')), 'lyrics/index');
  assert.equal(keyOfSet('settings/x'), null);
  assert.equal(isFollowKey(followKey('dmx/effect/1', 'speed')), true);
  assert.equal(isStateKey(followKey('dmx/effect/1', 'speed')), false);
  assert.equal(commandKey('lyrics.next'), 'lyrics/@command/next');
  assert.equal(commandIdOf(commandKey('playout.cut.all')), 'playout.cut.all', 'the first dot ends the extension');
  assert.equal(commandIdOf('lyrics/next'), null);
});

test('an id from a name: plain words, never one that is taken, never too long', () => {
  assert.equal(idFrom('Žalm 23: Pán je môj pastier!'), 'zalm-23-pan-je-moj-pastier');
  assert.equal(idFrom('  —  ', [], { fallback: 'rule' }), 'rule');
  assert.equal(idFrom(null), 'id');
  assert.equal(idFrom('Song', ['song', 'song-2']), 'song-3');
  assert.equal(idFrom('2024', new Set(['layer-2024']), { numericPrefix: 'layer' }), 'layer-2024-2');
  assert.equal(idFrom('abcdef', ['abcd'], { max: 4 }), 'ab-2');
  assert.equal(idFrom('abc def', [], { max: 4 }), 'abc', 'no dash at the end');
});
