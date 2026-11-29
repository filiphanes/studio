/**
 * Layer keys → prop groups on the channel graph's `glvideomixer` pads (GSTREAMER.md §2.3 PropGroup, §2.4 pad
 * properties, §2.5 layer keys, T22). Pure: every function returns plain values or `{ key, value }` lists and does
 * no I/O; the hub time of a write is a parameter, never read here.
 *
 * A layer side `s` of layer `n` on channel `c` is the pad `layerPad(n, s)` of the mixer `MIXER` in the graph
 * `channelGraphId(c)`, so its groups are `gst.graph.playout=ch=<c>.prop.mix.sink_<k>.<group>`. The groups are
 * named after what feeds them:
 *
 * | group        | from the layer keys              | engine pad properties (§2.4)                                    |
 * | ------------ | -------------------------------- | --------------------------------------------------------------- |
 * | `transform`  | `transform` (minus `opacity`)    | `x` `y` `width` `height` `anchor-x` `anchor-y` `rotation`, `crop-*`, `perspective` + `corner-*`, `clip-*` |
 * | `look`       | `transform.opacity`, `blend`     | `opacity`, `blend`                                              |
 * | `levels`     | `levels`                         | `brightness` `contrast` `saturation` `gamma` `in-min` `in-max` `out-min` `out-max` |
 * | `visibility` | `on`, `fade`                     | `visibility` (the engine multiplies it with `opacity`)          |
 * | `transition` | the mixer transition (T24), a pad only | `transition-style` `transition-position` `transition-color`, `wipe-*`, `transition-reverse` |
 * | `wipe`       | the mixer transition (T24), the shader only | `u_pattern` `u_softness` `u_border` `u_border_color` `u_start` `u_duration` `u_invert` `u_position` |
 *
 * Every property is in exactly one group, so the engine's "later revision wins" rule (§2.3) never has two
 * groups competing for one property.
 *
 * **Defaults rule: a group is always complete.** Every property a group owns is written, with its default when
 * the layer key or field is missing (the full frame: `x`/`y` 0, `width`/`height` 1, anchors 0, rotation 0, crop
 * 0, opacity 1, blend `normal`, neutral levels, visible). A pad is reused by every producer the layer side ever
 * shows (its name is a function of the layer and side alone) and deleting a group key leaves a property at its
 * last value (§2.3), so a missing field cannot mean "keep the engine's value": the group is a function of the
 * current keys only, and a cleared transform or levels key puts the pad back to the defaults. The two
 * exceptions are values that only matter behind a switch: the corner pin (`corner-*`) is written only while
 * `perspective` is on (`perspective: false` is always written), and the `wipe-*` properties only for the styles
 * that use them (`wipe`, `push`, `slide`).
 *
 * **Tweens.** A layer key's `tween` (`transform.tween`, `levels.tween`) or the `fade` of `on` becomes the group's
 * `tween: { startedAt, duration, easing }`, where `startedAt` is the hub ms of the write that carried it, passed
 * in by the caller (`times`), and nothing else. A tween with no duration (0, the `timing` default) or without a
 * known write time is left out, so the values apply at once.
 *
 * **Engine support.** The engine implements identity, transform without perspective, crop, opacity,
 * visibility, blends `normal`/`add`/`multiply`/`screen`, transitions `cut`/`mix`/`dip`/`push`/`slide` and,
 * from ST06, `wipe` with the whole T34 pattern set (`wipe.glsl`). `perspective` and `corner-*`, `clip-*`,
 * the whole `levels` group, the key modes and the other blend modes are still T34; until then the engine
 * logs that it cannot set them and applies the rest of the group (each value is set on its own,
 * `holds.rs`). The `wipe` group itself is always applied when the shader exists.
 */
import { channelGraphId, layerPad, MIXER } from './names.js';
import { baseTransition, isMasterFx } from './master-fx.js';
import { dbToLinear } from '../audio.js';

/** The groups, in the order `layerProps` lists them. `transition` exists on `a` pads only (§2.4). */
export const GROUPS = Object.freeze(['transform', 'look', 'levels', 'visibility', 'transition']);

/** The full frame (§2.5 transform default), in the playout record's field names. */
export const TRANSFORM_DEFAULTS = Object.freeze({
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  anchorX: 0,
  anchorY: 0,
  rotation: 0,
  crop: Object.freeze({ left: 0, top: 0, right: 0, bottom: 0 }),
  opacity: 1,
});

/** Neutral levels (the manifest defaults), in the playout record's field names. */
export const LEVELS_DEFAULTS = Object.freeze({ brightness: 1, contrast: 1, saturation: 1, gamma: 1, inMin: 0, inMax: 1, outMin: 0, outMax: 1 });

/** The resting transition of a layer: `a` only, a cut, black dip colour (the engine's defaults). */
export const TRANSITION_DEFAULTS = Object.freeze({ style: 'cut', position: 0, color: '#000000' });

/** The defaults of a wipe (manifest `$defs.transition.wipe`): SMPTE pattern 1, hard edge, no border. */
export const WIPE_DEFAULTS = Object.freeze({ pattern: 1, softness: 0, border: 0, borderColor: '#000000', reverse: false });

/** The transition styles whose shape the `wipe` record gives (its description: "a wipe, push or slide"). */
const WIPE_STYLES = new Set(['wipe', 'push', 'slide']);

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** `#RRGGBB` or `#RRGGBBAA` → the engine's uint `0xRRGGBBAA` (opaque when the alpha is missing); `fallback` otherwise. */
export function colorToUint(color, fallback = 0x000000ff) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(typeof color === 'string' ? color : '');
  if (!m) return fallback;
  return parseInt(m[1], 16) * 256 + (m[2] ? parseInt(m[2], 16) : 0xff);
}

/** The prop-group key of a layer side's mixer pad: `gst.graph.<graph>.prop.<MIXER>.<layerPad(n, side)>.<group>`. */
export const propKey = (channel, layer, side, group, graph = channelGraphId(channel)) => `gst.graph.${graph}.prop.${MIXER}.${layerPad(Number(layer), side)}.${group}`;

/** The prop-group key of a layer side's wipe `glshader` (ST06): `gst.graph.<channelGraphId(c)>.prop.wipe_<n>_<side>.wipe`. */
export const wipePropKey = (channel, layer, side) => `gst.graph.${channelGraphId(channel)}.prop.wipe_${Number(layer)}_${side}.wipe`;

/** The prop-group key of a layer side's `volume` element (T28): the gain is linear for the element. */
export const volumePropKey = (channel, layer, side) => `gst.graph.${channelGraphId(channel)}.prop.vol_${Number(layer)}_${side}.audio`;

/** The prop-group key of the channel's master `volume` element (T28). */
export const masterPropKey = (channel) => `gst.graph.${channelGraphId(channel)}.prop.master.audio`;

/**
 * The `audio` group of a `volume` element: dB in playout, linear in the element (`dbToLinear`, so the −200 floor is
 * silence). `tween` is the same `{ startedAt, duration, easing, from }` a pad group takes (§2.3 PropGroup), used
 * for the crossfade of a take.
 */
export function audioGroup(db, tween) {
  // Keep -Infinity and the -200 floor: dbToLinear turns both into silence. A non-number is 0 dB.
  const values = { volume: dbToLinear(typeof db === 'number' ? db : 0) };
  if (!tween) return { values };
  const { fromDb, ...timing } = tween;
  return { values, tween: { ...timing, from: { volume: dbToLinear(typeof fromDb === 'number' ? fromDb : 0) } } };
}

/**
 * A group's tween from a `{ duration, easing }` timing and the hub ms of the write, or undefined: no timing, a
 * duration that is not > 0, or no finite write time (then the values apply at once).
 */
export function tweenOf(timing, writtenAt) {
  if (!isObj(timing)) return undefined;
  const duration = num(timing.duration, 0);
  if (!(duration > 0) || !(typeof writtenAt === 'number' && Number.isFinite(writtenAt))) return undefined;
  return { startedAt: writtenAt, duration, easing: typeof timing.easing === 'string' && timing.easing ? timing.easing : 'linear' };
}

const group = (values, tween) => (tween ? { values, tween } : { values });

/**
 * The `transform` group: position, size, anchor and rotation (normalized to the output frame, rotation in
 * degrees clockwise), crop (fractions of the source at each edge, amendment A4), corner pin and clip. `opacity`
 * is in `look`. `writtenAt` is the hub ms of the `transform` write (the origin of its `tween`).
 */
export function transformGroup(transform, writtenAt) {
  const t = isObj(transform) ? transform : {};
  const d = TRANSFORM_DEFAULTS;
  const crop = isObj(t.crop) ? t.crop : {};
  const values = {
    x: num(t.x, d.x),
    y: num(t.y, d.y),
    width: num(t.width, d.width),
    height: num(t.height, d.height),
    'anchor-x': num(t.anchorX, d.anchorX),
    'anchor-y': num(t.anchorY, d.anchorY),
    rotation: num(t.rotation, d.rotation),
    'crop-left': num(crop.left, d.crop.left),
    'crop-top': num(crop.top, d.crop.top),
    'crop-right': num(crop.right, d.crop.right),
    'crop-bottom': num(crop.bottom, d.crop.bottom),
  };
  // Corner pin and clip: applied by the engine from T34 (§2.4: glshader passes).
  const p = isObj(t.perspective) ? t.perspective : null;
  values.perspective = !!p;
  if (p) {
    const corner = (c, i, fallback) => num(Array.isArray(p[c]) ? p[c][i] : undefined, fallback);
    Object.assign(values, {
      'corner-tl-x': corner('tl', 0, 0),
      'corner-tl-y': corner('tl', 1, 0),
      'corner-tr-x': corner('tr', 0, 1),
      'corner-tr-y': corner('tr', 1, 0),
      'corner-br-x': corner('br', 0, 1),
      'corner-br-y': corner('br', 1, 1),
      'corner-bl-x': corner('bl', 0, 0),
      'corner-bl-y': corner('bl', 1, 1),
    });
  }
  // No clip is a clip of width 0 (§2.4), written so that removing a clip removes it from the pad too.
  const clip = isObj(t.clip) ? t.clip : {};
  Object.assign(values, {
    'clip-x': num(clip.x, 0),
    'clip-y': num(clip.y, 0),
    'clip-width': num(clip.width, 0),
    'clip-height': num(clip.height, 0),
  });
  return group(values, tweenOf(t.tween, writtenAt));
}

/**
 * The `look` group: `opacity` (from the transform record, so it tweens with the transform's `tween` from the
 * transform's write time `writtenAt`) and `blend` (the `blend` key; non-numeric, so it applies at the start).
 */
export function lookGroup(transform, blend, writtenAt) {
  const t = isObj(transform) ? transform : {};
  const values = { opacity: num(t.opacity, TRANSFORM_DEFAULTS.opacity), blend: typeof blend === 'string' && blend ? blend : 'normal' };
  return group(values, tweenOf(t.tween, writtenAt));
}

/** The `levels` group (applied by the engine from T34). `writtenAt` is the hub ms of the `levels` write. */
export function levelsGroup(levels, writtenAt) {
  const l = isObj(levels) ? levels : {};
  const d = LEVELS_DEFAULTS;
  const values = {
    brightness: num(l.brightness, d.brightness),
    contrast: num(l.contrast, d.contrast),
    saturation: num(l.saturation, d.saturation),
    gamma: num(l.gamma, d.gamma),
    'in-min': num(l.inMin, d.inMin),
    'in-max': num(l.inMax, d.inMax),
    'out-min': num(l.outMin, d.outMin),
    'out-max': num(l.outMax, d.outMax),
  };
  return group(values, tweenOf(l.tween, writtenAt));
}

/**
 * The `visibility` group: 1 while `on` is not false (a layer without an `on` key is shown), 0 when it is off,
 * faded with `fade` (`{ duration, easing }`) from `writtenAt`, the hub ms of the `on` write.
 */
export function visibilityGroup(on, fade, writtenAt) {
  return group({ visibility: on === false ? 0 : 1 }, tweenOf(fade, writtenAt));
}

/**
 * The `transition` group of a layer's `a` pad, from the mixer transition T24 runs (not the `…layer.<n>.transition`
 * default, which only says how the next take goes): `{ style, position, color?, wipe?, duration?, easing? }`.
 * `position` is where `transition-position` goes (0 = a only, 1 = b only): a take writes 1 with its `duration`
 * and `easing` from `writtenAt` (the hub ms of the take), a `mix` write sets it directly (no duration).
 * Missing state is the resting layer: a cut at 0 with a black dip colour.
 */
export function transitionGroup(transition, writtenAt) {
  const t = isObj(transition) ? transition : {};
  const style = typeof t.style === 'string' && t.style ? t.style : TRANSITION_DEFAULTS.style;
  // A master FX (ST07) is a channel-level shader; its pads run the effect's base transition underneath
  // (a delayed cut, a crossfade or a push). The layer records keep the FX name; only the engine's pad
  // group is the base.
  const base = baseTransition(style, t);
  const values = {
    'transition-style': base.style,
    'transition-position': num(t.position, TRANSITION_DEFAULTS.position),
    'transition-color': colorToUint(t.color),
  };
  if (WIPE_STYLES.has(base.style)) {
    // The wipe record as §2.4 transition values (kept complete for the pad group); the shader's own
    // group below carries the same record in its uniforms. A whip's reverse comes from the FX mapping.
    const w = isObj(t.wipe) ? t.wipe : {};
    Object.assign(values, {
      'wipe-pattern': Number.isInteger(w.pattern) ? w.pattern : WIPE_DEFAULTS.pattern,
      'wipe-softness': num(w.softness, WIPE_DEFAULTS.softness),
      'wipe-border': num(w.border, WIPE_DEFAULTS.border),
      'wipe-border-color': colorToUint(w.borderColor),
      'transition-reverse': isMasterFx(style) ? base.reverse : w.reverse === true,
    });
  }
  return group(values, tweenOf(t, writtenAt));
}

/**
 * A layer side's `wipe` group (STROM.md ST06, §2.4): the uniforms of the `glshader` in front of that side's
 * mixer pad. It is not one of the mixer's pad groups (`GROUPS`): it addresses the shader element
 * `wipe_<n>_<side>`, not the pad. `wipeGroup(transition)` is the take's mask (the incoming side);
 * `wipeGroup(null)` is the identity that the picture side gets (`u_position` 1 and `u_duration` 0 mean
 * "reveal everything", so the pass leaves the picture untouched).
 *
 * Values are the shader's uniforms as `wipe.glsl` declares them, in its units: `u_start` is the hub ms of
 * the transition (the engine latches the branch PTS from it), `u_duration` is ms, `u_border_color` is
 * `0xRRGGBBAA` (the shader uses the RGB). `u_pattern` is the SMPTE wipe number (1–8, 21–24) or a Strom
 * mask number above 100 (`ext/gst/README.md` has the table).
 */
export function wipeGroup(transition, writtenAt) {
  const t = isObj(transition) ? transition : {};
  const style = typeof t.style === 'string' && t.style ? t.style : TRANSITION_DEFAULTS.style;
  const wiping = style === 'wipe';
  const w = isObj(t.wipe) ? t.wipe : {};
  const position = num(t.position, TRANSITION_DEFAULTS.position);
  const start = typeof writtenAt === 'number' && Number.isFinite(writtenAt) ? writtenAt : 0;
  return {
    values: {
      u_pattern: wiping && Number.isInteger(w.pattern) ? w.pattern : WIPE_DEFAULTS.pattern,
      u_softness: wiping ? num(w.softness, WIPE_DEFAULTS.softness) : 0,
      u_border: wiping ? num(w.border, WIPE_DEFAULTS.border) : 0,
      u_border_color: wiping ? colorToUint(w.borderColor) : colorToUint(WIPE_DEFAULTS.borderColor),
      u_start: start,
      u_duration: wiping ? num(t.duration, 0) : 0,
      u_invert: wiping && w.reverse === true ? 1 : 0,
      u_position: wiping ? Math.min(1, Math.max(0, position)) : 1,
    },
  };
}

/**
 * Every prop group of one layer, as `{ key, value }`: `transform`, `look`, `levels` and `visibility` on each side's
 * pad, `transition` on the identity-`a` pad only: the pad of graph side `front` (default `a`), which carries the
 * picture the transition starts from. The mixer reads the transition from that pad (§2.4 identity), so after a
 * take swaps the sides (`front` = `b`) the transition moves with the picture.
 *
 * The `wipe` group is written on both sides' shader elements: the incoming side (`back`) gets the take's
 * pattern and timing, the picture side (`front`) the identity, so a shader whose side became the picture
 * after a take cannot keep a half-revealed mask. The group is always complete.
 *
 * - `state`: the layer's keys by prop (`transform`, `blend`, `levels`, `on`, `fade`), plus `transition`, the mixer
 *   transition (see `transitionGroup`). Other props (`producer`, `volume`, `label`, …) are not pad properties.
 * - `times`: the hub ms of the write behind each tween origin: `transform`, `levels`, `on`, `transition`.
 * - `sides`: the pads to address (both by default); `front`: the graph side of identity `a`; `graph`: the graph id
 *   the pads belong to (`channelGraphId` by default; `subGraphId` for a sub-mix's one-pad-per-layer mixer);
 *   `transition`: write the `transition` group on the front pad (true by default; a sub-mix has no second side).
 */
export function layerProps(channel, layer, state = {}, times = {}, { sides = ['a', 'b'], front = 'a', graph = channelGraphId(channel), transition = true } = {}) {
  const s = isObj(state) ? state : {};
  const at = isObj(times) ? times : {};
  const back = front === 'b' ? 'a' : 'b';
  const out = [];
  // The wipe groups first: the incoming side's shader must have its mask before the transition group on the
  // picture pad can raise `b`'s alpha (the same sync's writes arrive one at a time), so a take cannot show
  // one unmasked incoming frame.
  for (const side of sides) {
    out.push({ key: wipePropKey(channel, layer, side), value: wipeGroup(side === back ? s.transition : null, at.transition) });
  }
  for (const side of sides) {
    const put = (name, value) => out.push({ key: propKey(channel, layer, side, name, graph), value });
    put('transform', transformGroup(s.transform, at.transform));
    put('look', lookGroup(s.transform, s.blend, at.transform));
    put('levels', levelsGroup(s.levels, at.levels));
    put('visibility', visibilityGroup(s.on, s.fade, at.on));
    if (transition && side === front) put('transition', transitionGroup(s.transition, at.transition));
  }
  return out;
}
