/**
 * How a level (0…1, as the engine and the KV hold it) is shown and typed: as a percentage, as a DMX value or as it is.
 * Pure. A 16-bit channel (`fine`) has values between two DMX steps, so it shows and steps one decimal finer.
 */

/** The choices, in the order the panels offer them. The first one is the default. */
export const LEVEL_RANGES = [
  { value: 'percent', label: '%', title: '0–100 %' },
  { value: 'dmx', label: '255', title: '0–255' },
  { value: 'unit', label: '0–1', title: '0–1' },
];
const SCALE = { percent: 100, dmx: 255, unit: 1 };

export const levelRange = (value) => (Object.hasOwn(SCALE, value ?? '') ? value : LEVEL_RANGES[0].value);

/** One drag or key step: a whole percent, a DMX value or 0.01; a tenth of it on a 16-bit channel. */
export const levelStep = (range, fine = false) => (range === 'dmx' ? 1 / 255 : 0.01) / (fine ? 10 : 1);

const trim = (n, places) => String(Number(n.toFixed(places)));

/**
 * paramSlider's options for a level shown in `range`. `exact()` says whether the value now drawn is one somebody set
 * (formatLevel).
 */
export const levelField = (range, { fine = false, exact = () => true } = {}) => ({
  min: 0,
  max: 1,
  step: levelStep(range, fine),
  formatValue: (v) => formatLevel(v, range, { fine, exact: exact() }),
  editValue: (v) => editLevel(v, range, { fine }),
  parseText: (text) => parseLevel(text, range),
});

/** The text in the entry field: what was set, without the float noise. */
export function editLevel(v, range, { fine = false } = {}) {
  if (range === 'unit') return trim(v, fine ? 4 : 3);
  return trim(v * SCALE[range], range === 'dmx' && !fine ? 0 : fine ? 2 : 1);
}

/** The text on a bar. `exact` for a value somebody set; one that follows the output keeps a steady width. */
export function formatLevel(v, range, { fine = false, exact = false } = {}) {
  if (range === 'unit') return exact ? Number(v.toFixed(3)).toFixed(Math.max(2, trim(v, 3).length - 2)) : v.toFixed(2);
  const text = exact && (fine || range === 'percent') ? trim(v * SCALE[range], 1) : String(Math.round(v * SCALE[range]));
  return range === 'percent' ? `${text}%` : text;
}

/**
 * Typed text → a level, or null. A plain number is in the range shown, one with % is always a percentage. A number the
 * range does not have is refused, not clamped: 50 typed while the bars show 0–1 is a slip, not full.
 */
export function parseLevel(text, range) {
  const m = /^\+?(\d+\.?\d*|\.\d+)(%?)$/.exec(String(text).trim().replace(/,/g, '.').replace(/\s+/g, ''));
  if (!m) return null;
  const v = Number(m[1]) / (m[2] ? 100 : SCALE[range]);
  return v <= 1 ? v : null;
}
