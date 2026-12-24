/**
 * Patch math (pure): fixture footprints, occupied DMX ranges, the next free address and id, and the name
 * increment used when a record is duplicated. Fixtures and fixture types are the KV records with their ids
 * ({ id, fixtureType, universe, address }, { id, channels }).
 */

export const DMX_CHANNELS = 512;

/** Where a fixture is patched, as it is written on a plan: “2.15” is universe 2, address 15. */
export const addressText = (f) => `${f.universe}.${f.address}`;

/** The way back: { universe, address }, an address alone staying in `universe`; null when it is neither. */
export function parseAddress(text, universe) {
  const [, u, a] = /^\s*(?:(\d+)\s*[./:]\s*)?(\d+)\s*$/.exec(text) ?? [];
  return a ? { universe: u ? Number(u) : universe, address: Number(a) } : null;
}

/** The DMX footprint of a fixture type: the highest channel it uses, the fine byte of a 16-bit channel included. */
export function footprintOf(ft) {
  let f = 0;
  for (const ch of Array.isArray(ft?.channels) ? ft.channels : []) {
    const end = (Number(ch.dmxChannel) || 0) + (ch.res === '16bit' ? 1 : 0);
    if (end > f) f = end;
  }
  return f;
}

/** Occupied ranges per universe: { universe: [{ fixtureId, from, to }] } (fixtures without a footprint skipped). */
export function occupiedRanges(fixtures, types) {
  const ranges = {};
  for (const f of fixtures ?? []) {
    const fp = footprintOf(types.get?.(f.fixtureType) ?? types[f.fixtureType]);
    if (!fp) continue;
    (ranges[f.universe] ??= []).push({ fixtureId: f.id, from: f.address, to: f.address + fp - 1 });
  }
  return ranges;
}

/**
 * The first address on `universe` where `footprint` channels fit without overlapping a patched fixture (1 when
 * the universe is empty); 0 when nothing fits. Gaps are reused, so deleting a fixture frees its range again.
 */
export function nextFreeAddress(fixtures, types, universe, footprint = 1) {
  const fp = Math.max(1, footprint | 0);
  const taken = (occupiedRanges(fixtures, types)[universe] ?? []).slice().sort((a, b) => a.from - b.from);
  let at = 1;
  for (const r of taken) {
    if (at + fp - 1 < r.from) break;
    if (r.to >= at) at = r.to + 1;
  }
  return at + fp - 1 <= DMX_CHANNELS ? at : 0;
}

/** Fixtures whose range overlaps `candidate` ({ id?, fixtureType, universe, address }), excluding itself. */
export function overlaps(fixtures, types, candidate) {
  const fp = footprintOf(types.get?.(candidate.fixtureType) ?? types[candidate.fixtureType]);
  if (!fp) return [];
  const from = candidate.address;
  const to = from + fp - 1;
  const out = [];
  for (const r of occupiedRanges(fixtures, types)[candidate.universe] ?? []) {
    if (r.fixtureId === candidate.id) continue;
    if (r.from <= to && from <= r.to) out.push(r.fixtureId);
  }
  return out;
}

/** max id + 1 (1 when none); `items` are records with ids or plain ids. */
export function nextId(items) {
  let m = 0;
  for (const x of items ?? []) {
    const id = typeof x === 'number' ? x : x?.id;
    if (Number.isFinite(id) && id > m) m = id;
  }
  return Math.floor(m) + 1;
}

/**
 * The name of a duplicate: the LAST number in the name goes up ("3 - RGB Spot" → "4 - RGB Spot",
 * "Spot 2" → "Spot 3"); a name without a number gets " 2".
 */
export function incrementName(name, fallback = 2) {
  const s = String(name ?? '');
  const m = s.match(/^(.*\D)?(\d+)(\D*)$/);
  if (m && m[2]) return (m[1] ?? '') + (parseInt(m[2], 10) + 1) + (m[3] ?? '');
  return s ? `${s} ${fallback}` : String(fallback);
}

/**
 * A duplicate of a fixture: the next id, the incremented name, the same type and universe at the next free address
 * that fits it. null when the universe is full.
 */
export function duplicateFixture(fixtures, types, f) {
  const fp = footprintOf(types.get?.(f.fixtureType) ?? types[f.fixtureType]);
  const address = nextFreeAddress(fixtures, types, f.universe, fp || 1);
  if (!address) return null;
  return { id: nextId(fixtures), record: { name: incrementName(f.name), fixtureType: f.fixtureType, universe: f.universe, address } };
}
