/**
 * Cuelist sequencing (pure, over the show model of model.js): the cue order, the current cue, and what GO and
 * BACK take next. The backend owns the real sequence (auto-follow, chasers, timecode) and publishes it in
 * `dmx/cuelist/<id>/live`; panels use these to show next/previous and to take a cue by writing
 * `dmx/cuelist/<id>/current` when no backend runs (the mirror then previews it).
 */
import { cuesOf } from './model.js';

/** The cue numbers of a cuelist, ascending. */
export const cueSeq = (show, cl) => cuesOf(show, cl).map((c) => c.id);

/** The active cue (0 = off): the backend's live record when there is one, else the `current` parameter. */
export function currentOf(show, cl) {
  const id = Number(cl);
  const live = show.live.clLive.get(id);
  const v = typeof live?.current === 'number' ? live.current : show.live.current.get(id);
  return typeof v === 'number' && v > 0 ? v : 0;
}

/**
 * The cue GO takes: the first cue when off, the one after the current, null at the end (a chaser loops to the
 * first). A current cue that is not in the list (deleted) continues with the next higher number.
 */
export function nextCueId(show, cl, { loop = null } = {}) {
  const seq = cueSeq(show, cl);
  if (!seq.length) return null;
  const cur = currentOf(show, cl);
  if (!cur) return seq[0];
  const i = seq.findIndex((n) => n > cur);
  if (i >= 0) return seq[i];
  const chaser = loop ?? show.rec.cuelist.get(Number(cl))?.mode === 'chaser';
  return chaser ? seq[0] : null;
}

/** The cue BACK takes: the one before the current; null on the first cue or when off. */
export function prevCueId(show, cl) {
  const seq = cueSeq(show, cl);
  const cur = currentOf(show, cl);
  if (!cur) return null;
  let prev = null;
  for (const n of seq) {
    if (n >= cur) break;
    prev = n;
  }
  return prev;
}
