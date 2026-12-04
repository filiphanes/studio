/**
 * Pure tests for public/param-links.js: parameter links are Logic functions, so their addresses, generated ids and
 * bodies must be exactly what the Logic backend accepts. The bag is exercised over an in-memory KV.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { codeNames, createParamLinks, linkCode, linkRuleId, parseParamLink } from '../public/param-links.js';

test('addresses: a KV key, optionally with a dotted field path', () => {
  assert.deepEqual(parseParamLink('lyrics.live#text'), { key: 'lyrics.live', path: 'text' });
  assert.deepEqual(parseParamLink('playout.main.layer.10.gate#openThreshold'), { key: 'playout.main.layer.10.gate', path: 'openThreshold' });
  assert.deepEqual(parseParamLink('media.program.volume'), { key: 'media.program.volume', path: '' });
  assert.deepEqual(parseParamLink('a.b#c.d'), { key: 'a.b', path: 'c.d' });
  assert.equal(parseParamLink(''), null);
  assert.equal(parseParamLink('a.*'), null); // a pattern is not one value
  assert.equal(parseParamLink('a.b#'), null);
  assert.equal(parseParamLink('a.b#c..d'), null);
});

test('a link is a stable function id and a one-output body', () => {
  const target = 'playout.main.layer.10.gate#openThreshold';
  assert.equal(linkRuleId(target), linkRuleId(target));
  assert.notEqual(linkRuleId(target), linkRuleId(`${target}x`));
  assert.match(linkRuleId(target), /^link-[0-9a-z]+$/);
  assert.equal(linkCode(target, 'media.program.volume'), `return { "${target}": input["media.program.volume"] };`);
  assert.equal(codeNames(linkCode(target, 'media.program.volume'), target), true);
  assert.equal(codeNames("return { 'x.y#z': 1 };", 'x.y#z'), true);
  assert.equal(codeNames('return { x: 1 };', 'x.y#z'), false);
});

test('the bag writes and reads the generated function and lists other functions as drivers', async () => {
  const store = new Map();
  const watchers = [];
  const kv = {
    watch: (pattern, fn) => {
      watchers.push(fn);
      for (const [k, v] of store) fn(k, v);
      return () => {};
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
  };
  const links = createParamLinks({ kv }, { targets: () => [] });
  const target = 'probe.rec#gate.open';
  const bag = links.bag(target);
  assert.equal(bag.get(), null);

  await bag.set('probe.src#level.db');
  const rule = store.get(`logic.rule.${linkRuleId(target)}`);
  assert.deepEqual(rule.link, { target, source: 'probe.src#level.db' });
  assert.equal(rule.code, linkCode(target, 'probe.src#level.db'));
  assert.equal(bag.get(), 'probe.src#level.db');
  assert.deepEqual(bag.drivers(), [], 'the link is not also listed as a function');

  await kv.put('logic.rule.mine', { name: 'Mine', enabled: true, code: `return { '${target}': 1 };` });
  assert.deepEqual(bag.drivers(), [{ id: 'mine', name: 'Mine', enabled: true }]);

  await bag.set(null);
  assert.equal(store.has(`logic.rule.${linkRuleId(target)}`), false);
  assert.equal(bag.get(), null);
  links.dispose();
});
