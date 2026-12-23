/**
 * Thumbnails derived from the show (pure extractors) and drawn into small canvases (painters): a preset's colour
 * swatch, a cue's micro-bars in the wire's idiom, a position preset's XY plot, the curves of an effect;
 * and the symbol of a fixture type without a picture.
 * Everything comes from records the page already has; nothing crosses the network. Painters take a 2D-context-like
 * object, so tests drive them with a mock.
 */
import { PALETTE, WIRE_BG, colorIndex, colorRule } from './render.js';
import { cuesOf } from './model.js';

const colorRgb = (name) => colorRule(name)?.rgb ?? null;
const isIntensity = (name) => colorIndex(name) === 1;
const isPosition = (name) => /\bpan\b|\btilt\b|pan_?tilt/i.test(name ?? '');

/** Channel-type id → name. */
export const ctNames = (show) => Object.fromEntries([...show.rec['channel-type']].map(([id, c]) => [id, c.name]));

/** Values ([{ channelType, value }]) mixed into one RGBA swatch, or null when no colour channel contributes. */
export function mixRgba(vals, names) {
  let r = 0;
  let g = 0;
  let b = 0;
  let w = 0;
  let alpha = -1;
  const seen = new Map();
  for (const v of vals ?? []) {
    if (typeof v.value !== 'number') continue;
    seen.set(v.channelType, Math.max(seen.get(v.channelType) ?? -Infinity, v.value));
  }
  for (const [ct, value] of seen) {
    if (value <= 0) continue;
    const rgb = colorRgb(names[ct]);
    if (rgb) {
      r += rgb[0] * value;
      g += rgb[1] * value;
      b += rgb[2] * value;
      w += value;
    } else if (isIntensity(names[ct])) alpha = Math.max(alpha, value);
  }
  if (w <= 0) return null;
  return { r: r / w, g: g / w, b: b / w, a: alpha < 0 ? 1 : alpha };
}

/** Micro-bars: one cell per value, ordered by fixture/sub/type, coloured like the wire (at most 256 cells). */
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

/** A preset: position → XY, colour → swatch, intensity only → bars; null when empty. */
export function presetThumb(show, preset) {
  const vals = preset?.values ?? [];
  if (!vals.length) return null;
  const names = ctNames(show);
  if (vals.some((v) => isPosition(names[v.channelType]))) return xySpec(vals, names);
  const rgba = mixRgba(vals, names);
  return rgba ? { kind: 'swatch', ...rgba } : barsSpec(vals, names);
}

/** A cue: its values as micro-bars (null when empty). */
export function cueThumb(show, cue) {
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
  if (new Set(colors).size < colors.length) return 'led-bar'; // a colour per cell
  if (colors.length || has((n) => /pixel|led/i.test(n))) return 'led-par';
  return has(isIntensity) ? 'par' : 'bulb';
}

/** The image of a fixture type: its own, else a symbol (an image field's value; see lib/pictures.js). */
export function typeImage(show, ftId) {
  const ft = show.rec['fixture-type'].get(Number(ftId));
  return ft ? ft.image || `icon:${typeSymbol(show, ft)}` : '';
}

/**
 * The curves of an effect's rows (all, or the numbers in `only`) over one cycle: `{ color, line, dots }` each, `line` as levels at even steps, `dots`
 * where the channels are now as [x, level], all 0..1. `look(row)` is the engine's row (mirror.js effectLook). A row's
 * phase shifts its line, its size and centre shape it as they shape the level.
 */
export function effectSpec(show, effect, look, { only = null, dots = false } = {}) {
  const waves = [];
  (effect?.rows ?? []).forEach((r, i) => {
    const seen = (!only || only.includes(i)) && look(i);
    if (!seen) return;
    const last = seen.form.length - 1;
    const by = r.mode === 'relative' || r.mode === 'absolute' ? [r.curveOrigin * (1 - r.size), r.size] : r.mode === 'scale' ? [1 - r.size, r.size] : [0, 1];
    const at = (x) => {
      const p = (x - Math.floor(x)) * last;
      const k = Math.min(last - 1, Math.floor(p));
      return by[0] + by[1] * (seen.form[k] + (seen.form[k + 1] - seen.form[k]) * (p - k));
    };
    const round = (v) => Math.round(v * 1000) / 1000;
    waves.push({
      color: colorIndex(show.rec['channel-type'].get(r.channelType)?.name),
      line: Array.from({ length: last }, (_, k) => round(at(k / last + r.phase))),
      dots: dots ? [...seen.phases].map((p) => [p - r.phase - Math.floor(p - r.phase), at(p)]) : [],
    });
  });
  return waves.length ? { kind: 'waves', waves } : null;
}

// ───────────────────────── painters ─────────────────────────

export function drawWaves(ctx, w, h, { waves }) {
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, w, h);
  const px = Math.max(1, Math.round(h / 40));
  const pad = px * 3;
  const y = (v) => h - pad - Math.min(1, Math.max(0, v)) * (h - 2 * pad);
  ctx.lineWidth = px * 1.5;
  for (const { color, line } of waves) {
    ctx.strokeStyle = PALETTE[color];
    ctx.beginPath();
    line.forEach((v, i) => (i ? ctx.lineTo((i / line.length) * w, y(v)) : ctx.moveTo(0, y(v))));
    ctx.lineTo(w, y(line[0]));
    ctx.stroke();
  }
  for (const { color, dots } of waves) {
    ctx.fillStyle = PALETTE[color];
    for (const [x, v] of dots) {
      ctx.beginPath();
      ctx.arc(x * w, y(v), px * 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export function drawSwatch(ctx, w, h, { r, g, b, a }) {
  ctx.fillStyle = `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a ?? 1})`;
  ctx.fillRect(0, 0, w, h);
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
  ctx.strokeStyle = '#2a3242'; // data colour: plot frame
  ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
  ctx.fillStyle = '#4f8fd6'; // data colour: plot points
  const pad = 3;
  for (const p of pts ?? []) ctx.fillRect(pad + p.x * (w - pad * 2 - 2), h - pad - p.y * (h - pad * 2 - 2), 2.5, 2.5);
}

/** Paint a spec into a canvas (unknown kinds and null specs draw nothing). */
export function paint(cv, spec) {
  const ctx = spec && cv?.getContext?.('2d');
  if (!ctx) return;
  const { width: w, height: h } = cv;
  ctx.clearRect?.(0, 0, w, h);
  if (spec.kind === 'swatch') drawSwatch(ctx, w, h, spec);
  else if (spec.kind === 'bars') drawBars(ctx, w, h, spec);
  else if (spec.kind === 'xy') drawXy(ctx, w, h, spec);
  else if (spec.kind === 'waves') drawWaves(ctx, w, h, spec);
}
