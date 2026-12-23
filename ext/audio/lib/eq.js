/**
 * The drawn curve of the desk's standard equaliser: pure functions, no DOM. The desks publish no filter design, so this is
 * the usual second-order one (R. Bristow-Johnson's "Audio EQ Cookbook") and shows the shape, not a measurement. The other
 * equaliser models have other parameters and are not drawn.
 */
export const EQ_RATE = 48_000;
export const EQ_MIN_HZ = 20;
export const EQ_MAX_HZ = 20_000;

/** The bands of a definition record under `prefix` (`eq/`, `peq/`), low to high: [{ id, gain, freq, q, type }] as parameter names. */
export function bandsOf(def, prefix) {
  return ['l', '1', '2', '3', '4', '5', '6', 'h']
    .map((id) => ({ id, gain: `${prefix}${id}/gain`, freq: `${prefix}${id}/freq`, q: `${prefix}${id}/q`, type: `${prefix}${id}/type` }))
    .filter((b) => def[b.gain] && def[b.freq] && def[b.q])
    .map((b) => ({ ...b, type: def[b.type] ? b.type : null }));
}

/** One band's biquad [b0, b1, b2, a0, a1, a2]. `shape`: peak, low or high shelf, or one that has no gain: a cut, a band or notch, or nothing (flat). */
function biquad({ shape, freq, gain, q }) {
  const w = (2 * Math.PI * Math.min(freq, EQ_RATE * 0.49)) / EQ_RATE;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const A = 10 ** (gain / 40);
  if (shape === 'flat') return [1, 0, 0, 1, 0, 0];
  if (shape === 'notch') return [1, -2 * cos, 1, 1 + alpha, -2 * cos, 1 - alpha];
  if (shape === 'band' || shape === 'bandSkirt') {
    const top = shape === 'band' ? alpha : Math.sin(w) / 2; // 0 dB at the top, or skirts that stay and a top that rises with Q
    return [top, 0, -top, 1 + alpha, -2 * cos, 1 - alpha];
  }
  if (shape === 'peak') return [1 + alpha * A, -2 * cos, 1 - alpha * A, 1 + alpha / A, -2 * cos, 1 - alpha / A];
  if (shape === 'lowCut') return [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
  if (shape === 'highCut') return [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
  const s = shape === 'lowShelf' ? 1 : -1; // the high shelf is the low one mirrored
  const r = 2 * Math.sqrt(A) * alpha;
  return [
    A * (A + 1 - s * (A - 1) * cos + r),
    s * 2 * A * (A - 1 - s * (A + 1) * cos),
    A * (A + 1 - s * (A - 1) * cos - r),
    A + 1 + s * (A - 1) * cos + r,
    s * -2 * (A - 1 + s * (A + 1) * cos),
    A + 1 + s * (A - 1) * cos - r,
  ];
}

const SHAPES = { PEQ: 'peak', VEQ: 'peak', LShv: 'lowShelf', HShv: 'highShelf', LCut: 'lowCut', HCut: 'highCut', OFF: 'flat', APass: 'flat', Notch: 'notch', BPass: 'bandSkirt', BPeak: 'band' };
/** A band's shape from the desk's word for its type; one that only says shelf or a slope is told by its place, lowest or highest. */
export function shapeOf(id, type, lowest = id === 'l' || id === '1') {
  if (SHAPES[type]) return SHAPES[type];
  if (!type || /^[1-6]$/.test(id) && !/^(BU|BS|LR)\d/.test(type)) return 'peak';
  if (type === 'SHV') return lowest ? 'lowShelf' : 'highShelf';
  return lowest ? 'lowCut' : 'highCut';
}

/** The gain in dB at `hz` of all `bands` ([{ shape, freq, gain, q }]) together. */
export function responseAt(filters, hz) {
  const w = (2 * Math.PI * hz) / EQ_RATE;
  const [c1, s1, c2, s2] = [Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w)];
  let db = 0;
  for (const [b0, b1, b2, a0, a1, a2] of filters) {
    const num = (b0 + b1 * c1 + b2 * c2) ** 2 + (b1 * s1 + b2 * s2) ** 2;
    const den = (a0 + a1 * c1 + a2 * c2) ** 2 + (a1 * s1 + a2 * s2) ** 2;
    db += 10 * Math.log10(Math.max(1e-12, num / den));
  }
  return db;
}

/** `points` values of the curve, evenly spaced over the octaves from 20 Hz to 20 kHz. */
export function curve(bands, points) {
  const filters = bands.map(biquad);
  return Array.from({ length: points }, (_, i) => responseAt(filters, positionToHz(i / (points - 1))));
}

export const hzToPosition = (hz) => Math.log(hz / EQ_MIN_HZ) / Math.log(EQ_MAX_HZ / EQ_MIN_HZ);
export const positionToHz = (pos) => EQ_MIN_HZ * (EQ_MAX_HZ / EQ_MIN_HZ) ** pos;
