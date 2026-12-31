/** The node that playout drives (node.js): its code names the engine's keys without the node, whatever it does with them. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeKv } from '../node.js';

test("a node's KV client has every key on the wire with the node, and gives it back without", async () => {
  const wire = 'gst/out/producer/a';
  const asked = [];
  const at = (answer) => (key, ...rest) => (asked.push(key), rest.find((arg) => typeof arg === 'function')?.(wire, 1), answer);
  const map = (value) => new Map([[wire, value], ['config/x', value]]);
  const kv = nodeKv({ fetch: at(1), fetchEntry: at({ value: 1 }), fetchAll: at(map(1)), fetchEntries: at(map({ value: 1 })), keys: at([wire, 'config/x']), watch: at(), map: at('a map'), put: at(), delete: at() }, 'out');
  const local = 'gst/producer/a';

  assert.equal(await kv.fetch(local), 1);
  assert.deepEqual(await kv.fetchEntry(local), { value: 1 });
  assert.deepEqual([...(await kv.fetchAll('gst/producer/*'))], [[local, 1], ['config/x', 1]]);
  assert.deepEqual([...(await kv.fetchEntries('gst/producer/*'))], [[local, { value: 1 }], ['config/x', { value: 1 }]]);
  assert.deepEqual(await kv.keys('gst/producer/*'), [local, 'config/x']);
  const seen = [];
  kv.watch('gst/producer/*', (key, value) => seen.push([key, value]));
  assert.deepEqual(seen, [[local, 1]]);
  assert.equal(kv.map('gst/producer/*', () => {}), 'a map'); // by what the wildcards stand for, so without the node anyway
  await kv.put(local, 1);
  await kv.delete(local);
  assert.deepEqual(asked, [wire, wire, ...Array(5).fill('gst/out/producer/*'), wire, wire]);

  asked.length = 0;
  await kv.fetch('config/playout/node');
  assert.deepEqual(asked, ['config/playout/node'], 'other keys are as they are');
});
