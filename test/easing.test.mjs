import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { EASINGS, ease } from '../ext/playout/easing.js';
import { mediaElapsed, mediaEnded, mediaLimit } from '../public/media-channel.js';

const vectors = (name) => JSON.parse(readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8'));

test('EASINGS holds the 41 names of the tween signal', () => {
  assert.equal(EASINGS.length, 41);
  assert.equal(new Set(EASINGS).size, 41);
  assert.equal(EASINGS[0], 'linear');
  for (const family of ['Quad', 'Cubic', 'Quart', 'Quint', 'Sine', 'Expo', 'Circ', 'Elastic', 'Back', 'Bounce']) {
    for (const way of ['In', 'Out', 'InOut', 'OutIn']) assert.ok(EASINGS.includes(`ease${way}${family}`), `ease${way}${family}`);
  }
});

test('every easing starts at 0 and ends at 1', () => {
  for (const name of EASINGS) {
    assert.equal(ease(name, 0), 0, name);
    assert.equal(ease(name, 1), 1, name);
    assert.equal(ease(name, -1), 0, name); // t is clamped to 0..1
    assert.equal(ease(name, 2), 1, name);
    assert.ok(Number.isFinite(ease(name, 0.5)), name);
  }
  assert.equal(ease('nope', 0.25), 0.25); // an unknown name is linear
  assert.equal(ease(undefined, 0.75), 0.75);
});

test('the monotonic easings never decrease', () => {
  // Back, Elastic and Bounce are left out on purpose: Back overshoots, Elastic oscillates and
  // Bounce dips back after reaching 1 (a ball bouncing off the target), which is exactly what
  // they are for. The other seven families are monotonic by construction.
  const names = EASINGS.filter((n) => !/(Back|Elastic|Bounce)$/.test(n));
  assert.equal(names.length, 29);
  for (const name of names) {
    let prev = 0;
    for (let i = 1; i <= 512; i += 1) {
      const v = ease(name, i / 512);
      assert.ok(v >= prev - 1e-12, `${name} decreased at t = ${i}/512: ${prev} → ${v}`);
      prev = v;
    }
  }
});

test('the easing vectors match ease()', () => {
  const { ts, values } = vectors('easing.json');
  assert.deepEqual(Object.keys(values), [...EASINGS]);
  for (const name of EASINGS) {
    assert.equal(values[name].length, ts.length, name);
    ts.forEach((t, i) => {
      assert.ok(Math.abs(values[name][i] - ease(name, t)) <= 1e-12, `${name} at t = ${t}`);
    });
  }
});

test('the transport vectors match media-channel.js', () => {
  const cases = vectors('transport.json');
  assert.ok(cases.length >= 40, `only ${cases.length} cases`);
  for (const [i, c] of cases.entries()) {
    assert.deepEqual(Object.keys(c).sort(), ['duration', 'expected', 'live', 'now'], `case ${i}`);
    const { live, now, duration, expected } = c;
    assert.ok(Math.abs(mediaElapsed(live, now, duration) - expected.elapsed) <= 1e-12, `case ${i} elapsed`);
    assert.ok(Math.abs(mediaLimit(live, duration) - expected.limit) <= 1e-12, `case ${i} limit`);
    assert.equal(mediaEnded(live, now, duration), expected.ended, `case ${i} ended`);
  }
  // the fixture covers paused, speed, loop, in/out trims and past-the-end playback
  assert.ok(cases.some((c) => c.live.paused === true), 'paused');
  assert.ok(cases.some((c) => c.live.loop === true), 'loop');
  assert.ok(cases.some((c) => typeof c.live.speed === 'number' && c.live.speed !== 1), 'speed');
  assert.ok(cases.some((c) => (c.live.start ?? 0) > 0), 'trim in');
  assert.ok(cases.some((c) => (c.live.end ?? 0) > 0), 'trim out');
  assert.ok(cases.some((c) => c.expected.ended === true), 'past-the-end');
});
