/** Quick edits of a panel while their echoes come back (watch.js):  node test/run.mjs ext/rundown/test/watch.test.mjs */
import assert from 'node:assert/strict';
import test from 'node:test';
import { cueKey, listKey } from '../store.js';
import { rundownKeys } from '../watch.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** A KV whose answers and echoes come when the test says so. */
async function start() {
  const replies = [];
  let echo;
  const send = (key, value) => new Promise((resolve, reject) => replies.push({ ok: (stored, revision) => resolve({ ok: true, value: stored, revision }), fail: reject, key, value }));
  const kv = { put: send, delete: (key) => send(key), watch: (_pattern, fn) => ((echo = fn), Object.assign(() => {}, { ready: Promise.resolve() })) };
  const keys = rundownKeys(kv);
  const seen = [];
  keys.watch((lists) => seen.push(lists[0].items.map((c) => (c.parent ? `${c.parent}/` : '') + c.id).join(' ')));
  const say = (id, value, revision) => echo(id ? cueKey('l', id) : listKey('l'), value, { revision });
  say('', { name: 'L' }, 1);
  say('a', { order: 1, actions: [] }, 2);
  say('g', { order: 2, group: 'step', actions: [] }, 3);
  say('b', { order: 3, actions: [] }, 4);
  await tick();
  assert.deepEqual(seen.splice(0), ['a g b']);
  return { keys, replies, say, seen };
}
const A = { order: 4, actions: [] };
const B = { order: 1, parent: 'g', actions: [] };

test('the echo of one edit does not take back the next one, which is on its way', async () => {
  const { keys, replies, say, seen } = await start();
  const edits = [keys.write(cueKey('l', 'a'), { order: 4 }), keys.write(cueKey('l', 'b'), { order: 1, parent: 'g' })];
  say('a', A, 5);
  replies[0].ok(A, 5);
  await tick();
  assert.deepEqual(seen, [], 'nothing between the two');
  replies[1].ok(B, 6);
  await Promise.all(edits);
  await tick();
  assert.deepEqual(seen, ['g g/b a'], 'the answer counts before its echo is here');
  say('b', B, 6);
  say('b', { order: 3, actions: [] }, 4);
  await tick();
  assert.equal(seen.length, 1, 'neither the echo nor an older value changes it');
});

test('several writes held together are one edit; what others changed meanwhile comes after it, also when it fails', async () => {
  const { keys, replies, say, seen } = await start();
  const edit = keys.hold(async () => {
    await keys.write(cueKey('l', 'a'), { order: 4 });
    await keys.write(cueKey('l', 'b'), { order: 1, parent: 'g' });
  });
  replies[0].ok(A, 5);
  await tick();
  say('c', { order: 9, actions: [] }, 6);
  await tick();
  assert.deepEqual(seen, []);
  replies[1].fail(new Error('offline'));
  await assert.rejects(edit, /offline/);
  assert.deepEqual(seen, ['g b a c']);
  say('c', undefined, 7);
  await tick();
  assert.equal(seen.at(-1), 'g b a');
});
