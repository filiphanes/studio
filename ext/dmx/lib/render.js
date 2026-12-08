/**
 * DMX presentation (pure apart from the canvas calls): the channel colour palette, per-universe colour and name
 * maps built from the show, and the 512-channel wire canvas. Every colour here is data (the light a channel
 * makes), not theme.
 */
import { list, channelsOf } from './model.js';

/** Channel colours by palette index: 0 = other, 1 = intensity/white, then red, green, blue, CW, WW, UV, amber. */
export const PALETTE = [
  '#8a94a6', // data colour: other
  '#ffffff', // data colour: intensity
  '#ff453a', // data colour: red
  '#32d74b', // data colour: green
  '#0a84ff', // data colour: blue
  '#bfd8ff', // data colour: cold white
  '#ffe0b3', // data colour: warm white
  '#d5a6ff', // data colour: UV
  '#ffc46b', // data colour: amber
];
export const WIRE_BG = '#0b0e13'; // data colour: the wire's dark ground

const RULES = [
  { re: /\b(?:cw|cold|cool)\b/, i: 5 },
  { re: /\b(?:ww|warm)\b/, i: 6 },
  { re: /\buv\b/, i: 7 },
  { re: /amber/, i: 8 },
  { re: /red/, i: 2 },
  { re: /green/, i: 3 },
  { re: /blue/, i: 4 },
  { re: /intensity|dimmer|master|white/, i: 1 },
];

/** Palette index of a channel-type name. */
export function colorIndex(name) {
  const n = String(name ?? '').toLowerCase();
  for (const r of RULES) if (r.re.test(n)) return r.i;
  return 0;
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
 * Draw one universe: a bar per channel over the dark ground (runs of equal value and colour as one rect).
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
    ctx.fillStyle = m.strong ? 'rgba(59, 130, 246, 0.24)' : 'rgba(59, 130, 246, 0.12)'; // data colour: selection band
    ctx.fillRect(x0, 0, x1 - x0, H);
    ctx.fillStyle = 'rgba(59, 130, 246, 0.85)'; // data colour: selection edge
    ctx.fillRect(x0, 0, 1, H);
    ctx.fillRect(x1 - 1, 0, 1, H);
  }
}
