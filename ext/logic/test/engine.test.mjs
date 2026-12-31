/**
 * The Logic engine (ext/logic/backend.js createLogicEngine) on an in-memory transport: what counts as a change. A
 * stored value is a state, so only its newest value matters; a message on a stream may be a button, so a rule that acts
 * once looks at every one. The same through a real hub is in logic.test.mjs.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { followKey, isFollowKey } from '@studio/keyexpr';
import { createLogicEngine } from '../backend.js';
import { READ_AGAIN_MS } from '../transport.js';

const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

/** An engine and what it wrote: `send(key, value)` delivers one sample, `values` answers a get (an Error: it cannot be read). */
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
    get: async (key) => (values.get(key) instanceof Error ? Promise.reject(values.get(key)) : values.get(key)),
    pub: (key) => Object.assign((value) => void writes.push([key, value]), isFollowKey(key) ? { release: () => writes.push([key, 'released']) } : {}),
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

test('logic engine: a source that cannot be read is not one without a value: the rule waits for it', async (t) => {
  const { engine, send, written, values } = start();
  const moment = () => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const press = async (value) => {
    send('probe/@pad', value);
    send('probe/@pad', 0);
    await moment();
  };
  values.set('probe/locked', new Error('no answer'));
  engine.setRule('go', { name: 'go', enabled: true, once: true, in: { pad: 'probe/@pad', locked: ['probe/locked', false] }, when: { all: [{ formula: 'pad > 0' }, { formula: 'not locked' }] }, then: [{ to: GO, from: 'pad' }] });
  await moment();
  await press(1);
  assert.deepEqual(written(), [], 'it may be locked');
  values.set('probe/locked', undefined); // read, and there is none: its default counts
  t.mock.timers.tick(READ_AGAIN_MS);
  await moment();
  await press(2);
  assert.deepEqual(written(), [go(2)]);
});

test('logic engine: a source is a field of its record, so a change beside it is none', async () => {
  const { rule, send, written, values, engine } = start();
  values.set('probe/live', { index: 1, at: 0 });
  await rule('go', { once: true, in: { index: 'probe/live#index' }, then: [{ to: GO, from: 'index' }] });
  await rule('follow', { in: { index: 'probe/live#index', also: 'probe/live#index' }, then: [{ to: 'probe/out', formula: 'index + also' }] });
  assert.deepEqual(written(), [['probe/out', 2]]);
  for (const at of [1, 2, 3]) {
    send('probe/live', { index: 1, at });
    await turn();
  }
  assert.deepEqual(written(), []);
  assert.deepEqual(Object.values(engine.status().rules).map((r) => r.runs), [1, 1], 'and it is no run');
  send('probe/live', { index: 2, at: 4 });
  await turn();
  assert.deepEqual(written(), [go(2), ['probe/out', 4]]);

  // Nor is the first value of a key, whatever its fields: the next change of the field counts.
  await rule('later', { once: true, in: { n: 'probe/later#n' }, then: [{ to: 'probe/hit', from: 'n' }] });
  send('probe/later', { other: 1 });
  await turn();
  send('probe/later', { n: 1 });
  await turn();
  assert.deepEqual(written(), [['probe/hit', 1]]);
});

test('logic engine: a target may be a source of its own rule; every result is taken before one is written', async () => {
  const { rule, send, written } = start();
  await rule('swap', { once: true, in: { go: 'probe/@go', a: ['probe/a', 1], b: ['probe/b', 2] }, then: [{ to: 'probe/a', from: 'b' }, { to: 'probe/b', from: 'a' }] });
  send('probe/@go', 1);
  await turn();
  assert.deepEqual(written().slice(0, 2), [['probe/a', 2], ['probe/b', 1]]);
});

test('logic engine: what a change causes is written in the same event-loop turn, and sent as one batch', async () => {
  const order = [];
  const subs = new Map();
  const engine = createLogicEngine({
    sub: (key, fn) => (subs.set(key, fn), () => {}),
    get: async () => 0,
    pub: (key) => (value) => void order.push(`${key} ${value}`),
    flush: () => void order.push('sent'),
  });
  engine.setRule('one', { name: 'One', enabled: true, in: { v: 'probe/v' }, then: [{ to: 'probe/one', from: 'v' }] });
  engine.setRule('two', { name: 'Two', enabled: true, in: { v: 'probe/v', one: 'probe/one' }, then: [{ to: 'probe/two', formula: 'v + one' }] });
  await turn();
  order.length = 0;
  setImmediate(() => order.push('the next turn'));
  subs.get('probe/v')(1);
  subs.get('probe/v')(2);
  await turn();
  assert.deepEqual(order, ['probe/one 2', 'probe/two 4', 'sent', 'the next turn']);
  engine.close();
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

test('logic engine: a followed field is given back when no enabled rule writes it any longer, not when Logic stops', async () => {
  const to = followKey('probe/lamp', 'size');
  const { engine, rule, send, values, written } = start();
  values.set('probe/a', 1);
  const follows = { in: { a: 'probe/a' }, then: [{ to, from: 'a' }] };
  await rule('one', follows);
  await rule('two', { ...follows, then: [{ to, formula: 'a * 2' }] });
  assert.deepEqual(written(), [[to, 1], [to, 2]]);
  await rule('one', { ...follows, enabled: false });
  assert.deepEqual(written(), [], 'the other one still writes it');
  engine.run('one');
  assert.deepEqual(written(), [[to, 1]]);
  await rule('two', { ...follows, then: [{ to, formula: 'a * 3' }] });
  assert.deepEqual(written(), [[to, 3]], 'an edit gives nothing back in between');
  engine.deleteRule('two');
  assert.deepEqual(written(), [[to, 'released']]);
  engine.run('one');
  send('probe/a', 5);
  await turn();
  assert.deepEqual(written(), [], 'one that is off has nothing to hold it with');
  await rule('one', follows);
  assert.deepEqual(written(), [[to, 5]]);
  engine.close();
  assert.deepEqual(written(), [], 'what it follows stays while Logic is away');
});

test('logic engine: a rule that holds is a playback while its conditions are met, and writes nothing', async () => {
  const calls = [];
  const { engine, rule, send, values, written } = start({ hold: (id, playback) => calls.push([id, playback]) });
  const taken = () => calls.splice(0);
  values.set('mic/on', true);
  const duck = { hold: true, fadeIn: 0.3, in: { on: 'mic/on' }, when: { all: [{ value: 'on', is: '=', to: true }] }, then: [{ to: 'desk/fader', formula: 'under - 12' }] };
  const playback = { name: 'duck', band: 'auto', fadeIn: 0.3, fadeOut: 0.3, in: duck.in, then: duck.then };
  await rule('duck', duck);
  assert.deepEqual(taken().at(-1), ['duck', playback], 'met when it starts');
  send('mic/on', false);
  send('mic/on', true);
  await turn();
  assert.deepEqual(taken(), [], 'it went on in the same moment');
  send('mic/on', false);
  await turn();
  send('mic/on', true);
  await turn();
  assert.deepEqual(taken(), [['duck', null], ['duck', playback]]);

  // A new version takes over without letting go in between; one that is off, or no longer holds, lets go.
  await rule('duck', { ...duck, fadeOut: 1 });
  assert.deepEqual(taken(), [['duck', { ...playback, fadeOut: 1 }]]);
  await rule('duck', { ...duck, enabled: false });
  assert.deepEqual(taken(), [['duck', null]]);
  await rule('duck', duck);
  taken();
  engine.deleteRule('duck');
  assert.deepEqual(taken(), [['duck', null]]);
  assert.deepEqual(written(), []);

  await rule('duck', duck);
  taken();
  assert.deepEqual(engine.evaluate('duck', { under: -5 }), { met: true, outputs: [{ to: 'desk/fader', value: -17 }] });
  assert.throws(() => engine.run('duck'), (err) => err.code === 'unsupported');
  engine.close();
  assert.deepEqual(taken(), [], 'what is held outlives the engine');
});
