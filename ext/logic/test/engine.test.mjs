/**
 * The Logic engine (ext/logic/backend.js createLogicEngine) on an in-memory transport: what counts as a change. A
 * stored value is a state, so only its newest value matters; a message on a stream may be a button, so a rule that acts
 * once looks at every one. The same through a real hub is in logic.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogicEngine } from '../backend.js';

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

/** An engine and what it wrote: `send(key, value)` delivers one sample, `values` answers a get. */
function start(options) {
  const subs = new Map(); // key → Set<fn>
  const values = new Map();
  const writes = []; // [key, value]
  const errors = [];
  const transport = {
    sub(key, fn) {
      const set = subs.get(key) ?? subs.set(key, new Set()).get(key);
      set.add(fn);
      return () => set.delete(fn);
    },
    get: async (key) => values.get(key),
    pub: (key) => (value) => void writes.push([key, value]),
    serve: () => () => {},
  };
  const engine = createLogicEngine(transport, { onError: (id, err) => errors.push(`${id}: ${err.message}`), ...options });
  return {
    engine,
    values,
    errors,
    send: (key, value) => subs.get(key)?.forEach((fn) => fn(value, key)),
    /** What was written since the last call. */
    written: () => writes.splice(0),
    async rule(id, record) {
      engine.setRule(id, { name: id, enabled: true, ...record });
      await turn();
    },
  };
}
const GO = 'probe/@command/go';
const go = (value) => [GO, value];

test('logic engine: each message of a stream is one, also the same value again', async () => {
  const { rule, send, written } = start();
  await rule('button', { once: true, in: { b: 'probe/@button' }, then: [{ to: GO, value: 1 }] });
  send('probe/@button', null); // no value at all, such as an OSC /go without arguments
  await turn();
  send('probe/@button', null);
  await turn();
  assert.deepEqual(written(), [go(1), go(1)]);

  // Three in one turn are three, in order.
  await rule('each', { once: true, in: { n: 'probe/@n' }, then: [{ to: GO, from: 'n' }] });
  for (const n of [5, 5, 6]) send('probe/@n', n);
  await turn();
  assert.deepEqual(written(), [go(5), go(5), go(6)]);
});

test('logic engine: a press is seen although its release came in the same turn', async () => {
  const { rule, send, written, engine } = start();
  await rule('pad', { once: true, in: { pad: 'probe/@pad' }, when: { all: [{ formula: 'pad > 0' }] }, then: [{ to: GO, from: 'pad' }] });
  for (const v of [100, 0, 90, 0]) send('probe/@pad', v);
  await turn();
  assert.deepEqual(written(), [go(100), go(90)]);
  assert.equal(engine.status().rules.pad.met, false);

  // A level that stays over its threshold became so once, however often it is sent.
  for (const v of [80, 80, 85]) send('probe/@pad', v);
  await turn();
  send('probe/@pad', 85);
  await turn();
  assert.deepEqual(written(), [go(80)]);
});

test('logic engine: a message is read with the other sources as they stand', async () => {
  const { rule, send, written, values } = start();
  values.set('probe/bank', 2);
  await rule('banked', { once: true, in: { pad: 'probe/@pad', shift: ['probe/@shift', 0], bank: 'probe/bank' }, when: { all: [{ formula: 'pad > 0' }] }, then: [{ to: GO, formula: 'pad + shift + bank' }] });
  send('probe/@shift', 10);
  send('probe/@pad', 1);
  send('probe/@pad', 0);
  send('probe/@shift', 0);
  send('probe/@pad', 1);
  await turn();
  assert.deepEqual(written(), [go(13), go(3)], 'shift was held at the first press and not at the second');

  // A press counts while a stored source has no value; that value's arrival is no change.
  await rule('unset', { once: true, in: { pad: 'probe/@pad', later: 'probe/later' }, then: [{ to: 'probe/hit', value: true }] });
  send('probe/@pad', 1);
  await turn();
  assert.deepEqual(written().filter(([key]) => key === 'probe/hit'), [['probe/hit', true]]);
  send('probe/later', 1);
  await turn();
  assert.deepEqual(written(), []);
  send('probe/later', 1); // a stored value written again is the same state
  await turn();
  assert.deepEqual(written(), []);
  send('probe/later', 2);
  await turn();
  assert.deepEqual(written(), [['probe/hit', true]]);
});

test('logic engine: nothing fires for what was there before the rule', async () => {
  const { rule, send, written, values } = start();
  values.set('probe/@served', 1); // another rule's stream answers with its last value
  await rule('served', { once: true, in: { v: 'probe/@served' }, then: [{ to: GO, from: 'v' }] });
  assert.deepEqual(written(), []);
  send('probe/@served', 1);
  await turn();
  assert.deepEqual(written(), [go(1)]);

  // A second rule on a stream that has had messages.
  await rule('late', { once: true, in: { v: 'probe/@served' }, then: [{ to: 'probe/late', from: 'v' }] });
  assert.deepEqual(written(), []);

  // A disabled rule misses them for good.
  await rule('off', { enabled: false, once: true, in: { v: 'probe/@served' }, then: [{ to: 'probe/off', from: 'v' }] });
  send('probe/@served', 2);
  await turn();
  await rule('off', { once: true, in: { v: 'probe/@served' }, then: [{ to: 'probe/off', from: 'v' }] });
  assert.deepEqual(written(), [go(2), ['probe/late', 2]]);
});

test('logic engine: rules that follow take the newest value, and rules feed each other by streams', async () => {
  const { rule, send, written } = start();
  await rule('follow', { in: { v: 'probe/@v' }, then: [{ to: 'probe/@out', formula: 'v * 2' }] });
  await rule('chained', { once: true, in: { out: 'probe/@out' }, then: [{ to: GO, from: 'out' }] });
  for (const v of [1, 2, 3, 3]) send('probe/@v', v);
  await turn();
  assert.deepEqual(written(), [['probe/@out', 6], go(6)]);
  send('probe/@v', 3);
  await turn();
  assert.deepEqual(written(), [], 'a result that did not change is not written');
});

test('logic engine: a rule that feeds itself is stopped, with nothing left waiting', async () => {
  const { rule, send, written, errors, engine } = start({ maxRunsPerSecond: 20 });
  await rule('loop', { once: true, in: { v: 'probe/@v' }, then: [{ to: 'probe/@v', formula: 'v + 1' }] });
  send('probe/@v', 0);
  await turn();
  const n = written().length;
  assert.ok(n > 0 && n <= 21, `${n} writes`);
  assert.match(errors.join('\n'), /loop: tripped/);
  assert.equal(engine.status().rules.loop.tripped, true);
  send('probe/@v', 0);
  await turn();
  assert.deepEqual(written(), []);
});
