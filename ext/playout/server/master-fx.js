/**
 * Master FX transition styles (STROM.md ST07, PLAYOUT §2.4/§2.5): the eleven full-frame effects of the
 * post-mix shader, and how a layer transition maps onto them.
 *
 * A layer's `transition.style` may be one of these names. The mixer still needs a normal pad transition
 * underneath, so `MASTER_FX[style].base` says which one runs while the shader draws the effect:
 *
 * - `delayed-cut` effects (`glitch`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`) switch at the
 *   envelope's peak, where the picture is fully obscured (an internal style `layers.js` writes, a cut at
 *   p = 0.5);
 * - `fade` effects (`flash`, `negative`, `ripple`) cross-dissolve under the effect;
 * - `whipLeft`/`whipRight` are a push in that direction under a directional motion blur.
 *
 * The effect itself is a channel-level prop group on the post-mix `vfx` shader (`masterFxGroup`), which
 * derive.js writes from the layer machine's transition. Pure: no I/O, no clock.
 */

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * The eleven effects by their `transition.style` / `master-fx` name. `base` is the pad transition that
 * runs underneath (one of §2.4's `cut`, `mix` or `push`); `reverse` is `transition-reverse` for a push.
 */
export const MASTER_FX = Object.freeze({
  glitch: { base: 'delayed-cut' },
  flash: { base: 'mix' },
  whipLeft: { base: 'push', reverse: true },
  whipRight: { base: 'push' },
  punch: { base: 'delayed-cut' },
  pixelate: { base: 'delayed-cut' },
  zoomBlur: { base: 'delayed-cut' },
  spin: { base: 'delayed-cut' },
  roll: { base: 'delayed-cut' },
  negative: { base: 'mix' },
  ripple: { base: 'mix' },
});

/** The style names a transition may use. */
export const MASTER_FX_STYLES = Object.freeze(Object.keys(MASTER_FX));

/** Whether `style` is a master FX style. */
export const isMasterFx = (style) => typeof style === 'string' && Object.hasOwn(MASTER_FX, style);

/**
 * The pad transition under an FX style: `{ style, reverse }`. A style that is not an FX passes through
 * unchanged with `reverse` from the wipe record (the caller decides whether it uses it).
 */
export function baseTransition(style, transition = {}) {
  const fx = MASTER_FX[style];
  if (!fx) return { style, reverse: isObj(transition?.wipe) && transition.wipe.reverse === true };
  return { style: fx.base, reverse: fx.reverse === true };
}

/**
 * The channel's current master FX, or null: the highest layer whose mixer shows an FX transition. A timed
 * take carries its hub start and duration (the shader animates itself from the branch PTS); a manual fader
 * take carries its position. A waiting take is not an effect yet.
 *
 * `plans` is derive.js's plan list: `{ layer, mixer: { transition, at, phase } }`.
 */
export function channelFx(plans) {
  let best = null;
  for (const plan of Array.isArray(plans) ? plans : []) {
    const mixer = plan?.mixer;
    const transition = mixer?.transition;
    if (!isObj(transition) || !isMasterFx(transition.style)) continue;
    const layer = Number(plan.layer) || 0;
    const duration = Number(transition.duration);
    const running = mixer.phase === 'run' && duration > 0 && Number.isFinite(mixer.at);
    const position = clamp01(Number(transition.position));
    const manual = mixer.phase === 'manual' && position > 0 && position < 1;
    if (!running && !manual) continue;
    if (best && layer < best.layer) continue;
    best = running
      ? { layer, mode: transition.style, startedAt: mixer.at, duration }
      : { layer, mode: transition.style, position };
  }
  if (!best) return null;
  const { layer: _layer, ...fx } = best;
  return fx;
}

/**
 * The `fx` prop group of the post-mix shader (ST07): always complete, so a take that ends cannot leave
 * the last effect installed. `master-fx: none` is the identity (the shader's `u_fx = 0`).
 *
 * `fx` is `channelFx`'s result or null. A timed take writes `master-fx-start` (hub ms) and
 * `master-fx-duration` (ms); the engine latches the branch PTS from that elapsed time. A manual take
 * writes `master-fx-progress` and a zero duration.
 */
export function masterFxGroup(fx) {
  const running = isObj(fx) && Number(fx.duration) > 0 && Number.isFinite(fx.startedAt);
  const mode = isObj(fx) && isMasterFx(fx.mode) ? fx.mode : 'none';
  return {
    values: {
      'master-fx': mode,
      'master-fx-progress': mode === 'none' ? 0 : running ? 0 : clamp01(Number(fx.position) || 0),
      'master-fx-start': running ? Number(fx.startedAt) : 0,
      'master-fx-duration': running ? Number(fx.duration) : 0,
      'master-fx-intensity': 1,
    },
  };
}
