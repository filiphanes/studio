/**
 * Playbacks (docs/MESH.md "Held values"): values held on keys from a moment of show time, over whatever was there, until
 * they are released. Pure, for the owners that apply them (sdk/node/holds.js), those that start them and the panels.
 *
 *   playback/<ext>/<id>          { name, band, startedAt, fadeIn?, fadeOut?, releasedAt?, in?, then: [line] }, written by who starts it
 *                                (`startedAt` and `releasedAt` are show ms, the fades seconds)
 *   playback/<ext>/<id>/level    0…1, how strongly it holds (1 without the key): a fader moves it
 *   held/<key>                   { under?, by?: [id], hand?: { <id>: { of, value } }, released?: { <id>: { of, at } } }, written by the key's owner:
 *                                the value beneath, what holds the key now (the topmost last), and what applies to this key alone. `of`
 *                                is the start of the playback that was meant: started anew, it holds with its own value again
 *
 * `in` and `then` are those of a Logic rule that holds (rule.js): a line is `{ to: "<key>", value | formula | from … }`, and its
 * formulas may also read `under`, the value beneath, and `t`, the seconds since the start.
 *
 * Each key has its own stack. It begins with the value beneath, and every playback on the key is mixed over that, by band,
 * then by when it started: `v + (its value − v) × amount`. Two numbers mix; anything else applies from the start until the
 * release begins. One that is started again while it holds fades from the value the key has then. A hand on a held key stands in for the value of the playback on top, at once and in full, and goes with it.
 */
import { MAX_DB, OFF_DB, dbToPosition, positionToDb } from './levels.js';
import { keyKind } from './keyexpr.js';
import { mentions } from './formula.js';
import { compileLine, compileSources, conversionOf, GIVEN, ruleProblems, valueIn } from './rule.js';
import { matchSchema } from './schema-registry.js';
import { isObj } from './util.js';

export const PLAYBACK_PREFIX = 'playback/';
export const HELD_PREFIX = 'held/';
export const playbackKey = (ext, id) => `${PLAYBACK_PREFIX}${ext}/${id}`;
export const levelKey = (ext, id) => `${playbackKey(ext, id)}/level`;
export const heldKey = (key) => `${HELD_PREFIX}${key}`;

/** What covers what: a rule or a follower gives way to a cue. */
export const BANDS = ['auto', 'cue'];

/** What the records look like, for the owners that check them; `playback/<ext>/…` belongs to the extension `<ext>`. */
export const playbackProperties = (ext) => ({
  [`${PLAYBACK_PREFIX}${ext}/*`]: {
    type: 'object',
    required: ['startedAt', 'then'],
    properties: {
      name: { type: 'string', maxLength: 120 },
      band: { type: 'string', enum: BANDS, default: 'cue' },
      startedAt: { type: 'number' },
      fadeIn: { type: 'number', minimum: 0 },
      fadeOut: { type: 'number', minimum: 0 },
      releasedAt: { type: ['number', 'null'] },
      in: { type: 'object' },
      then: { type: 'array', items: { type: 'object', required: ['to'], properties: { to: { type: 'string' } } } },
    },
  },
  [`${PLAYBACK_PREFIX}${ext}/*/level`]: { type: 'number', minimum: 0, maximum: 1 },
});

/**
 * How a key may be held, from its property's schema (`"hold": true`, or `{ mix }`): `{ mix }`, or null when
 * it may not. `mix`: `linear`, `fader` (a level in dB, along a fader's travel) or `switch` (never in between: a cue's number).
 */
export function holdOf(schema) {
  const hold = schema?.hold;
  if (!hold || schema.readOnly) return null;
  return { mix: ['fader', 'switch'].includes(hold.mix) ? hold.mix : 'linear' };
}
/** The same for a key, from the schemas of the extensions (schema-registry.js schemaEntries). */
export const holdOfKey = (entries, key) => (keyKind(key) === 'kv' ? holdOf(matchSchema(entries, 'kv', key)?.schema) : null);

/** What keeps a playback from being held, as ruleProblems tells it: [{ field, key, params }]. */
export const playbackProblems = (record) => ruleProblems({ name: 'playback', hold: true, in: record.in, then: record.then });

/**
 * A playback, ready to evaluate: `sources` (rule.js compileSources), and `lines`, key → `{ value(values, under, t), timed }`, `values`
 * being those of the sources in their order. `timed`: the line reads the time, so it moves until its end. Throws for a mistake.
 */
export function compilePlayback(record) {
  const problems = playbackProblems(record);
  if (problems.length) throw Object.assign(new Error(problems.map((p) => `${p.field}: ${p.key.replace(/^problem\./, '')}`).join('; ')), { code: 'invalid', problems });
  const sources = compileSources(record.in);
  const names = [...sources.map((s) => s.name), ...GIVEN];
  const timed = !sources.some((s) => s.name === 't');
  const lines = new Map();
  for (const item of record.then) {
    const line = compileLine(item, names);
    const kind = conversionOf(item);
    const reads = kind === 'formula' ? mentions(item.formula, 't') : kind === 'text' && /\{[^{}]*\bt\b[^{}]*\}/.test(item.text);
    lines.set(item.to, { value: (values, under, t) => line([...values, under, t]), timed: timed && reads });
  }
  return { sources, lines };
}
export { valueIn };

/** The length of a fade in ms, as the clock counts (the record has seconds). */
const msOf = (seconds) => (seconds ?? 0) * 1000;
/** How far a fade of `seconds` that began at `at` has come, 0…1. */
const progress = (at, seconds, now) => (now < at ? 0 : seconds > 0 ? Math.min(1, (now - at) / msOf(seconds)) : 1);

/** When a playback was released on a key: as a whole, or there alone (`held.released`); Infinity while it holds. */
export const releaseOf = (record, released) => Math.min(record.releasedAt ?? Infinity, released ?? Infinity);
/** When it is over on a key: its fade out has ended. */
export const endOf = (record, released) => releaseOf(record, released) + msOf(record.fadeOut);

/** Whether a playback's part in a key changes by itself at `now`. */
export const isMoving = (record, now, { released, timed = false, hand = false } = {}) => {
  const end = releaseOf(record, released);
  if (now >= end) return now < end + msOf(record.fadeOut);
  return !hand && (now < record.startedAt + msOf(record.fadeIn) || timed);
};

const bandOf = (record) => Math.max(0, BANDS.indexOf(record.band ?? 'cue'));
/** The order of two playbacks `{ id, record }` on a key: the later one covers the earlier one. */
export const byOrder = (a, b) => bandOf(a.record) - bandOf(b.record) || a.record.startedAt - b.record.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function mixed(a, b, amount, mix) {
  if (amount >= 1) return b;
  if (amount <= 0) return a;
  if (mix !== 'fader') return a + (b - a) * amount;
  const [from, to] = [dbToPosition(a), dbToPosition(b)];
  return positionToDb(from + (to - from) * amount);
}

/**
 * The value of a key at `now`: `under` with every playback of `holds` over it, in order (byOrder). A hold is
 * `{ record, value(under, t), level?, released?, hand?: { value }, entry?: { value } }`; `entry`: what the key had when the playback was
 * started again. One whose value is missing changes nothing.
 */
export function resolve(under, holds, now, { mix = 'linear' } = {}) {
  let v = under;
  for (const { record, value, level = 1, released, hand, entry } of holds) {
    const end = releaseOf(record, released);
    const rise = progress(record.startedAt, record.fadeIn, Math.min(now, end));
    const fall = end === Infinity ? 1 : 1 - progress(end, record.fadeOut, now);
    if (fall <= 0 || (!entry && now < record.startedAt) || (!hand && !entry && level <= 0)) continue;
    let own = hand ? hand.value : value(v, Math.max(0, now - record.startedAt) / 1000);
    if (own === undefined) continue;
    if (!hand && mix === 'fader' && typeof own === 'number') own = Math.min(MAX_DB, Math.max(OFF_DB, own)); // `under - 20` of a fader that is down
    if (mix === 'switch' || typeof v !== 'number' || typeof own !== 'number') {
      if (now < end) v = entry && now < record.startedAt ? entry.value : own;
      continue;
    }
    const steady = hand ? own : mixed(v, own, level, mix);
    const risen = hand ? own : mixed(typeof entry?.value === 'number' ? entry.value : v, steady, rise, mix);
    v = mixed(v, risen, fall, mix);
  }
  return v;
}

/** Whether a value of KV is a playback's record (a deleted or broken one is not). */
export const isPlayback = (record) => isObj(record) && Number.isFinite(record.startedAt) && Array.isArray(record.then);

/** `playback/<ext>/<id>[/level]` → { id: "<ext>/<id>", level }, or null for another key. */
export function playbackOf(key) {
  const [root, ext, id, part, more] = key.split('/');
  return root === 'playback' && ext && id && more === undefined && (part === undefined || part === 'level') ? { id: `${ext}/${id}`, level: part === 'level' } : null;
}
