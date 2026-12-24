/**
 * The pan and tilt that point a moving head somewhere (pure). In the fixture's own space the beam hangs along −z with pan
 * and tilt in the middle; pan turns about z, then tilt about x (viz/fixtures.js), so the beam goes along
 * (−sin pan · sin tilt, cos pan · sin tilt, −cos tilt).
 */
const DEG = 180 / Math.PI;
const EPS = 1e-6;

/**
 * Degrees from the middle, { pan, tilt }, that point along `d` ([x, y, z], any length, the fixture's space). Most points
 * can be reached in several ways: the one nearest to `now` counts, so a head does not swing around for a small move.
 * `range` holds the degrees each axis turns in all; without `range.pan` the fixture only tilts, and gets as near as that
 * goes. null when no position within the ranges points there.
 */
export function panTiltTo([x, y, z], range, now = { pan: 0, tilt: 0 }) {
  const length = Math.hypot(x, y, z);
  if (length < EPS || !range.tilt) return null;
  const within = (v, all) => Math.abs(v) <= all / 2 + EPS;
  if (!range.pan) {
    const tilt = Math.atan2(y, -z) * DEG;
    return within(tilt, range.tilt) ? { pan: 0, tilt } : null;
  }
  const away = Math.acos(Math.min(1, Math.max(-1, -z / length))) * DEG;
  const level = Math.hypot(x, y) / length;
  let best = null;
  let least = Infinity;
  for (const tilt of [away, -away]) {
    if (!within(tilt, range.tilt)) continue;
    const pan = level < EPS ? now.pan : Math.atan2(tilt > 0 ? -x : x, tilt > 0 ? y : -y) * DEG; // straight down: any pan will do
    for (let turn = -2; turn <= 2; turn++) {
      const p = pan + turn * 360;
      const far = Math.abs(p - now.pan) + Math.abs(tilt - now.tilt);
      if (!within(p, range.pan) || far >= least) continue;
      least = far;
      best = { pan: p, tilt };
    }
  }
  return best;
}
