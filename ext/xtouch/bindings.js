/**
 * How a binding record (`xtouch/bind/<id>`) maps between the X-Touch and a KV value: ranges, dial steps, the LED ring,
 * strobe-free display text, scribble strips and button LEDs. Pure functions; the backend sends what they return and the
 * tests check them without a socket or a hub.
 */
import { FADER_MAX, controlOf } from './controls.js';
import { ButtonState, Colours } from './xtouch.js';

export const COLOR_NAMES = ['off', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const COLOR_VALUES = { off: 0, black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, pink: 5, cyan: 6, white: 7 };
export const DEFAULT_DIGITS = 2;
const DIGITS_MAX = 6;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o ?? {}, k);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** A binding record's numbers, with the defaults a new binding has when a field is left out. */
export function rangeOf(record = {}) {
  const min = finite(record.min) ? record.min : 0;
  const max = finite(record.max) ? record.max : 1;
  const digits = Number.isInteger(record.digits) ? clamp(record.digits, 0, DIGITS_MAX) : DEFAULT_DIGITS;
  const step = finite(record.step) && record.step > 0 ? record.step : 10 ** -digits;
  return { min, max, digits, step };
}

/** Round to the binding's digits, without a negative zero. */
export function rounded(value, digits) {
  if (!Number.isFinite(value)) return value;
  const out = digits === 0 ? Math.round(value) : Number(value.toFixed(digits));
  return Object.is(out, -0) ? 0 : out;
}

/** A fader position (0..16383) as the bound value, clamped to min..max and rounded. */
export function valueFromFader(level, record) {
  const { min, max, digits } = rangeOf(record);
  const t = clamp(Number(level) / FADER_MAX, 0, 1);
  return rounded(min + t * (max - min), digits);
}

/** The bound value (a number) as a fader position; null when the value is not a number. */
export function faderFromValue(value, record) {
  if (!finite(value)) return null;
  const { min, max } = rangeOf(record);
  if (max === min) return min <= value ? FADER_MAX : 0;
  const t = clamp((value - min) / (max - min), 0, 1);
  return Math.round(t * FADER_MAX);
}

/** One turn of a dial: the bound value moved by delta steps, from min when there is no number yet. */
export function valueFromDial(current, delta, record) {
  const { min, max, digits, step } = rangeOf(record);
  const base = finite(current) ? current : min <= 0 && 0 <= max ? 0 : min;
  return rounded(clamp(base + Number(delta) * step, min, max), digits);
}

/** The ring pattern for a bound value: `bar` (0..13 LEDs), `pan` (−6..+6 marks), or automatic by its range. */
export function ringMask(value, record) {
  if (!finite(value)) return null;
  const { min, max } = rangeOf(record);
  const t = max === min ? 0 : clamp((value - min) / (max - min), 0, 1);
  const mode = record.ring ?? 'auto';
  const pan = mode === 'pan' || (mode === 'auto' && min < 0 && max > 0);
  if (pan) {
    const at = clamp(Math.round((t * 2 - 1) * 6), -6, 6);
    return 1 << (at + 6);
  }
  const n = clamp(Math.round(t * 13), 0, 13);
  return n === 0 ? 0 : (1 << n) - 1;
}

/** RGB-ish names accepted in a binding; 0..7 as the X-Touch's colour byte. */
export function colourOf(record = {}) {
  const raw = record.color ?? record.colour ?? 'white';
  if (typeof raw === 'number') return clamp(Math.trunc(raw), 0, 7);
  return COLOR_VALUES[String(raw).toLowerCase()] ?? Colours.WHITE;
}

/** Text the X-Touch can show: printable ASCII, at most seven characters (one line of a scribble strip). */
export function ascii(text, max = 7) {
  const plain = String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  let out = '';
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) out += ch;
    if (out.length >= max) break;
  }
  return out;
}

/** The bottom line of a strip for a value: a number with its digits and unit, true/false as ON/OFF. */
export function formatValue(value, record = {}) {
  const { digits } = rangeOf(record);
  let text;
  if (value === undefined || value === null) text = '';
  else if (typeof value === 'boolean') text = value ? 'ON' : 'OFF';
  else if (finite(value)) text = String(digits === 0 ? Math.round(value) : Number(value.toFixed(digits)));
  else if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  text += typeof record.unit === 'string' ? record.unit : '';
  return ascii(text);
}

/** The priority of a binding as the owner of its channel's scribble strip: fader, dial, then channel buttons. */
function stripPriority(control) {
  if (!control || control.channel == null) return null;
  if (control.kind === 'fader') return 0;
  if (control.kind === 'dial') return 1;
  if (control.kind !== 'button') return null;
  if (control.id.startsWith('button/encoder/')) return 2;
  if (control.id.startsWith('button/select/')) return 3;
  if (control.id.startsWith('button/rec/')) return 4;
  if (control.id.startsWith('button/mute/')) return 5;
  if (control.id.startsWith('button/solo/')) return 6;
  return 7;
}

/**
 * The eight scribble strips for a set of bindings, each `{ top, bottom, colour, inverted }`; a channel with no
 * binding that names or shows something is blank.
 * bindings: iteration of { id, record, value }.
 */
export function stripsOf(bindings) {
  const owners = new Map(); // channel 1..8 → { priority, id, binding }
  for (const binding of bindings) {
    const control = controlOf(binding.record?.control);
    const priority = stripPriority(control);
    if (priority == null) continue;
    const record = binding.record;
    const shows = record.key && record.show !== false;
    if (!record.label && !shows) continue;
    const current = owners.get(control.channel);
    if (!current || priority < current.priority || (priority === current.priority && binding.id < current.id)) {
      owners.set(control.channel, { priority, id: binding.id, binding });
    }
  }
  const strips = [];
  for (let channel = 1; channel <= 8; channel++) {
    const owner = owners.get(channel)?.binding;
    if (!owner) {
      strips.push({ top: '', bottom: '', colour: 0, inverted: false });
      continue;
    }
    const record = owner.record;
    const show = record.show === undefined ? Boolean(record.key) : record.show === true;
    strips.push({
      top: ascii(record.label ?? ''),
      bottom: show && record.key ? formatValue(owner.value, record) : '',
      colour: colourOf(record),
      inverted: record.inverted === true,
    });
  }
  return strips;
}

/** Whether a bound value lights a button: truthy booleans, non-zero numbers, non-empty strings. */
export function truthy(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && Number.isFinite(value);
  if (typeof value === 'string') return value.length > 0;
  return true;
}

/** The LED state of a button binding: its key's truth, or on while pressed when it only runs a command. */
export function buttonLed(record, value, pressed) {
  if (record.key) return truthy(value) ? ButtonState.ON : ButtonState.OFF;
  return pressed ? ButtonState.ON : ButtonState.OFF;
}

/** What pressing a button bound to a key writes: `value` when the binding names one, else the opposite. */
export function nextButtonValue(current, record) {
  if (hasOwn(record, 'value')) return record.value;
  if (current === true) return false;
  if (current === false) return true;
  if (current === undefined || current === null) return true;
  if (typeof current === 'number') return current ? 0 : 1;
  return true;
}
