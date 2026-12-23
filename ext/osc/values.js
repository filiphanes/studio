/**
 * OSC arguments and the studio's values, without sockets or the bus: what a message becomes on the bus, what a value
 * becomes in a message, and what a button's press means to a command.
 */
import { isValidKey } from '../../public/keyexpr.js';
import { fail } from '../../public/codes.js';

/** An address as the end of a key: `/1/fader1` → `1/fader1`. Null when it cannot be one (`//`, a space, a pattern). */
export function keyOf(address) {
  const key = String(address).slice(1);
  return address?.[0] === '/' && isValidKey(key) ? key : null;
}

/**
 * The shortest number that is the same float32: 0.825 arrives as 0.824999988079071, which nobody sent. A number that is
 * no float32 (an int, most doubles) is left alone.
 */
function shortest(x) {
  if (Number.isInteger(x) || !Number.isFinite(x) || Math.fround(x) !== x) return x;
  for (let digits = 6; digits < 9; digits++) {
    const y = Number(x.toPrecision(digits));
    if (Math.fround(y) === x) return y;
  }
  return Number(x.toPrecision(9));
}

const plain = (arg) => (Array.isArray(arg) ? arg.map(plain) : typeof arg === 'number' ? shortest(arg) : arg instanceof Uint8Array ? [...arg] : arg);

/** A message's value on the bus: null without arguments, the argument when there is one, else the list of them. */
export function valueOf(args) {
  if (!args.length) return null;
  if (args.length > 1) return args.map(plain);
  return args[0] instanceof Uint8Array ? args[0] : plain(args[0]);
}

/**
 * Whether a message is where a fader (or an XY pad) stands, of which only the newest matters. Whole numbers are not: 0
 * and 1 are how a button says that it was let go and pressed, and a fader's ends lose nothing by going out at once.
 */
export const isPosition = (value) => {
  const list = Array.isArray(value) ? value : [value];
  return list.length > 0 && list.every((v) => typeof v === 'number') && !list.every(Number.isInteger);
};

const INT32 = 2 ** 31;
const number = (v) => {
  const n = typeof v === 'boolean' ? Number(v) : typeof v === 'string' && v.trim() ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw fail('invalid', `${JSON.stringify(v)} is not a number`);
  return n;
};
const int = (v) => {
  const n = Math.round(number(v));
  if (n < -INT32 || n >= INT32) throw fail('invalid', `${n} is no int32`);
  return n;
};
const TYPED = { i: int, f: number, d: number, h: (v) => Math.round(number(v)), s: (v) => (typeof v === 'string' ? v : JSON.stringify(v)) };
/** The types that are their own value. */
const BARE = 'TFNI';

/**
 * A value as the arguments of a message, `[[type, value]]` (sdk/node/osc.js encode): none for null, one each for a
 * list, else one. A whole number goes as an int and any other as a float, unless the device takes only floats
 * (`numbers: 'float'`); true and false as 1 and 0, which every receiver knows. `types` (`"fi"`, as in the message's
 * type tag) says it exactly; T, F, N and I in it take no value.
 */
export function argsOf(value, { numbers = 'auto', types = '' } = {}) {
  const list = value === null || value === undefined ? [] : Array.isArray(value) ? [...value] : [value];
  if (types) {
    const args = [...types].map((type) => {
      if (BARE.includes(type)) return [type];
      if (!Object.hasOwn(TYPED, type)) throw fail('invalid', `no type "${type}": use i, f, s, h, d, T, F, N or I`);
      if (!list.length) throw fail('invalid', `"${types}" asks for more values than there are`);
      return [type, TYPED[type](list.shift())];
    });
    if (list.length) throw fail('invalid', `"${types}" leaves ${list.length} value(s) over`);
    return args;
  }
  return list.map((v) => {
    if (typeof v === 'string') return ['s', v];
    if (v instanceof Uint8Array) return ['b', v];
    if (typeof v !== 'number' && typeof v !== 'boolean') throw fail('invalid', `${JSON.stringify(v)} is no OSC argument`);
    const n = number(v);
    return numbers === 'auto' && Number.isInteger(n) && n >= -INT32 && n < INT32 ? ['i', n] : ['f', n];
  });
}

/** Whether a command's declared argument may be this number, true or false. */
function takes(input, value) {
  if (!input) return false;
  const types = [].concat(input.type ?? []);
  if (!types.length) return true; // a $ref or alternatives: the command says
  return types.includes('boolean') || (typeof value === 'number' && (types.includes('number') || types.includes('integer')));
}

/**
 * What a message on `/command/<ext>/<id>` runs the command with, or undefined to leave it alone. A button of a control
 * surface sends 1 when it is pressed and 0 when it is let go: a command that takes no number runs, without an
 * argument, on the press only. `input` is the argument's declared schema.
 */
export function commandArg(value, input) {
  if ((typeof value === 'number' || typeof value === 'boolean') && !takes(input, value)) return value ? null : undefined;
  return value;
}
