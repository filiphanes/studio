/**
 * The rundown file format (`<id>.rundown.json`, files/rundown): one rundown as one document with a header, the list
 * KV holds as a key per cue (`rundown/list/<id>`, `rundown/list/<id>/cues/<cue>`: ext/rundown/store.js), its cues in order. The Rundown writes these files; other programs (the OGraf Playlist graphic, the Media panel's
 * playlist lengths) only read them. Import-mapped as `@studio/rundown-format`.
 *
 *   { format: "studio.rundown", version: 1, id, name, loop?, transition?, transitionDuration?,
 *     items: [{ id, title?, enabled?, actions: [{ op: "set"|"put"|"delete"|"get", key, value }], continue?: "manual"|"follow"|"end",
 *               postWait? (ms), duration? (s), transition?, transitionDuration? (ms), notes?, media? }] }
 *
 * `transition` is one of TRANSITIONS; on a cue it is the way into that cue, on the list the default. `media` is the
 * file a cue shows, written by the Rundown from what its cue items declare (`"duration": "media"` on the action's
 * address, e.g. a Media channel's file): a reader plays that and never guesses it from the actions. It is not in
 * KV; the Rundown computes it on every write.
 */
export const RUNDOWN_FORMAT = 'studio.rundown';
export const RUNDOWN_VERSION = 1;
import { pathOf } from './util.js';

export const TRANSITIONS = ['cut', 'fade', 'dip', 'slide', 'zoom'];
/** Whether a file name or URL is a rundown file (`<id>.rundown.json`). */
export const isRundownFile = (name) => /\.rundown\.json$/i.test(pathOf(name));

/** A rundown record → the file's JSON text (the header first, then the record). */
export function serializeRundown(record) {
  const { format, version, ...rest } = record ?? {};
  return `${JSON.stringify({ format: RUNDOWN_FORMAT, version: RUNDOWN_VERSION, ...rest }, null, 2)}\n`;
}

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
  return record;
}
