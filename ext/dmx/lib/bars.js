/**
 * The Inspector's value bars (`@studio/schema-form`) for live parameters: ones that other stations, the engine or a
 * cue move too, while the operator holds the bar. Used by the Programmer and by the Inspector's live controls.
 */
import { fieldRow, paramSlider } from '@studio/schema-form';
import { levelField } from './levels.js';

/** After a change by the operator, how long the bar ignores what comes back from the hub: older values of the same drag. */
const ECHO_MS = 250;

/**
 * One field row with a bar. `opts` are paramSlider's, with `label` for the row and `actions` for its trailing cell.
 * Returns { row, show(v) }: `show` is called with the live value whenever it may have changed, as often as you like;
 * a value that comes while the bar is held, typed into or just let go shows when that is over.
 */
export function liveBar(ctx, { label, actions = null, onChange, ...opts }) {
  let latest = null;
  let setAt = -Infinity;
  let stale = false; // the value stands but its text has to be written again
  const bar = paramSlider({
    ...opts,
    onChange: (v) => {
      setAt = performance.now();
      later();
      onChange(v);
    },
  });
  const later = ctx.ui.debounce(() => bar.el.isConnected && show(latest), ECHO_MS);
  const stands = (v) => bar.input.valueAsNumber === v;
  function show(v, { redraw = false } = {}) {
    latest = v;
    stale ||= redraw;
    if (v == null || (stands(v) && !stale)) return;
    if (performance.now() - setAt < ECHO_MS) return later();
    bar.set(v);
    if (stands(v)) stale = false;
    else later(); // held or typed into
  }
  return { row: fieldRow('', {}, { el: bar.el, id: bar.input.id }, { t: ctx.t, label, actions }).el, show };
}

/**
 * A bar for a level (0…1) shown in `range` (lib/levels.js). `show(v, { exact })`: a value somebody set is written out,
 * one that only follows the output (`exact: false`) is rounded.
 */
export function levelBar(ctx, { range = 'percent', fine = false, ...opts }) {
  let exact = true;
  let drawn = true; // the `exact` the text was last drawn with
  const bar = liveBar(ctx, {
    ...levelField(range, { fine, exact: () => (drawn = exact) }),
    ...opts,
  });
  return {
    row: bar.row,
    show: (v, { exact: written = true } = {}) => {
      exact = written;
      bar.show(v, { redraw: drawn !== exact });
    },
  };
}
