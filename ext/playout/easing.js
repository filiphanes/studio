/**
 * The 41 tween easings (GSTREAMER.md §2.4, A9; T05): `linear`, plus
 * ease{In,Out,InOut,OutIn}{Quad,Cubic,Quart,Quint,Sine,Expo,Circ,Elastic,Back,Bounce}.
 *
 * These are Robert Penner's easing equations, as in CasparCG's tweener (casparcg/server
 * `src/common/tweener.cpp`): Back overshoots with s = 1.70158 (scaled by 1.525 inside
 * Penner's easeInOutBack) and Elastic runs with amplitude 1 and period 0.3 (scaled by 1.5
 * inside easeInOutElastic), exactly like Penner's and CasparCG's equations derive them.
 * `easeOutIn*` is the half/half composition of Penner's `easeOut*` and `easeIn*`, as in
 * CasparCG. The one deliberate difference from CasparCG: its Expo curves carry a Tweener
 * ±0.001 fudge (which leaves easeInExpo at 0.999 when t = 1); the clean Penner forms are
 * used here so the ends are exact and the curve is continuous.
 *
 * `ease(name, t)` evaluates one easing at `t`, clamped to 0..1 so every name starts at
 * exactly 0 and ends at exactly 1 (Penner's own endpoint cases, generalized): a tween that
 * has run out lands on its final value. An unknown name is `linear`.
 *
 * Nothing here touches the bus, the DOM or the filesystem: panels (tween overlays), the
 * playout backend and, as `src/tween.rs` against `ext/playout/test/vectors/easing.json`, the gst engine
 * all evaluate the same curves.
 */

/** The 41 names of §2.4, in family order. */
export const EASINGS = Object.freeze([
  'linear',
  'easeInQuad', 'easeOutQuad', 'easeInOutQuad', 'easeOutInQuad',
  'easeInCubic', 'easeOutCubic', 'easeInOutCubic', 'easeOutInCubic',
  'easeInQuart', 'easeOutQuart', 'easeInOutQuart', 'easeOutInQuart',
  'easeInQuint', 'easeOutQuint', 'easeInOutQuint', 'easeOutInQuint',
  'easeInSine', 'easeOutSine', 'easeInOutSine', 'easeOutInSine',
  'easeInExpo', 'easeOutExpo', 'easeInOutExpo', 'easeOutInExpo',
  'easeInCirc', 'easeOutCirc', 'easeInOutCirc', 'easeOutInCirc',
  'easeInElastic', 'easeOutElastic', 'easeInOutElastic', 'easeOutInElastic',
  'easeInBack', 'easeOutBack', 'easeInOutBack', 'easeOutInBack',
  'easeInBounce', 'easeOutBounce', 'easeInOutBounce', 'easeOutInBounce',
]);

// Penner's constants (§2.4): the Back overshoot and the Elastic period (amplitude 1). The
// sine period is 2π; Penner's and CasparCG's equations take s = p/4 for amplitude 1.
const BACK_S = 1.70158;
const ELASTIC_P = 0.3;
const TAU = 2 * Math.PI;

// ── the ten In/Out primitives (Penner's easeIn*/easeOut* on t ∈ 0..1) ─────────────────────

const inQuad = (t) => t * t;
const outQuad = (t) => 1 - (1 - t) * (1 - t);
const inCubic = (t) => t * t * t;
const outCubic = (t) => { const u = t - 1; return u * u * u + 1; };
const inQuart = (t) => t * t * t * t;
const outQuart = (t) => { const u = t - 1; return 1 - u * u * u * u; };
const inQuint = (t) => t * t * t * t * t;
const outQuint = (t) => { const u = t - 1; return u * u * u * u * u + 1; };
const inSine = (t) => 1 - Math.cos((t * Math.PI) / 2);
const outSine = (t) => Math.sin((t * Math.PI) / 2);
const inExpo = (t) => 2 ** (10 * (t - 1));
const outExpo = (t) => 1 - 2 ** (-10 * t);
const inCirc = (t) => 1 - Math.sqrt(1 - t * t);
const outCirc = (t) => { const u = t - 1; return Math.sqrt(1 - u * u); };
const inElastic = (t) => {
  const u = t - 1;
  return -(2 ** (10 * u) * Math.sin(((u - ELASTIC_P / 4) * TAU) / ELASTIC_P));
};
const outElastic = (t) => 2 ** (-10 * t) * Math.sin(((t - ELASTIC_P / 4) * TAU) / ELASTIC_P) + 1;
const inBack = (t) => t * t * ((BACK_S + 1) * t - BACK_S);
const outBack = (t) => { const u = t - 1; return u * u * ((BACK_S + 1) * u + BACK_S) + 1; };

const outBounce = (t) => {
  if (t < 1 / 2.75) return 7.5625 * t * t;
  if (t < 2 / 2.75) { const u = t - 1.5 / 2.75; return 7.5625 * u * u + 0.75; }
  if (t < 2.5 / 2.75) { const u = t - 2.25 / 2.75; return 7.5625 * u * u + 0.9375; }
  const u = t - 2.625 / 2.75;
  return 7.5625 * u * u + 0.984375;
};
const inBounce = (t) => 1 - outBounce(1 - t);

// ── InOut and OutIn compositions ──────────────────────────────────────────────────────────
// Penner's easeInOut* equals the half/half composition below for every family except Back
// and Elastic, whose published easeInOut* equations scale the parameters instead; those two
// are written out below. easeOutIn* is always the half/half composition of easeOut* and
// easeIn*, as in CasparCG.

const inOutOf = (into, out) => (t) => (t < 0.5 ? into(2 * t) / 2 : out(2 * t - 1) / 2 + 0.5);
const outInOf = (out, into) => (t) => (t < 0.5 ? out(2 * t) / 2 : into(2 * t - 1) / 2 + 0.5);

/** Penner's easeInOutBack: the overshoot scaled by 1.525 across the whole curve. */
const inOutBack = (t) => {
  const s = BACK_S * 1.525;
  const x = 2 * t;
  if (x < 1) return (x * x * ((s + 1) * x - s)) / 2;
  const u = x - 2;
  return (u * u * ((s + 1) * u + s) + 2) / 2;
};

/** Penner's easeInOutElastic: the period scaled by 1.5 across the whole curve. */
const inOutElastic = (t) => {
  const p = ELASTIC_P * 1.5;
  const x = 2 * t;
  const u = x - 1;
  return x < 1
    ? -0.5 * (2 ** (10 * u) * Math.sin(((u - p / 4) * TAU) / p))
    : 2 ** (-10 * u) * Math.sin(((u - p / 4) * TAU) / p) * 0.5 + 1;
};

const FAMILIES = [
  ['Quad', inQuad, outQuad, null],
  ['Cubic', inCubic, outCubic, null],
  ['Quart', inQuart, outQuart, null],
  ['Quint', inQuint, outQuint, null],
  ['Sine', inSine, outSine, null],
  ['Expo', inExpo, outExpo, null],
  ['Circ', inCirc, outCirc, null],
  ['Elastic', inElastic, outElastic, inOutElastic],
  ['Back', inBack, outBack, inOutBack],
  ['Bounce', inBounce, outBounce, null],
];

const TABLE = new Map([['linear', (t) => t]]);
for (const [family, into, out, explicitInOut] of FAMILIES) {
  TABLE.set(`easeIn${family}`, into);
  TABLE.set(`easeOut${family}`, out);
  TABLE.set(`easeInOut${family}`, explicitInOut ?? inOutOf(into, out));
  TABLE.set(`easeOutIn${family}`, outInOf(out, into));
}

/**
 * The easing `name` at `t`, clamped to 0..1: every name returns exactly 0 at t ≤ 0 and
 * exactly 1 at t ≥ 1 (so a tween that has run out lands on its final value), and an unknown
 * name is `linear`. Back and Elastic leave 0..1 in between by design (overshoot, bounce).
 */
export function ease(name, t) {
  t = Number(t);
  if (!(t > 0)) return 0;
  if (t >= 1) return 1;
  return (TABLE.get(name) ?? TABLE.get('linear'))(t);
}
