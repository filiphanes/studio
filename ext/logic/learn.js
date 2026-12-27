/**
 * Learn: the operator presses a key or moves a control, and its address is found. No DOM; the builder shows it.
 *
 *   const stop = learn(bus, contributions('logic.learn'), { onFound: (key, value) => …, onNothing: () => … });
 *
 * An extension offers what can be learned as the contribution point `logic.learn`: `{ key, except? }`, a stream's key
 * expression and those inside it that are nobody's gesture (a pad's pressure).
 *
 * One gesture is often several messages, so the first one only starts the choice, and the best of the next moment wins:
 * the address with the most messages (a motor fader says once that it is touched, and then where it is), then the one
 * that says more (`program/1/5`, not `program/1`), then the first. Letting go (0, false) is no gesture: it would be the
 * end of one from before.
 */
import { matchKey } from '@studio/keyexpr';

/** From the first message to the choice: long enough for a fader to have moved. */
export const SETTLE_MS = 400;
/** A Learn that was forgotten must not take a control that somebody touches later in the show. */
export const LIMIT_MS = 30_000;

export function learn(bus, offers, { onFound, onNothing }) {
  const heard = new Map(); // key → how many messages
  const last = new Map(); // key → its newest value, a letting go too
  const offs = [];
  let timer = null;
  const stop = () => {
    clearTimeout(timer);
    for (const off of offs.splice(0)) off();
  };
  const choose = () => {
    stop();
    const [best] = [...heard].sort(([a, n], [b, m]) => m - n || (a.startsWith(`${b}/`) ? -1 : b.startsWith(`${a}/`) ? 1 : 0))[0];
    onFound(best, last.get(best));
  };
  timer = setTimeout(() => {
    stop();
    onNothing();
  }, LIMIT_MS);
  for (const { key: pattern, except } of offers) {
    if (typeof pattern !== 'string') continue;
    const skip = Array.isArray(except) ? except : [];
    offs.push(
      bus.subscribe(pattern, (value, key) => {
        if (skip.some((p) => matchKey(p, key))) return;
        last.set(key, value);
        if (value === 0 || value === false) return;
        if (!heard.size) {
          clearTimeout(timer);
          timer = setTimeout(choose, SETTLE_MS);
        }
        heard.set(key, (heard.get(key) ?? 0) + 1);
      }),
    );
  }
  return stop;
}
