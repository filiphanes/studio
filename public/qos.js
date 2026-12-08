/**
 * QoS classes for what a key carries, in Zenoh's terms: a priority (1 highest … 7 lowest) orders a link's
 * outgoing queues, and congestion control decides whether a sample waits for space (BLOCK) or is dropped
 * (DROP) when the link cannot take it.
 *
 *   control  a request whose reply an operator waits for: commands, hub control, compare-and-set writes
 *   state    a KV write: a value must not be lost
 *   event    a fact about a moment: low rate, but a burst may drop
 *   stream   meters, taps, telemetry: high rate, each sample is worthless on its own, so the newest wins
 *
 * A class only changes what a congested link does first; the router still delivers every sample it takes.
 * bus.publish(key, data, { qos: 'stream' }) and bus.request(key, data, { qos: 'control' }) take a class name;
 * a publish defaults to `event`, a request to `control`, KV writes use `state`.
 */
import { CongestionControl, Priority } from './zenoh.js';

export const QOS = Object.freeze({
  control: Object.freeze({ priority: Priority.INTERACTIVE_HIGH, congestionControl: CongestionControl.BLOCK }),
  state: Object.freeze({ priority: Priority.DATA, congestionControl: CongestionControl.BLOCK }),
  event: Object.freeze({ priority: Priority.DATA, congestionControl: CongestionControl.DROP }),
  stream: Object.freeze({ priority: Priority.DATA_LOW, congestionControl: CongestionControl.DROP }),
});

/** The { priority, congestionControl } of a class name; an unknown class is a programming error. */
export function qos(name = 'event') {
  const q = QOS[name];
  if (!q) throw new TypeError(`unknown QoS class "${name}" (${Object.keys(QOS).join(', ')})`);
  return q;
}
