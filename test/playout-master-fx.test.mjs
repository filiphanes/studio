/**
 * The master FX transition styles (STROM.md ST07): the eleven effect names, their base pad transition,
 * the channel-level selection, the complete `fx` group, and the layer machine's phase.
 *
 *   node --test test/playout-master-fx.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { transitionGroup } from '../ext/playout/server/layers.js';
import { startLayer, stepLayer } from '../ext/playout/server/layer.js';
import { MASTER_FX, baseTransition, channelFx, isMasterFx, masterFxGroup } from '../ext/playout/server/master-fx.js';

const T = 1764150000000; // a hub ms

const color = (value) => ({ type: 'color', color: value });

test('eleven master FX styles, each with the base pad transition it runs underneath', () => {
  assert.deepEqual(Object.keys(MASTER_FX), [
    'glitch', 'flash', 'whipLeft', 'whipRight', 'punch', 'pixelate', 'zoomBlur', 'spin', 'roll', 'negative', 'ripple',
  ]);
  for (const style of Object.keys(MASTER_FX)) assert.equal(isMasterFx(style), true, style);
  assert.equal(isMasterFx('mix'), false);
  assert.deepEqual(baseTransition('glitch'), { style: 'delayed-cut', reverse: false });
  assert.deepEqual(baseTransition('flash'), { style: 'mix', reverse: false });
  assert.deepEqual(baseTransition('negative'), { style: 'mix', reverse: false });
  assert.deepEqual(baseTransition('whipLeft'), { style: 'push', reverse: true });
  assert.deepEqual(baseTransition('whipRight'), { style: 'push', reverse: false });
  assert.deepEqual(baseTransition('wipe', { wipe: { reverse: true } }), { style: 'wipe', reverse: true });
});

test('the mixer pad group of an FX style is its base transition, not the FX name', () => {
  const cut = transitionGroup({ style: 'glitch', position: 0.5 }, T);
  assert.equal(cut.values['transition-style'], 'delayed-cut');
  assert.equal(cut.values['transition-position'], 0.5);

  const mix = transitionGroup({ style: 'flash', position: 0.5 }, T);
  assert.equal(mix.values['transition-style'], 'mix');

  const whip = transitionGroup({ style: 'whipLeft', position: 0.5 }, T);
  assert.equal(whip.values['transition-style'], 'push');
  assert.equal(whip.values['transition-reverse'], true);
  assert.equal(transitionGroup({ style: 'whipRight', position: 0.5 }, T).values['transition-reverse'], false);
});

test('channelFx picks the highest live layer; a waiting take is not an effect', () => {
  const plans = [
    { layer: 2, mixer: { phase: 'run', at: T, transition: { style: 'flash', position: 1, duration: 500 } } },
    { layer: 10, mixer: { phase: 'manual', transition: { style: 'spin', position: 0.4 } } },
  ];
  assert.deepEqual(channelFx(plans), { mode: 'spin', position: 0.4 });
  assert.deepEqual(channelFx([plans[0]]), { mode: 'flash', startedAt: T, duration: 500 });
  assert.equal(channelFx([{ layer: 10, mixer: { phase: 'wait', transition: { style: 'glitch', position: 0.5 } } }]), null);
  assert.equal(channelFx([{ layer: 10, mixer: { phase: 'run', at: T, transition: { style: 'mix', position: 1, duration: 500 } } }]), null);
  assert.equal(channelFx([]), null);
});

test('the fx group is complete: a timed take, a fader, and the identity', () => {
  assert.deepEqual(masterFxGroup(null).values, {
    'master-fx': 'none',
    'master-fx-progress': 0,
    'master-fx-start': 0,
    'master-fx-duration': 0,
    'master-fx-intensity': 1,
  });
  assert.deepEqual(masterFxGroup({ mode: 'glitch', startedAt: T + 10, duration: 500 }).values, {
    'master-fx': 'glitch',
    'master-fx-progress': 0,
    'master-fx-start': T + 10,
    'master-fx-duration': 500,
    'master-fx-intensity': 1,
  });
  assert.deepEqual(masterFxGroup({ mode: 'whipLeft', position: 0.25 }).values, {
    'master-fx': 'whipLeft',
    'master-fx-progress': 0.25,
    'master-fx-start': 0,
    'master-fx-duration': 0,
    'master-fx-intensity': 1,
  });
});

test('the layer machine keeps the FX name and reports the take phase for derive', () => {
  const r = startLayer({}, T);
  // A take onto an empty layer completes immediately; the second take is the one the shader runs under.
  const first = stepLayer(r.state, { type: 'take', producer: color('#000000'), transition: { style: 'cut', duration: 0, easing: 'linear' } }, T);
  const next = stepLayer(first.state, { type: 'take', producer: color('#ff0000'), transition: { style: 'glitch', duration: 500, easing: 'linear' } }, T + 100);
  assert.equal(next.mixer.phase, 'run', 'a colour takes at once');
  assert.equal(next.mixer.transition.style, 'glitch');
  assert.equal(next.mixer.transition.duration, 500);
  assert.equal(next.mixer.at, T + 100);
  assert.deepEqual(channelFx([{ layer: 10, mixer: next.mixer }]), { mode: 'glitch', startedAt: T + 100, duration: 500 });
  assert.equal(transitionGroup(next.mixer.transition, next.mixer.at).values['transition-style'], 'delayed-cut');
});
