/**
 * What a mixing desk is here, whatever its make: pure functions shared by the backend, the drivers and the panels.
 *
 * A strip is `<kind>/<n>` and a parameter `<kind>/<n>/<leaf>`; its KV key is `audio/<desk>/` + that, by the id of the desk's record
 * `channel/audio/<desk>`. Every desk uses the same names and units (dB, Hz, ms, pan −100…100), so a cue or a rule does not know
 * what make it moves:
 *
 *   name, color, fader, mute, silenced, pan, solo         silenced: silent by a group, a DCA or the like, whatever its own mute says
 *   send/<kind>/<n>/{on,level,pan,tap}                    to a bus, group, matrix, effect or main strip
 *   input/… source/… filter/… gate/… gatekey/… dyn/… dynkey/… eq/on eq/<band>/{gain,freq,q,type} insert/… delay/…
 *   geq/<Hz>, geq/level                                   a graphic equaliser: 20, 25, 31, 40 … 20000
 *   loudness/{on,preset,gain}                             a loudness processor, at the end of a main mix
 *   dcas, mutegroups                                      the numbers of the groups the strip belongs to
 *
 * An effect unit of the desk is `rack/<n>`: opened, set and copied like a strip, but no strip, so no mixer lists it:
 *
 *   model, mix, insert, source/…                          what it is, and what feeds it
 *   par/<name>, par/geq/<Hz>                              the model's own parameters; of two mono effects in one: par/a/…, par/b/…
 *
 * A group of a desk's outputs, or of the blocks behind them, is `patch/<n>`, opened and set like a strip too:
 *
 *   to/<socket>/{source,tap,invert,…}                     what goes there; on a desk that names it in two, group and input
 *   alt                                                   the desk's second set of inputs is in use: a virtual soundcheck
 *
 * The spectrum analyser is `rta/1`, opened and set like the others; what it measures comes as a stream (below):
 *
 *   source, tap, detector, decay                          the strip it listens to (`ch/1`), and how
 *   now, nowTap                                           what it listens to in truth, on a desk whose own screens move it
 *
 * The DCAs made here are `vca/<n>`: name, fader and mute like any strip, strips (['ch/1', …]) and link (a member moved takes the others along).
 *
 * What a desk has of it, its driver says once connected (KV `audio/<desk>/about`), and the panels draw no more than that:
 *
 *   { type, strips: { <kind>: { count | numbers, has: ['fader', …], detail, sends: { <kind>: ['on', 'level'] }, silencedBy } } },
 *     `numbers`: which there are now, of a kind that has gaps and that comes and goes; `silencedBy`: 'layer' when that is what silences one, else its groups,
 *     mix: which of a machine's mixes this is | absent,
 *     effects: { count, names: { <model>: 'Hall Reverb' }, takes: { <model>: ['L', 'R'] } } | absent; `takes`: the gain reductions its meters have,
 *     patches: ['xlr', …] by <n>, each a name in the catalog (`patch.xlr`) | absent,
 *     groups: { LCL: { count }, BUS: { count, strips: 'bus' } } | absent: what `group` and `input` can name; of `strips`, left and right in turn,
 *     rta: { bands, from, to, has: ['source', …], kinds: ['ch', …] } | absent: `from` to `to` in Hz, even over the octaves; `kinds` it can listen to,
 *     colors: ['#…' by the value of `color`], scenes: { min, max, names } | absent }
 */

import { fail } from '@studio/codes';

/** The makes of desk there is a driver for (drivers/index.js), as `channel/audio/<desk>` names them. */
export const MAKES = { wing: 'Behringer WING', x32: 'Behringer X32 / Midas M32', xair: 'Behringer X-Air / Midas M-Air', sq: 'Allen & Heath SQ', playout: 'Playout' };

/** The kinds of strip a desk may have, in the order they are shown, with their prefix. */
export const LABELS = { ch: 'CH', aux: 'AUX', fx: 'FX', grp: 'GRP', bus: 'BUS', fxs: 'FXS', main: 'MAIN', mtx: 'MTX', dca: 'DCA', mgrp: 'MG', vca: 'VCA' };
/** The DCAs every desk gets from here (lib/vca.js): strips the backend adds to what the driver says. */
export const VCA = 'vca';
export const VCAS = { count: 8, has: ['name', 'fader', 'mute'] };
export const withVcas = (desk) => ({ ...desk, strips: { ...desk.strips, [VCA]: VCAS } });
/** The kind of an effect unit's address. */
export const RACK = 'rack';
/** The kind of a patch's address. */
export const PATCH = 'patch';
/** The address of the spectrum analyser: no desk here has two. */
export const RTA = 'rta/1';
const KIND = [...Object.keys(LABELS), RACK, PATCH, 'rta'].join('|');

/** The key of what is under a desk: a parameter, `status`, a stream or a request of its own. */
export const deskKey = (desk, param) => `audio/${desk}/${param}`;
/** A desk's key as [its id, what is under it], or null for any other (`audio/@discover`). */
export const ofDesk = (key) => /^audio\/([^/@]+)\/(.+)$/.exec(key)?.slice(1) ?? null;
/** `ch/1` of a parameter, or null (`status`). */
export const stripOf = (param) => new RegExp(`^((?:${KIND})/[1-9]\\d*)/`).exec(param)?.[1] ?? null;
/** 'ch/1' as ['ch', 1]; null for anything else. */
export const parseStrip = (id) => {
  const [, kind, n] = new RegExp(`^(${KIND})/([1-9]\\d*)$`).exec(id ?? '') ?? [];
  return kind ? [kind, Number(n)] : null;
};
export const stripLabel = (kind, n) => `${kind === RACK ? 'EFFECT' : (LABELS[kind] ?? kind)} ${n}`;

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);
/** The numbers of a kind's strips, by its description: 1 to its count, or whichever there are. */
const numbersOf = ({ count, numbers }) => numbers ?? range(count);
/** Every strip of a desk as [kind, n]; `test(kind description)` leaves kinds out. */
export const stripsOf = (desk, test = () => true) =>
  Object.keys(LABELS).flatMap((kind) => (desk?.strips[kind] && test(desk.strips[kind]) ? numbersOf(desk.strips[kind]).map((n) => [kind, n]) : []));
export const hasStrip = (desk, kind, n) => !!desk?.strips[kind] && numbersOf(desk.strips[kind]).includes(n);
/** What a strip can do, as one text: the same on two descriptions when only others have come or gone, and null when it is on none. */
export const abilityOf = (desk, kind, n) => (hasStrip(desk, kind, n) ? JSON.stringify([desk.type, desk.mix, kind, n, { ...desk.strips[kind], numbers: null }]) : null);
/** The effect units of a desk as [kind, n]. */
export const effectsOf = (desk) => range(desk?.effects?.count ?? 0).map((n) => [RACK, n]);
/** Every strip and effect unit that has more than a mixer shows. */
export const detailed = (desk) => [...stripsOf(desk, (k) => k.detail), ...effectsOf(desk)];
/** The patches of a desk as [kind, n]. */
export const patchesOf = (desk) => range(desk?.patches?.length ?? 0).map((n) => [PATCH, n]);
/** Whether `ch/1`, `rack/1`, `patch/1` or `rta/1` can be opened. */
export const opens = (desk, id) => (id === RTA && !!desk?.rta) || [...detailed(desk), ...patchesOf(desk)].some((s) => s.join('/') === id);
export const has = (desk, kind, leaf) => desk?.strips[kind]?.has.includes(leaf) === true;
/** What a strip's send to another has (`['on', 'level']`), or null when it cannot feed it; a bus does not feed itself. */
export const sendOf = (desk, kind, n, to, toN) => (kind === to && n === toN ? null : (desk?.strips[kind]?.sends?.[to] ?? null));

/** What a mixer shows of a strip, as leaves: always mirrored. The rest is read while somebody has the strip open. */
export function mirrored(desk, kind, n) {
  const sends = Object.keys(desk.strips[kind].sends ?? {}).flatMap((to) => numbersOf(desk.strips[to]).flatMap((toN) => (sendOf(desk, kind, n, to, toN) ?? []).map((leaf) => `send/${to}/${toN}/${leaf}`)));
  return [...desk.strips[kind].has, ...sends];
}

/** Every mirrored parameter of a desk. */
export const mirrorOf = (desk) => [...stripsOf(desk).flatMap(([kind, n]) => mirrored(desk, kind, n).map((leaf) => `${kind}/${n}/${leaf}`)), ...effectsOf(desk).map((s) => `${s.join('/')}/model`), ...(desk.rta?.has ?? []).map((leaf) => `${RTA}/${leaf}`)];

// ── levels ──

export const OFF_DB = -144; // −∞
export const MAX_DB = 10;

// Position (0…1) of a level, as breakpoints of straight lines: the law the Behringer and Midas documents give for their
// faders and sends (40, 80, 160, then 480 dB per unit), and near enough every other console's.
const LAW = [
  [OFF_DB, 0],
  [-90, 0.0001],
  [-60, 0.0625],
  [-30, 0.25],
  [-10, 0.5],
  [MAX_DB, 1],
];

/** `x` of column `from` as column `to`, along straight lines between the rows of a table that only rises. */
export const along = (table, x, from, to) => {
  for (let i = 1; i < table.length; i++) {
    const [a, b] = [table[i - 1], table[i]];
    if (x <= b[from]) return a[to] + ((x - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
  }
  return table.at(-1)[to];
};

export const dbToPosition = (db) => along(LAW, Math.min(MAX_DB, Math.max(OFF_DB, Number(db) || (db === 0 ? 0 : OFF_DB))), 0, 1);
/** The level at a position, on the 0.1 dB grid; the bottom of the travel is −∞. */
export const positionToDb = (pos) => {
  const db = along(LAW, Math.min(1, Math.max(0, pos)), 1, 0);
  return db < -90 ? OFF_DB : Math.round(db * 10) / 10;
};

/** `-6.0`, `+3.5`, `-∞`; an unknown level reads `—`, never a number. */
export function formatDb(db) {
  if (typeof db !== 'number' || !Number.isFinite(db)) return '—';
  if (db <= -90) return '-∞';
  return `${db > 0 ? '+' : ''}${(Math.round(db * 10) / 10 || 0).toFixed(1)}`;
}

// ── values ──

export const LEVEL = { type: 'number', minimum: OFF_DB, maximum: MAX_DB, 'x-ui': { step: 0.1, unit: 'dB' } };

/** Refuses a value the desk would not take, so nothing is ever clamped. */
export function check(name, schema, value) {
  const refuse = (why) => {
    throw fail('invalid', `${name}: expects ${why}`);
  };
  if (schema.enum) return schema.enum.includes(value) || refuse(`one of ${schema.enum.join(', ')}`);
  if (schema.type === 'boolean') return typeof value === 'boolean' || refuse('true or false');
  if (schema.type === 'string') return (typeof value === 'string' && new TextEncoder().encode(value).length <= schema.maxLength) || refuse(`a text of at most ${schema.maxLength} bytes`);
  if (schema.type === 'array') return (Array.isArray(value) && value.every((v) => schema.items.enum.includes(v))) || refuse(`a list of ${schema.items.enum.join(', ')}`);
  if (typeof value !== 'number' || !Number.isFinite(value)) refuse('a number');
  if (value < schema.minimum || value > schema.maximum) refuse(`${schema.minimum} to ${schema.maximum}`);
  if (schema.type === 'integer' && !Number.isInteger(value)) refuse('a whole number');
  return true;
}

/** Whether the desk took the value: its grid is coarser than ours, so a number may come back a little beside it. */
export function took(schema, asked, got) {
  if (schema.type !== 'number' || schema.enum || typeof got !== 'number') return JSON.stringify(asked) === JSON.stringify(got);
  if (schema.minimum === OFF_DB) return Math.abs(dbToPosition(asked) - dbToPosition(got)) < 0.007;
  const [distance, span] = schema['x-ui']?.scale === 'log' ? [Math.log(asked / got), Math.log(schema.maximum / schema.minimum)] : [asked - got, schema.maximum - schema.minimum];
  return Math.abs(distance) <= 0.02 * span;
}

// ── meters ──

/**
 * What is metered: one frame for every desk, per unit of `of` its `words`, each a signed 16-bit word, little endian, in 1/256 dB;
 * NONE when the desk does not meter it. `run` is what a driver has for it; a frame goes out on the desk's `stream` while somebody
 * holds a token under its `watch`. The effect units are apart, because only the Effects panel wants them.
 */
export const METERING = {
  /** The strips, without mute groups and VCAs. What the gate and the dynamics take away is 0 or less. */
  strips: { run: 'meters', stream: '@meter', watch: '@watch', of: (desk) => stripsOf(desk).filter(([kind]) => kind !== 'mgrp' && kind !== VCA), words: ['in', 'out', 'gate', 'dyn'] },
  /** The effect units: both sides in and out, and what its dynamics take away, as many as `effects.takes` names. */
  effects: { run: 'effectMeters', stream: '@fxmeter', watch: '@watchfx', of: (desk) => effectsOf(desk), words: ['inL', 'inR', 'outL', 'outR', ...Array.from({ length: 10 }, (_, i) => `take${i + 1}`)] },
};
const TAKES = METERING.effects.words.filter((word) => word.startsWith('take'));
/** The words of an effect unit's gain reductions; the rest are none, which clears what another model had there. */
export const takesOf = (reductions) => Object.fromEntries(TAKES.map((word, i) => [word, reductions[i] ?? null]));
const NONE = -0x8000;
const placesOf = ({ of, words }, desk) => new Map(of(desk).map(([kind, n], i) => [`${kind}/${n}`, i * words.length]));

/** A writer of frames: `set(kind, n, { in, out, gate, dyn })` in dB, null for one that is not there now, then `bytes()`. */
export function meterFrame(desk, metering = METERING.strips) {
  const { words } = metering;
  const at = placesOf(metering, desk);
  const view = new DataView(new ArrayBuffer(at.size * words.length * 2));
  for (let i = 0; i < view.byteLength; i += 2) view.setInt16(i, NONE, true);
  return {
    set(kind, n, levels) {
      const start = at.get(`${kind}/${n}`);
      if (start !== undefined) for (const [i, name] of words.entries()) if (name in levels) view.setInt16((start + i) * 2, levels[name] === null ? NONE : Math.round(Math.max(-127, Math.min(127, levels[name])) * 256) || 0, true);
    },
    bytes: () => new Uint8Array(view.buffer.slice(0)),
  };
}

/** Reads frames: `(DataView, kind, n)` → { in, out, gate, dyn } in dB, null where the desk has no such meter. */
export function meterReader(desk, metering = METERING.strips) {
  const { words } = metering;
  const at = placesOf(metering, desk);
  return (view, kind, n) => {
    const start = at.get(`${kind}/${n}`);
    if (start === undefined || (start + words.length) * 2 > view.byteLength) return null;
    return Object.fromEntries(words.map((name, i) => [name, view.getInt16((start + i) * 2, true)]).map(([name, v]) => [name, v === NONE ? null : v / 256]));
  };
}

// ── spectrum ──

/**
 * A spectrum as it travels: a byte per band, low to high, how far it is under full scale in half dB. `read(i)`: the desk's word
 * in 1/256 dB. The desk does the analysis; from here on a frame is copied and drawn, never calculated with.
 */
export function spectrumFrame(bands, read) {
  const out = new Uint8Array(bands);
  for (let i = 0; i < bands; i++) out[i] = Math.min(255, Math.max(0, -read(i) >> 7));
  return out;
}
/** The frequency in the middle of band `i`. */
export const bandHz = ({ bands, from, to }, i) => from * (to / from) ** (i / (bands - 1));

// ── effects ──

/** The number of the effect unit an insert names (`FX3`, `FX3L`, `FX3A`), or null. */
export const effectOf = (value) => Number(/^FX(\d+)/.exec(value ?? '')?.[1]) || null;
/** The parameters that say which effect a strip has inserted: one on most desks, two on a WING. */
export const INSERTED = /^(\w+\/\d+)\/insert\/(?:\d\/)?effect$/;
