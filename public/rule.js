/**
 * What a Logic rule is, shared by its engine (ext/logic/backend.js), its panel and the owners that hold a value
 * (playback.js): its shape, its checks, and the one evaluation all of them use, so the panel's live preview is what
 * the backend does.
 *
 *   { name, enabled,
 *     in:   { <name>: "<address>" | ["<address>", <value while there is none>] },
 *     when: { all | any: [ { value: "<name>", is: "<operator>", to } | { formula } ] },      optional
 *     once: true,  or  hold: true, fadeIn?, fadeOut? (ms)                                    optional
 *     then: [ { to: "<address>", …conversion } ] }
 *
 * An address is `<key>` or `<key>#<field path>` (public/link.js): stored state, a stream (a key with an `@` chunk), or,
 * in `then` of a `once` rule, a command `<ext>/@command/<id>` (its `#field` is one field of the command's argument).
 * A conversion is one of
 *
 *   { from: "<name>" }                                      the value as it is
 *   { from, scale: { in: [lo, hi], out: [lo, hi], digits? } }   a range onto another
 *   { from, table: [[in, out], …], else? }                  each value to its own
 *   { formula: "a * 0.7" }                                  formula.js
 *   { text: "Verse {index + 1}" }                           a text with formulas in it
 *   { value: … }                                            always the same
 *
 * Without `once`, the targets follow the sources while the conditions are met. With it, they are written once each time
 * the conditions become true (without conditions: each time a source changes). With `hold` they are held at the values
 * while the conditions are met, and go back afterwards (playback.js); the formulas then also have `under`, the value a target
 * has without the rule, and `t`, the seconds since the conditions were met.
 */
import { keyKind } from './keyexpr.js';
import { fieldAt, parseLink } from './link.js';
import { compileFormula, compileText, contains, equal, isReserved, order, renameIn, renameInText, round, scale } from './formula.js';

/** A fresh, disabled rule. */
export const emptyRule = (name = 'New rule') => ({ name, enabled: false, in: {}, then: [] });

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BANNED = new Set(['__proto__', 'prototype', 'constructor']);
/** Whether a source can have this name (a word of the formula language cannot be one). */
export const isSourceName = (s) => typeof s === 'string' && NAME_RE.test(s) && !BANNED.has(s) && !isReserved(s);

/** A source's address and the value it has while its key has none. */
export const sourceOf = (spec) => (Array.isArray(spec) ? { address: spec[0] ?? '', hasDefault: true, def: spec[1] } : { address: spec ?? '', hasDefault: false, def: undefined });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

/** Every comparison a condition makes; one with a value missing is false. */
const COMPARE = {
  '=': equal,
  '!=': (a, b) => !equal(a, b),
  '>': (a, b) => order(a, b) > 0,
  '>=': (a, b) => order(a, b) >= 0,
  '<': (a, b) => order(a, b) < 0,
  '<=': (a, b) => order(a, b) <= 0,
  contains,
  filled: (a) => !isEmpty(a),
};
export const OPERATORS = [...Object.keys(COMPARE), 'empty'];
/** An operator that compares with nothing. */
export const isUnary = (op) => op === 'empty' || op === 'filled';

export const CONVERSIONS = ['copy', 'scale', 'table', 'formula', 'text', 'value'];
export const conversionOf = (item) => CONVERSIONS.find((kind) => kind !== 'copy' && kind in item) ?? 'copy';

/** A rule's conditions: whether any of them is enough, and the list. */
export const conditionsOf = (rule) => ({ any: Array.isArray(rule?.when?.any), list: rule?.when?.any ?? rule?.when?.all ?? [] });

/** A record from before `then` (rules were JavaScript): kept, never run. */
export const isOldRule = (rule) => isObject(rule) && !Array.isArray(rule.then);

/** An address of a rule, or null: a target may be a command, a source may not; a stream has no fields to write. */
function addressOf(text, { target = false } = {}) {
  const link = parseLink(text);
  if (!link || link.key.startsWith('kv/')) return null;
  const kind = keyKind(link.key);
  if (target ? kind === 'bus' && link.path : kind === 'command') return null;
  return { ...link, kind };
}

/** The names a line of a rule that holds has besides its sources. */
export const GIVEN = ['under', 't'];

const isRange = (r) => Array.isArray(r) && r.length === 2 && r.every(Number.isFinite);

/**
 * What keeps a rule from running: [{ field, key, params }], `key` a locale key, `field` where it is. `canHold(key)`: whether
 * a key can be held, where that is known.
 */
export function ruleProblems(rule, { canHold = () => true } = {}) {
  const out = [];
  const add = (field, key, params = {}) => out.push({ field, key: `problem.${key}`, params });
  const names = Object.keys(rule?.in ?? {});
  const known = rule?.hold ? [...names, ...GIVEN] : names;
  const source = (field, name) => names.includes(name) || add(field, 'source');
  const parses = (field, fn) => {
    try {
      fn();
    } catch (err) {
      out.push({ field, key: err.key ?? 'problem.formula', params: err.params ?? {} });
    }
  };
  if (!String(rule?.name ?? '').trim()) add('name', 'name');
  for (const [name, spec] of Object.entries(rule?.in ?? {})) {
    if (!isSourceName(name)) add(`in.${name}`, 'alias', { name });
    if (!addressOf(sourceOf(spec).address)) add(`in.${name}`, 'address');
  }
  conditionsOf(rule).list.forEach((c, i) => {
    const field = `when.${i}`;
    if ('formula' in c) return parses(field, () => compileFormula(c.formula, names));
    source(field, c.value);
    if (!OPERATORS.includes(c.is)) add(field, 'operator');
    else if (!isUnary(c.is) && c.to === undefined) add(field, 'compare');
  });
  const then = Array.isArray(rule?.then) ? rule.then : [];
  if (!then.length) add('then', 'nothing');
  if (rule?.hold && rule.once) add('hold', 'holdOnce');
  then.forEach((item, i) => {
    const field = `then.${i}`;
    const target = addressOf(item.to, { target: true });
    if (!target) add(field, 'address');
    else if (rule.hold && (target.kind !== 'kv' || target.path || !canHold(target.key))) add(field, 'hold');
    else if (rule.hold && sourceAddresses(rule).some((s) => overlaps(s, item.to))) add(field, 'holdSelf');
    else if (target.kind === 'command' && !rule.once) add(field, 'command');
    const kind = conversionOf(item);
    if (kind === 'copy' || kind === 'scale' || kind === 'table') source(field, item.from);
    if (kind === 'scale' && !(isRange(item.scale?.in) && isRange(item.scale?.out))) add(field, 'scale');
    if (kind === 'table' && !(Array.isArray(item.table) && item.table.length && item.table.every((row) => Array.isArray(row) && row.length === 2))) add(field, 'table');
    if (kind === 'formula') parses(field, () => compileFormula(item.formula, known));
    if (kind === 'text') parses(field, () => compileText(item.text, known));
  });
  return out;
}

function condition(c, names) {
  if ('formula' in c) {
    const fn = compileFormula(c.formula, names);
    return (values) => !!fn(values);
  }
  const at = names.indexOf(c.value);
  if (c.is === 'empty') return (values) => isEmpty(values[at]);
  const compare = COMPARE[c.is];
  return (values) => values[at] !== undefined && compare(values[at], c.to);
}

/** One `then` line as a function of its sources' values, in the order of `names`. */
export function compileLine(item, names) {
  const at = names.indexOf(item.from);
  switch (conversionOf(item)) {
    case 'scale': {
      const { in: from, out: to, digits } = item.scale;
      return (values) => {
        const v = values[at];
        const x = v == null || v === '' ? NaN : scale(Number(v), ...from, ...to);
        return Number.isFinite(x) ? (Number.isFinite(digits) ? round(x, digits) : x) : undefined;
      };
    }
    case 'table':
      return (values) => {
        const v = values[at];
        if (v === undefined) return undefined;
        const row = item.table.find(([from]) => equal(v, from));
        return row ? row[1] : item.else;
      };
    case 'formula':
      return compileFormula(item.formula, names);
    case 'text':
      return compileText(item.text, names);
    case 'value':
      return () => item.value;
    default:
      return (values) => values[at];
  }
}

/** What a target gets: its line's result, or a command's argument put together from the lines that fill its fields. */
function valueOf(parts) {
  if (parts.length === 1 && !parts[0].path) return parts[0].line;
  return (values) => {
    let value;
    for (const { line, path } of parts) {
      const part = line(values);
      if (part === undefined) return undefined; // half a command is no command
      value = path ? merged(value, atPath(path, part)) : part;
    }
    return value;
  };
}

/** A source's value from the value of its key (undefined: none). */
export const valueIn = (source, value) => {
  const v = source.fields ? fieldAt(value, source.fields) : value;
  return v === undefined ? source.def : v;
};

/** A rule's sources, ready to read: [{ name, key, path, fields, kind, hasDefault, def }]; `fields` is the path, split. */
export const compileSources = (sources) =>
  Object.entries(sources ?? {}).map(([name, spec]) => {
    const { address, hasDefault, def } = sourceOf(spec);
    const at = addressOf(address);
    return { name, ...at, fields: at?.path ? at.path.split('.') : null, hasDefault, def };
  });

/**
 * A rule without problems, ready to evaluate. `values` are its sources' values, in the order of `sources`:
 *
 *   sources               compileSources
 *   read(get)             the values from get(key), the value of a key (undefined: none)
 *   checks(values)        each condition's result; met(values): whether the rule applies
 *   results(values, given)   what each `then` line gives (undefined: nothing to write); `given(key)`: the values of GIVEN there,
 *                         for a rule that holds
 *   targets               [{ to, key, path, kind }]: what is written, and writes(values) the value of each.
 *                         Lines that fill fields of one command are one target: a single call
 */
export function compileRule(rule) {
  const names = Object.keys(rule.in ?? {});
  const sources = compileSources(rule.in);
  const { any, list } = conditionsOf(rule);
  const conditions = list.map((c) => condition(c, names));
  const lines = rule.then.map((item) => compileLine(item, rule.hold ? [...names, ...GIVEN] : names));
  const targets = [];
  const parts = []; // target → [{ line, path }]
  rule.then.forEach((item, i) => {
    const { key, path, kind } = addressOf(item.to, { target: true });
    const line = lines[i];
    const at = kind === 'command' && path ? targets.findLastIndex((t) => t.key === key) : -1;
    if (at >= 0) return parts[at].push({ line, path });
    targets.push({ to: kind === 'command' ? key : item.to, key, path: kind === 'command' ? '' : path, kind });
    parts.push([{ line, path: kind === 'command' ? path : '' }]);
  });
  const writers = parts.map(valueOf);
  return {
    once: !!rule.once,
    hold: !!rule.hold,
    conditional: conditions.length > 0,
    sources,
    targets,
    read: (get) => sources.map((s) => valueIn(s, get(s.key))),
    checks: (values) => conditions.map((test) => test(values)),
    met: (values) => (any && conditions.length ? conditions.some((test) => test(values)) : conditions.every((test) => test(values))),
    results: (values, given = () => []) => lines.map((line, i) => line(rule.hold ? [...values, ...given(rule.then[i].to)] : values)),
    writes: (values) => writers.map((write) => write(values)),
  };
}

/** `value` as the field `path` of an otherwise empty record. */
export const atPath = (path, value) => path.split('.').reduceRight((v, segment) => ({ [segment]: v }), value);

const merged = (a, b) => (isObject(a) && isObject(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, k in a && k in b ? merged(a[k], b[k]) : k in b ? b[k] : a[k]])) : b);

/** A name for a new source: the last word of its address, numbered when it is taken. */
export function nameFor(address, taken = []) {
  const { key, path } = parseLink(address) ?? { key: '', path: '' };
  const last = (path || key).split(/[./]/).at(-1).replace(/^@/, '');
  let base = last.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (/^\d/.test(base)) base = `v${base}`;
  base ||= 'value';
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}${n}`;
    if (isSourceName(name) && !taken.includes(name)) return name;
  }
}

/** The rule with one source renamed everywhere it is used. */
export function renameSource(rule, from, to) {
  const name = (v) => (v === from ? to : v);
  const renamed = (item) => ({
    ...item,
    ...('from' in item ? { from: name(item.from) } : {}),
    ...('formula' in item ? { formula: renameIn(item.formula, from, to) } : {}),
    ...('text' in item ? { text: renameInText(item.text, from, to) } : {}),
  });
  const { any, list } = conditionsOf(rule);
  const conditions = list.map((c) => ('formula' in c ? { formula: renameIn(c.formula, from, to) } : { ...c, value: name(c.value) }));
  return {
    ...rule,
    in: Object.fromEntries(Object.entries(rule.in ?? {}).map(([k, v]) => [name(k), v])),
    ...(rule.when ? { when: { [any ? 'any' : 'all']: conditions } } : {}),
    then: rule.then.map(renamed),
  };
}

export const sourceAddresses = (rule) => Object.values(rule?.in ?? {}).map((spec) => sourceOf(spec).address);
export const targetAddresses = (rule) => (Array.isArray(rule?.then) ? rule.then : []).map((item) => item.to ?? '');

/** Whether two addresses name the same value, or one holds the other. */
export function overlaps(a, b) {
  const x = parseLink(a);
  const y = parseLink(b);
  if (!x || !y || x.key !== y.key) return false;
  const [p, q] = [`${x.path}.`, `${y.path}.`];
  return !x.path || !y.path || p.startsWith(q) || q.startsWith(p);
}

/** Whether what a rule writes comes back to one of its own sources, through the enabled rules (Map id → rule). */
export function feedsItself(rules, id) {
  const seen = new Set();
  const queue = [id];
  while (queue.length) {
    const targets = targetAddresses(rules.get(queue.shift()));
    for (const [other, rule] of rules) {
      if (other !== id && (seen.has(other) || !rule?.enabled)) continue;
      if (!sourceAddresses(rule).some((s) => targets.some((t) => overlaps(s, t)))) continue;
      if (other === id) return true;
      seen.add(other);
      queue.push(other);
    }
  }
  return false;
}

/** A short text for a value: never throws. */
export function preview(value) {
  if (value === undefined) return '—';
  const s = typeof value === 'string' ? value : typeof value === 'number' ? String(round(value, 4)) : JSON.stringify(value);
  return s.length > 56 ? `${s.slice(0, 55)}…` : s;
}
