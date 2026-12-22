/**
 * How a rundown lives in KV, shared by the backend and the panels: one key for the list's own fields and one per
 * cue under it, so two operators who edit different cues never write the same key (docs/MESH.md "KV": the key is
 * the unit of atomic change), and everything a list owns is under `rundown/list/<list>/**`.
 *
 *   rundown/list/<list>              { name, loop?, transition?, transitionDuration? }
 *   rundown/list/<list>/cues/<cue>   { order, title?, enabled?, actions, continue?, postWait?, duration?, transition?, … }
 *
 *   rundown/deleted/<list>           when the list was deleted (show ms), kept until the id is used again
 *
 * A list's cues are its cue keys sorted by `order` (a number), then by id. Moving a cue writes its `order` alone: a
 * number between its new neighbours' (orderAt); when none fits any more, the list is numbered 1, 2, 3… again
 * (renumber). The rundown file (public/rundown-format.js) is the same list as one document, its cues in order and
 * without `order`: assemble and split convert between the two.
 */
export const LIST = 'rundown/list/';
/** The deleted lists. */
export const DELETED = 'rundown/deleted/';
export const deletedKey = (list) => `${DELETED}${list}`;
/** Every cue of every list. */
export const CUES = `${LIST}*/cues/*`;

export const listKey = (list) => `${LIST}${list}`;
export const cuePrefix = (list) => `${LIST}${list}/cues/`;
export const cueKey = (list, cue) => `${cuePrefix(list)}${cue}`;

/** The list id of `rundown/list/<list>`, else null. */
export const listOf = (key) => (typeof key === 'string' && key.startsWith(LIST) && key.length > LIST.length && !key.slice(LIST.length).includes('/') ? key.slice(LIST.length) : null);

/** `rundown/list/<list>/cues/<cue>` → { list, cue }, else null. */
export function cueOf(key) {
  if (typeof key !== 'string' || !key.startsWith(LIST)) return null;
  const parts = key.slice(LIST.length).split('/');
  return parts.length === 3 && parts[0] && parts[1] === 'cues' && parts[2] ? { list: parts[0], cue: parts[2] } : null;
}

/** Whether a cue id can be a key chunk (and so a cue's key). */
export const isCueId = (id) => typeof id === 'string' && /^[A-Za-z0-9_=.-]{1,64}$/.test(id);

/** A new cue id, unique among `taken` (ids, or cues with ids). */
export function newCueId(taken = []) {
  const ids = new Set([...taken].map((x) => (typeof x === 'string' ? x : x?.id)));
  let id;
  do id = `c-${Math.random().toString(36).slice(2, 8)}`;
  while (ids.has(id));
  return id;
}

const orderOf = (cue) => (Number.isFinite(cue?.order) ? cue.order : Infinity);
/** Cues in list order: by `order`, then by id (a cue without an order goes last). */
export const byOrder = (a, b) => orderOf(a) - orderOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * One list as a single record: `{ id, …list, items: [{ id, …cue }] }`, the cues in order. `cues` is the list's
 * cues as [cueId, value] entries (or a Map).
 */
export function assemble(id, list, cues = []) {
  const items = [...cues].map(([cue, value]) => ({ id: cue, ...value })).sort(byOrder);
  return { id, ...list, items };
}

/** A cue (as a list record holds it, with its id) → the value of its key: without `id`, and without a file's `media`. */
export function cueValue(cue) {
  const { id, media, ...value } = cue ?? {};
  return value;
}

/**
 * A list record (a file's, or a new list's) → its keys as [[key, value]]: the list first, then each cue with
 * `order` 1, 2, 3… in the record's order. A cue whose id cannot be a key chunk, or repeats, gets a new id.
 */
export function split(rec) {
  const { id, items = [], ...list } = rec ?? {};
  const out = [[listKey(id), list]];
  const taken = new Set();
  let n = 0;
  for (const cue of Array.isArray(items) ? items : []) {
    if (!cue || typeof cue !== 'object' || Array.isArray(cue)) continue;
    const cueId = isCueId(cue.id) && !taken.has(cue.id) ? cue.id : newCueId(taken);
    taken.add(cueId);
    out.push([cueKey(id, cueId), { ...cueValue(cue), order: ++n }]);
  }
  return out;
}

/**
 * The `order` of a cue placed at index `at` of `items` (a list's cues in order, without the one placed): a number
 * between its new neighbours', or null when no number fits between them (renumber the list first).
 */
export function orderAt(items, at) {
  const a = at > 0 && items[at - 1] ? orderOf(items[at - 1]) : null;
  const b = items[at] ? orderOf(items[at]) : null;
  if (a === Infinity || b === Infinity) return null;
  if (a == null) return b == null ? 1 : b - 1;
  if (b == null) return a + 1;
  const mid = (a + b) / 2;
  return mid > a && mid < b ? mid : null;
}

/** `items` (in order) numbered 1, 2, 3…: copies, each with its new `order`. */
export const renumber = (items) => items.map((cue, i) => ({ ...cue, order: i + 1 }));

/** Whether two JSON values are equal, whatever the order of their objects' keys. */
export function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
}

/** The merge patch (RFC 7386) that turns `before` into `after`, field by field (a removed field is null); null when they are the same. */
export function patchOf(before = {}, after = {}) {
  const patch = {};
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (!same(before?.[k], after?.[k])) patch[k] = after?.[k] === undefined ? null : after[k];
  }
  return Object.keys(patch).length ? patch : null;
}

/** A whole list read from KV once (a test, a tool): its record with its cues in order, or undefined. */
export async function readRundown(kv, id) {
  const list = await kv.fetch(listKey(id));
  if (list == null) return undefined;
  const cues = [];
  for (const key of await kv.keys(`${cuePrefix(id)}*`)) {
    const value = await kv.fetch(key);
    if (value != null) cues.push([key.slice(cuePrefix(id).length), value]);
  }
  return assemble(id, list, cues);
}

/** A whole list written to KV (a test, a tool): the list's key, then each cue's. */
export async function writeRundown(kv, rec) {
  for (const [key, value] of split(rec)) await kv.put(key, value);
}
