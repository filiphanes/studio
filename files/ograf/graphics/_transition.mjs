// ===============================================================
// _transition.mjs — one picture to the next
//
// The ways one full-frame element (an image, a video, a frame around
// either) gives way to another: fade, dip, slide and zoom. Shared by the
// media graphics (_media.mjs) and the Playlist, so a slideshow looks the
// same whichever plays it.
//
// Both elements fill the same box, whose CSS isolates it (`isolation:
// isolate`). In a fade the two add up (plus-lighter): what both pictures
// show stays as bright as it is, and a picture that does not fill the
// frame leaves its edges as smoothly as its middle.
// ===============================================================

// Keyframes per style: [incoming, outgoing]; dip runs the two halves one after the other.
const APPEAR = [{ opacity: 0 }, { opacity: 1 }];
const VANISH = [{ opacity: 1 }, { opacity: 0 }];
const MOTIONS = {
  fade: [APPEAR, VANISH],
  dip: [APPEAR, VANISH],
  slide: [[{ transform: 'translateX(100%)' }, { transform: 'none' }], [{ transform: 'none' }, { transform: 'translateX(-100%)' }]],
  zoom: [[{ opacity: 0, transform: 'scale(1.08)' }, { opacity: 1, transform: 'none' }], VANISH],
};

/** Whether `{ style, duration }` (ms) is a transition at all: a cut is none, and neither is an unknown one. */
export const isTransition = (way) => !!MOTIONS[way?.style] && Number(way.duration) > 0;

/**
 * `next` takes the place of `old` (null: it comes in over nothing) by `{ style, duration }`, `late` ms of it over
 * already. `onEnd` is called once: when it is over, or by the returned function, which ends it at once.
 */
export function runTransition(next, old, { style, duration }, { late = 0, onEnd = () => {} } = {}) {
  const [inKeys, outKeys] = MOTIONS[style];
  const dip = style === 'dip' && !!old;
  const adds = !dip && inKeys[0].opacity === 0;
  const length = dip ? duration / 2 : duration;
  const run = (el, keys, delay) => {
    if (adds) el.style.mixBlendMode = 'plus-lighter';
    const a = el.animate(keys, { duration: length, delay, easing: 'ease-in-out', fill: 'both' });
    a.currentTime = late;
    return a;
  };
  const running = [run(next, inKeys, dip ? length : 0), ...(old ? [run(old, outKeys, 0)] : [])];
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    onEnd(); // the old one goes before its animation does, or it would flash up again
    for (const a of running) a.cancel();
    for (const el of [next, old]) if (el) el.style.mixBlendMode = '';
  };
  const timer = setTimeout(end, Math.max(0, duration - late) + 50);
  return end;
}
