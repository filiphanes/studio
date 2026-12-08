/**
 * The QoS classes (public/qos.js): what each class means in Zenoh's priority / congestion-control terms, and
 * the defaults bus.publish and bus.request apply.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CongestionControl, Priority } from '../public/zenoh.js';
import { QOS, qos } from '../public/qos.js';

test('each class names a Zenoh priority and congestion control', () => {
  assert.deepEqual(qos('control'), { priority: Priority.INTERACTIVE_HIGH, congestionControl: CongestionControl.BLOCK });
  assert.deepEqual(qos('state'), { priority: Priority.DATA, congestionControl: CongestionControl.BLOCK });
  assert.deepEqual(qos('event'), { priority: Priority.DATA, congestionControl: CongestionControl.DROP });
  assert.deepEqual(qos('stream'), { priority: Priority.DATA_LOW, congestionControl: CongestionControl.DROP });
});

test('a publish defaults to event, and an unknown class is an error', () => {
  assert.equal(qos(), QOS.event);
  assert.throws(() => qos('urgent'), /unknown QoS class "urgent"/);
});
