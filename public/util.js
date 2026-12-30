/**
 * Small pure helpers shared by browser and Node modules. No DOM, no bus: importable from panels,
 * server modules, the SDK and tests alike (like keyexpr.js).
 */

/** A plain record: an object that is not an array (null and arrays are not). */
export const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** A finite number, or `fallback` (strings and NaN are not numbers here). */
export const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

/** `v` limited to `lo..hi`. */
export const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

/** Deep copy of a JSON value (undefined stays undefined). */
export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Whether two JSON values are equal, whatever the order of their objects' keys (a field that is undefined is not there). */
export function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
}

/**
 * `patch` merged into `target` (JSON Merge Patch, RFC 7386): an object's fields merge into the target's, a null
 * field removes one, and anything else replaces the target. What a `?merge` set request applies.
 */
export function mergePatch(target, patch) {
  if (!isObj(patch)) return patch;
  const out = isObj(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

/**
 * The merge patch (RFC 7386) that turns the record `before` into `after`: the fields that differ, inside objects too, a
 * removed one null; null when they are the same. A patch cannot set a field to null: compare what it gives where that matters.
 */
export function patchOf(before, after) {
  const patch = {};
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const [was, is] = [before?.[k], after?.[k]];
    if (!same(was, is)) patch[k] = is === undefined ? null : isObj(was) && isObj(is) ? patchOf(was, is) : is;
  }
  return Object.keys(patch).length ? patch : null;
}

/** A file name or URL without its `?query#hash` tail. */
export const pathOf = (name) => String(name ?? '').split(/[?#]/)[0];

/** Text as a search compares it: lower case, without diacritics ("Žalm" is found by "zalm"). */
export const fold = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** An instance/command id: 1-64 letters, digits, `-` or `_`, starting with a letter or digit. */
export const isId = (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v);

/** Channel-like records ordered by `order`, then by display name (or id). */
export const byOrderThenName = (a, b) =>
  (Number(a?.order) || 0) - (Number(b?.order) || 0) || String(a?.name ?? a?.id ?? '').localeCompare(String(b?.name ?? b?.id ?? ''));

/** The hub's wall clock through a bus, or the local clock when it has none (a test double). */
export const hubNow = (bus) => (typeof bus?.now === 'function' ? bus.now() : Date.now());

// ── times: one notation, 1h2m3 (a number without a unit is seconds), everywhere an operator reads or types one ──

/**
 * A typed time of day → "HH:MM" or "HH:MM:SS", as it is stored ("9h55m", "9h55", "30m" after midnight, "9:55", "9.55",
 * "955", "18"); empty → "", unreadable → null.
 */
export function parseTimeOfDay(text) {
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, '');
  if (!s) return '';
  const units = /^(?:(\d{1,2})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?$/.exec(s.replace(/m\d+$/, '$&s')) ?? /^(\d{1,2})h(\d{1,2})$/.exec(s);
  const m = units ? [s, ...[1, 2, 3].map((i) => (units[i] ?? '0').padStart(2, '0'))] : (/^(\d{1,2})(?:[:.](\d{2})(?:[:.](\d{2}))?)?$/.exec(s) ?? /^(\d{1,2})(\d{2})$/.exec(s));
  if (!m) return null;
  const [h, min, sec] = [m[1], m[2] ?? '00', m[3]];
  const [hh, mm, ss] = [Number(h), Number(min), Number(sec ?? 0)];
  if (hh > 23 || mm > 59 || ss > 59) return null;
  return [h.padStart(2, '0'), min, ...(ss ? [sec] : [])].join(':');
}

/** A stored time of day in the notation of durations, always with its hour: "09:55" → "9h55m", "00:30" → "0h30m", "18:30:15" → "18h30m15"; none → "". */
export function formatTimeOfDay(time) {
  if (!time) return '';
  const [h, m = 0, s = 0] = String(time).split(':').map(Number);
  return `${h}h${s && !m ? '0m' : ''}${formatDuration(m * 60 + s)}`;
}

/**
 * Seconds as the units that are not zero, unpadded; the seconds have no unit: 20 → "20", 90 → "1m30", 3600 → "1h", 7500 → "2h5m",
 * 93784.25 → "1d2h3m4.25", 0.25 → "0.25". Seconds after hours have their minutes too (3605 → "1h0m5"), else they read as minutes.
 * Zero is empty: a time that is not set shows nothing.
 */
export function formatDuration(sec) {
  if (sec == null || sec === '') return '—';
  const value = Number(sec);
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  let ms = Math.round(Math.abs(value) * 1000);
  if (!ms) return '';
  const d = Math.floor(ms / 86400000);
  ms -= d * 86400000;
  const h = Math.floor(ms / 3600000);
  ms -= h * 3600000;
  const m = Math.floor(ms / 60000);
  ms -= m * 60000;
  const s = ms / 1000;
  const parts = [d && `${d}d`, h && `${h}h`, (m || (s && (d || h))) && `${m}m`, s && `${Number(s.toFixed(3))}`].filter(Boolean);
  return sign + parts.join('');
}

/** A clip's length, in whole seconds: 63.487 → "1m3", 0.4 → "1"; not known → "". */
export const formatLength = (sec) => {
  const value = Number(sec);
  return value > 0 ? formatDuration(Math.max(1, Math.round(value))) : '';
};

/**
 * The same notation for a time that runs (a clip's position, what is left of it), in whole seconds that always show:
 * 0.4 → "0", 60 → "1m0", 3723.2 → "1h2m3".
 */
export function formatRunningTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return `${h ? `${h}h` : ''}${m ? `${m % 60}m` : ''}${s % 60}`;
}

/**
 * Typed duration → seconds, or null: "1d2h3m4.5" or "…4.5s" (any subset, spaces allowed, "250ms" too), "1:30" / "1:02:03" /
 * "1:02:03:04" (d:h:m:s), or a plain number of seconds.
 */
export function parseDuration(text) {
  let s = String(text ?? '').trim().toLowerCase().replace(/−/g, '-').replace(/,/g, '.').replace(/\s+/g, '');
  if (!s) return null;
  let sign = 1;
  if (s[0] === '-' || s[0] === '+') {
    if (s[0] === '-') sign = -1;
    s = s.slice(1);
  }
  s = s.replace(/m[\d.]+$/, '$&s'); // what follows the minutes is seconds
  const num = '(\\d+(?:\\.\\d*)?|\\.\\d+)';
  if (new RegExp(`^${num}$`).test(s)) return sign * Number(s);
  if (s.includes(':')) {
    const parts = s.split(':');
    if (parts.length > 4 || parts.some((x) => x === '' || !/^\d+(?:\.\d*)?$/.test(x))) return null;
    const mult = [1, 60, 3600, 86400];
    return sign * parts.reverse().reduce((a, x, i) => a + Number(x) * mult[i], 0);
  }
  const m = new RegExp(`^(?:${num}d)?(?:${num}h)?(?:${num}m(?!s))?(?:${num}s)?(?:${num}ms)?$`).exec(s);
  if (!m || !m.slice(1).some((x) => x != null)) return null;
  const [d, h, mi, se, ms] = m.slice(1).map((x) => (x == null ? 0 : Number(x)));
  return sign * (d * 86400 + h * 3600 + mi * 60 + se + ms / 1000);
}
