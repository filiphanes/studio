/**
 * Ready-made effects: what ＋ offers in the Effects panel. Pure: the records come from the show's patch.
 *
 *   EFFECTS                                      their ids in the order of the menu; the names are `effects.kind.<id>`
 *   effectOf(show, id, fixtures, { group, row }) the record without its name, or null when the fixtures lack the channels
 *   colorTypes(show, fixtures)                   { red, green, blue }: their channel types, 0 = none; null without any
 *
 * `row` are the defaults of a row (the manifest's). An effect of the level moves the intensity of the fixtures that have
 * one; the others have it dim their colors, so a color has to be on.
 */
import { channelsOf } from './model.js';
import { CHANNEL_COLORS, colorRule } from './render.js';

const RED = 2;
const GREEN = 3;
const BLUE = 4;
/** Fixtures that a chase lights one after another in a second. */
const CHASE_STEPS = 4;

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

const KINDS = {
  pulse: { speedHz: 0.5, rows: (p) => level(p, { curve: 'sine' }) },
  wave: { speedHz: 0.5, rows: (p) => level(p, { curve: 'sine', offset: 1 }) },
  chase: {
    speedHz: (rows) => Math.min(4, Math.max(0.1, CHASE_STEPS * rows[0].width)),
    rows: (p) => level(p, (n) => ({ curve: 'square-pwm', offset: 1, width: 1 / Math.max(2, n) })),
  },
  strobe: { speedHz: 8, rows: (p) => level(p, { curve: 'square-pwm', width: 0.3 }) },
  twinkle: { speedHz: 0.5, rows: (p) => level(p, { curve: 'random' }) },
  rainbow: {
    speedHz: 0.2,
    rows: (p) => every([RED, GREEN, BLUE].map((c, i) => ({ channelType: p.color(c), curve: 'sine', mode: 'absolute', offset: 1, phase: i / 3 }))),
  },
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

export const EFFECTS = Object.keys(KINDS);

export function effectOf(show, id, fixtures, { group, row }) {
  const { rows, speedHz } = KINDS[id];
  const list = rows(patchOf(show, fixtures)).map((r) => ({ ...row, group, ...r }));
  return list.length ? { tempo: false, speedHz: typeof speedHz === 'function' ? speedHz(list) : speedHz, rows: list } : null;
}
