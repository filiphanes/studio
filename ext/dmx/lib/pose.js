/**
 * Where fixtures hang on the stage (pure). A fixture record may carry a `position` (metres: x to the right as the
 * audience sees it, y upstage, z up) and a `rotation` (degrees about x, y and z; 0,0,0 hangs with the beam straight
 * down). A fixture without one is placed on a grid by patch order, so the Stage panel shows a rig before anybody
 * has placed anything. The grid counts every fixture, placed or not: placing one does not move the others.
 */

const PER_ROW = 8; // and in steps of 8 for a rig too deep for that
const SPACING = 1.5; // m between fixtures of a row
const ROW_SPACING = 2.5; // m between rows, going upstage
const HEIGHT = 4; // m, the trim of the grid's rows, and the manifest's default

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/** Fixtures in a row: 8, more once the grid would be deeper than it is wide (1000 fixtures fit about 70 × 50 m). */
const perRow = (count) => PER_ROW * Math.max(1, Math.ceil(Math.sqrt((count * ROW_SPACING) / SPACING) / PER_ROW));

/** Grid position of the `index`-th of `count` fixtures: centred rows, the first one downstage left. */
export function gridPosition(index, count) {
  const cols = perRow(count);
  const row = Math.floor(index / cols);
  const rows = Math.max(1, Math.ceil(count / cols));
  const inRow = Math.min(cols, count - row * cols);
  return { x: ((index % cols) - (inRow - 1) / 2) * SPACING, y: (row - (rows - 1) / 2) * ROW_SPACING, z: HEIGHT };
}

/**
 * Every fixture's pose: Map(id → { position, rotation, placed }). `fixtures` are records with their ids. An axis a
 * record leaves out has the manifest's default.
 */
export function posesOf(fixtures) {
  const order = [...fixtures].sort((a, b) => a.universe - b.universe || a.address - b.address || a.id - b.id);
  const out = new Map();
  order.forEach((f, i) => {
    const p = f.position;
    const r = f.rotation;
    out.set(f.id, {
      position: p ? { x: num(p.x), y: num(p.y), z: num(p.z, HEIGHT) } : gridPosition(i, order.length),
      rotation: { x: num(r?.x), y: num(r?.y), z: num(r?.z) },
      placed: !!p,
    });
  });
  return out;
}

/** A coordinate as it is stored: on a 10 cm step (1 cm when `fine`), within the schema's ±100 m, without float noise. */
export function snap(v, fine = false) {
  const k = fine ? 100 : 10;
  return Math.max(-100, Math.min(100, Math.round(v * k) / k)) || 0;
}

/** What Align offers: one coordinate or the rotation as the first fixture has it, or even gaps. */
export const ALIGNMENTS = ['x', 'y', 'z', 'space', 'turn'];

/**
 * Line fixtures up. `poses`: Map(id → { position, rotation }) in the order they were selected. Returns Map(id → the
 * fields to write) of those that change. `space` keeps the two outer ones and evens the gaps between them along the
 * axis they are spread the furthest on.
 */
export function aligned(poses, how) {
  const all = [...poses];
  const out = new Map();
  if (all.length < 2) return out;
  const [, first] = all[0];
  if (how === 'turn') {
    for (const [id, p] of all) if (['x', 'y', 'z'].some((k) => p.rotation[k] !== first.rotation[k])) out.set(id, { rotation: { ...first.rotation } });
    return out;
  }
  const put = (id, p, axis, v) => p.position[axis] !== v && out.set(id, { position: { ...p.position, [axis]: v } });
  if (how !== 'space') {
    for (const [id, p] of all) put(id, p, how, first.position[how]);
    return out;
  }
  const spread = (k) => Math.max(...all.map(([, p]) => p.position[k])) - Math.min(...all.map(([, p]) => p.position[k]));
  const axis = ['x', 'y', 'z'].reduce((a, b) => (spread(b) > spread(a) ? b : a));
  const row = all.sort(([, a], [, b]) => a.position[axis] - b.position[axis]);
  const from = row[0][1].position[axis];
  const gap = spread(axis) / (row.length - 1);
  row.forEach(([id, p], i) => i && i < row.length - 1 && put(id, p, axis, snap(from + gap * i, true)));
  return out;
}
