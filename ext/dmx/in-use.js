/**
 * Which records of the lighting show name one of its records (`"contributes": { "shell.inUse": … }`, docs/extensions.md "Undo"):
 * a fixture in a group, a cue, an effect or the programmer; a channel type in a fixture type; and so on.
 */
import { parseKey } from './lib/model.js';

const some = (list, fn) => Array.isArray(list) && list.some(fn);
const inLines = (r, target, id) => some(r.lines, (l) => l.target === target && (l.thru ? id >= Math.min(l.from, l.to) && id <= Math.max(l.from, l.to) : l.from === id));
const inValues = (field) => (r, id) => some(r.values, (v) => v[field] === id);

/** The kind of a record → where it is named: a pattern, and whether the value at such a key names it. */
const NAMED = {
  family: { 'dmx/channel-type/*': (r, id) => r.family === id },
  'channel-type': {
    'dmx/fixture-type/*': (r, id) => some(r.channels, (c) => c.channelType === id),
    'dmx/preset/*': inValues('channelType'),
    'dmx/cue/*/*': inValues('channelType'),
    'dmx/effect/*': (r, id) => some(r.rows, (row) => row.channelType === id),
    'dmx/programmer/*/*/*': (_v, id, key) => parseKey(key)?.channelType === id,
  },
  'fixture-type': { 'dmx/fixture/*': (r, id) => r.fixtureType === id },
  fixture: {
    'dmx/group/*': (r, id) => inLines(r, 'fixture', id),
    'dmx/preset/*': inValues('fixtureId'),
    'dmx/cue/*/*': inValues('fixtureId'),
    'dmx/effect/*': (r, id) => some(r.colors?.areas, (a) => a.fixture === id),
    'dmx/programmer/*/*/*': (_v, id, key) => parseKey(key)?.fixture === id,
  },
  group: {
    'dmx/group/*': (r, id) => inLines(r, 'group', id),
    'dmx/effect/*': (r, id) => some(r.colors?.areas, (a) => a.group === id) || some(r.rows, (row) => row.group === id),
  },
  effect: { 'dmx/cue/*/*': (r, id) => some(r.effects, (e) => e.effect === id) },
};

export async function usedBy(key, kv) {
  const k = parseKey(key);
  const places = Object.entries((k?.type === 'record' && NAMED[k.kind]) || {});
  const found = await Promise.all(places.map(async ([pattern, names]) => [...(await kv.fetchEntries(pattern))].filter(([at, { value }]) => value != null && names(value, k.id, at))));
  return found.flat().map(([at, { revision }]) => ({ key: at, revision }));
}
