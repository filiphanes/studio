/**
 * A fader's scale: where a level in dB stands on the travel of a fader. Pure; the mixing desks (ext/audio), and a fade of
 * a held level, which goes along the travel (playback.js).
 */
export const OFF_DB = -144; // −∞
export const MAX_DB = 10;

// Position (0…1) of a level, as breakpoints of straight lines: the law the Behringer and Midas documents give for their
// faders and sends (40, 80, 160, then 480 dB per unit), and near enough every other console's.
const LAW = [
  [OFF_DB, 0],
  [-90, 0.0001],
  [-60, 0.0625],
  [-30, 0.25],
  [-10, 0.5],
  [MAX_DB, 1],
];

/** `x` of column `from` as column `to`, along straight lines between the rows of a table that only rises. */
export const along = (table, x, from, to) => {
  for (let i = 1; i < table.length; i++) {
    const [a, b] = [table[i - 1], table[i]];
    if (x <= b[from]) return a[to] + ((x - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
  }
  return table.at(-1)[to];
};

export const dbToPosition = (db) => along(LAW, Math.min(MAX_DB, Math.max(OFF_DB, Number(db) || (db === 0 ? 0 : OFF_DB))), 0, 1);
/** The level at a position, on the 0.1 dB grid; the bottom of the travel is −∞. */
export const positionToDb = (pos) => {
  const db = along(LAW, Math.min(1, Math.max(0, pos)), 1, 0);
  return db < -90 ? OFF_DB : Math.round(db * 10) / 10;
};
