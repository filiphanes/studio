/**
 * The engine's own reader and writer (transport.js) on a hub that does not answer: a value that could not be read is not one
 * that is missing. A session over a storage in memory.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { decode, encodeJSON, JSON_ENCODING } from '@studio/payload';
import { SampleKind } from '@studio/zenoh';
import { READ_AGAIN_MS, zenohTransport } from '../transport.js';

function setup(values) {
  const hub = { answers: true, stored: new Map(Object.entries(values)), puts: [], sets: [] };
  const sampleOf = ([key, value]) => ({ keyexpr: () => key, kind: () => SampleKind.PUT, payload: () => ({ toBytes: () => encodeJSON(value) }), encoding: () => JSON_ENCODING, timestamp: () => undefined });
  const timeout = { payload: () => ({ toBytes: () => new TextEncoder().encode('Timeout') }), encoding: () => 'text/plain' };
  const session = {
    get: async (key, { payload, parameters, handler: [onReply, onDone] }) => {
      if (key.startsWith('set/')) hub.sets.push([key, decode(payload, JSON_ENCODING), parameters]);
      const found = [...hub.stored].filter(([k]) => k === key || (key.endsWith('/*') && k.startsWith(key.slice(0, -1))));
      for (const reply of hub.answers ? found.map(sampleOf) : [timeout]) onReply({ result: () => reply });
      onDone();
    },
    put: async (key, data) => hub.puts.push([key, decode(data, JSON_ENCODING)]),
    declareSubscriber: async () => ({ undeclare: async () => {} }),
  };
  const transport = zenohTransport();
  transport.attach(session);
  return { hub, transport, session };
}
const turn = () => new Promise((r) => setImmediate(r));

test('a stored value that cannot be read rejects; a key with no value, or a stream that nobody answers for, is undefined', async () => {
  const { hub, transport } = setup({ 'media/main/volume': 0.5 });
  assert.equal(await transport.get('media/main/volume'), 0.5);
  assert.equal(await transport.get('media/main/none'), undefined);
  hub.answers = false;
  await assert.rejects(transport.get('media/main/volume'), /media\/main\/volume could not be read: Timeout/);
  assert.equal(await transport.get('dmx/@frame'), undefined);
  transport.detach();
  await assert.rejects(transport.get('media/main/volume'), /offline/);
});

test('one field of a document is written into what the hub has, or not at all', async () => {
  const { hub, transport } = setup({ 'timer/onair': { name: 'On air', left: 5, on: false } });
  const errors = [];
  const put = transport.pub('timer/onair', { path: 'on', onError: (err) => errors.push(err.message) });
  hub.answers = false;
  put(true);
  await turn();
  assert.deepEqual(hub.puts, [], 'the other fields would be gone');
  assert.equal(errors.length, 1);
  hub.answers = true;
  put(true);
  await turn();
  assert.deepEqual(hub.puts, [['timer/onair', { name: 'On air', left: 5, on: true }]]);
  assert.equal(errors.length, 1);
});

test('the rules are read again until all of them have come', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, transport } = setup({ 'logic/rule/a': { name: 'A' } });
  hub.answers = false;
  const seen = [];
  const off = transport.sub('logic/rule/*', (value, key) => seen.push([key, value]));
  await turn();
  assert.deepEqual(seen, []);
  hub.answers = true;
  t.mock.timers.tick(READ_AGAIN_MS);
  await turn();
  assert.deepEqual(seen, [['logic/rule/a', { name: 'A' }]]);
  t.mock.timers.tick(READ_AGAIN_MS * 5);
  await turn();
  assert.equal(seen.length, 1, 'and then no more');
  off();
});
