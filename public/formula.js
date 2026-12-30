/**
 * The formula language of a Logic rule and of a held value (rule.js, playback.js): one expression over named values,
 * `if(live, volume * 0.2, volume)`. No JavaScript runs: a formula is parsed here into closures, by the backends and by
 * the panel's live preview.
 *
 *   compileFormula(text, names)  → (values) => result, `values` in the order of `names`; throws a FormulaError
 *                                ({ key, params } for a translated text)
 *   renameIn(text, from, to)     the text with one source renamed; mentions(text, name): whether it reads one
 *   compileText(text, names)     a template, "Verse {index + 1}": every {…} is a formula
 *   renameInText(text, from, to)
 *
 * Numbers, "text", true/false/null, the sources by name; + - * / %, = != < <= > >=, and/or/not, parentheses and
 * the FUNCTIONS below. `+` joins when either side is text. A missing value, or a result that is no finite number,
 * is `undefined`, and Logic writes nothing for it.
 */

const num = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean' || (typeof v === 'string' && v.trim() !== '')) return Number(v);
  return NaN;
};
const text = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** `x` moved from one range to another, clamped to the target range (either range may run downwards). */
export function scale(x, inLo, inHi, outLo, outHi) {
  if (inLo === inHi) return outLo;
  const f = Math.min(1, Math.max(0, (x - inLo) / (inHi - inLo)));
  return outLo + f * (outHi - outLo);
}

export function round(x, digits = 0) {
  const k = 10 ** digits;
  return Math.round(x * k) / k;
}

/** Equality as an operator means it: 1 and "1" are the same, everything else compares as text. */
export const equal = (a, b) => {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'number' || typeof b === 'number') return num(a) === num(b);
  return text(a) === text(b);
};

/** Below 0, 0 or above 0; NaN when there is no order (a missing value). Two texts compare as text. */
export const order = (a, b) => (typeof a === 'string' && typeof b === 'string' && (Number.isNaN(num(a)) || Number.isNaN(num(b))) ? a.localeCompare(b) : num(a) - num(b));

/** Whether a list holds a value, or a text a part (letter case ignored). */
export const contains = (a, b) => (Array.isArray(a) ? a.some((x) => equal(x, b)) : a != null && text(a).toLowerCase().includes(text(b).toLowerCase()));

const numeric = (fn) => (...args) => fn(...args.map(num));
/** name → [function, least arguments, most arguments]. */
const FUNCTIONS = {
  abs: [numeric(Math.abs), 1, 1],
  ceil: [numeric(Math.ceil), 1, 1],
  clamp: [numeric((x, lo, hi) => Math.min(hi, Math.max(lo, x))), 3, 3],
  contains: [contains, 2, 2],
  db: [numeric((gain) => 20 * Math.log10(gain)), 1, 1],
  floor: [numeric(Math.floor), 1, 1],
  gain: [numeric((db) => 10 ** (db / 20)), 1, 1],
  length: [(v) => (Array.isArray(v) ? v.length : text(v).length), 1, 1],
  lower: [(v) => text(v).toLowerCase(), 1, 1],
  max: [numeric(Math.max), 1, 99],
  min: [numeric(Math.min), 1, 99],
  round: [numeric(round), 1, 2],
  scale: [numeric(scale), 5, 5],
  upper: [(v) => text(v).toUpperCase(), 1, 1],
};
const WORDS = new Set(['and', 'or', 'not', 'if', 'true', 'false', 'null']);
export const FUNCTION_NAMES = ['if', ...Object.keys(FUNCTIONS)];
/** Whether a word belongs to the language, so no source may take it as its name. */
export const isReserved = (word) => WORDS.has(word) || Object.hasOwn(FUNCTIONS, word);

class FormulaError extends Error {
  constructor(key, message, params = {}) {
    super(message);
    this.key = `formula.${key}`;
    this.params = params;
  }
}

const TOKEN = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|!=|==|[-+*/%()=<>≤≥≠,]))/iy;
const SAME = { '==': '=', '≠': '!=', '≤': '<=', '≥': '>=' };

/** [{ type: 'number' | 'text' | 'name' | 'op' | 'end', value, at, end }] */
function tokens(source) {
  const out = [];
  let at = 0;
  while (source.slice(at).trim()) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(source);
    if (!m) {
      const bad = source.slice(at).trim()[0];
      throw new FormulaError('unexpected', `unexpected "${bad}"`, { text: bad });
    }
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4];
    const end = TOKEN.lastIndex;
    const token = { at: end - raw.length, end };
    if (m[1] != null) Object.assign(token, { type: 'number', value: Number(raw) });
    else if (m[2] != null) Object.assign(token, { type: 'text', value: raw.slice(1, -1).replace(/\\(.)/g, '$1') });
    else if (m[3] != null) Object.assign(token, { type: 'name', value: raw });
    else Object.assign(token, { type: 'op', value: SAME[raw] ?? raw });
    out.push(token);
    at = end;
  }
  out.push({ type: 'end', value: '', at: source.length, end: source.length });
  return out;
}

const known = (fn) => (a, b) => (a === undefined || b === undefined ? undefined : fn(a, b));
/** Every binary operator by how tightly it binds. */
const LEVELS = [
  { or: null },
  { and: null },
  { '=': known(equal), '!=': known((a, b) => !equal(a, b)), '<': known((a, b) => order(a, b) < 0), '<=': known((a, b) => order(a, b) <= 0), '>': known((a, b) => order(a, b) > 0), '>=': known((a, b) => order(a, b) >= 0) },
  { '+': known((a, b) => (typeof a === 'string' || typeof b === 'string' ? text(a) + text(b) : num(a) + num(b))), '-': known((a, b) => num(a) - num(b)) },
  { '*': known((a, b) => num(a) * num(b)), '/': known((a, b) => num(a) / num(b)), '%': known((a, b) => num(a) % num(b)) },
];

export function compileFormula(source, names = []) {
  const list = tokens(String(source ?? ''));
  let i = 0;
  const peek = () => list[i];
  const is = (value) => (peek().type === 'op' || peek().type === 'name') && peek().value === value;
  const take = (value) => is(value) && !!++i;
  const unexpected = () => (peek().type === 'end' ? new FormulaError('end', 'the formula is not finished') : new FormulaError('unexpected', `unexpected "${peek().value}"`, { text: String(peek().value) }));
  const need = (value) => {
    if (!take(value)) throw unexpected();
  };

  const call = (name) => {
    const args = [];
    if (!take(')')) {
      do args.push(binary(0));
      while (take(','));
      need(')');
    }
    const [fn, least, most] = name === 'if' ? [null, 3, 3] : FUNCTIONS[name];
    if (args.length < least || args.length > most) throw new FormulaError('arguments', `${name}() takes ${least === most ? least : `${least} or more`} values`, { name, count: least });
    if (name === 'if')
      return (v) => {
        const test = args[0](v);
        return test === undefined ? undefined : test ? args[1](v) : args[2](v);
      };
    return (v) => {
      const values = args.map((a) => a(v));
      return values.includes(undefined) ? undefined : fn(...values);
    };
  };

  const single = () => {
    const token = peek();
    if (take('(')) {
      const inner = binary(0);
      need(')');
      return inner;
    }
    if (take('-')) {
      const inner = single();
      return (v) => -num(inner(v));
    }
    if (take('not')) {
      const inner = binary(2);
      return (v) => !inner(v);
    }
    if (token.type === 'number' || token.type === 'text') {
      i++;
      return () => token.value;
    }
    if (token.type !== 'name') throw unexpected();
    i++;
    const name = token.value;
    if (take('(')) {
      if (name !== 'if' && !Object.hasOwn(FUNCTIONS, name)) throw new FormulaError('function', `no function "${name}"`, { name });
      return call(name);
    }
    if (name === 'true' || name === 'false' || name === 'null') return () => ({ true: true, false: false, null: null })[name];
    const at = names.indexOf(name);
    if (at < 0) throw new FormulaError('name', `no source is named "${name}"`, { name });
    return (v) => v[at];
  };

  const binary = (level) => {
    if (level === LEVELS.length) return single();
    let left = binary(level + 1);
    for (;;) {
      const op = Object.keys(LEVELS[level]).find(is);
      if (!op) return left;
      i++;
      const a = left;
      const b = binary(level + 1);
      const fn = LEVELS[level][op];
      left = op === 'or' ? (v) => !!a(v) || !!b(v) : op === 'and' ? (v) => !!a(v) && !!b(v) : (v) => fn(a(v), b(v));
    }
  };

  const run = binary(0);
  if (peek().type !== 'end') throw unexpected();
  return (values) => {
    const v = run(values);
    return typeof v === 'number' && !Number.isFinite(v) ? undefined : v;
  };
}

export function renameIn(source, from, to) {
  let out = String(source ?? '');
  let list;
  try {
    list = tokens(out);
  } catch {
    return out; // half-typed: left as it is
  }
  for (const [i, token] of [...list.entries()].reverse()) {
    if (token.type === 'name' && token.value === from && list[i + 1]?.value !== '(') out = out.slice(0, token.at) + to + out.slice(token.end);
  }
  return out;
}

/** Whether a formula reads the value `name`. */
export function mentions(source, name) {
  try {
    const list = tokens(String(source ?? ''));
    return list.some((token, i) => token.type === 'name' && token.value === name && list[i + 1]?.value !== '(');
  } catch {
    return false; // half-typed
  }
}

const HOLE = /\{([^{}]*)\}/g;

export function compileText(source, names = []) {
  const parts = [];
  let at = 0;
  for (const m of String(source ?? '').matchAll(HOLE)) {
    parts.push(source.slice(at, m.index), compileFormula(m[1], names));
    at = m.index + m[0].length;
  }
  parts.push(String(source ?? '').slice(at));
  return (values) => {
    const filled = parts.map((p) => (typeof p === 'string' ? p : p(values)));
    return filled.includes(undefined) ? undefined : filled.map(text).join('');
  };
}

export const renameInText = (source, from, to) => String(source ?? '').replace(HOLE, (_, inner) => `{${renameIn(inner, from, to)}}`);
