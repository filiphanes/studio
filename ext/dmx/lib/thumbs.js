/**
 * Thumbnails derived from the show (pure extractors) and drawn into small canvases (painters): a preset's color
 * swatch, a cue's colors in bands, micro-bars in the wire's idiom, a position preset's XY plot, the colors or the curves of
 * an effect; and the symbol of a fixture type without a picture.
 * Everything comes from records the page already has; nothing crosses the network. Painters take a 2D-context-like
 * object, so tests drive them with a mock.
 */
import { takesColor } from './effects.js';
import { PALETTE, WIRE_BG, colorIndex, colorRule } from './render.js';
import { channelsOf, cuesOf, list } from './model.js';
import { posesOf } from './pose.js';

const colorRgb = (name) => colorRule(name)?.rgb ?? null;
/** Whether a channel type is a dimmer: it makes a level and no color. */
export const isLevel = (name) => colorRule(name)?.rgb === null;
const MAX_BANDS = 24;
const DARK = new Uint8Array(512);
const isPosition = (name) => /\bpan\b|\btilt\b|pan_?tilt/i.test(name ?? '');

/** Channel-type id → name. */
export const ctNames = (show) => Object.fromEntries([...show.rec['channel-type']].map(([id, c]) => [id, c.name]));

const PRIMARY = { r: [1, 0, 0], g: [0, 1, 0], b: [0, 0, 1] };
const FILTERS = [/cyan/i, /magenta/i, /yellow/i]; // each takes one primary out of white

/**
 * The light that the values ([{ channelType, value }]) of one lamp make: `rgb` (0..1, white when no value `colors` it) and
 * `level`, null when they set none; null when they set neither. Emitters add up; cyan, magenta and yellow without any filter white.
 */
export function mixLight(vals, names) {
  const add = [0, 0, 0];
  const filter = [1, 1, 1];
  let emits = false;
  let filters = false;
  let level = null;
  for (const { channelType, value } of vals ?? []) {
    if (typeof value !== 'number') continue;
    const name = names[channelType];
    const rule = colorRule(name);
    const f = rule ? -1 : FILTERS.findIndex((re) => re.test(name ?? ''));
    if (rule?.rgb) {
      emits = true;
      (PRIMARY[rule.primary] ?? rule.rgb).forEach((c, k) => (add[k] += c * value));
    } else if (rule) level = Math.max(level ?? 0, value);
    else if (f >= 0) {
      filters = true;
      filter[f] *= 1 - value;
    }
  }
  if (!emits && !filters && level == null) return null;
  const top = Math.max(1, ...add);
  return { rgb: emits ? add.map((c) => c / top) : filter, level, colors: emits || filters };
}

/** Micro-bars: one cell per value, ordered by fixture/sub/type, colored like the wire (at most 256 cells). */
export function barsSpec(vals, names) {
  const list = (vals ?? []).filter((v) => typeof v.value === 'number' && v.value >= 0).sort((a, b) => a.fixtureId - b.fixtureId || a.subId - b.subId || a.channelType - b.channelType);
  const stride = list.length > 256 ? Math.ceil(list.length / 256) : 1;
  const cells = [];
  let max = 0;
  for (let i = 0; i < list.length; i += stride) {
    max = Math.max(max, list[i].value);
    cells.push({ v: list[i].value, ci: colorIndex(names[list[i].channelType]) });
  }
  return { kind: 'bars', cells, max: max > 0 ? max : 1 };
}

/** Pan/tilt pairs per fixture and sub as points (pan → x, tilt → y); a preset's values name neither: one point. */
export function xySpec(vals, names) {
  const pts = new Map();
  for (const v of vals ?? []) {
    const name = names[v.channelType];
    if (typeof v.value !== 'number' || !isPosition(name)) continue;
    const key = `${v.fixtureId}/${v.subId}`;
    const p = pts.get(key) ?? { x: 0.5, y: 0.5 };
    if (/\bpan\b|pan_?tilt/i.test(name)) p.x = v.value;
    else p.y = v.value;
    pts.set(key, p);
  }
  return { kind: 'xy', pts: [...pts.values()].slice(0, 64) };
}

/** A preset: position → XY, color → swatch, intensity only → bars; null when empty. */
export function presetThumb(show, preset) {
  const vals = preset?.values ?? [];
  if (!vals.length) return null;
  const names = ctNames(show);
  if (vals.some((v) => isPosition(names[v.channelType]))) return xySpec(vals, names);
  const light = mixLight(vals, names);
  return light?.colors ? { kind: 'colors', bands: [[...shown(light.rgb, light.level ?? 1), 1]] } : barsSpec(vals, names);
}

/** A light on the screen: a level looks brighter than its number. */
const shown = (rgb, level) => rgb.map((c) => Math.round(c * Math.sqrt(level) * 1000) / 1000);

/**
 * The colors a cue makes by itself, as bands [r, g, b, width]: one per color, as wide as the share of the fixtures that have it,
 * from the left of the stage to the right. A fixture whose level the cue leaves alone counts as at full (another cuelist or
 * the programmer has its dimmer). null when it sets no light at all.
 */
export function cueColors(show, cue) {
  const names = ctNames(show);
  const fixtures = new Map(); // fixture → Map(part → values)
  for (const v of cue?.values ?? []) {
    if (!fixtures.has(v.fixtureId)) fixtures.set(v.fixtureId, new Map());
    const parts = fixtures.get(v.fixtureId);
    if (!parts.has(v.subId)) parts.set(v.subId, []);
    parts.get(v.subId).push(v);
  }
  const poses = posesOf(list(show, 'fixture'));
  const bands = new Map(); // a color, coarsely → { sum: [r, g, b], n, x }
  let lights = 0;
  for (const [id, parts] of fixtures) {
    const lit = [...parts].map(([part, vals]) => ({ part, light: mixLight(vals, names) })).filter((p) => p.light);
    const master = lit.find((p) => p.part === 0);
    // A level of the whole fixture dims its cells; it is a light itself only when the cue names no cell.
    const cells = lit.filter((p) => p !== master || p.light.colors || lit.length === 1);
    for (const { part, light } of cells) {
      lights++;
      const level = (light.level ?? 1) * (part ? (master?.light.level ?? 1) : 1);
      if (level * Math.max(...light.rgb) < 0.02) continue;
      const rgb = shown(light.rgb, level);
      const key = rgb.map((c) => Math.round(c * 10)).join();
      const band = bands.get(key) ?? { sum: [0, 0, 0], n: 0, x: 0 };
      const n = 1 / cells.length;
      rgb.forEach((c, k) => (band.sum[k] += c * n));
      band.n += n;
      band.x += ((poses.get(id)?.position.x ?? 0) + part * 0.01) * n;
      bands.set(key, band);
    }
  }
  if (!lights) return null;
  const widest = [...bands.values()].sort((p, q) => q.n - p.n).slice(0, MAX_BANDS);
  const round = (v) => Math.round(v * 1000) / 1000;
  return widest.sort((p, q) => p.x / p.n - q.x / q.n).map(({ sum, n }) => [...sum.map((c) => round(c / n)), round(n)]);
}

/**
 * The frames of a cue by itself, (universe) → 512 bytes: its values, every other channel at its default. A fixture the cue sets without a level is
 * at full, since another cuelist or the programmer has its dimmer.
 */
export function cueWire(show, cue) {
  const names = ctNames(show);
  const own = new Map();
  const dimmed = new Map(); // fixture → whether the cue sets its level
  for (const v of cue?.values ?? []) {
    own.set(`${v.fixtureId}/${v.subId}/${v.channelType}`, v.value);
    dimmed.set(v.fixtureId, dimmed.get(v.fixtureId) || isLevel(names[v.channelType]));
  }
  const frames = new Map();
  for (const f of list(show, 'fixture')) {
    if (!frames.has(f.universe)) frames.set(f.universe, new Uint8Array(512));
    const frame = frames.get(f.universe);
    for (const ch of channelsOf(show, f.id)) {
      const open = dimmed.get(f.id) === false && isLevel(names[ch.channelType]) ? 1 : null;
      const level = own.get(`${f.id}/${ch.subId ?? 0}/${ch.channelType}`) ?? open ?? (ch.defaultValue || show.rec['channel-type'].get(ch.channelType)?.defaultValue || 0);
      const v = Math.min(1, Math.max(0, ch.invert ? 1 - level : level));
      const at = f.address - 1 + (ch.dmxChannel - 1);
      if (at < 0 || at > 511) continue;
      if (ch.res !== '16bit') frame[at] = Math.round(v * 255);
      else if (at < 511) {
        const word = Math.round(v * 65535);
        frame[at] = word >> 8;
        frame[at + 1] = word & 255;
      }
    }
  }
  return (universe) => frames.get(universe) ?? DARK;
}

/** A cue: its colors, its values as micro-bars when it makes no light, null when it has none. */
export function cueThumb(show, cue) {
  const bands = cueColors(show, cue);
  if (bands) return { kind: 'colors', bands };
  const spec = barsSpec(cue?.values ?? [], ctNames(show));
  return spec.cells.length ? spec : null;
}

/** A cuelist: its first non-empty cue. */
export function cuelistThumb(show, clId) {
  for (const cue of cuesOf(show, clId)) {
    const spec = cueThumb(show, cue);
    if (spec) return spec;
  }
  return null;
}

/** The symbol of a fixture type without a picture of its own, from its channel names: a moving head > strobe > blinder > haze > LED > dimmer. */
function typeSymbol(show, ft) {
  const names = (ft.channels ?? []).map((ch) => ctNames(show)[ch.channelType] ?? '');
  const has = (test) => names.some(test);
  if (has(isPosition)) return 'moving-spot';
  if (has((n) => /strobe/i.test(n)) && !has(colorRgb)) return 'strobe';
  if (has((n) => /blind/i.test(n))) return 'blinder-2';
  if (has((n) => /fog|haze/i.test(n))) return 'hazer';
  const colors = names.filter(colorRgb);
  if (new Set(colors).size < colors.length) return 'led-bar'; // a color per cell
  if (colors.length || has((n) => /pixel|led/i.test(n))) return 'led-par';
  return has((n) => colorIndex(n) === 1) ? 'par' : 'bulb';
}

/** The image of a fixture type: its own, else a symbol (an image field's value; see lib/pictures.js). */
export function typeImage(show, ftId) {
  const ft = show.rec['fixture-type'].get(Number(ftId));
  return ft ? ft.image || `icon:${typeSymbol(show, ft)}` : '';
}

/** What an effect looks like: its colors, where its areas are in a picture, or its curves. */
export const effectThumb = (show, effect, look) => ((effect?.rows ?? []).some(takesColor) ? (colorsSpec(effect.colors) ?? areasSpec(effect.colors)) : null) ?? effectSpec(show, effect, look);

/** The colors of an effect, null without any: those of its list, or the palette of its first area in a `frame` (mirror.js effectFrame). `blend`: they run into each other. */
export function colorsSpec(colors, frame = null) {
  const { source, list: typed = [], tones = 0, steps } = colors ?? {};
  const bands = !source ? typed.map((hex) => [...[1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) || 0) / 255), 1]) : [];
  if (source && tones && frame?.length >= 4 * tones) for (let at = 0; at < 4 * tones; at += 4) bands.push([...[0, 1, 2].map((c) => frame[at + c] / 255), steps === 'share' ? frame[at + 3] : 1]);
  return bands.length ? { kind: 'colors', bands, ...(steps === 'smooth' || steps === 'ring' ? { blend: steps } : {}) } : null;
}

/**
 * The curves of an effect's rows (all, or the numbers in `only`) over one cycle: `{ color, line, dots }` each, `line` as levels at even steps, `dots`
 * where the channels are now as [x, level], all 0..1. `look(row)` is the engine's row (mirror.js effectLook). A row's
 * phase shifts its line, its size and centre shape it as they shape the level. A row that shows colors goes over `ground`
 * (colorsSpec), from the first to the last of them.
 */
export function effectSpec(show, effect, look, { only = null, dots = false, ground = null } = {}) {
  const waves = [];
  (effect?.rows ?? []).forEach((r, i) => {
    const seen = (!only || only.includes(i)) && look(i);
    if (!seen) return;
    const last = seen.form.length - 1;
    const by = takesColor(r) ? [0, 1] : r.mode === 'relative' || r.mode === 'absolute' ? [r.curveOrigin * (1 - r.size), r.size] : r.mode === 'scale' ? [1 - r.size, r.size] : [0, 1];
    const at = (x) => {
      const p = (x - Math.floor(x)) * last;
      const k = Math.min(last - 1, Math.floor(p));
      return by[0] + by[1] * (seen.form[k] + (seen.form[k + 1] - seen.form[k]) * (p - k));
    };
    const round = (v) => Math.round(v * 1000) / 1000;
    waves.push({
      color: takesColor(r) ? 1 : colorIndex(show.rec['channel-type'].get(r.channelType)?.name),
      line: Array.from({ length: last }, (_, k) => round(at(k / last + r.phase))),
      dots: dots ? [...seen.phases].map((p) => [p - r.phase - Math.floor(p - r.phase), at(p)]) : [],
    });
  });
  if (!waves.length) return null;
  return { kind: 'waves', waves, ...(ground && effect.rows.some((r, i) => takesColor(r) && (!only || only.includes(i))) ? { ground } : {}) };
}

/** Where the areas of an effect are in the picture, or the stripes of a palette (null without areas). */
export function areasSpec(colors) {
  const boxes = (colors?.areas ?? []).slice(0, 256).map((a) => [a.x, a.y, a.width, a.height]);
  if (!boxes.length) return null;
  return colors.tones ? { kind: 'areas', boxes: Array.from({ length: colors.tones }, (_, i) => [i / colors.tones, 0, 1 / colors.tones, 1]), stripes: true } : { kind: 'areas', boxes };
}

// ───────────────────────── painters ─────────────────────────

export function drawAreas(ctx, w, h, { boxes, stripes }) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  boxes.forEach(([x, y, bw, bh], i) => {
    ctx.fillStyle = PALETTE[stripes ? i % PALETTE.length : 1];
    ctx.fillRect(x * w, y * h, Math.max(1.5, bw * w - 1), Math.max(1.5, bh * h - 1));
  });
}

export function drawWaves(ctx, w, h, { waves, ground }) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  const px = Math.max(1, Math.round(h / 40));
  const pad = px * 3;
  const y = (v) => h - pad - Math.min(1, Math.max(0, v)) * (h - 2 * pad);
  if (ground) {
    const strip = (a, b) => ((top) => ctx.fillRect(0, top, w, (a > 0.001 ? y(a) : h) - top))(b < 0.999 ? y(b) : 0);
    fillColors(ctx, ground, { from: [0, y(0)], to: [0, y(1)], strip });
  }
  for (const { color, line } of waves) {
    ctx.beginPath();
    line.forEach((v, i) => (i ? ctx.lineTo((i / line.length) * w, y(v)) : ctx.moveTo(0, y(v))));
    ctx.lineTo(w, y(line[0]));
    for (const [style, width] of [...(ground ? [[WIRE_BG, 3.5]] : []), [PALETTE[color], 1.5]]) {
      ctx.strokeStyle = style;
      ctx.lineWidth = px * width;
      ctx.stroke();
    }
  }
  ctx.strokeStyle = WIRE_BG;
  for (const { color, dots } of waves) {
    ctx.fillStyle = PALETTE[color];
    for (const [x, v] of dots) {
      ctx.beginPath();
      ctx.arc(x * w, y(v), px * 3, 0, Math.PI * 2);
      if (ground) ctx.stroke();
      ctx.fill();
    }
  }
}

/** Fill with colors that go from the point `from` to the point `to`: running into each other, or a `strip(a, b)` for each, as far (0..1) as its share. */
function fillColors(ctx, { bands, blend }, { from, to, strip }) {
  const css = ([r, g, b]) => `rgb(${[r, g, b].map((c) => Math.round(c * 255)).join()})`;
  if (blend && bands.length > 1) {
    const stops = blend === 'ring' ? [...bands, bands[0]] : bands;
    const fill = ctx.createLinearGradient(...from, ...to);
    stops.forEach((band, i) => fill.addColorStop(i / (stops.length - 1), css(band)));
    ctx.fillStyle = fill;
    return strip(0, 1);
  }
  const all = bands.reduce((sum, band) => sum + band[3], 0) || 1;
  let at = 0;
  for (const band of bands) {
    ctx.fillStyle = css(band);
    strip(at / all, (at + band[3]) / all);
    at += band[3];
  }
}

/** Colors side by side, each as wide as its share. No color is a dark stage. */
export function drawColors(ctx, w, h, spec) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  fillColors(ctx, spec, { from: [0, 0], to: [w, 0], strip: (a, b) => ctx.fillRect(Math.round(a * w), 0, Math.round(b * w) - Math.round(a * w), h) });
}

export function drawBars(ctx, w, h, { cells, max }) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  const bw = w / Math.max(cells.length, 1);
  const hs = (h - 2) / (max || 1);
  let last = -1;
  for (let i = 0; i < cells.length; i++) {
    const { v, ci } = cells[i];
    const bh = Math.max(1, v * hs);
    if (ci !== last) ctx.fillStyle = PALETTE[(last = ci)] ?? PALETTE[0];
    ctx.fillRect(i * bw, h - bh, Math.max(bw - 0.5, 0.75), bh);
  }
}

export function drawXy(ctx, w, h, { pts }) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#2a3242'; // data color: plot frame
  ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
  ctx.fillStyle = '#4f8fd6'; // data color: plot points
  const pad = 3;
  for (const p of pts ?? []) ctx.fillRect(pad + p.x * (w - pad * 2 - 2), h - pad - p.y * (h - pad * 2 - 2), 2.5, 2.5);
}

/** Paint a spec into a canvas (unknown kinds and null specs draw nothing). */
export function paint(cv, spec) {
  const ctx = spec && cv?.getContext?.('2d');
  if (!ctx) return;
  const { width: w, height: h } = cv;
  ctx.clearRect?.(0, 0, w, h);
  if (spec.kind === 'colors') drawColors(ctx, w, h, spec);
  else if (spec.kind === 'bars') drawBars(ctx, w, h, spec);
  else if (spec.kind === 'xy') drawXy(ctx, w, h, spec);
  else if (spec.kind === 'waves') drawWaves(ctx, w, h, spec);
  else if (spec.kind === 'areas') drawAreas(ctx, w, h, spec);
}
