/**
 * The monitors of the engine's machine (`gst/status` field `display.screens`) and the `display` of a screen input or
 * output, which names one: by its `id` (`<name>#<UUID>`), or by its place in the list where the engine reports no ids.
 * The name in an id is for people; the part after the last `#` is the monitor (ext/gst/engine/src/screen.rs).
 */
import { isObj } from '@studio/util';

const keyOf = (id) => id.slice(id.lastIndexOf('#') + 1).toUpperCase();

/** The monitors of an engine status, in its order. */
export const monitorsOf = (status) => (Array.isArray(status?.display?.screens) ? status.display.screens.filter(isObj) : []);

/** The monitor that `display` names, or undefined. */
export const monitorAt = (screens, display) =>
  typeof display === 'string' ? screens.find((s) => typeof s.id === 'string' && keyOf(s.id) === keyOf(display)) : (screens.find((s) => s.index === display) ?? screens[display]);

/** What to call the monitor that `display` names when it is not in the list. */
export const monitorName = (display) => (typeof display === 'string' ? display.slice(0, Math.max(display.lastIndexOf('#'), 0)) || display : String(display + 1));

/** The id of the monitor at the place `display`, or `display` itself when it is an id or the engine gives that monitor none. */
export const pinned = (screens, display) => (Number.isInteger(display) && monitorAt(screens, display)?.id) || display;

/**
 * The choices for a `display` field: `{ values, labels }`, one for each monitor, and the current one when it is not
 * connected. `words` are `{ monitor, primary, missing }`.
 */
export function monitorChoices(screens, current, words) {
  const found = current === undefined ? undefined : monitorAt(screens, current);
  const values = screens.map((s, i) => (s === found ? current : (s.id ?? i)));
  const labels = Object.fromEntries(screens.map((s, i) => [values[i], `${i + 1}: ${s.name || words.monitor} · ${s.width}×${s.height}${s.primary ? ` (${words.primary})` : ''}`]));
  if (current !== undefined && !found) {
    values.push(current);
    labels[current] = `${monitorName(current)}${screens.length ? ` (${words.missing})` : ''}`;
  }
  return { values, labels };
}
