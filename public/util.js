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
