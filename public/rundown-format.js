/**
 * The rundown file format (`<id>.rundown.json`, files/rundown): one rundown as one document with a header, the list
 * KV holds as a key per cue (`rundown/list/<id>`, `rundown/list/<id>/cues/<cue>`: ext/rundown/store.js), its cues in order. The Rundown writes these files; other programs (the Library's
 * playlist lengths) only read them. Import-mapped as `@studio/rundown-format`.
 *
 *   { format: "studio.rundown", version: 2, id, name, loop?, transition?, transitionDuration?,
 *     items: [{ id, title?, enabled?, actions: [{ op: "set"|"hold"|"put"|"delete"|"get", key, value }], continue?: "manual"|"follow"|"end",
 *               postWait?, duration?, transition?, transitionDuration?, fadeIn?, fadeOut?, notes?, media?,
 *               group?: "step"|"playlist"|"together", loop?, hold?, parent? }] }
 *
 * Every time is in seconds. In a file of version 1, `postWait`, `transitionDuration`, `fadeIn` and `fadeOut` are milliseconds: reading
 * one converts them, since rundown files are user content.
 *
 * A cue with `group` is followed by its subcues, those whose `parent` is its id (ext/rundown/groups.js).
 * `transition` is one of TRANSITIONS; on a cue it is the way into that cue, on a group into its subcues, on the list the
 * default (wayInto). `media` is the
 * file a cue shows, written by the Rundown from what its cue items declare (`"duration": "media"` on the action's
 * address, e.g. a Media channel's file): a reader plays that and never guesses it from the actions. It is not in
 * KV; the Rundown computes it on every write.
 */
export const RUNDOWN_FORMAT = 'studio.rundown';
export const RUNDOWN_VERSION = 2;
import { pathOf } from './util.js';

export const TRANSITIONS = ['cut', 'fade', 'dip', 'slide', 'zoom'];
export const CONTINUES = ['manual', 'follow', 'end'];
export const GROUP_MODES = ['step', 'playlist', 'together'];
/** How long a transition takes when nothing says (seconds). */
export const DEFAULT_TRANSITION_SECONDS = 0.8;
const styleOf = (v) => (TRANSITIONS.includes(v) ? v : null);
const secondsOf = (v) => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : null;
};
/** The way into a cue: its own, else its group's, else the rundown's → `{ transition, transitionDuration }`, null where none of them says. */
export const wayInto = (...from) => ({
  transition: from.map((x) => styleOf(x?.transition)).find((v) => v != null) ?? null,
  transitionDuration: from.map((x) => secondsOf(x?.transitionDuration)).find((v) => v != null) ?? null,
});
/** Whether a file name or URL is a rundown file (`<id>.rundown.json`). */
export const isRundownFile = (name) => /\.rundown\.json$/i.test(pathOf(name));

/** A rundown record → the file's JSON text (the header first, then the record). */
export function serializeRundown(record) {
  const { format, version, ...rest } = record ?? {};
  return `${JSON.stringify({ format: RUNDOWN_FORMAT, version: RUNDOWN_VERSION, ...rest }, null, 2)}\n`;
}

const MS_IN_V1 = ['postWait', 'transitionDuration', 'fadeIn', 'fadeOut'];
/** A list or a cue of a version 1 file, its times in seconds. */
const fromV1 = (rec) => (rec && typeof rec === 'object' ? { ...rec, ...Object.fromEntries(MS_IN_V1.filter((k) => Number.isFinite(rec[k])).map((k) => [k, rec[k] / 1000])) } : rec);

/** A rundown file's text → its record (without the header), or null when it is not one. */
export function parseRundown(text) {
  let data;
  try {
    data = JSON.parse(String(text ?? '').replace(/^﻿/, ''));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.items)) return null;
  if (data.format != null && data.format !== RUNDOWN_FORMAT) return null;
  const { format, version, ...record } = data;
  return version >= 2 ? record : { ...fromV1(record), items: record.items.map(fromV1) };
}
