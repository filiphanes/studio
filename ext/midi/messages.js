/**
 * MIDI 1.0 messages as keys and values and back, without ports or the bus. Channels are 1 to 16, as on every device; notes,
 * controllers and programs are the numbers of the message, 0 to 127 (some devices show a program as 1 to 128).
 *
 *   note/<channel>/<note>          how hard it was pressed, 1 to 127; 0 when it is let go
 *   cc/<channel>/<controller>      0 to 127
 *   bend/<channel>                 0 to 16383, 8192 in the middle
 *   pressure/<channel>[/<note>]    0 to 127 (aftertouch)
 *   program/<channel>              the program, 0 to 127
 *   program/<channel>/<program>    no value: a rule for one program, which fires each time it is sent
 *   song                           the song, 0 to 127
 *   start, continue, stop          no value
 */
import { fail } from '@studio/codes';

const NOTE_OFF = 0x80;
const NOTE_ON = 0x90;
const PRESSURE_NOTE = 0xa0;
const CONTROL = 0xb0;
const PROGRAM = 0xc0;
const PRESSURE = 0xd0;
const BEND = 0xe0;
const SYSTEM = { 0xfa: 'start', 0xfb: 'continue', 0xfc: 'stop' };
const SONG = 0xf3;
const LENGTH = { [PROGRAM]: 2, [PRESSURE]: 2 }; // the others have two data bytes

/** Controllers that end every note of their channel: all sound off, and all notes off with the mode changes after it. */
export const endsNotes = (controller) => controller === 120 || controller >= 123;

/**
 * What a message says: `[{ key, value, position }]`, empty for a message of no use here. `position` marks where a
 * control is on its way, of which only the newest matters; its ends are never held back, since 0 and 127 are also how
 * a button says that it was let go and pressed.
 */
export function read(bytes) {
  const [status, a = 0, b = 0] = bytes;
  if (status >= 0xf0) {
    if (status === SONG) return bytes.length < 2 ? [] : [{ key: 'song', value: a, position: false }];
    return SYSTEM[status] ? [{ key: SYSTEM[status], value: null, position: false }] : [];
  }
  const kind = status & 0xf0;
  const channel = (status & 0x0f) + 1;
  if (kind < NOTE_OFF || bytes.length < (LENGTH[kind] ?? 3)) return [];
  const one = (key, value, max = 0) => [{ key, value, position: value > 0 && value < max }];
  switch (kind) {
    case NOTE_OFF:
      return one(`note/${channel}/${a}`, 0);
    case NOTE_ON: // with no velocity it is a note off, which most keyboards send
      return one(`note/${channel}/${a}`, b);
    case PRESSURE_NOTE:
      return one(`pressure/${channel}/${a}`, b, 127);
    case CONTROL:
      return one(`cc/${channel}/${a}`, b, 127);
    case PROGRAM:
      return [...one(`program/${channel}`, a), ...one(`program/${channel}/${a}`, null)];
    case PRESSURE:
      return one(`pressure/${channel}`, a, 127);
    case BEND:
      return one(`bend/${channel}`, a | (b << 7), 16383);
  }
}

const whole = (text, min, max) => {
  if (!/^\d+$/.test(text ?? '')) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
};

/** A value as a data number up to `max`: true and false are its ends, a number past them is the nearest end. */
function amount(value, max) {
  const n = typeof value === 'boolean' ? value * max : typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw fail('invalid', `${JSON.stringify(value ?? null)} is not a number`);
  return Math.min(max, Math.max(0, Math.round(n)));
}

/**
 * The message a key and a value ask for: `{ bytes, position, lasts }`. `lasts` marks what a device goes on showing (a
 * light, a fader), which it is told again when it comes back; a program or a start is of its moment.
 */
export function write(key, value) {
  const [kind, ch, number, ...more] = String(key).split('/');
  const system = Object.keys(SYSTEM).find((status) => SYSTEM[status] === key);
  if (system) return { bytes: [Number(system)], position: false, lasts: false };
  if (key === 'song') return { bytes: [SONG, amount(value, 127)], position: false, lasts: false };
  const channel = whole(ch, 1, 16);
  const n = whole(number, 0, 127);
  const wrong = () => fail('invalid', `"${key}" is no MIDI message: use note/<channel>/<note>, cc/<channel>/<controller>, bend/<channel>, program/<channel>/<program>, pressure/<channel>, song, start, continue or stop`);
  if (channel === null || more.length || (number !== undefined && n === null)) throw wrong();
  const of = (status) => status | (channel - 1);
  const control = (bytes, v, max, lasts) => ({ bytes, position: v > 0 && v < max, lasts });
  if (kind === 'note' && n !== null) return { bytes: [of(NOTE_ON), n, amount(value, 127)], position: false, lasts: true };
  if (kind === 'cc' && n !== null) {
    const v = amount(value, 127);
    return control([of(CONTROL), n, v], v, 127, n < 120); // from 120 on they are orders, not controls
  }
  if (kind === 'bend' && n === null) {
    const v = amount(value, 16383);
    return control([of(BEND), v & 0x7f, v >> 7], v, 16383, true);
  }
  if (kind === 'pressure') {
    const v = amount(value, 127);
    return control(n === null ? [of(PRESSURE), v] : [of(PRESSURE_NOTE), n, v], v, 127, false);
  }
  if (kind === 'program') return { bytes: [of(PROGRAM), n ?? amount(value, 127)], position: false, lasts: false };
  throw wrong();
}

/** The data byte of a MIDI Time Code quarter frame, or null: eight of them, a quarter of a frame apart, are one time. */
export const quarterFrame = (bytes) => (bytes[0] === 0xf1 && bytes.length > 1 ? bytes[1] : null);
