/**
 * The pure half of Logic: the formula language (public/formula.js) and what a rule evaluates to (public/rule.js), which the
 * backend and the panel's preview share.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileRule, feedsItself, nameFor, renameSource, ruleProblems } from '@studio/rule';
import { compileFormula, compileText } from '@studio/formula';

const calc = (text, values = {}) => compileFormula(text, Object.keys(values))(Object.values(values));

test('formulas calculate, compare and choose', () => {
  assert.equal(calc('1 + 2 * 3'), 7);
  assert.equal(calc('(1 + 2) * 3 - -1'), 10);
  assert.equal(calc('10 - 4 - 3'), 3, 'left to right');
  assert.equal(calc('volume * 0.7', { volume: 0.5 }), 0.35);
  assert.equal(calc('if(live and not muted, a, b)', { live: true, muted: false, a: 1, b: 2 }), 1);
  assert.equal(calc('a >= 3 or b = "x"', { a: 1, b: 'x' }), true);
  assert.equal(calc('not a = 1', { a: 2 }), true, 'not covers the comparison');
  assert.equal(calc('"Verse " + n', { n: 3 }), 'Verse 3');
  assert.equal(calc('round(db(0.5), 1)'), -6);
  assert.equal(calc('round(gain(-6), 2)'), 0.5);
  assert.equal(calc('scale(5, 0, 10, 100, 0)'), 50);
  assert.equal(calc('clamp(a, 0, 1)', { a: 7 }), 1);
  assert.equal(calc('min(3, 1, 2) + max(1, 2)'), 3);
  assert.equal(calc('contains(title, "GRACE")', { title: 'Amazing grace' }), true);
  assert.equal(calc('n + 1', { n: '4' }), '41', 'text joins');
  assert.equal(calc('n * 2', { n: '4' }), 8, 'a number in a text still multiplies');
});

test('a formula with a missing value or no finite result gives nothing', () => {
  assert.equal(calc('a + 1', { a: undefined }), undefined);
  assert.equal(calc('1 / 0'), undefined);
  assert.equal(calc('db(0)'), undefined);
  assert.equal(calc('if(a, 1, 2)', { a: undefined }), undefined);
  assert.equal(compileText('Verse {n}', ['n'])([undefined]), undefined);
  assert.equal(compileText('Verse {n + 1} of {all}', ['n', 'all'])([1, 4]), 'Verse 2 of 4');
});

test('formulas refuse what they do not know, and never run JavaScript', () => {
  const key = (text, names = []) => {
    try {
      compileFormula(text, names);
    } catch (err) {
      return err.key;
    }
    return null;
  };
  assert.equal(key(''), 'formula.end');
  assert.equal(key('1 +'), 'formula.end');
  assert.equal(key('a'), 'formula.name');
  assert.equal(key('1 2'), 'formula.unexpected');
  assert.equal(key('a = b = ;', ['a', 'b']), 'formula.unexpected');
  assert.equal(key('fetch("x")'), 'formula.function');
  assert.equal(key('constructor("x")'), 'formula.function');
  assert.equal(key('round()'), 'formula.arguments');
});

const evaluate = (rule, state) => {
  const full = { name: 'r', enabled: true, in: {}, then: [], ...rule };
  assert.deepEqual(ruleProblems(full), []);
  const plan = compileRule(full);
  const values = plan.read((key) => state[key]);
  return { met: plan.met(values), checks: plan.checks(values), writes: plan.writes(values), targets: plan.targets };
};
const convert = (item, a) => evaluate({ in: { a: 'x/a' }, then: [{ to: 'x/out', ...item }] }, { 'x/a': a }).writes[0];

test('every conversion', () => {
  assert.equal(convert({ from: 'a' }, 'text'), 'text');
  const dim = { from: 'a', scale: { in: [0, 1], out: [0, 255], digits: 0 } };
  assert.equal(convert(dim, 0.5), 128);
  assert.equal(convert(dim, 4), 255, 'clamped to the target range');
  assert.equal(convert({ from: 'a', scale: { in: [-60, 0], out: [1, 0] } }, -60), 1, 'reversed');
  assert.equal(convert(dim, 'x'), undefined);
  assert.equal(convert(dim, null), undefined, 'no value is not zero');
  const table = { from: 'a', table: [['live', 1], ['off', 0]] };
  assert.equal(convert(table, 'live'), 1);
  assert.equal(convert(table, 'other'), undefined);
  assert.equal(convert({ ...table, else: 9 }, 'other'), 9);
  assert.equal(convert({ formula: 'a * 2' }, 4), 8);
  assert.equal(convert({ text: 'Verse {a}' }, 4), 'Verse 4');
  assert.deepEqual(convert({ value: { on: true } }, 4), { on: true });
});

test('sources read fields and defaults; conditions combine', () => {
  const rule = {
    in: { index: 'lyrics/live#index', duck: ['audio/@duck', false] },
    when: { all: [{ value: 'index', is: '>=', to: 2 }, { value: 'duck', is: '=', to: false }] },
    then: [{ to: 'x/out', from: 'index' }],
  };
  assert.deepEqual(evaluate(rule, { 'lyrics/live': { index: 2 } }).checks, [true, true]);
  assert.equal(evaluate(rule, { 'lyrics/live': { index: 1 } }).met, false);
  assert.equal(evaluate({ ...rule, when: { any: rule.when.all } }, { 'lyrics/live': { index: 1 } }).met, true);
  assert.equal(evaluate(rule, {}).met, false, 'a missing value meets nothing');
  const one = (is, to, value) => evaluate({ in: { a: 'x/a' }, when: { all: [{ value: 'a', is, to }] }, then: [{ to: 'x/o', value: 1 }] }, { 'x/a': value }).met;
  assert.equal(one('empty', undefined, undefined), true);
  assert.equal(one('filled', undefined, 'x'), true);
  assert.equal(one('!=', 'x', undefined), false);
  assert.equal(one('contains', 'grace', 'Amazing Grace'), true);
  assert.equal(one('=', '3', 3), true);
});

test('fields of one command are one call; half a command is none', () => {
  const rule = { once: true, in: { a: 'x/a' }, then: [{ to: 'x/@command/show', value: { layer: 1 } }, { to: 'x/@command/show#data.title', from: 'a' }, { to: 'x/@command/show', value: 2 }] };
  const { targets, writes } = evaluate(rule, { 'x/a': 'Hi' });
  assert.deepEqual(targets.map((t) => t.to), ['x/@command/show', 'x/@command/show']);
  assert.deepEqual(writes, [{ layer: 1, data: { title: 'Hi' } }, 2]);
  assert.equal(evaluate(rule, {}).writes[0], undefined);
});

test('problems name their place', () => {
  const problems = (rule) => ruleProblems({ name: 'r', in: { a: 'x/a' }, then: [{ to: 'x/b', from: 'a' }], ...rule }).map((p) => `${p.field} ${p.key}`);
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ name: ' ' }), ['name problem.name']);
  assert.deepEqual(problems({ then: [] }), ['then problem.nothing']);
  assert.deepEqual(problems({ in: { a: 'x/*', if: 'x/a' } }), ['in.a problem.address', 'in.if problem.alias']);
  assert.deepEqual(problems({ then: [{ to: 'x/@command/go', from: 'a' }] }), ['then.0 problem.command']);
  assert.deepEqual(problems({ once: true, then: [{ to: 'x/@command/go', from: 'a' }] }), []);
  assert.deepEqual(problems({ then: [{ to: 'x/@meter#db', from: 'a' }] }), ['then.0 problem.address']);
  assert.deepEqual(problems({ then: [{ to: 'x/b', from: 'gone' }] }), ['then.0 problem.source']);
  assert.deepEqual(problems({ then: [{ to: 'x/b', formula: 'gone * 2' }] }), ['then.0 formula.name']);
  assert.deepEqual(problems({ when: { all: [{ value: 'a', is: '=' }] } }), ['when.0 problem.compare']);
});

test('naming and renaming sources', () => {
  assert.equal(nameFor('media/program/volume'), 'volume');
  assert.equal(nameFor('media/program/volume', ['volume']), 'volume2');
  assert.equal(nameFor('lyrics/live#index'), 'index');
  assert.equal(nameFor('dmx/@frame'), 'frame');
  assert.equal(nameFor('timer/1'), 'v1');
  assert.equal(nameFor('x/level#db'), 'db2', 'a word of the formula language is no name');
  const rule = { name: 'r', in: { a: 'x/a', b: 'x/b' }, when: { any: [{ value: 'a', is: 'filled' }, { formula: 'a > b' }] }, then: [{ to: 'x/c', from: 'a' }, { to: 'x/d', formula: 'a + "a" + max(a, b)' }, { to: 'x/e', text: 'a {a}' }] };
  const next = renameSource(rule, 'a', 'level');
  assert.deepEqual(Object.keys(next.in), ['level', 'b']);
  assert.deepEqual(next.when, { any: [{ value: 'level', is: 'filled' }, { formula: 'level > b' }] });
  assert.deepEqual(next.then, [{ to: 'x/c', from: 'level' }, { to: 'x/d', formula: 'level + "a" + max(level, b)' }, { to: 'x/e', text: 'a {level}' }]);
});

test('a loop through other rules is found, fields apart are none', () => {
  const rule = (from, to, enabled = true) => ({ enabled, in: { a: from }, then: [{ to, from: 'a' }] });
  const rules = (list) => new Map(Object.entries(list));
  assert.equal(feedsItself(rules({ a: rule('x/1', 'x/2'), b: rule('x/2', 'x/1') }), 'a'), true);
  assert.equal(feedsItself(rules({ a: rule('x/1', 'x/2'), b: rule('x/2', 'x/1', false) }), 'a'), false);
  assert.equal(feedsItself(rules({ a: rule('x/r#in', 'x/r#out') }), 'a'), false);
  assert.equal(feedsItself(rules({ a: rule('x/r', 'x/r#out') }), 'a'), true);
});

test('a rule that holds: whole values that can go back, no action, not its own target', () => {
  const problems = (rule, opts) => ruleProblems({ name: 'x', hold: true, in: { on: 'mic/on' }, ...rule }, opts).map((p) => `${p.field} ${p.key}`);
  assert.deepEqual(problems({ then: [{ to: 'desk/fader', formula: 'if(on, under - 12, under) + t' }] }), []);
  assert.deepEqual(ruleProblems({ name: 'x', then: [{ to: 'desk/fader', formula: 'under' }] }).length, 1, 'only one that holds has under');
  assert.deepEqual(problems({ then: [{ to: 'desk/rec#field', value: 1 }, { to: 'desk/@stream', value: 1 }, { to: 'desk/@command/go', value: 1 }, { to: 'mic/on', from: 'on' }] }), ['then.0 problem.hold', 'then.1 problem.hold', 'then.2 problem.hold', 'then.3 problem.holdSelf']);
  assert.deepEqual(problems({ once: true, then: [{ to: 'desk/fader', value: 1 }] }), ['hold problem.holdOnce']);
  const canHold = (key) => key !== 'desk/name';
  assert.deepEqual(problems({ then: [{ to: 'desk/fader', from: 'on' }, { to: 'dmx/gm', value: 0 }, { to: 'desk/name', value: 'x' }] }, { canHold }), ['then.2 problem.hold']);
});
