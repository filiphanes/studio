/**
 * What the sockets of a patch can get and get now, out of the desk's definitions: for the Routing panel, pure. A desk names a
 * source in one parameter (`source`: `bus/3`, `fx/1 L`, `Card 5`) or in two (`group`, `input`).
 */
import { LABELS, parseStrip } from './model.js';

/** The parameters of a socket that say what it gets. */
export const SOURCES = ['source', 'group', 'input'];
const leafOf = (socket, name) => `to/${socket}/${name}`;

/** The sockets as [socket, its parameters], numbered ones in order, named ones as the driver gives them. */
export function socketsOf(def) {
  const found = new Map();
  for (const leaf of Object.keys(def)) {
    const [, socket, name] = /^to\/([^/]+)\/(.+)$/.exec(leaf) ?? [];
    if (socket) found.set(socket, [...(found.get(socket) ?? []), name]);
  }
  return [...found].sort(([a], [b]) => Number(a) - Number(b) || 0);
}

/** One source: { text, strip: [kind, n] | null, side: 'L' | 'R' | '' }. */
function named(value) {
  const [, id, side = ''] = /^(\w+\/\d+)(?: ([LR]))?$/.exec(value) ?? [];
  const strip = parseStrip(id);
  return { text: value, strip, side: strip ? side : '' };
}
function numbered(about, group, n) {
  const kind = about.groups?.[group]?.strips;
  if (group === 'OFF') return { text: group, strip: null, side: '' };
  return { text: `${group} ${n}`, strip: kind ? [kind, Math.ceil(n / 2)] : null, side: kind ? (n % 2 ? 'L' : 'R') : '' };
}

/** What a socket gets, by `get(leaf)`; null while the desk has not said, or has no such socket. */
export function sourceOf(about, get, socket) {
  const [source, group, input] = SOURCES.map((name) => get(leafOf(socket, name)));
  if (source !== undefined) return named(source);
  return group === undefined || input === undefined ? null : numbered(about, group, input);
}

/** A group with no more than this many has no tab of its own. */
const FEW = 2;

/** What a socket can get, in groups: [{ id, items: [{ text, strip, side, set: { <leaf>: value } }] }]. The first, '', has what comes in ones and twos. */
export function choicesOf(about, def, socket) {
  const groups = new Map();
  const add = (id, item) => groups.set(id, [...(groups.get(id) ?? []), item]);
  const [source, group, input] = SOURCES.map((name) => leafOf(socket, name));
  for (const value of def[source]?.enum ?? []) {
    const item = named(value);
    add(item.strip ? LABELS[item.strip[0]] : value.replace(/\s*\d+([–+]\d+)?$/, ''), { ...item, set: { [source]: value } });
  }
  for (const id of def[group]?.enum ?? []) {
    const { minimum, maximum } = def[input];
    if (id === 'OFF') add(id, { ...numbered(about, id), set: { [group]: id } });
    else for (let n = minimum; n <= Math.min(maximum, about.groups?.[id]?.count ?? maximum); n++) add(id, { ...numbered(about, id, n), set: { [group]: id, [input]: n } });
  }
  const own = [...groups].filter(([, items]) => items.length > FEW);
  return [{ id: '', items: [...groups.values()].filter((items) => items.length <= FEW).flat() }, ...own.map(([id, items]) => ({ id, items }))];
}

export const isSet = (get, { set }) => Object.entries(set).every(([leaf, value]) => get(leaf) === value);

/** The following sources for the following sockets, after what `socket` gets: { "<leaf>": value }, empty when there is no next one. */
export function following(about, def, get, socket) {
  const sockets = socketsOf(def).map(([id]) => id);
  const run = choicesOf(about, def, socket).find((g) => g.id && g.items.some((item) => isSet(get, item)));
  const values = {};
  if (!run) return values;
  const start = run.items.findIndex((item) => isSet(get, item));
  for (let i = 1; start + i < run.items.length; i++) {
    const next = sockets[sockets.indexOf(socket) + i];
    const item = next && sourceOf(about, get, next) && choicesOf(about, def, next).find((g) => g.id === run.id)?.items.find((one) => one.text === run.items[start + i].text);
    if (!item) break;
    Object.assign(values, item.set);
  }
  return values;
}
