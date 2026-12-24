/**
 * Ready-made effects: what ＋ offers in the Effects panel. Each is nothing but settings of the steps that every effect goes
 * through (place, time, curve, colors, mix), so a new one is a few lines here. Pure: the records come from the show's patch.
 *
 *   EFFECTS                      their ids in the order of the menu, by what they move; the names are `effects.kind.<id>`
 *   effectOf(show, id, fixtures, { group, row, colors })
 *                                the record without its name, or null when the fixtures lack the channels that needsOf(id) names
 *   colorTypes(show, fixtures)   { red, green, blue }: their channel types, 0 = none; null without any
 *   partOf(name)                 what a channel type of this name shows of a color: its own one, else how bright it is
 *   RAINBOW                      { list, steps }: colors to begin with
 *   takesColor(row)  moves(effect)   whether a row shows the color list, whether an effect has a cycle
 *
 * `row` and `colors` are the defaults of a row and of the color list (the manifest's). An effect of the level moves the
 * intensity of the fixtures that have one; the others have it dim their colors, so a color has to be on.
 */
import { channelsOf } from './model.js';
import { CHANNEL_COLORS, colorRule } from './render.js';

const RED = 2;
const GREEN = 3;
const BLUE = 4;
/** Fixtures that a chase lights one after another in a second. */
const CHASE_STEPS = 4;
/** Cells between one comet and the next. */
const COMET = 16;

/** What the fixtures have to move: ids of channel types by what they do (`intensity`, `colors`, `named(re)`, `color(index)`), and how many cells have them (`count(cts)`). */
function patchOf(show, fixtures) {
  const types = new Map();
  const cells = []; // { ct, cell, fixture }
  const dimmed = new Set(); // fixtures with an intensity channel
  for (const f of fixtures) {
    for (const ch of channelsOf(show, f)) {
      const name = show.rec['channel-type'].get(ch.channelType)?.name ?? '';
      const rule = colorRule(name);
      types.set(ch.channelType, { id: ch.channelType, name, rule });
      cells.push({ ct: ch.channelType, cell: `${f}/${ch.subId ?? 0}`, fixture: f });
      if (rule && !rule.rgb) dimmed.add(f);
    }
  }
  const ids = (list) => list.map((t) => t.id).sort((a, b) => a - b);
  const all = [...types.values()];
  const bare = new Set(cells.filter((c) => !dimmed.has(c.fixture)).map((c) => c.ct)); // of fixtures without intensity
  return {
    intensity: ids(all.filter((t) => t.rule && !t.rule.rgb)),
    colors: ids(all.filter((t) => t.rule?.rgb && bare.has(t.id))),
    named: (re) => ids(all.filter((t) => re.test(t.name)))[0],
    color: (index) => ids(all.filter((t) => t.rule === CHANNEL_COLORS.find((r) => r.index === index)))[0],
    count: (cts) => new Set(cells.filter((c) => cts.includes(c.ct)).map((c) => c.cell)).size,
  };
}

/** What a row shows (its `color`) by the primary that its channel type makes. */
const PARTS = { r: 'red', g: 'green', b: 'blue' };
export function partOf(name) {
  const rule = colorRule(name);
  return PARTS[rule?.primary] ?? (rule?.rgb ? 'white' : 'level');
}
export const takesColor = (row) => (row.color ?? 'none') !== 'none';
export const moves = (effect) => (effect.rows ?? []).some((r) => r.direction !== 'still');

export function colorTypes(show, fixtures) {
  const { color } = patchOf(show, fixtures);
  const [red, green, blue] = [RED, GREEN, BLUE].map((c) => color(c) ?? 0);
  return red || green || blue ? { red, green, blue } : null;
}

/** Rows that move the level: the intensity is set, colors that stand in for it are dimmed. */
function level(p, look) {
  const cts = [...p.intensity, ...p.colors];
  const own = typeof look === 'function' ? look(p.count(cts)) : look;
  return cts.map((channelType) => ({ channelType, mode: p.intensity.includes(channelType) ? 'absolute' : 'scale', ...own }));
}

/** One row per channel type named, or none at all when one is missing. */
const every = (rows) => (rows.every((r) => r.channelType != null) ? rows : []);

/** Rows that show a color: its red, green and blue, as far as the fixtures have them. */
const color = (p, look) => [RED, GREEN, BLUE].flatMap((c, i) => (p.color(c) == null ? [] : [{ channelType: p.color(c), color: ['red', 'green', 'blue'][i], curveOrigin: 0, mode: 'absolute', ...look }]));
/** The list runs along the fixtures, its first color on the first of them. */
const RUN = { curve: 'ramp-down', offset: 1 };

export const RAINBOW = { list: ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff'], steps: 'ring' };

const LEVEL = {
  pulse: { speedHz: 0.5, rows: (p) => level(p, { curve: 'sine' }) },
  wave: { speedHz: 0.5, rows: (p) => level(p, { curve: 'sine', offset: 1 }) },
  chase: {
    speedHz: (rows) => Math.min(4, Math.max(0.1, CHASE_STEPS * rows[0].width)),
    rows: (p) => level(p, (n) => ({ curve: 'square-pwm', offset: 1, width: 1 / Math.max(2, n) })),
  },
  strobe: { speedHz: 8, rows: (p) => level(p, { curve: 'square-pwm', width: 0.3 }) },
  twinkle: { speedHz: 0.5, rows: (p) => level(p, { curve: 'random' }) },
};
const COLOR = {
  rainbow: { speedHz: 0.2, rows: (p) => color(p, RUN), ...RAINBOW },
  fire: { speedHz: 0.6, rows: (p) => color(p, { curve: 'noise' }), list: ['#100000', '#8a1000', '#e04a00', '#ff9a10', '#ffe8a0'], steps: 'smooth' },
  comet: { speedHz: 0.4, rows: (p, n) => color(p, { ...RUN, repeat: n > COMET ? COMET : 0 }), list: ['#000000', '#000000', '#000010', '#001060', '#2080ff', '#ffffff'], steps: 'smooth' },
  aurora: { speedHz: 0.06, rows: (p) => color(p, { curve: 'sine', offset: 1 }), list: ['#001018', '#00a060', '#20f0a0', '#3060c0', '#702090'], steps: 'smooth' },
  police: {
    speedHz: 1.5,
    rows: (p) => [...color(p, { ...RUN, repeat: 2 }), ...p.intensity.map((channelType) => ({ channelType, curve: 'square-pwm', rate: 4, mode: 'scale' }))],
    list: ['#ff0000', '#0020ff'],
  },
  confetti: { speedHz: 1, rows: (p) => color(p, { curve: 'random', offset: 1 }), list: ['#ff0000', '#ff9000', '#ffe000', '#00ff40', '#00a0ff', '#c000ff'] },
};
const POSITION = {
  circle: {
    speedHz: 0.25,
    rows: (p) =>
      every([
        { channelType: p.named(/\bpan\b/i), curve: 'sine', mode: 'relative', size: 0.2 },
        { channelType: p.named(/\btilt\b/i), curve: 'sine', mode: 'relative', size: 0.2, phase: 0.25 },
      ]),
  },
  sweep: { speedHz: 0.25, rows: (p) => every([{ channelType: p.named(/\bpan\b/i), curve: 'sine', mode: 'relative', size: 0.3, offset: 0.5 }]) },
};
const KINDS = { ...LEVEL, ...COLOR, ...POSITION };

export const EFFECTS = [LEVEL, COLOR, POSITION].map(Object.keys);
export const needsOf = (id) => (LEVEL[id] ? 'level' : POSITION[id] ? id : 'colors');

export function effectOf(show, id, fixtures, { group, row, colors }) {
  const { rows, speedHz, list, steps } = KINDS[id];
  const p = patchOf(show, fixtures);
  const made = rows(p, p.count([RED, GREEN, BLUE].map(p.color))).map((r) => ({ ...row, group, ...r }));
  if (!made.length || (list && !made.some(takesColor))) return null;
  return { tempo: false, speedHz: typeof speedHz === 'function' ? speedHz(made) : speedHz, rows: made, ...(list ? { colors: { ...colors, list, ...(steps ? { steps } : {}) } } : {}) };
}
