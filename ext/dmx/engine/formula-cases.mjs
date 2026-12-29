/**
 * Formulas with what public/formula.js makes of them, for the test of its twin in C (src/test_formula.c):
 * node --import ../../../sdk/node/names.js formula-cases.mjs <out.json>
 * [{ text, names, values, result }]: a result that is left out is a missing value; `error: true` is a formula that does not parse.
 * The random ones come from a fixed seed. Left out is the order of two texts that are no numbers: a language's alphabet has it.
 */
import fs from 'node:fs';
import { FUNCTION_NAMES, compileFormula } from '@studio/formula';

const VALUES = { a: 3, b: -0.25, big: 1.5e300, yes: true, no: false, none: null, word: 'Čas 1', digits: ' 12.5 ', empty: '', list: [1, 'two', null, '3'], rec: { x: 1 }, gone: undefined, under: 0.8, t: 2.5 };
const names = Object.keys(VALUES);
const out = [];
const add = (text) => {
  const { gone, ...values } = VALUES;
  let result;
  try {
    result = compileFormula(text, names)(Object.values(VALUES));
  } catch {
    return out.push({ text, names, values, error: true });
  }
  out.push({ text, names, values, ...(result !== undefined && { result }) });
};

for (const text of [
  'under * 0.5', 'if(yes, under * 0.2, under)', '1 + 2 * 3 - 4 / 8 % 3', '(1 + 2) * 3', '-a', '--a', '- -a * 2', 'not yes', 'not yes = no', 'not (a > 2) or b < 0', 'a > 2 and b < 0 and not no',
  '1 = "1"', '"x" = "x"', 'none = null', 'none = 0', 'gone = null', 'gone', 'gone or yes', 'not gone', 'if(gone, 1, 2)', '-gone', 'none + 1', 'yes + yes', '1 / 0', '-1 / 0 < 0', '0 / 0', '5 % 0', '-5 % 3', '5.5 % -2',
  'word + 1', '"a" + 0.1 + 0.2', '0.1 + 0.2', '"" + (0.1 + 0.2)', '"" + 1e21', '"" + 123456789012345680000', '"" + 1e-7', '"" + 0.000001', '"" + 1.5e-9', '"" + -1.25e30', '"" + big', '"" + -0', '"" + 100', '"" + 1/3', '"" + (0/0)', '"" + 1/0', '"" + yes + none',
  'digits + 1', 'digits - 1', 'digits = 12.5', 'digits = "12.5"', '"0x1f" - 0', '"0b101" - 0', '"0o17" - 0', '"0x" - 0', '"1e3" - 0', '".5" - 0', '"5." - 0', '"1_0" - 0', '"+5" - 0', '"-Infinity" < 0', '"nan" - 0', '"  " - 0', '"" - 0',
  'list = "1"', 'contains(list, 1)', 'contains(list, "1")', 'contains(list, "3")', 'contains(list, 3)', 'contains(list, "TWO")', 'contains(list, null)', 'contains(word, "čAS")', 'contains(none, "x")', 'contains(1234, 23)', 'contains(gone, 1)',
  'length(list)', 'length(word)', 'length("a😀b")', 'length(none)', 'length(12.5)', 'length(rec)', 'upper("žltý kôň ß".."")', 'upper("žltý kôň úľ ŕ ÿ")', 'lower("ŽLTÝ KÔŇ ÚĽ Ŕ Ź ĎŤ Ÿ")', 'upper("Ωμεγα Жук ёж")', 'lower(upper("çà č ĺ ŕ ű œ"))', 'lower(yes)', 'rec + ""',
  'round(2.5)', 'round(-2.5)', 'round(1.005, 2)', 'round(1234.5, -2)', 'round(0.49999999999999994)', 'ceil(-0.5)', 'floor(-0.5)', 'abs(b)', 'min(3, 1, 2)', 'max(a, b, "7")', 'min(a, "x")', 'min()', 'max(gone, 1)', 'clamp(5, 0, 1)', 'clamp(-5, 0, 1)', 'clamp(5, 1, 0)', 'clamp("x", 0, 1)',
  'scale(5, 0, 10, 0, 1)', 'scale(15, 0, 10, 0, 1)', 'scale(5, 10, 0, 0, 1)', 'scale(5, 0, 10, 1, -1)', 'scale(5, 3, 3, 7, 9)', 'scale("x", 0, 10, 0, 1)', 'gain(-6)', 'db(0.5)', 'db(0)', 'db(-1)', 'round(db(gain(-12.5)), 3)',
  '.5 + .25', '1.5e2', '2E3', '1e', '1.', '1 .5', 'a b', '2a', 'a..b', '#', '€', '"open', "'it''s'", "'it\\'s'", '"\\"q\\""', "'x' + \"y\"", 'a ≥ 3', 'a ≤ 2', 'a ≠ 3', 'a == 3', 'a === 3', 'a <> 3', 'a >= 3 = yes', '(a', 'a)', '()', '', '  ', 'nope', 'nope(1)', 'if(1, 2)', 'if(1, 2, 3, 4)', 'abs()', 'abs(1, 2)', 'scale(1, 2)', 'and', 'true and', 'not', 'if', 'true(1)', 'a,', ', a', 'abs(1,)', 'abs (b)', 'null', 'true', '\u00a0a\t+\n1',
])
  add(text);

let seed = 20261229;
const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
const pick = (list) => list[Math.floor(random() * list.length)];
const LEAVES = [...names, '0', '1', '2.75', '1e-3', '100', '"2"', '"x"', "''", 'true', 'false', 'null', '-1'];
const COUNTS = { clamp: 3, contains: 2, if: 3, scale: 5 };
const isText = (s) => /word|list|rec|"x"|''|empty|upper|lower|\+/.test(s);
function made(depth) {
  const kind = depth <= 0 ? 0 : random();
  if (kind < 0.2) return pick(LEAVES);
  if (kind < 0.3) return `(${made(depth - 1)})`;
  if (kind < 0.36) return `-${made(depth - 1)}`;
  if (kind < 0.42) return `not ${made(depth - 1)}`;
  if (kind < 0.65) {
    const name = pick(FUNCTION_NAMES);
    const n = COUNTS[name] ?? (name === 'min' || name === 'max' ? 1 + Math.floor(random() * 4) : name === 'round' ? 1 + Math.floor(random() * 2) : 1);
    return `${name}(${Array.from({ length: name === 'round' ? 1 : n }, () => made(depth - 1)).join(', ')}${name === 'round' && n > 1 ? `, ${Math.floor(random() * 5)}` : ''})`;
  }
  const [a, b] = [made(depth - 1), made(depth - 1)];
  const op = pick(['+', '-', '*', '/', '%', '=', '!=', '<', '<=', '>', '>=', 'and', 'or']);
  return op.startsWith('<') || op.startsWith('>') ? (isText(a) && isText(b) ? `${a} = ${b}` : `${a} ${op} ${b}`) : `${a} ${op} ${b}`;
}
for (let i = 0; i < 6000; i++) add(made(4));
// The order of texts may still come about where two operators meet: such a formula is left out.
const compare = String.prototype.localeCompare;
let ordered = false;
String.prototype.localeCompare = function (...args) {
  ordered = true;
  return compare.apply(this, args);
};
const kept = out.filter(({ text, error }) => {
  ordered = false;
  if (!error) compileFormula(text, names)(Object.values(VALUES));
  return !ordered;
});
fs.writeFileSync(process.argv[2], JSON.stringify(kept));
