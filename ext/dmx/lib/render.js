/**
 * DMX presentation (pure apart from the canvas calls): the channel color palette, per-universe color and name
 * maps built from the show, and a universe on a canvas, as 512 bars (drawWire) or as a grid of values (drawGrid). Every
 * color here is data (the light a channel makes), not theme.
 */
import { list, channelsOf } from './model.js';

/** Channel colors by palette index: 0 = other, 1 = intensity/white, then red, green, blue, CW, WW, UV, amber. */
export const PALETTE = [
  '#8a94a6', // data color: other
  '#ffffff', // data color: intensity
  '#ff453a', // data color: red
  '#32d74b', // data color: green
  '#0a84ff', // data color: blue
  '#bfd8ff', // data color: cold white
  '#ffe0b3', // data color: warm white
  '#d5a6ff', // data color: UV
  '#ffc46b', // data color: amber
];
export const WIRE_BG = '#0b0e13'; // data color: the wire's dark ground

/**
 * What a channel-type name says about the light it makes, first match wins: `rgb` (0..1, null for a pure
 * intensity channel) is what thumbnails mix, `index` the wire's palette entry, `primary` the part of a mixed color
 * the channel takes. A bare R, G or B counts only as the whole name.
 */
export const CHANNEL_COLORS = [
  { re: /\b(?:cw|cold|cool)\b/, rgb: [0.78, 0.87, 1.0], index: 5 },
  { re: /\b(?:ww|warm)\b/, rgb: [1.0, 0.8, 0.52], index: 6 },
  { re: /\buv\b/, rgb: [0.56, 0.16, 1.0], index: 7 },
  { re: /amber/, rgb: [1.0, 0.62, 0.14], index: 8 },
  { re: /^r$|coloradd_r\b|(?<!infra[- ]?)red/, rgb: [1.0, 0.08, 0.08], index: 2, primary: 'r' },
  { re: /^g$|coloradd_g\b|green/, rgb: [0.12, 1.0, 0.16], index: 3, primary: 'g' },
  { re: /^b$|coloradd_b\b|blue/, rgb: [0.1, 0.42, 1.0], index: 4, primary: 'b' },
  { re: /white/, rgb: [1.0, 1.0, 1.0], index: 1 },
  { re: /intensity|dimmer|master/, rgb: null, index: 1 },
];

/** The color rule a channel-type name matches, or null. */
export function colorRule(name) {
  const n = String(name ?? '').trim().toLowerCase();
  return CHANNEL_COLORS.find((r) => r.re.test(n)) ?? null;
}

/** Palette index of a channel-type name. */
export function colorIndex(name) {
  return colorRule(name)?.index ?? 0;
}

/**
 * { colors: Map(universe → Uint8Array(512) palette index), names: Map(universe → (string|null)[512]),
 *   owner: Map(universe → Int32Array(512) fixture id) } for the wire views; a 16-bit channel tints its fine byte too.
 */
export function universeMaps(show) {
  const colors = new Map();
  const names = new Map();
  const owner = new Map();
  for (const f of list(show, 'fixture')) {
    const u = f.universe;
    if (!colors.has(u)) {
      colors.set(u, new Uint8Array(512));
      names.set(u, new Array(512).fill(null));
      owner.set(u, new Int32Array(512));
    }
    for (const ch of channelsOf(show, f.id)) {
      const ct = show.rec['channel-type'].get(ch.channelType);
      const ci = colorIndex(ct?.name);
      const slots = ch.res === '16bit' ? 2 : 1;
      for (let k = 0; k < slots; k++) {
        const idx = f.address - 1 + (ch.dmxChannel - 1) + k;
        if (idx < 0 || idx >= 512) continue;
        colors.get(u)[idx] = ci;
        names.get(u)[idx] = ct?.name ?? null;
        if (!owner.get(u)[idx]) owner.get(u)[idx] = f.id;
      }
    }
  }
  return { colors, names, owner };
}

/**
 * Draw one universe: a bar per channel over the dark ground (runs of equal value and color as one rect).
 * `marks` are { from, to, strong? } 1-based channel spans drawn as a translucent band (hovered / selected fixtures).
 */
export function drawWire(cv, frame, colors, marks = []) {
  const ctx = cv?.getContext?.('2d');
  if (!ctx) return;
  const W = cv.width;
  const H = cv.height;
  ctx.fillStyle = WIRE_BG;
  ctx.fillRect(0, 0, W, H);
  if (frame) {
    const bar = W / 512;
    const hs = H / 255;
    let color = -1;
    let last = -1;
    let runV = 0;
    let start = -1;
    const flush = (i) => {
      if (start < 0) return;
      if (color !== last) ctx.fillStyle = PALETTE[(last = color)] ?? PALETTE[0];
      const h = Math.max(1.5, runV * hs);
      ctx.fillRect(start * bar, H - h, (i - start) * bar + 0.5, h);
      start = -1;
    };
    for (let i = 0; i < 512; i++) {
      const v = frame[i];
      const ci = v ? (colors ? colors[i] : 0) : 0;
      if (start < 0) {
        if (v) {
          start = i;
          runV = v;
          color = ci;
        }
      } else if (ci !== color || v !== runV) {
        flush(i);
        if (v) {
          start = i;
          runV = v;
          color = ci;
        }
      }
    }
    flush(512);
  }
  for (const m of marks) {
    if (!m || !(m.from >= 1) || m.to < m.from) continue;
    const x0 = ((m.from - 1) * W) / 512;
    const x1 = (Math.min(m.to, 512) * W) / 512;
    ctx.fillStyle = m.strong ? 'rgba(59, 130, 246, 0.24)' : 'rgba(59, 130, 246, 0.12)'; // data color: selection band
    ctx.fillRect(x0, 0, x1 - x0, H);
    ctx.fillStyle = 'rgba(59, 130, 246, 0.85)'; // data color: selection edge
    ctx.fillRect(x0, 0, 1, H);
    ctx.fillRect(x1 - 1, 0, 1, H);
  }
}

/** The grid of values: its columns, its rows, and what can be marked on a cell (bits, one byte per channel). */
export const GRID = { cols: 32, rows: 16 };
export const CELL = { sel: 1, first: 2, hover: 4 };

/**
 * Draw one universe as a grid: a cell per channel with its value over a bar of its color, selected cells tinted under a
 * line and outlined where a fixture begins (`flags`: CELL bits per channel). Only cells that changed are drawn: `seen` (an
 * Int32Array(512) the caller keeps) holds what each one shows, -1 when it has to be drawn. What lies between the cells is
 * the canvas's own background. `look` is { px: device pixels per CSS pixel, font: its family, ground, ink, accent }.
 */
export function drawGrid(cv, seen, frame, colors, flags, { px, font, ground, ink, accent }) {
  const changed = [];
  for (let i = 0; i < 512; i++) {
    const v = frame ? frame[i] : 0;
    const now = v | ((v && colors ? colors[i] : 0) << 8) | (flags[i] << 12);
    if (seen[i] === now) continue;
    seen[i] = now;
    changed.push(i);
  }
  const ctx = changed.length ? cv?.getContext?.('2d') : null;
  if (!ctx) return;
  const line = Math.max(1, Math.round(px));
  const x = (c) => Math.round((c * cv.width) / GRID.cols);
  const y = (r) => Math.round((r * cv.height) / GRID.rows);
  const cells = changed.map((i) => {
    const c = i % GRID.cols;
    const r = Math.floor(i / GRID.cols);
    return { v: seen[i] & 255, color: (seen[i] >> 8) & 15, flag: flags[i], x: x(c), y: y(r), w: x(c + 1) - x(c) - (c < GRID.cols - 1 ? line : 0), h: y(r + 1) - y(r) - line };
  });
  // A pass per kind of mark, so the canvas changes its color a few times and not for every cell.
  ctx.fillStyle = ground;
  for (const c of cells) ctx.fillRect(c.x, c.y, c.w, c.h);
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.38;
  for (const c of cells) if (c.flag & CELL.sel) ctx.fillRect(c.x, c.y, c.w, c.h);
  ctx.globalAlpha = 0.55;
  let last = -1;
  for (const c of cells) {
    if (!c.v) continue;
    if (c.color !== last) ctx.fillStyle = PALETTE[(last = c.color)] ?? PALETTE[0];
    const h = (c.v / 255) * c.h;
    ctx.fillRect(c.x, c.y + c.h - h, c.w, h);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = accent;
  for (const c of cells) {
    if (c.flag & CELL.sel) ctx.fillRect(c.x, c.y, c.w, 2 * line);
    if (c.flag & CELL.first) ctx.fillRect(c.x, c.y, 2 * line, c.h);
  }
  ctx.fillStyle = ctx.strokeStyle = ink;
  ctx.font = `600 ${9 * px}px ${font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = line;
  for (const c of cells) {
    if (c.v) ctx.fillText(String(c.v), c.x + c.w / 2, c.y + c.h / 2);
    if (c.flag & CELL.hover) ctx.strokeRect(c.x + line / 2, c.y + line / 2, c.w - line, c.h - line);
  }
}
