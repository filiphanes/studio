/**
 * What leaves per key, and when, for backends that carry a control surface's messages (ext/osc, ext/midi). A fader's
 * positions leave at most every `interval` ms, the newest winning, and the last one always arrives; a rule that follows
 * one is then not stopped as a loop (ext/logic). Anything else leaves at once, in place of a position still waiting,
 * which is older.
 *
 *   const pacer = createPacer({ interval, send: (key, item) => … })
 *   pacer.push(key, item, { position, until })     until() → the time (`clock`) before which nothing of this
 *                                                  key may leave: the newest item waits for it
 *   pacer.close()                                  what still waits is dropped
 */
const KEYS_MAX = 2000;

export function createPacer({ interval, send, clock = () => performance.now() }) {
  const keys = new Map(); // key → { sent, timer }

  const push = (key, item, { position = false, until = () => 0 } = {}) => {
    let state = keys.get(key);
    if (!state) {
      // Addresses come from outside: only the ones in use are kept.
      if (keys.size >= KEYS_MAX) for (const [k, s] of keys) if (!s.timer) keys.delete(k);
      keys.set(key, (state = { sent: -Infinity, timer: null }));
    }
    clearTimeout(state.timer);
    state.timer = null;
    const now = clock();
    const at = Math.max(until(), position ? state.sent + interval : 0);
    if (at > now) {
      state.timer = setTimeout(() => push(key, item, { position, until }), Math.ceil(at - now));
      return;
    }
    state.sent = now;
    send(key, item);
  };

  return {
    push,
    close() {
      for (const { timer } of keys.values()) clearTimeout(timer);
      keys.clear();
    },
  };
}
