/**
 * Tapping a delay's time in the tempo of the band. The times are those of the presses themselves, so neither the network nor a
 * busy page is heard in them; one set of the time goes out per tap.
 */

/** A longer gap is no beat but a pause: the next tap starts anew. */
const PAUSE_MS = 2000;
/** Two touches closer than this are one that bounced. */
const BOUNCE_MS = 120;
const TAPS = 9; // eight beats: enough to even out a finger, few enough to follow a band that drifts
const OFF_BEAT = 0.25;

/**
 * `tap(at)` → { ms, bpm, split } or null while there is no tempo yet. A beat longer than `max` is halved until it fits, which stays
 * in time (`split` 2: eighths). A gap that does not fit the others is a missed tap or another tempo: the next one tells which.
 */
export function createTap({ min, max }) {
  let taps = [];
  const beat = () => (taps.at(-1) - taps[0]) / (taps.length - 1);
  return (at) => {
    const gap = at - taps.at(-1);
    if (gap < BOUNCE_MS) return null;
    if (!(gap <= PAUSE_MS)) taps = [];
    const lost = taps.length > 1 && Math.abs(gap - beat()) > OFF_BEAT * beat();
    if (lost) taps = taps.slice(-1);
    taps = [...taps, at].slice(-TAPS);
    if (lost || taps.length < 2) return null;
    let split = 1;
    while (beat() / split > max) split *= 2;
    const ms = Math.round(beat() / split);
    return ms < min ? null : { ms, bpm: Math.round(60_000 / beat()), split };
  };
}

/** Whether a parameter is a time to play in tempo: a delay's, not a reverb's pre-delay or an alignment. */
export const inTempo = (leaf, schema) => /^par\/(?:[ab]\/)?(?:time|dly\d?)$/.test(leaf) && schema['x-ui']?.unit === 'ms' && schema.maximum >= 500 && !schema.readOnly;

/** The button beside such a time: `{ el, update() }`. It shows the tempo for as long as the desk holds the time tapped. */
export function tapButton(ctx, unit, leaf) {
  const { h } = ctx.ui;
  const { t } = ctx;
  const { minimum: min, maximum: max } = unit.def[leaf];
  const tap = createTap({ min, max });
  const el = h('button', { type: 'button', class: 'sc-btn wc-tap', title: t('tap.title'), 'data-tap': leaf });
  let tapped = null;
  const press = (e) => {
    if (!unit.usable) return;
    const next = tap(e.timeStamp);
    if (!next) return;
    tapped = next;
    if (next.ms !== unit.get(leaf) || unit.busy(leaf)) unit.send(leaf, next.ms);
    update();
  };
  el.addEventListener('pointerdown', (e) => e.button === 0 && press(e));
  // Where a command of the show has one of these keys, the command gets it (public/commands.js).
  el.addEventListener('keydown', (e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), !e.repeat && press(e)));
  function update() {
    if (tapped && !unit.busy(leaf) && Math.abs(unit.get(leaf) - tapped.ms) > 1) tapped = null; // set some other way since
    const text = tapped ? t('tap.bpm', { bpm: tapped.bpm }) + (tapped.split > 1 ? ` · 1/${tapped.split}` : '') : t('tap');
    if (el.textContent !== text) el.textContent = text;
  }
  update();
  return { el, update };
}
