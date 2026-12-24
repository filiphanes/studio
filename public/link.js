/**
 * The link address grammar: `"<key>"` or `"<key>#<dotted path>"`, naming a state value (or a field inside a
 * record) that another parameter follows.
 *
 * The same grammar is mirrored in ext/ograf/state.js: that module runs in browser pages and Node tests alike,
 * so it cannot import this one through the browser import map.
 */
import { isValidKey } from './keyexpr.js';

const PATH_RE = /^[^.#\s]+(\.[^.#\s]+)*$/;

// The same handful of link strings is parsed on every assembly and every renderer frame; the parse is pure
// and the result is never mutated, so it is cached (bounded, cleared when an operator edits many links).
const cache = new Map();

/** A link string split for display: { key, path } (path '' = the whole value). Never a validation. */
export const splitLink = (link) => {
  const s = String(link ?? '');
  const at = s.indexOf('#');
  return at < 0 ? { key: s, path: '' } : { key: s.slice(0, at), path: s.slice(at + 1) };
};

/** A link string → { key, path }, or null when it is not an address (a wildcard key is not one value). */
export function parseLink(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (cache.has(s)) return cache.get(s);
  const { key, path } = splitLink(s);
  const parsed = !isValidKey(key) || key.includes('*') || (s.includes('#') && !PATH_RE.test(path)) ? null : { key, path };
  if (cache.size >= 512) cache.clear();
  cache.set(s, parsed);
  return parsed;
}

/** { key, path } → the link string. */
export const formatLink = (key, path = '') => (path ? `${key}#${path}` : key);

/** The value a link takes from its key's value: the whole value, or the dot path into a record (undefined if absent). */
export const resolveLink = (value, path = '') => (path ? fieldAt(value, path.split('.')) : value);

/** The value at a path (its parts) inside a record, undefined if absent. */
export function fieldAt(value, parts) {
  let v = value;
  for (let i = 0; i < parts.length; i++) {
    if (v == null || typeof v !== 'object') return undefined;
    v = v[parts[i]];
  }
  return v;
}
