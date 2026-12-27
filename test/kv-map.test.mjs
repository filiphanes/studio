/** `kv.map` (public/kv.js followMap): the values under a pattern as a Map, by what its wildcards stand for. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { followMap } from '../public/kv.js';

/** A watch whose samples the test sends. */
function fakeWatch() {
  let send = null;
  const watch = (_pattern, fn) => {
    send = fn;
    return Object.assign(() => (send = null), { ready: Promise.resolve() });
  };
  return { watch, send: (...sample) => send?.(...sample) };
}

test('kv.map: an entry is named by the wildcards, and a deleted key leaves the Map', () => {
  for (const [pattern, key, id] of [
    ['channel/media/*', 'channel/media/main', 'main'],
    ['channel/**', 'channel/media/main', 'media/main'],
    ['midi/*/status', 'midi/stage-left/status', 'stage-left'],
    ['ext/*/*', 'ext/gst/mac', 'gst/mac'],
    ['demo/**/on', 'demo/a/b/on', 'a/b'],
  ]) {
    const { watch, send } = fakeWatch();
    const seen = [];
    const map = followMap(watch, pattern, (...change) => seen.push(change));
    send(key, { n: 1 }, { initial: true });
    assert.deepEqual([...map], [[id, { n: 1 }]], pattern);
    send(key, undefined, { initial: false });
    assert.equal(map.size, 0, 'the same entry the second time');
    assert.deepEqual(seen, [[id, { n: 1 }, { initial: true }], [id, undefined, { initial: false }]]);
    map.stop();
    send(key, { n: 2 }, {});
    assert.equal(map.size, 0, 'nothing after stop');
  }
  assert.throws(() => followMap(fakeWatch().watch, 'demo/level'), /one key/);
});
