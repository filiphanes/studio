/**
 * Pixel maps: which part of a picture each fixture or group shows. Pure: the areas of an effect's `pixels`, made from the
 * patch and moved about; the Pixels panel draws them, ext/gst reads their colors and the engine sets the channels.
 *
 *   targetOf(area)                          { group } or { fixture }: what an area is of. An area does for a target too
 *   selectedBy(show, target)                what it selects, [[fixture, part], …]  fixturesOf(show, target): of which fixtures
 *   lightsOf(show, target, types)  how many colors it can show
 *   cutOf(areas, lights)                    the areas with the cells the engine gives them; `lights(area)` counts its colors
 *   typesOf(show, map, targets)             the color channels of a map (null: of a new one) that gets these targets
 *   freeFor(show, map, targets)             those of the targets that can come into it
 *   rowOf(show, targets, types, beside)     areas side by side across the picture, as wide as their colors are many
 *   newMap(show, targets, source)           an effect without its name, or null when the targets have no colors
 *   takenBy(show, areas, target)            the numbers of the areas that a group takes the place of: its fixtures' own
 *   withTargets(show, map, targets)         the map with them, and withTarget(show, map, i, target) with area i given to
 *                                           another one: { map, at }, `at` the numbers of the areas they have
 *   areaAt(target, a, b, r)                 the area between two points of a picture of ratio r; one point: its pixel
 *   move(areas, picked, dx, dy)  resize(areas, picked, to)  boundsOf(areas, picked)  hit(areas, x, y, slack)
 *
 * Positions and sizes are fractions of the picture (0..1). An area is `{ fixture | group, x, y, width, height, columns, rows,
 * reverse }`; its cells go row by row over the subfixtures with a color: of the fixture, or of all fixtures that are in the
 * group now. 0 columns or rows are as many as give each a cell of its own. An area without a size is the pixel it lies on.
 */
import { colorTypes } from './effects.js';
import { channelsOf, partsOf, resolveParts } from './model.js';
import { pack } from './selection.js';

/** The most cells of one map (engine/src/dmx_show.h DMX_PIXELS_MAX). */
export const PIXELS_MAX = 4096;
/** The least size of an area that is resized by hand. */
const LEAST = 0.002;
/** Where a row of new areas goes: the first of these heights with nothing there yet. */
const ROW = 0.2;
const ROWS = [0.4, 0.6, 0.8, 0.2, 0];

const round = (v) => Math.round(v * 1e4) / 1e4;
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

export const targetOf = (a) => (a.group ? { group: a.group } : { fixture: a.fixture });
export const selectedBy = (show, { group, fixture }) => (group ? resolveParts(show, group) : partsOf(show, fixture).map((part) => [fixture, part]));
export const fixturesOf = (show, target) => (target.group ? pack(show, selectedBy(show, target)).ids : [target.fixture]);
/** The fixtures of which it has all cells. */
function wholeOf(show, target) {
  const { ids, parts } = pack(show, selectedBy(show, target));
  return ids.filter((id) => !parts[id] || partsOf(show, id).every((part) => !part || parts[id].includes(part)));
}

/** The engine's rule (dmx_show.c resolve_pixels): of each fixture the cells above 0 where any of them has a color, else the whole fixture. */
export function lightsOf(show, target, types) {
  const wanted = new Set([types.red, types.green, types.blue].filter(Boolean));
  const colored = new Map(); // fixture → its parts with a color
  return selectedBy(show, target).filter(([fixture, part]) => {
    if (!colored.has(fixture)) {
      const subs = new Set(channelsOf(show, fixture).flatMap((c) => (wanted.has(c.channelType) ? [c.subId ?? 0] : [])));
      if (subs.size > 1) subs.delete(0);
      colored.set(fixture, subs);
    }
    return colored.get(fixture).has(part);
  }).length;
}

const leastOf = (a) => (a.columns || 1) * (a.rows || 1);
/** The cells of cut areas; of others the least they have. */
export const countOf = (areas) => areas.reduce((n, a) => n + leastOf(a), 0);
/** How many cells come before each of the cut areas: where its colors are in a frame. */
export function startsOf(areas) {
  let n = 0;
  return areas.map((a) => (n += leastOf(a)) - leastOf(a));
}

/** The engine's rule (dmx_show.c pixels_cut): the areas that leave it to the engine share what is free of a frame, in order. */
export function cutOf(areas, lights) {
  let spare = PIXELS_MAX - countOf(areas);
  return areas.map((a) => {
    if (a.columns && a.rows) return a;
    const by = leastOf(a);
    const n = 1 + Math.max(0, Math.min(Math.ceil(lights(a) / by) - 1, Math.floor(spare / by)));
    spare -= by * (n - 1);
    return a.columns ? { ...a, rows: n } : { ...a, columns: n, rows: by };
  });
}

/** The color channels of a map: those it has, else the ones of the first targets that it gets. Null when these have none. */
export const typesOf = (show, map, targets) => (map?.areas.length ? { red: map.red, green: map.green, blue: map.blue } : colorTypes(show, targets.flatMap((to) => fixturesOf(show, to))));

/** Of these targets the ones that can come into the map: they have a color that it sets and are not in it yet, a fixture not as a whole in a group of it either. */
export function freeFor(show, map, targets) {
  const there = new Set(map?.areas.flatMap((a) => wholeOf(show, a)));
  const left = targets.filter((to) => (to.group ? !map?.areas.some((a) => a.group === to.group) : !there.has(to.fixture)));
  const types = left.length ? typesOf(show, map, left) : null;
  return types ? left.filter((to) => lightsOf(show, to, types)) : [];
}

export function rowOf(show, targets, types, beside = []) {
  const y = ROWS.find((top) => !beside.some((a) => a.y < top + ROW - LEAST && a.y + a.height > top + LEAST)) ?? ROWS[0];
  const lit = targets.map((to) => [targetOf(to), lightsOf(show, to, types)]).filter(([, n]) => n);
  const total = lit.reduce((n, [, lights]) => n + lights, 0);
  let at = 0;
  return lit.map(([to, lights]) => {
    const x = round(at / total);
    at += lights;
    return { ...to, x, y, width: round(at / total - x), height: ROW, columns: 0, rows: 1, reverse: false };
  });
}

export function newMap(show, targets, source = 'main') {
  const types = typesOf(show, null, targets);
  return types && { tempo: false, speedHz: 1, rows: [], pixels: { source, frameRate: 30, gamma: 1, ...types, areas: rowOf(show, targets, types) } };
}

export function takenBy(show, areas, target) {
  const inside = new Set(target.group ? wholeOf(show, target) : []);
  return areas.flatMap((a, n) => (!a.group && inside.has(a.fixture) ? [n] : []));
}

/** The map with a group in it, in the place of the areas that it takes and of area `i`. */
function withGroup(show, map, group, i = null) {
  const gone = new Set([...takenBy(show, map.areas, { group }), ...(i == null ? [] : [i])]);
  const kept = map.areas.filter((_, n) => !gone.has(n));
  const at = gone.size ? Math.min(...gone) : kept.length;
  const box = boundsOf(map.areas, gone);
  const [row] = rowOf(show, [{ group }], map, kept);
  const placed = box?.width && box.height ? { x: round(box.x), y: round(box.y), width: round(box.width), height: round(box.height) } : null;
  const area = { ...row, ...placed, ...(placed && box.height > box.width ? { columns: 1, rows: 0 } : {}) };
  return { map: { ...map, areas: kept.toSpliced(at, 0, area) }, at };
}

export function withTargets(show, map, targets) {
  const types = typesOf(show, map, targets);
  if (!types) return { map, at: [] };
  let next = { ...map, ...types };
  const at = [];
  for (const to of targets.filter((to) => to.group && lightsOf(show, to, types))) {
    const made = withGroup(show, next, to.group);
    next = made.map;
    at.push(made.at);
  }
  const row = rowOf(show, targets.filter((to) => !to.group), types, next.areas);
  at.push(...row.map((_, n) => next.areas.length + n));
  return { map: { ...next, areas: [...next.areas, ...row] }, at };
}

/** An area cut into a cell for each color of the old target leaves that to the engine for the new one. */
export function withTarget(show, map, i, target) {
  if (target.group) return ((made) => ({ map: made.map, at: [made.at] }))(withGroup(show, map, target.group, i));
  const { group, fixture, ...own } = map.areas[i];
  const was = lightsOf(show, { group, fixture }, map);
  const cut = own.width || own.height ? (own.columns === was && own.rows === 1 ? { columns: 0 } : own.rows === was && own.columns === 1 ? { rows: 0 } : {}) : {};
  return { map: { ...map, areas: map.areas.with(i, { ...target, ...own, ...cut }) }, at: [i] };
}

export function areaAt(target, [ax, ay], [bx, by], ratio) {
  const [x0, x1] = [clamp(Math.min(ax, bx)), clamp(Math.max(ax, bx))];
  const [y0, y1] = [clamp(Math.min(ay, by)), clamp(Math.max(ay, by))];
  const area = { ...target, x: round(x0), y: round(y0), width: round(x1 - x0), height: round(y1 - y0) };
  if (!area.width && !area.height) return { ...area, columns: 1, rows: 1, reverse: false };
  const tall = area.height > area.width * ratio;
  return { ...area, columns: tall ? 1 : 0, rows: tall ? 0 : 1, reverse: false };
}

/** The box around the picked areas, { x, y, width, height }, or null. */
export function boundsOf(areas, picked) {
  const list = areas.filter((_, i) => picked.has(i));
  if (!list.length) return null;
  const x = Math.min(...list.map((a) => a.x));
  const y = Math.min(...list.map((a) => a.y));
  return { x, y, width: Math.max(...list.map((a) => a.x + a.width)) - x, height: Math.max(...list.map((a) => a.y + a.height)) - y };
}

const change = (areas, picked, fn) => areas.map((a, i) => (picked.has(i) ? { ...a, ...fn(a) } : a));

/** The picked areas moved together, as far as the picture goes. */
export function move(areas, picked, dx, dy) {
  const b = boundsOf(areas, picked);
  if (!b) return areas;
  const [x, y] = [clamp(dx, -b.x, 1 - b.x - b.width), clamp(dy, -b.y, 1 - b.y - b.height)];
  return change(areas, picked, (a) => ({ x: round(a.x + x), y: round(a.y + y) }));
}

/** The picked areas stretched from the box around them to the box `to`. */
export function resize(areas, picked, to) {
  const from = boundsOf(areas, picked);
  if (!from) return areas;
  const [kx, ky] = [from.width ? to.width / from.width : 1, from.height ? to.height / from.height : 1];
  return change(areas, picked, (a) => ({ x: round(to.x + (a.x - from.x) * kx), y: round(to.y + (a.y - from.y) * ky), width: round(a.width * kx), height: round(a.height * ky) }));
}

/** The box `b` with the sides that `handle` names (n, s, w, e) dragged by dx, dy. */
export function stretch(b, handle, dx, dy) {
  let [x0, y0, x1, y1] = [b.x, b.y, b.x + b.width, b.y + b.height];
  if (handle.includes('w')) x0 = clamp(x0 + dx, 0, x1 - LEAST);
  if (handle.includes('e')) x1 = clamp(x1 + dx, x0 + LEAST);
  if (handle.includes('n')) y0 = clamp(y0 + dy, 0, y1 - LEAST);
  if (handle.includes('s')) y1 = clamp(y1 + dy, y0 + LEAST);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The area under a point, the smallest where several are, or -1. `slack` ([x, y]) makes small ones easier to hit. */
export function hit(areas, x, y, [sx, sy] = [0, 0]) {
  let best = -1;
  let size = Infinity;
  areas.forEach((a, i) => {
    if (x < a.x - sx || x > a.x + a.width + sx || y < a.y - sy || y > a.y + a.height + sy) return;
    const own = a.width * a.height;
    if (own <= size) [best, size] = [i, own];
  });
  return best;
}

/** The areas that a rectangle between two points touches. */
export function within(areas, [ax, ay], [bx, by]) {
  const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
  return areas.flatMap((a, i) => (a.x <= x1 && a.x + a.width >= x0 && a.y <= y1 && a.y + a.height >= y0 ? [i] : []));
}
