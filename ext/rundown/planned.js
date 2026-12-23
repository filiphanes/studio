/**
 * Planned cues: when a cue with a `plannedTime` (a time of day, "HH:MM" or "HH:MM:SS") is due. Times are of the machine
 * that runs the engine (its time zone); instants are show time (ms).
 *
 * A list with a `date` runs on that day: its times follow each other, so one earlier than the planned time before it is
 * after midnight. A list without a date runs every day.
 */
import { isOn } from './groups.js';

const TIME = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether a value is a planned time. */
export const isPlannedTime = (value) => typeof value === 'string' && TIME.test(value);

/** A time of day on a day (local) → ms; `day` counts from that date. */
const at = ([, h, m, s = 0], [y, month, d], day = 0) => new Date(y, month, d + day, Number(h), Number(m), Number(s)).getTime();

/**
 * When each planned cue of a list is due next, counted from `from` → [{ id, index, at }] in the order of the cues; a
 * dated list's cues that are over are left out. A disabled cue holds its place in a dated list and is not returned.
 */
export function plannedCues(list, from) {
  const dated = DATE.exec(list?.date ?? '');
  const now = new Date(from);
  const date = dated ? [Number(dated[1]), Number(dated[2]) - 1, Number(dated[3])] : [now.getFullYear(), now.getMonth(), now.getDate()];
  const out = [];
  let day = 0;
  let before = -Infinity;
  (list?.items ?? []).forEach((cue, index) => {
    const time = TIME.exec(cue?.plannedTime ?? '');
    if (!time) return;
    let due = at(time, date, day);
    if (dated) {
      if (due < before) due = at(time, date, ++day);
      before = due;
    } else if (due < from) due = at(time, date, 1);
    if (isOn(list.items, cue) && due >= from) out.push({ id: cue.id, index, at: due });
  });
  return out;
}

/**
 * The planned cue that fires next, or null: the earliest one (the first in the list of those at one time) that the
 * playhead (index `cur`) has not passed. In a looping list no cue is behind the playhead. `done(cue)` leaves one out.
 */
export function nextPlanned(list, { cur = -1, from, done = () => false }) {
  let next = null;
  for (const cue of plannedCues(list, from)) {
    if ((list.loop !== true && cue.index <= cur) || done(cue)) continue;
    if (!next || cue.at < next.at) next = cue;
  }
  return next;
}
