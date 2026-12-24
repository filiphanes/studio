/**
 * The DMX show model in the browser: the `dmx/*` KV records folded into one plain object (pure: no DOM, no bus),
 * the lookups the panels share, and the records → engine manifest mapping the WASM mirror builds from.
 *
 *   createShow()                       an empty model
 *   applyChange(show, key, value)      fold one KV change (key relative to the KV root, `dmx/…`); returns what it was:
 *                                      { kind, id, part } with `type` 'record' | 'cue' | 'live' | 'programmer' | null
 *   list(show, kind) / cuesOf(show, cl)  records as sorted arrays of { id, …record }
 *   toMirrorManifest(show)             the engine manifest (ints for every enum, 0/1 for booleans) mirror.build() takes
 *   structuralKey(manifest)            the compile inputs only: equal keys compile to identical engines
 *   partsOf(show, fixture)             a fixture's parts (its subfixtures by number)
 *   resolveParts(show, id)             what a group selects, [[fixture, part], …] in its order; resolveGroup: its fixtures;
 *                                      resolveLines(show, lines): the same for lines that are in no group
 *
 * Records keep the README's shape (`{ name, fixtureType, universe, address }` …) with lowercase enums and booleans.
 * Ids are integers, except cue ids, which are decimals (`1`, `1.5`).
 */

// This module runs in browser panels and in Node tests. `@studio/util` resolves only in the browser
// (import map) and `../../public/util.js` only in Node (the hub serves public/ at the URL root), so the
// two helpers stay local rather than gaining a specifier that works in one runtime and 404s in the other.
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** The record kinds, as their KV segment. */
export const KINDS = ['family', 'channel-type', 'fixture-type', 'fixture', 'group', 'preset', 'cuelist', 'effect', 'interface', 'scenery'];

/** Lowercase record enums → the engine's ints (engine/src/dmx_show.h, dag/dmxe.h). */
export const ENUMS = {
  blend: { ltp: 0, htp: 1, min: 2, mult: 3 },
  res: { '8bit': 0, '16bit': 1 },
  mode: { normal: 0, chaser: 1, solo: 2, override: 3 },
  tracking: { none: 0, cuelist: 1, call: 2 },
  target: { fixture: 0, group: 1 },
  curve: { ramp: 0, smooth: 1, sine: 2, triangle: 3, square: 4, cosine: 5, 'ramp-down': 6, bounce: 7, random: 8, noise: 9, 'square-pwm': 10 },
  effectMode: { relative: 0, absolute: 1, attracted: 2, scale: 3 },
  direction: { forward: 0, backward: 1, bounce: 2, still: 3 },
  color: { none: 0, red: 1, green: 2, blue: 3, white: 4, level: 5 },
  steps: { even: 0, share: 1, smooth: 2, ring: 3 },
};

const enumInt = (table, v, fallback = 0) => (Object.hasOwn(table, v) ? table[v] : fallback);
const bit = (v) => (v ? 1 : 0);

export function createShow() {
  return {
    rec: Object.fromEntries(KINDS.map((k) => [k, new Map()])), // kind → Map(id → record)
    cues: new Map(), // cuelist id → Map(cue id → record)
    live: {
      gm: 1,
      blackout: false,
      bpm: 120, // the tempo
      groupMaster: new Map(), // group id → 0..1
      level: new Map(), // cuelist id → 0..1
      current: new Map(), // cuelist id → cue id (0 = off)
      clLive: new Map(), // cuelist id → { current, next, previous, fading, startedAt }
      effectLevel: new Map(), // effect id → 0..1, 0 = stopped
      effectLive: new Map(), // effect id → { running, cycles, at, speedHz }: where the host has it
      programmer: new Map(), // "fixture/sub/channelType" → 0..1
      timecode: {},
      status: null,
    },
  };
}

const intId = (s) => (/^\d+$/.test(s ?? '') ? Number(s) : null);
const cueNum = (s) => (/^\d+(\.\d+)?$/.test(s ?? '') ? Number(s) : null);

/**
 * What a `dmx/…` key names: { type, kind, id, part, cuelist, cue, fixture, sub, channelType } or null.
 * type: 'record' (one show object), 'cue', 'live' (a live control or read-only state), 'programmer'.
 */
export function parseKey(key) {
  if (typeof key !== 'string' || !key.startsWith('dmx/')) return null;
  const p = key.slice(4).split('/');
  const [kind] = p;
  if (kind === 'gm' && p.length === 1) return { type: 'live', kind: 'gm' };
  if (kind === 'blackout' && p.length === 1) return { type: 'live', kind: 'blackout' };
  if (kind === 'bpm' && p.length === 1) return { type: 'live', kind: 'bpm' };
  if (kind === 'status' && p.length === 1) return { type: 'live', kind: 'status' };
  if (kind === 'timecode' && p.length === 2) return { type: 'live', kind: 'timecode', part: p[1] };
  if (kind === 'programmer' && p.length === 4) {
    const [fixture, sub, channelType] = [intId(p[1]), intId(p[2]), intId(p[3])];
    if (fixture == null || sub == null || channelType == null) return null;
    return { type: 'programmer', kind, fixture, sub, channelType };
  }
  if (kind === 'cue' && p.length === 3) {
    const cuelist = intId(p[1]);
    const cue = cueNum(p[2]);
    return cuelist != null && cue != null ? { type: 'cue', kind, cuelist, cue } : null;
  }
  if (!KINDS.includes(kind)) return null;
  const id = intId(p[1]);
  if (id == null) return null;
  if (p.length === 2) return { type: 'record', kind, id };
  if (p.length === 3) {
    const part = p[2];
    const ok = (kind === 'group' && part === 'master') || (kind === 'cuelist' && ['level', 'current', 'live'].includes(part)) || (kind === 'effect' && ['level', 'live'].includes(part));
    return ok ? { type: 'live', kind, id, part } : null;
  }
  return null;
}

/** A channel in the programmer: the key of `live.programmer` and of a dmx/@program request (ui.js programmerWriter). */
export const progKey = (fixture, sub, channelType) => `${fixture}/${sub}/${channelType}`;
export const recordKey = (kind, id) => `dmx/${kind}/${id}`;
export const cueKey = (cuelist, cue) => `dmx/cue/${cuelist}/${fmtCue(cue)}`;
/** A cue number as its key segment and label: 1, 1.5 (no float noise). */
export const fmtCue = (n) => String(Math.round(Number(n) * 1000) / 1000);

/** Fold one change into the model. `value` undefined = deleted. Returns the parsed key (null when not ours). */
export function applyChange(show, key, value) {
  const k = parseKey(key);
  if (!k) return null;
  const del = value === undefined || value === null;
  const L = show.live;
  switch (k.type) {
    case 'record': {
      const map = show.rec[k.kind];
      if (del || !isObj(value)) map.delete(k.id);
      else map.set(k.id, value);
      if (k.kind === 'cuelist' && del) show.cues.delete(k.id);
      return k;
    }
    case 'cue': {
      let cues = show.cues.get(k.cuelist);
      if (del || !isObj(value)) {
        cues?.delete(k.cue);
        if (cues && !cues.size) show.cues.delete(k.cuelist);
      } else {
        if (!cues) show.cues.set(k.cuelist, (cues = new Map()));
        cues.set(k.cue, value);
      }
      return k;
    }
    case 'programmer': {
      const pk = `${k.fixture}/${k.sub}/${k.channelType}`;
      if (del || typeof value !== 'number') L.programmer.delete(pk);
      else L.programmer.set(pk, value);
      return k;
    }
    case 'live': {
      const set = (map, d) => (del || typeof value !== 'number' ? (d == null ? map.delete(k.id) : map.set(k.id, d)) : map.set(k.id, value));
      if (k.kind === 'gm') L.gm = del ? 1 : num(value, 1);
      else if (k.kind === 'blackout') L.blackout = value === true;
      else if (k.kind === 'bpm') L.bpm = del ? 120 : num(value, 120);
      else if (k.kind === 'status') L.status = del ? null : value;
      else if (k.kind === 'timecode') L.timecode = { ...L.timecode, [k.part]: del ? undefined : value };
      else if (k.part === 'master') set(L.groupMaster);
      else if (k.part === 'level') set(k.kind === 'effect' ? L.effectLevel : L.level);
      else if (k.part === 'current') set(L.current);
      else if (k.part === 'live') {
        const live = k.kind === 'effect' ? L.effectLive : L.clLive;
        if (del || !isObj(value)) live.delete(k.id);
        else live.set(k.id, value);
      }
      return k;
    }
  }
  return null;
}

const byId = (a, b) => a.id - b.id;

/** Records of a kind as [{ id, …record }], by id. */
export function list(show, kind) {
  const map = show.rec[kind];
  return map ? [...map].map(([id, r]) => ({ ...r, id })).sort(byId) : [];
}

/** One record (with its id) or null. */
export function get(show, kind, id) {
  const r = show.rec[kind]?.get(Number(id));
  return r ? { ...r, id: Number(id) } : null;
}

/** A cuelist's cues as [{ id, …record }] by cue number. */
export function cuesOf(show, cuelist) {
  const map = show.cues.get(Number(cuelist));
  return map ? [...map].map(([id, r]) => ({ ...r, id })).sort(byId) : [];
}

/** A display name: the record's name, else the kind's fallback with the id. */
export const nameOf = (show, kind, id) => show.rec[kind]?.get(Number(id))?.name || `${id}`;

/** The highest id of a kind + 1 (1 when none). */
export function nextId(show, kind) {
  let m = 0;
  for (const id of show.rec[kind]?.keys() ?? []) if (id > m) m = id;
  return m + 1;
}

const PARTS = new WeakMap(); // a fixture type's channels → its parts
/** The parts of a fixture: its subfixtures by number, 0 being the whole fixture's own channels. [0] without channels. */
export function partsOf(show, fixtureId) {
  const channels = channelsOf(show, fixtureId);
  if (!channels.length) return [0];
  if (!PARTS.has(channels)) PARTS.set(channels, [...new Set(channels.map((c) => num(c.subId)))].sort((a, b) => a - b));
  return PARTS.get(channels);
}

/** What lines select, in their order: [[fixture, part], …] (the engine's rules: dmx_show.c groups_resolve). */
export function resolveLines(show, lines, seen = new Set()) {
  const out = new Map();
  for (const l of Array.isArray(lines) ? lines : []) {
    const from = num(l.from, 1);
    const to = l.thru ? num(l.to, from) : from;
    const records = l.target === 'group' ? show.rec.group : show.rec.fixture;
    const ids = from === to ? [from].filter((id) => records.has(id)) : [...records.keys()].filter((id) => id >= Math.min(from, to) && id <= Math.max(from, to)).sort((a, b) => (to < from ? b - a : a - b));
    const [first, last] = [num(l.subFrom), num(l.subTo) || num(l.subFrom)];
    const every = Math.max(1, num(l.every, 1));
    let [at, nth, part] = [null, -1, 0]; // the fixture it is at, how many before it, how many parts of it before this one
    for (const id of ids) {
      const named = l.target === 'group' ? resolveParts(show, id, new Set(seen)) : partsOf(show, id).map((p) => [id, p]);
      if (l.target !== 'group' && first && last < first) named.reverse();
      for (const [fixture, p] of named) {
        if (first && (p < Math.min(first, last) || p > Math.max(first, last))) continue;
        if (fixture !== at) [at, nth, part] = [fixture, nth + 1, 0];
        if ((first ? part++ : nth) % every) continue;
        const key = `${fixture}/${p}`;
        if (l.plus === false) out.delete(key);
        else if (!out.has(key)) out.set(key, [fixture, p]);
      }
    }
  }
  return [...out.values()];
}

/** What a group selects: [[fixture, part], …]. */
export function resolveParts(show, groupId, seen = new Set()) {
  const g = show.rec.group.get(Number(groupId));
  if (!g || seen.has(Number(groupId))) return [];
  seen.add(Number(groupId));
  return resolveLines(show, g.lines, seen);
}

/** The fixtures of which a group selects something, in its order. */
export const resolveGroup = (show, groupId) => [...new Set(resolveParts(show, groupId).map(([fixture]) => fixture))];

/** The channels of a fixture's type (or []). */
export function channelsOf(show, fixtureId) {
  const f = show.rec.fixture.get(Number(fixtureId));
  const ft = f && show.rec['fixture-type'].get(f.fixtureType);
  return Array.isArray(ft?.channels) ? ft.channels : [];
}

/** The programmer as [{ fixtureId, subId, channelType, value }] (the value shape of cues). */
export function programmerValues(show) {
  return [...show.live.programmer]
    .map(([k, value]) => {
      const [fixtureId, subId, channelType] = k.split('/').map(Number);
      return { fixtureId, subId, channelType, value };
    })
    .sort((a, b) => a.fixtureId - b.fixtureId || a.subId - b.subId || a.channelType - b.channelType);
}

/**
 * The programmer as the values of a preset, [{ channelType, value }]: one per channel type, what the Programmer's bars
 * show for `fixtures` (the first one that has the channel type counts), of those
 * that are selected in part only these parts. Without fixtures, the whole programmer.
 */
export function programmerPreset(show, fixtures = [], parts = {}) {
  const all = programmerValues(show);
  const own = fixtures.length ? fixtures.flatMap((id) => all.filter((v) => v.fixtureId === id && (parts[id]?.includes(v.subId) ?? true))) : all;
  const values = new Map();
  for (const v of own) if (!values.has(v.channelType)) values.set(v.channelType, v.value);
  return [...values].map(([channelType, value]) => ({ channelType, value }));
}

/** Merge values into a list (same fixture/sub/channel type replaced), sorted like programmerValues. */
export function mergeValues(base, add) {
  const key = (v) => `${v.fixtureId}/${v.subId}/${v.channelType}`;
  const m = new Map((Array.isArray(base) ? base : []).map((v) => [key(v), v]));
  for (const v of add) m.set(key(v), v);
  return [...m.values()].sort((a, b) => a.fixtureId - b.fixtureId || a.subId - b.subId || a.channelType - b.channelType);
}

/** The effects the operator runs, [{ effect, level }]: those no current cue names. */
export function effectsByHand(show) {
  const cued = new Set([...show.live.current].flatMap(([cl, cue]) => (show.cues.get(cl)?.get(cue)?.effects ?? []).map((e) => e.effect)));
  return list(show, 'effect').flatMap(({ id }) => ((show.live.effectLevel.get(id) ?? 0) > 0 && !cued.has(id) ? [{ effect: id, level: show.live.effectLevel.get(id) }] : []));
}

/** What a cue stores: the programmer and the effects the operator runs, or null when there is neither. */
export function cueContent(show) {
  const content = { values: programmerValues(show), effects: effectsByHand(show) };
  return content.values.length || content.effects.length ? content : null;
}

/** A cue record with that merged into it. */
export function mergeCue({ id: _id, ...rec }, { values, effects }) {
  const kept = (rec.effects ?? []).filter((e) => !effects.some((x) => x.effect === e.effect));
  return { ...rec, values: mergeValues(rec.values, values), effects: [...kept, ...effects] };
}

// ───────────────────────── records → engine manifest ─────────────────────────

/** What the engine needs of an effect's `colors`: the list, or how its frames are, and which fixture or group has which of their cells. */
function colorsOf(c) {
  if (!isObj(c)) return null;
  return {
    list: (c.list ?? []).map((hex) => [1, 3, 5].map((i) => parseInt(String(hex).slice(i, i + 2), 16) || 0)),
    framed: bit(c.source),
    tones: num(c.tones),
    steps: enumInt(ENUMS.steps, c.steps),
    gamma: num(c.gamma, 1),
    areas: (c.areas ?? []).map((a) => ({ target: a.group ? ENUMS.target.group : ENUMS.target.fixture, id: num(a.group || a.fixture), columns: num(a.columns), rows: num(a.rows, 1), reverse: bit(a.reverse) })),
  };
}

/**
 * The manifest the mirror builds the engine from: every record kind the engine compiles, ids ascending, enums as
 * the engine's ints and booleans as 0/1. Presets, interfaces and scenery are not compiled (display and output
 * routing only). Live values (bpm, effect level) ride along for the build; the store applies them again live.
 */
export function toMirrorManifest(show) {
  const L = show.live;
  return {
    families: list(show, 'family').map((f) => ({ id: f.id, name: String(f.name ?? ''), blend: enumInt(ENUMS.blend, f.blend, 1), reactGm: bit(f.reactGm !== false) })),
    channelTypes: list(show, 'channel-type').map((c) => ({
      id: c.id,
      family: num(c.family),
      name: String(c.name ?? ''),
      blend: enumInt(ENUMS.blend, c.blend, 1),
      reactGm: bit(c.reactGm !== false),
      defaultValue: num(c.defaultValue),
    })),
    fixtureTypes: list(show, 'fixture-type').map((t) => ({
      id: t.id,
      name: String(t.name ?? ''),
      channels: (Array.isArray(t.channels) ? t.channels : []).map((ch) => ({
        channelType: num(ch.channelType),
        subId: num(ch.subId),
        dmxChannel: num(ch.dmxChannel, 1),
        res: enumInt(ENUMS.res, ch.res),
        invert: bit(ch.invert),
        defaultValue: num(ch.defaultValue),
      })),
    })),
    fixtures: list(show, 'fixture').map((f) => ({ id: f.id, name: String(f.name ?? ''), fixtureType: num(f.fixtureType), universe: num(f.universe, 1), address: num(f.address, 1) })),
    groups: list(show, 'group').map((g) => ({
      id: g.id,
      name: String(g.name ?? ''),
      lines: (Array.isArray(g.lines) ? g.lines : []).map((l) => ({ plus: bit(l.plus !== false), target: enumInt(ENUMS.target, l.target), from: num(l.from, 1), thru: bit(l.thru), to: num(l.to, num(l.from, 1)), subFrom: num(l.subFrom), subTo: num(l.subTo), every: num(l.every, 1) })),
    })),
    cuelists: list(show, 'cuelist').map((cl) => ({
      id: cl.id,
      name: String(cl.name ?? ''),
      mode: enumInt(ENUMS.mode, cl.mode),
      tracking: enumInt(ENUMS.tracking, cl.tracking),
      fadeSec: num(cl.fadeSec, 1),
      offFadeSec: num(cl.offFadeSec, 1),
      cues: cuesOf(show, cl.id).map((c) => ({
        cueId: c.id,
        name: String(c.name ?? ''),
        fadeSec: num(c.fadeSec, 1),
        delaySec: num(c.delaySec),
        autoFollowSec: num(c.autoFollowSec),
        values: (Array.isArray(c.values) ? c.values : []).map((v) => ({ fixtureId: num(v.fixtureId), subId: num(v.subId), channelType: num(v.channelType), value: num(v.value) })),
        effects: (c.effects ?? []).map((e) => ({ effect: num(e.effect), level: num(e.level, 1) })),
      })),
    })),
    bpm: L.bpm,
    effects: list(show, 'effect').map((e) => ({
      id: e.id,
      name: String(e.name ?? ''),
      speedHz: num(e.speedHz, 0.5),
      tempo: bit(e.tempo),
      level: L.effectLevel.get(e.id) ?? 0,
      rows: (Array.isArray(e.rows) ? e.rows : []).map((r) => ({
        group: num(r.group),
        channelType: num(r.channelType),
        offset: num(r.offset),
        buddying: num(r.buddying, 1),
        wings: num(r.wings, 1),
        repeat: num(r.repeat),
        shuffle: bit(r.shuffle),
        whole: bit(r.whole),
        rate: num(r.rate, 1),
        phase: num(r.phase),
        direction: enumInt(ENUMS.direction, r.direction),
        swing: num(r.swing),
        curve: enumInt(ENUMS.curve, r.curve, 2),
        width: num(r.width, 0.5),
        seed: num(r.seed),
        color: enumInt(ENUMS.color, r.color),
        mode: enumInt(ENUMS.effectMode, r.mode),
        size: num(r.size, 1),
        curveOrigin: num(r.curveOrigin, 0.5),
      })),
      colors: colorsOf(e.colors),
    })),
  };
}

/** The compile inputs of a mirror manifest (names and live values left out): equal keys, identical engines. */
export function structuralKey(m) {
  return JSON.stringify([
    m.families.map((f) => [f.id, f.blend, f.reactGm]),
    m.channelTypes.map((c) => [c.id, c.family, c.blend, c.reactGm, c.defaultValue]),
    m.fixtureTypes.map((t) => [t.id, t.channels.map((c) => [c.channelType, c.subId, c.dmxChannel, c.res, c.invert, c.defaultValue])]),
    m.fixtures.map((f) => [f.id, f.fixtureType, f.universe, f.address]),
    m.groups.map((g) => [g.id, g.lines.map((l) => [l.plus, l.target, l.from, l.thru, l.to, l.subFrom, l.subTo, l.every])]),
    m.cuelists.map((c) => [c.id, c.mode, c.tracking, c.fadeSec, c.offFadeSec, c.cues.map((q) => [q.cueId, q.fadeSec, q.delaySec, q.autoFollowSec, q.values.map((v) => [v.fixtureId, v.subId, v.channelType, v.value]), q.effects.map((e) => [e.effect, e.level])])]),
    m.effects.map((e) => [e.id, e.speedHz, e.tempo, e.rows.map(Object.values), e.colors]),
  ]);
}

// ───────────────────────── fixture ↔ DMX channel lookups ─────────────────────────

/**
 * Both directions of the hover link between rig views and wire views, built once per patch:
 * { chanOf: Map(universe → Int32Array(512) fixture id per channel, 0 = none), rangeOf: Map(fixture → { universe, from, to }) }.
 */
export function channelIndex(show) {
  const chanOf = new Map();
  const rangeOf = new Map();
  for (const f of list(show, 'fixture')) {
    let fp = 0;
    for (const ch of channelsOf(show, f.id)) fp = Math.max(fp, num(ch.dmxChannel) + (ch.res === '16bit' ? 1 : 0));
    if (!fp || !(f.address >= 1)) continue;
    const r = Object.freeze({ universe: f.universe, from: f.address, to: f.address + fp - 1 });
    rangeOf.set(f.id, r);
    let arr = chanOf.get(r.universe);
    if (!arr) chanOf.set(r.universe, (arr = new Int32Array(512)));
    for (let c = r.from; c <= Math.min(r.to, 512); c++) if (!arr[c - 1]) arr[c - 1] = f.id;
  }
  return { chanOf, rangeOf };
}

/** The universes with patched fixtures, ascending. */
export function universesOf(show) {
  const used = [...show.rec.fixture.values()].map((f) => f.universe).filter(Number.isInteger);
  return [...new Set(used)].sort((a, b) => a - b);
}
