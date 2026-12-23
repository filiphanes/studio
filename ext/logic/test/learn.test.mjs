/** What Learn takes for the gesture an operator made (ext/logic/learn.js), on a simulated clock. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { matchKey } from '../../../public/keyexpr.js';
import { LIMIT_MS, SETTLE_MS, learn } from '../learn.js';

const OFFERS = [
  { key: 'midi/@in/**', except: ['midi/@in/*/pressure/**'] },
  { key: 'osc/@in/**', except: ['osc/@in/set/**', 'osc/@in/command/**'] },
];

function setup(t, offers = OFFERS) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const subs = new Set();
  const bus = {
    subscribe(pattern, fn) {
      const sub = { pattern, fn };
      subs.add(sub);
      return () => subs.delete(sub);
    },
  };
  const got = [];
  const stop = learn(bus, offers, { onFound: (...found) => got.push(found), onNothing: () => got.push('nothing') });
  const send = (key, ...values) => values.forEach((v) => [...subs].forEach((s) => matchKey(s.pattern, key) && s.fn(v, key)));
  return { got, send, stop, subs, pass: (ms) => t.mock.timers.tick(ms) };
}

test('learn: a button, chosen a moment after it was pressed', (t) => {
  const { got, send, subs, pass } = setup(t);
  send('midi/@in/pad/note/1/36', 100);
  pass(SETTLE_MS - 1);
  assert.deepEqual(got, []);
  send('midi/@in/pad/note/1/36', 0);
  pass(1);
  assert.deepEqual(got, [['midi/@in/pad/note/1/36', 0]], 'with the value it has now');
  assert.equal(subs.size, 0, 'and nothing is heard after it');
  pass(LIMIT_MS);
  assert.equal(got.length, 1);
});

for (const [what, messages, key] of [
  ['letting go of a key from before is no gesture', [['midi/@in/pad/note/1/1', 0], ['midi/@in/pad/note/1/2', 90]], 'midi/@in/pad/note/1/2'],
  ['a motor fader says that it is touched, then where it is', [['midi/@in/mcu/note/1/104', 127], ['midi/@in/mcu/bend/1', 8000, 8100, 8200]], 'midi/@in/mcu/bend/1'],
  ["a pad's pressure is not the pad", [['midi/@in/pad/note/10/36', 100], ['midi/@in/pad/pressure/10/36', 1, 50, 90], ['midi/@in/pad/pressure/10', 4, 5]], 'midi/@in/pad/note/10/36'],
  ['a program change is that program', [['midi/@in/keys/program/1', 5], ['midi/@in/keys/program/1/5', null]], 'midi/@in/keys/program/1/5'],
  ['an OSC address without a value', [['osc/@in/go', null]], 'osc/@in/go'],
  ['of two buttons the first', [['osc/@in/1/push1', 1], ['osc/@in/1/push2', 1]], 'osc/@in/1/push1'],
  ['what acts by itself is left alone', [['osc/@in/command/lyrics/next', 1, 1], ['osc/@in/set/lyrics/index', 1, 2], ['osc/@in/1/fader1', 0.5]], 'osc/@in/1/fader1'],
])
  test(`learn: ${what}`, (t) => {
    const { got, send, pass } = setup(t);
    for (const m of messages) send(...m);
    pass(SETTLE_MS);
    assert.equal(got[0]?.[0], key);
  });

test('learn: nothing came, it was stopped, an offer that is none', (t) => {
  const { got, send, stop, subs, pass } = setup(t, [...OFFERS, { key: 5 }, {}]);
  assert.equal(subs.size, 2);
  send('midi/@in/pad/note/1/1', 0);
  pass(LIMIT_MS);
  assert.deepEqual(got, ['nothing']);
  assert.equal(subs.size, 0);
  t.mock.timers.reset();
  const other = setup(t);
  other.send('osc/@in/go', null);
  other.stop();
  other.pass(LIMIT_MS);
  assert.deepEqual([other.got, other.subs.size], [[], 0]);
});
