/**
 * KV revisions are Zenoh timestamps (the hub's HLC, NTP64) as decimal strings; test doubles use numbers.
 * newerRevision(a, b): whether revision `a` is newer than `b` (a longer decimal string, or lexically greater at the
 * same length; numbers compare as numbers). Kept apart from kv.js so code that only compares revisions does not
 * load the Zenoh client.
 */
export function newerRevision(a, b) {
  if (b == null || b === '') return a != null && a !== '';
  if (a == null || a === '') return false;
  if (typeof a === 'string' && typeof b === 'string' && a.length !== b.length) return a.length > b.length;
  return a > b;
}
