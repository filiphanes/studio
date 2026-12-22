/**
 * Requests that name when they run: the selector parameter `startAt=<show ms>` of a command or a set request
 * (docs/MESH.md "Rule 1", "Commands"). The request is held until that instant of the show clock (bus.now()), so
 * requests sent ahead to several owners take effect together. A time already past runs at once; one more than
 * MAX_SCHEDULE_MS ahead is refused (`invalid`): a wrong clock, not a cue.
 */
import { fail } from '../../public/codes.js';

/** How far ahead a request may be scheduled. */
export const MAX_SCHEDULE_MS = 60_000;

/** The value of a `startAt` parameter as show ms; refused (`invalid`) when it is not a number. */
export function parseStartAt(value) {
  const at = Number(value);
  if (value === undefined || value === '' || !Number.isFinite(at)) throw fail('invalid', `startAt ${JSON.stringify(value ?? '')} is not a hub time in ms`);
  return at;
}

/**
 * until(at, subject) → true once the clock reaches `at` (the request was held), false at once when it is past.
 * Held requests go in order of their instant, those of one instant in the order they arrived.
 */
export function createSchedule(now) {
  const held = []; // { at, resolve }, by `at`
  let timer = null;
  const run = () => {
    clearTimeout(timer);
    while (held.length && held[0].at <= now()) held.shift().resolve(true);
    timer = held.length ? setTimeout(run, held[0].at - now()) : null; // a timer may fire early: run() looks again
  };
  return {
    async until(at, subject) {
      const ahead = at - now();
      if (ahead > MAX_SCHEDULE_MS) throw fail('invalid', `${subject}: startAt is ${Math.round(ahead / 1000)} s ahead (at most ${MAX_SCHEDULE_MS / 1000} s)`);
      if (held.length && held[0].at <= now()) run(); // what is due goes first, however late its timer
      if (ahead <= 0) return false;
      return new Promise((resolve) => {
        let i = held.length;
        while (i > 0 && held[i - 1].at > at) i--;
        held.splice(i, 0, { at, resolve });
        run();
      });
    },
  };
}
