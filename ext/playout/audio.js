/**
 * The audio contract of playout: dB and linear conversion with the −200
 * floor, the meter byte scale and frame, and the mapping from audio records to the element properties the graph
 * builder sets. Pure ES module: no DOM, no Zenoh, no I/O.
 *
 * Defaults and enums come from the manifest (server/defaults.js for the server, schemas for a panel).
 */

/** The floor of every dB value in the audio contract. JSON has no −Infinity, so silence is written as this. */
export const DB_FLOOR = -200;

/** The highest dB value the helpers keep: no gain in the contract is higher than +24 dB. */
export const DB_CEIL = 24;

/** The meter scale: byte 0 is at or below this level, and byte 255 is 0 dBFS. */
export const METER_FLOOR_DB = -60;

// ---- dB and linear ----

/**
 * The linear amplitude of a dB value. The floor, −Infinity and anything that is not a number are silence (0), so
 * a muted element is exactly silent.
 */
export function dbToLinear(db) {
  if (!(db > DB_FLOOR)) return 0;
  return 10 ** (db / 20);
}

/** The dB of a linear amplitude. Silence (0, a negative value or NaN) is −Infinity; `clampDb` gives it the floor. */
export function linearToDb(linear) {
  if (!(linear > 0)) return -Infinity;
  return 20 * Math.log10(linear);
}

/**
 * A dB value that can be stored and sent as JSON: NaN, −Infinity and anything at or below `min` read as `min`;
 * anything at or above `max` (+Infinity included) reads as `max`.
 */
export function clampDb(db, min = DB_FLOOR, max = DB_CEIL) {
  if (!(db > min)) return min;
  if (db >= max) return max;
  return db;
}

// ---- the volume faders of the Audio and Layers panels ----

/** The fader law: 0 is silence (not −60 dB), 1 is +12 dB, linear in dB between, so 0 dB is at 60/72 of the travel. */
const FADER_MIN_DB = -60;
const FADER_MAX_DB = 12;

/** The fader position (0..1) of a dB value; −60 dB and below, and anything that is not a number, are 0. */
export function dbToFader(db) {
  const n = Number(db);
  if (!(n > FADER_MIN_DB)) return 0;
  return (Math.min(FADER_MAX_DB, n) - FADER_MIN_DB) / (FADER_MAX_DB - FADER_MIN_DB);
}

/** The dB value of a fader position, to 0.1 dB; the bottom is the floor. */
export function faderToDb(position) {
  if (!(position > 0.001)) return DB_FLOOR;
  return Math.round((FADER_MIN_DB + (FADER_MAX_DB - FADER_MIN_DB) * Math.min(1, position)) * 10) / 10;
}

/** A level as text: "+3.0 dB", or "−∞" for the floor and anything that is not a number. */
export function formatDb(db) {
  const n = Number(db);
  if (!Number.isFinite(n) || n <= DB_FLOOR) return '−∞';
  return `${n > 0 ? '+' : ''}${n.toFixed(1)} dB`;
}

// ---- meter ----

/** One level in dBFS as a meter byte: `round(clamp((dB + 60) / 60, 0, 1) × 255)`. Silence, the floor and NaN are 0. */
export function dbByte(db) {
  if (!(db > METER_FLOOR_DB)) return 0;
  return Math.round(Math.min(1, (db - METER_FLOOR_DB) / -METER_FLOOR_DB) * 255);
}

/** The dB a meter byte stands for: the inverse of `dbByte`. Byte 0 is at or below the floor, so it is −Infinity. */
export function byteToDb(byte) {
  if (!(byte > 0)) return -Infinity;
  return (Math.min(255, byte) / 255) * -METER_FLOOR_DB + METER_FLOOR_DB;
}

/**
 * One `playout/<c>/@meter` frame: four bytes per element, in layer order with the master last. Returns one
 * `{ peakL, peakR, rmsL, rmsR }` per element, in dBFS. `frame` may be a Uint8Array, a Buffer, an ArrayBuffer or an
 * array of bytes. `count` is the element count the channel expects (its layers plus the master), or null for any
 * whole number of elements. Returns null when the length does not fit.
 */
export function parseMeterFrame(frame, count = null) {
  const bytes = frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame;
  const length = bytes?.length;
  if (!Number.isInteger(length) || length < 4 || length % 4 !== 0) return null;
  const elements = length / 4;
  if (count !== null && elements !== count) return null;
  const out = [];
  for (let i = 0; i < elements; i++) {
    const at = i * 4;
    out.push({ peakL: byteToDb(bytes[at]), peakR: byteToDb(bytes[at + 1]), rmsL: byteToDb(bytes[at + 2]), rmsR: byteToDb(bytes[at + 3]) });
  }
  return out;
}

/**
 * The layers a meter frame holds, in its order: the ones with a picture or a preloaded next, which are the ones the engine has
 * a bus for. `lives`: [[layer number, its `…layer/<n>/live` record]].
 */
export const meteredLayers = (lives) => lives.filter(([, live]) => live?.producer || live?.next).map(([n]) => n).sort((a, b) => a - b);

// ---- records to element properties (the graph builder sets these) ----

/**
 * The gate's element properties. Its dB values pass through in dB: only the compressor's threshold is marked as
 * linear. The property names follow `open-threshold`, in kebab case for the rest.
 */
export function gateElementProps(gate) {
  return {
    enabled: gate.enabled,
    mode: gate.mode,
    'open-threshold': gate.openThreshold,
    'close-threshold': gate.closeThreshold,
    attack: gate.attack,
    hold: gate.hold,
    release: gate.release,
    reduction: gate.reduction,
    ratio: gate.ratio,
  };
}

/** The compressor's element properties. `threshold`, `makeup-gain` and `knee` are linear in the element: the
 * record's dB values convert (`knee` 0 dB is a hard knee, factor 1; 12 dB is 0.5 ≈ −12 dB width). */
export function compElementProps(comp) {
  return {
    enabled: comp.enabled,
    threshold: dbToLinear(comp.threshold),
    ratio: comp.ratio,
    attack: comp.attack,
    release: comp.release,
    'makeup-gain': dbToLinear(comp.makeupGain),
    knee: 10 ** (-comp.knee / 40),
  };
}

/**
 * The EQ's element properties: `num-bands` is 4, and each band has `band<i>-type`, `-frequency`, `-gain` (dB) and
 * `-q`. A band that is not enabled is `off`, so the element needs no per-band switch.
 */
export function eqElementProps(eq, { types, bands }) {
  if (!Array.isArray(eq.bands) || eq.bands.length !== bands) throw new RangeError(`an EQ has ${bands} bands in v1`);
  const props = { enabled: eq.enabled, 'num-bands': bands };
  eq.bands.forEach((band, i) => {
    // `bandN-type` is a plain int (0…9), not a GStreamer enum, so the element gets the index of the type.
    const type = band.enabled ? Math.max(0, types.indexOf(band.type)) : 0;
    props[`band${i}-type`] = type;
    props[`band${i}-frequency`] = band.frequency;
    props[`band${i}-gain`] = band.gain;
    props[`band${i}-q`] = band.q;
  });
  return props;
}

/** The master processor's element properties. `latency-mode` is standard and `num-bands` is 4 in v1, not exposed. */
export function masterProcessorElementProps(master) {
  return { enabled: master.enabled, preset: master.preset, 'input-gain': master.inputGain, 'latency-mode': 'standard', 'num-bands': 4 };
}
