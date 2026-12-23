/** How often a control's messages are passed on (sdk/node/pace.js), on a simulated clock. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPacer } from '../sdk/node/pace.js';

test('pace: a fader is thinned out and its last position arrives; a button never waits', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); // no real waiting: a busy machine must not change the result
  const pass = (ms) => t.mock.timers.tick(ms);
  const sent = [];
  const pacer = createPacer({ interval: 20, send: (key, v) => sent.push(`${key}=${v}`), clock: () => Date.now() });
  const position = { position: true };
  for (let i = 1; i <= 9; i++) pacer.push('fader', i / 10, position);
  pacer.push('button', 1);
  pacer.push('button', 0);
  pacer.push('button', 1);
  assert.deepEqual(sent.splice(0), ['fader=0.1', 'button=1', 'button=0', 'button=1']);
  pass(19);
  assert.deepEqual(sent, []);
  pass(1);
  assert.deepEqual(sent.splice(0), ['fader=0.9']);
  pass(100);
  assert.deepEqual(sent, [], 'once');

  // The end of a fader's way is a whole number: at once, and what was waiting is older.
  pacer.push('fader', 0.95, position);
  pacer.push('fader', 0.98, position);
  pacer.push('fader', 1);
  pass(100);
  assert.deepEqual(sent.splice(0), ['fader=0.95', 'fader=1']);

  // Held: the newest waits until the hand is off, however long that takes.
  let held = Date.now() + 60;
  pacer.push('motor', 1, { until: () => held });
  pass(30);
  held += 60;
  pacer.push('motor', 0, { until: () => held });
  pass(89);
  assert.deepEqual(sent, []);
  pass(1);
  assert.deepEqual(sent.splice(0), ['motor=0']);

  pacer.push('fader', 0.1, position);
  pacer.push('fader', 0.2, position);
  pacer.close();
  pass(100);
  assert.deepEqual(sent, ['fader=0.1']);
});
