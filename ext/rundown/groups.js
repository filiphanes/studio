/**
 * Groups: a cue with `group` holds other cues, its subcues, each a cue of the same list whose `parent` is the group's id.
 * Shared by the engine and the panels, so what a row shows as next is what GO fires. As in QLab, the group's mode says
 * how its subcues run:
 *
 *   step      GO goes through them one by one, then on to the cue after the group; each continues as it says itself
 *   playlist  GO starts the group, which then plays them one after another by itself (`loop`: round and round) while GO
 *             goes on with the cue after it; a subcue lasts its own `duration`, a clip its length, anything else `hold`
 *   together  GO fires them all at once, and goes on with the cue after the group
 *
 * Groups are one level deep. A list's items are flat, each group followed by its subcues (store.js `arrange`).
 */
import { GROUP_MODES } from '@studio/rundown-format';
/** How long a subcue of a playlist lasts when neither it nor its group says (seconds). */
export const DEFAULT_HOLD = 5;

export const isGroup = (cue) => GROUP_MODES.includes(cue?.group);
/** The group a cue is in, or null. */
export const groupOf = (items, cue) => (cue?.parent ? (items.find((x) => x?.id === cue.parent && isGroup(x)) ?? null) : null);
/** A group's subcues, in order. */
export const subcuesOf = (items, group) => items.filter((x) => x?.parent === group?.id);
/** Whether a cue is on: itself, and the group it is in. */
export const isOn = (items, cue) => cue?.enabled !== false && groupOf(items, cue)?.enabled !== false;
export const holdOf = (group) => {
  const hold = Number(group?.hold);
  return hold > 0 ? hold : DEFAULT_HOLD;
};

/**
 * How long a playlist shows a subcue (seconds): its own duration, else the group's hold; for a clip (`kind`, the media
 * kind of the file it plays: video or audio) its length `clip`, null while nobody knows it.
 */
export function lengthIn(group, cue, kind = null, clip = 0) {
  const duration = Number(cue?.duration);
  if (duration > 0) return duration;
  if (kind === 'video' || kind === 'audio') return clip > 0 ? clip : null;
  return holdOf(group);
}

/**
 * How far a playlist is in its round, `{ at, total }` in seconds: `secs` into the subcue `id`, which lasts `length`, the
 * others lasting `lengthOf(cue)`. What is off takes no time. Null while the length of any of them is not known.
 */
export function roundOf(items, group, { id, secs, length }, lengthOf) {
  const all = subcuesOf(items, group).filter((x) => x.enabled !== false || x.id === id);
  const index = all.findIndex((x) => x.id === id);
  const lengths = all.map((x) => (x.id === id ? length : lengthOf(x)));
  if (index < 0 || !lengths.every((x) => x > 0)) return null;
  const sum = (part) => part.reduce((a, b) => a + b, 0);
  return { at: sum(lengths.slice(0, index)) + Math.min(length, Math.max(0, secs)), total: sum(lengths) };
}

/** Whether the playhead stops at a cue: not at one that is off, at a subcue its group plays, nor at a `step` group itself. */
const isStop = (items, cue) => {
  if (!isOn(items, cue)) return false;
  const group = groupOf(items, cue);
  if (group) return group.group === 'step';
  return cue.group !== 'step' || !subcuesOf(items, cue).some((x) => x.enabled !== false);
};

/** The index of the next cue GO can fire from `from` (exclusive) in the direction of `delta`, or −1. */
export function seek(items, from, delta) {
  for (let i = from + delta; i >= 0 && i < items.length; i += delta) if (items[i] && isStop(items, items[i])) return i;
  return -1;
}

/** What GO fires with the playhead at `cur`; past the end, the first cue when the list loops. −1 when there is none. */
export function nextIndex(list, cur) {
  const next = seek(list.items, cur, 1);
  return next >= 0 || list.loop !== true ? next : seek(list.items, -1, 1);
}

/**
 * The subcue of a group `delta` away from the one at `from` (an index into subcuesOf; −1 is before the first), leaving
 * out those that are off; round the ends when the group loops, or `wrap`. Null when there is none.
 */
export function subcueFrom(items, group, from, delta, wrap = group.loop === true) {
  const all = subcuesOf(items, group);
  for (let n = 1; n <= all.length; n++) {
    const i = from + n * delta;
    if (!wrap && (i < 0 || i >= all.length)) return null;
    const cue = all[((i % all.length) + all.length) % all.length];
    if (cue.enabled !== false) return cue;
  }
  return null;
}
