/**
 * How a rundown lives in KV, shared by the backend and the panels: one key for the list's own fields and one per
 * cue under it, so two operators who edit different cues never write the same key (docs/MESH.md "KV": the key is
 * the unit of atomic change), and everything a list owns is under `rundown/list/<list>/**`.
 *
 *   rundown/list/<list>              { name, loop?, transition?, transitionDuration? }
 *   rundown/list/<list>/cues/<cue>   { order, title?, enabled?, actions, continue?, postWait?, duration?, transition?, …,
 *                                    group?, loop?, hold? (a group, groups.js), parent? (the group a subcue is in) }
 *
 *   rundown/deleted/<list>           when the list was deleted (show ms), kept until the id is used again
 *
 * A list's cues are its cue keys sorted by `order` (a number), then by id; a group's subcues follow it, sorted among
 * themselves (arrange). Moving a cue writes that cue alone, its `order` a number between its new neighbours' (orderAt),
 * so a group moves with everything in it; when no number fits any more, those cues are numbered 1, 2, 3… again
 * (placeIn). The rundown file (public/rundown-format.js) is the same list as one document, its cues in order and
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
 * Cues as a list has them: those of the list itself by `order`, each group followed by its subcues, by `order` among
 * themselves. A cue whose `parent` is gone is left out (its group was deleted; the engine deletes it as well), one whose
 * parent is no group any more follows it as a cue of the list.
 */
export function arrange(cues) {
  const sorted = [...cues].sort(byOrder);
  const top = new Map(sorted.filter((cue) => !cue.parent).map((cue) => [cue.id, []]));
  const groups = new Set(sorted.filter((cue) => !cue.parent && cue.group).map((cue) => cue.id));
  for (const cue of sorted) if (cue.parent) top.get(cue.parent)?.push(cue);
  const free = ({ parent, ...cue }) => cue;
  return sorted.filter((cue) => !cue.parent).flatMap((cue) => [cue, ...(groups.has(cue.id) ? top.get(cue.id) : top.get(cue.id).map(free))]);
}

/**
 * One list as a single record: `{ id, …list, items: [{ id, …cue }] }`, the cues in order. `cues` is the list's
 * cues as [cueId, value] entries (or a Map).
 */
export function assemble(id, list, cues = []) {
  const items = arrange([...cues].map(([cue, value]) => ({ id: cue, ...value })));
  return { id, ...list, items };
}

/** A cue (as a list record holds it, with its id) → the value of its key: without `id`, and without a file's `media`. */
export function cueValue(cue) {
  const { id, media, ...value } = cue ?? {};
  return value;
}

/**
 * A list record (a file's, or a new list's) → its keys as [[key, value]]: the list first, then each cue with
 * `order` 1, 2, 3… in the record's order. A cue whose id cannot be a key chunk, or repeats, gets a new id; one in a group the
 * record does not have is a cue of the list.
 */
export function split(rec) {
  const { id, items = [], ...list } = rec ?? {};
  const out = [[listKey(id), list]];
  const taken = new Set();
  const groups = new Map(); // a group's id in the record → its key's
  let n = 0;
  for (const cue of Array.isArray(items) ? items : []) {
    if (!cue || typeof cue !== 'object' || Array.isArray(cue)) continue;
    const cueId = isCueId(cue.id) && !taken.has(cue.id) ? cue.id : newCueId(taken);
    taken.add(cueId);
    if (cue.group && !cue.parent && !groups.has(cue.id)) groups.set(cue.id, cueId);
    out.push([cueKey(id, cueId), { ...cueValue(cue), order: ++n }]);
  }
  for (const [, cue] of out.slice(1)) {
    if (cue.parent === undefined) continue;
    if (groups.has(cue.parent)) {
      cue.parent = groups.get(cue.parent);
      delete cue.group; // groups are one level deep
    } else delete cue.parent;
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

/**
 * Where `cue` goes at index `at` of a list's `items` (in order, without it): `{ order, moved }`. Only its neighbours in the
 * same group (or, for a cue of the list, outside the groups) count. `moved` is empty, or those of them that are numbered
 * again first because no number fits between: `[{ id, order }]`.
 */
export function placeIn(items, cue, at) {
  const same = (x) => (x.parent ?? null) === (cue.parent ?? null);
  const others = items.filter(same);
  const i = items.slice(0, at).filter(same).length;
  const order = orderAt(others, i);
  if (order != null) return { order, moved: [] };
  const numbered = others.map((x, n) => ({ ...x, order: n + 1 }));
  return { order: orderAt(numbered, i), moved: numbered.filter((x, n) => x.order !== others[n].order).map(({ id, order }) => ({ id, order })) };
}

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
