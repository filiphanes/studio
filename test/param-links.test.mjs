/**
 * Pure tests for public/param-links.js: parameter links are Logic rules, so their addresses, generated ids and
 * records must be exactly what the Logic backend accepts. The bag is exercised over an in-memory KV.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { followMap } from '../public/kv.js';
import { createParamLinks, parseParamLink } from '../public/param-links.js';
import { compileRule, ruleProblems } from '../public/rule.js';
import { drives, linkRule, linkRuleId } from '../public/link-rule.js';

test('addresses: a KV key, optionally with a dotted field path', () => {
  assert.deepEqual(parseParamLink('lyrics/live#text'), { key: 'lyrics/live', path: 'text' });
  assert.deepEqual(parseParamLink('playout/main/layer/10/gate#openThreshold'), { key: 'playout/main/layer/10/gate', path: 'openThreshold' });
  assert.deepEqual(parseParamLink('media/program/volume'), { key: 'media/program/volume', path: '' });
  assert.deepEqual(parseParamLink('a/b#c.d'), { key: 'a/b', path: 'c.d' });
  assert.equal(parseParamLink(''), null);
  assert.equal(parseParamLink('a/*'), null); // a pattern is not one value
  assert.equal(parseParamLink('a/b#'), null);
  assert.equal(parseParamLink('a/b#c..d'), null);
});

test('a link is a stable rule id and a rule Logic accepts', () => {
  const target = 'playout/main/layer/10/gate#openThreshold';
  assert.equal(linkRuleId(target), linkRuleId(target));
  assert.notEqual(linkRuleId(target), linkRuleId(`${target}x`));
  assert.match(linkRuleId(target), /^link-[0-9a-z]+$/);

  const link = linkRule(target, 'media/program/live#level.db');
  assert.deepEqual(ruleProblems(link), []);
  assert.deepEqual(link.link, { target, source: 'media/program/live#level.db' });
  const plan = compileRule(link);
  const written = (live) => plan.writes(plan.results(plan.read((key) => ({ 'media/program/live': live })[key])));
  assert.deepEqual(plan.targets, [{ to: target, key: 'playout/main/layer/10/gate', path: 'openThreshold', kind: 'kv' }]);
  assert.deepEqual(written({ level: { db: -12 } }), [-12]);
  assert.deepEqual(written({ level: {} }), [undefined], 'a missing source field writes nothing');
  assert.equal(linkRule('a/*', 'c/d'), null);
});

test('a rule drives a parameter while it follows something; a link only its own target', () => {
  const writes = (to, more = {}) => ({ in: {}, then: [{ to, value: 1 }], ...more });
  assert.equal(drives(writes('probe/rec'), 'probe/rec#gate.open'), true);
  assert.equal(drives(writes('probe/rec#gate'), 'probe/rec#gate.open'), true);
  assert.equal(drives(writes('probe/rec#gate.close'), 'probe/rec#gate.open'), false);
  assert.equal(drives(writes('probe/other'), 'probe/rec'), false);
  assert.equal(drives(writes('probe/rec', { once: true }), 'probe/rec'), false, 'a rule that acts once leaves the parameter free');
  assert.equal(drives(linkRule('probe/rec#gate.close', 'x/y'), 'probe/rec#gate.open'), false);
  assert.equal(drives(linkRule('probe/rec#gate.open', 'x/y'), 'probe/rec#gate.open'), true);
});

test('the bag writes and reads the generated rule and lists other rules as drivers', async () => {
  const store = new Map();
  const watchers = [];
  const kv = {
    watch: (pattern, fn) => {
      watchers.push(fn);
      for (const [k, v] of store) fn(k, v);
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    put: async (k, v) => {
      store.set(k, v);
      for (const fn of watchers) fn(k, v);
    },
    delete: async (k) => {
      store.delete(k);
      for (const fn of watchers) fn(k, undefined);
    },
    entries: () => [],
    map: (pattern, fn) => followMap(kv.watch, pattern, fn),
  };
  const links = createParamLinks({ kv, t: (key, v = {}) => [key, ...Object.values(v)].join(' ') }, { targets: () => [] });
  const target = 'probe/rec#gate.open'; // the state key of the record and the field's path in it
  const bag = links.bag(target);
  assert.equal(bag.get(), null);

  await bag.set('probe/src#level.db');
  const rule = store.get(`logic/rule/${linkRuleId(target)}`);
  assert.deepEqual(rule.link, { target, source: 'probe/src#level.db' });
  assert.deepEqual(rule.then, [{ to: target, from: 'src' }]);
  assert.equal(bag.get(), 'probe/src#level.db');
  assert.deepEqual(bag.drivers(), [], 'the link is not also listed as a driver');

  await kv.put('logic/rule/mine', { name: 'Mine', enabled: true, in: {}, then: [{ to: 'probe/rec', value: {} }] });
  assert.deepEqual(bag.drivers(), [{ id: 'mine', name: 'Mine', enabled: true }]);

  // What holds a whole key for now is said beside them; a field of a record cannot be held.
  const fader = links.bag('probe/fader');
  assert.deepEqual([fader.held(), fader.heldMenu()], ['', []]);
  await kv.put('playback/rundown/show.duck', { name: 'Speech' });
  await kv.put('held/probe/fader', { under: 0, by: ['logic/a', 'rundown/show.duck'] });
  assert.equal(fader.held(), 'held.by Speech, logic/a', 'the one that covers the others first');
  assert.equal(fader.heldMenu().length, 4);
  assert.equal(bag.held(), '');

  await bag.set(null);
  assert.equal(store.has(`logic/rule/${linkRuleId(target)}`), false);
  assert.equal(bag.get(), null);
  links.dispose();
});
