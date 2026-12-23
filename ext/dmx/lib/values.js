/**
 * The values of a cue (`[{ fixtureId, subId, channelType, value }]`) as a sheet: a row per fixture, a column per channel
 * type. Pure (the Inspector's inspect/values.js draws it). The list keeps its order: a change is made in place, a new
 * value goes to the end.
 */
import { channelsOf } from './model.js';

export const slotKey = (fixtureId, subId, channelType) => `${fixtureId}/${subId ?? 0}/${channelType}`;
const keyOf = (v) => slotKey(v.fixtureId, v.subId, v.channelType);

/** value by slot; the last one of a doubled slot counts, as in the engine. */
export const valueIndex = (values) => new Map(values.map((v) => [keyOf(v), v.value]));

/**
 * { columns: [channelType], rows: [{ id, subs: [subId], slots: Map(channelType → [subId]) }] }: the fixtures and channel
 * types of the values, plus `fixtures` and `channels` that have none yet. Columns stand in the order the fixtures' types
 * list them. A row's slots are those the fixture has (its patch) or the values name.
 */
export function sheetOf(model, values, { fixtures = [], channels = [] } = {}) {
  const used = new Set(channels);
  const byFixture = new Map([...fixtures].map((id) => [id, []]));
  for (const v of values) {
    used.add(v.channelType);
    if (!byFixture.has(v.fixtureId)) byFixture.set(v.fixtureId, []);
    byFixture.get(v.fixtureId).push(v);
  }
  const columns = new Set();
  const rows = [...byFixture].sort(([a], [b]) => a - b).map(([id, own]) => {
    const slots = new Map();
    for (const { channelType, subId } of [...channelsOf(model, id), ...own]) {
      if (!used.has(channelType)) continue;
      columns.add(channelType);
      if (!slots.has(channelType)) slots.set(channelType, new Set());
      slots.get(channelType).add(subId ?? 0);
    }
    const sorted = (set) => [...set].sort((a, b) => a - b);
    return { id, subs: sorted(new Set([...slots.values()].flatMap((s) => [...s]))), slots: new Map([...slots].map(([ct, s]) => [ct, sorted(s)])) };
  });
  return { columns: [...new Set([...columns, ...used])], rows };
}

/** The list with these values set: `changes` has the shape of the list. */
export function setValues(values, changes) {
  const next = new Map(changes.map((c) => [keyOf(c), c]));
  const kept = values.map((v) => (next.has(keyOf(v)) ? { ...v, value: next.get(keyOf(v)).value } : v));
  const had = new Set(values.map(keyOf));
  return [...kept, ...[...next].filter(([k]) => !had.has(k)).map(([, c]) => c)];
}

// ── whole fixtures and channel types ──

/** Map(channelType → [subId]) of what a fixture is patched with. */
function slotsOf(model, id) {
  const out = new Map();
  for (const { channelType, subId } of channelsOf(model, id)) out.set(channelType, [...(out.get(channelType) ?? []), subId ?? 0]);
  return out;
}

/** `own` (the values of one fixture and channel type) for other slots: the subfixtures both have, else its first value on all. */
function carry(own, fixtureId, channelType, subs) {
  const same = own.filter((v) => subs.includes(v.subId ?? 0));
  const from = same.length ? same : subs.map((subId) => ({ subId, value: own[0].value }));
  return from.map(({ subId, value }) => ({ fixtureId, subId: subId ?? 0, channelType, value }));
}

const atDefault = (model, fixtureId, channelType, subs) => subs.map((subId) => ({ fixtureId, subId, channelType, value: model.rec['channel-type'].get(channelType)?.defaultValue ?? 0 }));

/** A fixture that shares no channel type with the list: the first family it has (a colour, the intensity), at the defaults. */
function firstFamily(model, id) {
  const slots = slotsOf(model, id);
  const family = (ct) => model.rec['channel-type'].get(ct)?.family;
  const [first] = slots.keys();
  return [...slots].filter(([ct]) => ct === first || (family(ct) != null && family(ct) === family(first))).flatMap(([ct, subs]) => atDefault(model, id, ct, subs));
}

/** Add a fixture: it takes the value the first fixture with each of the recorded channel types has. */
export function addFixture(model, values, id) {
  const slots = slotsOf(model, id);
  const taken = [...new Set(values.map((v) => v.channelType))].filter((ct) => slots.has(ct)).flatMap((ct) => {
    const of = values.filter((v) => v.channelType === ct);
    return carry(of.filter((v) => v.fixtureId === of[0].fixtureId), id, ct, slots.get(ct));
  });
  return [...values, ...(taken.length ? taken : firstFamily(model, id))];
}

/** Add a channel type, at its default, to those of the fixtures that have it. */
export const addChannel = (model, values, ct, fixtures) => [...values, ...fixtures.flatMap((id) => atDefault(model, id, ct, slotsOf(model, id).get(ct) ?? []))];

/** Put fixture `to` in the place of `from`, with the values of the channel types both have. */
export function replaceFixture(model, values, from, to) {
  const slots = slotsOf(model, to);
  const own = values.filter((v) => v.fixtureId === from);
  if (!own.length) return addFixture(model, values, to);
  const taken = [...new Set(own.map((v) => v.channelType))].filter((ct) => slots.has(ct)).flatMap((ct) => carry(own.filter((v) => v.channelType === ct), to, ct, slots.get(ct)));
  const next = taken.length ? taken : firstFamily(model, to);
  return values.flatMap((v) => (v === own[0] ? next : v.fixtureId === from ? [] : [v]));
}

/** Give the values of channel type `from` to `to`, among these fixtures. One without `to` keeps what it has. */
export function replaceChannel(model, values, from, to, fixtures) {
  if (!values.some((v) => v.channelType === from)) return addChannel(model, values, to, fixtures);
  const done = new Set();
  return values.flatMap((v) => {
    const subs = v.channelType === from ? slotsOf(model, v.fixtureId).get(to) : null;
    if (!subs) return [v];
    if (done.has(v.fixtureId)) return [];
    done.add(v.fixtureId);
    return carry(values.filter((o) => o.fixtureId === v.fixtureId && o.channelType === from), v.fixtureId, to, subs);
  });
}
