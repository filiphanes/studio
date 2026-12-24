/*
 * What a fixture's DMX bytes make it do, for the 3D view (pure: no three.js, no DOM).
 * Written for Studio Hub on 2026-12-23 after the channel decoding of ASLS Studio
 * (https://github.com/ASLS-org/studio), src/plugins/visualizer/geometry_fixture.js at 886d4b3, whose emitter colors,
 * color rules and constants it keeps; copyright Timé Kadel and contributors, GPL-3.0 (see LICENSE in this folder).
 *
 * ASLS reads a fixture profile (capability ranges, wheels, lens data). Our show model has only channels with a named
 * channel type, so a channel's job is read from that name (the names GDTF import writes, and the usual ones typed by
 * hand), and what the model does not hold is assumed: ASSUMED below. A Shutter channel is ignored, since which value
 * closes it differs per fixture and nothing in the show says which.
 *
 *   compileType(type, nameOf)   → { lit, moving, range, cells: [subId], mixing, channels, slots }   `nameOf(channelTypeId)` → name
 *   newState(compiled)          → { pan, tilt, cells: [cell] }                 reused for every decode
 *   decode(compiled, bytes, state, slotLayer)   bytes = the fixture's own DMX from its start address
 */
import { colorRule } from '../lib/render.js';

/** What the show model does not say about a fixture (degrees, Hz, Kelvin). Pan and tilt: where its type has no range. */
export const ASSUMED = {
  pan: 540,
  tilt: 270,
  beam: 25, // field angle of a single lens
  pixelBeam: 40, // and of one cell among several
  zoom: [5, 50],
  strobe: [1, 12], // slowest and fastest flash; 12 Hz is what a 30 Hz view can still show
  lamp: 6500,
  warm: 2700, // CTO at full
};
const DEAD = 0.03; // a strobe, prism or gobo channel this low is off
const MIN_IRIS = 0.05;

/** Linear RGB of the emitters, by the palette index of lib/render.js's color rules. */
const EMITTERS = {
  1: [1, 1, 1],
  2: [1, 0, 0],
  3: [0, 1, 0],
  4: [0, 0, 1],
  5: [0.82, 0.9, 1],
  6: [1, 0.72, 0.42],
  7: [0.25, 0, 1],
  8: [1, 0.45, 0],
};
const LIME = [0.55, 1, 0];
/** Cyan, magenta and yellow: the light they add as LEDs, the primary they take away as filters. */
const CMY = { cyan: { add: [0, 1, 1], primary: 0 }, magenta: { add: [1, 0, 1], primary: 1 }, yellow: { add: [1, 1, 0], primary: 2 } };

/** A channel-type name's job: { role, … } or null when the view does not show it. First match wins. */
export function jobOf(name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n || /fine|speed|macro|mode|reset|control|curve/.test(n)) return null;
  if (/^pan\b/.test(n)) return { role: 'pan' };
  if (/^tilt\b/.test(n)) return { role: 'tilt' };
  if (/\bzoom/.test(n)) return { role: 'zoom' };
  if (/\biris/.test(n)) return { role: 'iris' };
  if (/\bfrost/.test(n)) return { role: 'frost' };
  if (/strobe/.test(n)) return { role: 'strobe' };
  if (/shutter|focus/.test(n)) return null;
  if (/gobo.*(?:pos|rot|index|shake|spin)/.test(n)) return /posonwheel/.test(n) ? { role: 'gobo' } : { role: 'goboAngle' };
  if (/gobo/.test(n)) return { role: 'gobo' };
  if (/^prism\s*_?\d*$/.test(n)) return { role: 'prism' };
  if (/\bcto\b/.test(n)) return { role: 'cto' };
  const sub = /^colorsub_([cmy])$/.exec(n); // GDTF's subtractive mixing: always a filter
  if (sub) return { role: 'filter', primary: 'cmy'.indexOf(sub[1]) };
  const cmy = CMY[/cyan|magenta|yellow/.exec(n)?.[0]];
  if (cmy) return { role: 'cmy', ...cmy };
  if (/lime/.test(n)) return { role: 'emitter', rgb: LIME };
  const rule = colorRule(n);
  if (!rule) return null;
  return rule.rgb ? { role: 'emitter', rgb: EMITTERS[rule.index] } : { role: 'dimmer' };
}

/**
 * A fixture type compiled for decoding. Each sub-fixture that makes light of its own is a cell. Channels of
 * sub-fixture 0 act on the whole fixture (a master dimmer, pan and tilt), except its colors when the other cells
 * have their own: then 0 is a cell too.
 */
export function compileType(type, nameOf) {
  const channels = [];
  for (const ch of Array.isArray(type?.channels) ? type.channels : []) {
    const job = jobOf(nameOf(ch.channelType));
    const at = (Number(ch.dmxChannel) || 0) - 1;
    if (!job || at < 0) continue;
    channels.push({ ...job, sub: Number(ch.subId) || 0, at, fine: ch.res === '16bit', invert: !!ch.invert });
  }
  // CMY with red, green or blue beside it on the same sub-fixture is more LEDs; alone it is a filter on a white lamp.
  const isRgb = (c) => c.role === 'emitter' && c.rgb.filter((v) => v === 1).length === 1 && Math.min(...c.rgb) === 0;
  const rgbSubs = new Set(channels.filter(isRgb).map((c) => c.sub));
  for (const c of channels) {
    if (c.role !== 'cmy') continue;
    if (rgbSubs.has(c.sub)) Object.assign(c, { role: 'emitter', rgb: c.add });
    else c.role = 'filter';
  }
  const subsWith = (role) => [...new Set(channels.filter((c) => c.role === role).map((c) => c.sub))].sort((a, b) => a - b);
  const emitting = subsWith('emitter');
  const ownDimmer = subsWith('dimmer').filter((s) => s > 0);
  let cells = emitting.length ? emitting : ownDimmer;
  if (!cells.length) cells = [0];
  const own = new Set(cells);
  for (const c of channels) {
    // What a channel reaches: its own cell; from sub-fixture 0 every cell, but its emitters only where 0 is a cell.
    if (own.has(c.sub) && (c.sub !== 0 || c.role === 'emitter')) c.cells = [cells.indexOf(c.sub)];
    else if (c.sub === 0) c.cells = cells.map((_, i) => i);
    else c.cells = []; // a sub-fixture without light of its own (pan and tilt below ignore this)
  }
  const has = (role) => channels.some((c) => c.role === role);
  const mixing = cells.map((_, i) => channels.some((c) => c.role === 'emitter' && c.cells.includes(i)));
  return {
    // A hazer or a fan is patched like a lamp but has nothing that makes light.
    lit: channels.some((c) => ['dimmer', 'emitter', 'filter', 'strobe'].includes(c.role)),
    moving: has('pan') || has('tilt'),
    range: { pan: has('pan') ? type?.panRange || ASSUMED.pan : 0, tilt: has('tilt') ? type?.tiltRange || ASSUMED.tilt : 0 }, // degrees in all, 0 without the channel
    cells,
    mixing,
    channels: channels.filter((c) => c.cells.length || c.role === 'pan' || c.role === 'tilt'),
    slots: (Array.isArray(type?.gobos) ? type.gobos : []).map((g) => ({ name: String(g?.name ?? ''), image: String(g?.image ?? '') })),
  };
}

export function newState(compiled) {
  const cell = () => ({ dimmer: 1, strobe: 0, add: [0, 0, 0], filter: [1, 1, 1], zoom: null, iris: 1, frost: 0, prism: false, gobo: 0, goboAngle: 0, cto: 0, color: [1, 1, 1], intensity: 0 });
  return { pan: 0, tilt: 0, cells: compiled.cells.map(cell) };
}

const WHITE = [1, 1, 1];
const warm = [1, 1, 1];
const native = [1, 1, 1];

/** Linear RGB of a color temperature, written into `out`. */
function kelvinInto(kelvin, out) {
  const t = kelvin / 100;
  const r = t <= 66 ? 255 : 329.7 * (t - 60) ** -0.1332;
  const g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * (t - 60) ** -0.0755;
  let b = 255;
  if (t <= 19) b = 0;
  else if (t <= 66) b = 138.52 * Math.log(t - 10) - 305.04;
  const linear = (c) => {
    const v = Math.min(Math.max(c, 0), 255) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  out[0] = linear(r);
  out[1] = linear(g);
  out[2] = linear(b);
  return out;
}

/** The wheel slot a value stands on: the wheel's named slots (else the built-in patterns) share the range evenly. */
export function slotAt(v, count) {
  return v <= DEAD ? 0 : Math.min(count - 1, Math.floor(v * count));
}
const BUILT_IN_SLOTS = 10;
const isOpen = (slot) => !slot || /\bopen\b|^\s*$/i.test(slot.name);

/**
 * Decode the fixture's bytes into `state` (no allocation: this runs for every changed fixture on every frame).
 * `slotLayer(slot, index)` gives the gobo layer of a wheel slot.
 */
export function decode(compiled, bytes, state, slotLayer = (_slot, i) => i) {
  state.pan = 0;
  state.tilt = 0;
  for (const c of state.cells) {
    c.dimmer = 1;
    c.strobe = 0;
    c.add[0] = c.add[1] = c.add[2] = 0;
    c.filter[0] = c.filter[1] = c.filter[2] = 1;
    c.zoom = null;
    c.iris = 1;
    c.frost = 0;
    c.prism = false;
    c.gobo = 0;
    c.goboAngle = 0;
    c.cto = 0;
  }
  let hasPan = false;
  let hasTilt = false;
  for (const ch of compiled.channels) {
    const raw = ch.fine ? ((bytes[ch.at] ?? 0) * 256 + (bytes[ch.at + 1] ?? 0)) / 65535 : (bytes[ch.at] ?? 0) / 255;
    const v = ch.invert ? 1 - raw : raw;
    if (ch.role === 'pan') {
      if (!hasPan) state.pan = (v - 0.5) * compiled.range.pan;
      hasPan = true;
      continue;
    }
    if (ch.role === 'tilt') {
      if (!hasTilt) state.tilt = (v - 0.5) * compiled.range.tilt;
      hasTilt = true;
      continue;
    }
    for (const i of ch.cells) apply(ch, v, state.cells[i], compiled, slotLayer);
  }
  for (let i = 0; i < state.cells.length; i++) finish(state.cells[i], compiled.mixing[i], compiled.lit);
  return state;
}

function apply(ch, v, c, compiled, slotLayer) {
  switch (ch.role) {
    case 'dimmer':
      c.dimmer *= v; // a master and a cell's own dimmer multiply
      break;
    case 'emitter':
      for (let k = 0; k < 3; k++) c.add[k] += ch.rgb[k] * v;
      break;
    case 'filter':
      c.filter[ch.primary] *= 1 - v;
      break;
    case 'strobe':
      c.strobe = v <= DEAD ? 0 : ASSUMED.strobe[0] + (ASSUMED.strobe[1] - ASSUMED.strobe[0]) * v;
      break;
    case 'zoom':
      c.zoom = ASSUMED.zoom[0] + (ASSUMED.zoom[1] - ASSUMED.zoom[0]) * v;
      break;
    case 'iris':
      c.iris = Math.max(1 - v, MIN_IRIS);
      break;
    case 'frost':
      c.frost = Math.max(c.frost, v);
      break;
    case 'prism':
      c.prism ||= v > DEAD;
      break;
    case 'cto':
      c.cto = v;
      break;
    case 'gobo': {
      if (c.gobo) break; // the first wheel with a gobo in the beam
      const { slots } = compiled;
      const i = slotAt(v, slots.length || BUILT_IN_SLOTS);
      if (v > DEAD && (!slots.length || !isOpen(slots[i]))) c.gobo = slotLayer(slots[i] ?? null, i);
      break;
    }
    case 'goboAngle':
      c.goboAngle = v * 2 * Math.PI;
      break;
  }
}

/** The cell's color (its brightest channel at most 1) and intensity from what its channels gave it. */
function finish(c, mixing, lit) {
  const base = mixing ? c.add : WHITE; // a fixture that mixes its color is dark with the mix at 0
  warm[0] = warm[1] = warm[2] = 1;
  if (c.cto > 0) {
    kelvinInto(ASSUMED.lamp + (ASSUMED.warm - ASSUMED.lamp) * c.cto, warm);
    kelvinInto(ASSUMED.lamp, native);
    const top = Math.max(warm[0] / native[0], warm[1] / native[1], warm[2] / native[2]);
    for (let k = 0; k < 3; k++) warm[k] = warm[k] / native[k] / top;
  }
  const peak = Math.max(base[0], base[1], base[2], 1);
  for (let k = 0; k < 3; k++) c.color[k] = (base[k] / peak) * c.filter[k] * warm[k];
  c.intensity = lit ? Math.min(Math.max(c.dimmer, 0), 1) : 0;
}
