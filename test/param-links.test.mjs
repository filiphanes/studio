/**
 * Pure tests for public/param-links.js: parameter links are Logic functions, so their addresses, generated ids and
 * bodies must be exactly what the Logic backend accepts. The bag is exercised over an in-memory KV.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createParamLinks, parseParamLink } from '../public/param-links.js';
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

/** Runs a link rule's code the way the Logic engine does: inp, out, state, now. */
const runRule = (rule, inp) => {
  const out = {};
  new Function('inp', 'out', 'state', 'now', `'use strict';\n${rule.code}`)(inp, out, {}, 0);
  return out;
};

test('a link is a stable function id and a rule in the engine format', () => {
  const target = 'playout/main/layer/10/gate#openThreshold';
  assert.equal(linkRuleId(target), linkRuleId(target));
  assert.notEqual(linkRuleId(target), linkRuleId(`${target}x`));
  assert.match(linkRuleId(target), /^link-[0-9a-z]+$/);

  const plain = linkRule('media/background/volume', 'media/program/volume');
  assert.deepEqual(plain.in, { src: 'media/program/volume' });
  assert.deepEqual(plain.out, { dst: 'media/background/volume' });
  assert.deepEqual(runRule(plain, { src: 0.5 }), { dst: 0.5 });

  // A source path is read; a target path merges into the record (read as `cur`), keeping everything else.
  const field = linkRule(target, 'media/program/live#level.db');
  assert.deepEqual(field.in, { src: 'media/program/live', cur: 'playout/main/layer/10/gate' });
  assert.deepEqual(field.out, { dst: 'playout/main/layer/10/gate' });
  assert.deepEqual(field.link, { target, source: 'media/program/live#level.db' });
  const cur = Object.freeze({ openThreshold: -40, close: -50 });
  assert.deepEqual(runRule(field, { src: { level: { db: -12 } }, cur }), { dst: { openThreshold: -12, close: -50 } });
  assert.deepEqual(runRule(field, { src: { level: {} }, cur }), {}, 'a missing source field writes nothing');
  assert.deepEqual(runRule(linkRule('a/b#x.y.z', 'c/d'), { src: 1, cur: { x: { k: 2 } } }), { dst: { x: { k: 2, y: { z: 1 } } } });
  assert.equal(linkRule('a/*', 'c/d'), null);
});

test('a function drives a parameter when it writes its key; a link only its own target', () => {
  assert.equal(drives({ out: { o: 'probe/rec' } }, 'probe/rec#gate.open'), true);
  assert.equal(drives({ out: { o: 'probe/other' } }, 'probe/rec'), false);
  assert.equal(drives(linkRule('probe/rec#gate.close', 'x/y'), 'probe/rec#gate.open'), false);
  assert.equal(drives(linkRule('probe/rec#gate.open', 'x/y'), 'probe/rec#gate.open'), true);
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
  const target = 'probe/rec#gate.open'; // the KV key of the field: the bag addresses it as kv/probe/rec
  const wire = 'kv/probe/rec#gate.open';
  const bag = links.bag(target);
  assert.equal(bag.get(), null);

  await bag.set('probe/src#level.db');
  const rule = store.get(`logic/rule/${linkRuleId(wire)}`);
  assert.deepEqual(rule.link, { target: wire, source: 'kv/probe/src#level.db' });
  assert.deepEqual(rule.out, { dst: 'kv/probe/rec' });
  assert.equal(bag.get(), 'kv/probe/src#level.db');
  assert.deepEqual(bag.drivers(), [], 'the link is not also listed as a function');

  await kv.put('logic/rule/mine', { name: 'Mine', enabled: true, in: {}, out: { r: 'kv/probe/rec' }, code: 'out.r = {};' });
  assert.deepEqual(bag.drivers(), [{ id: 'mine', name: 'Mine', enabled: true }]);

  await bag.set(null);
  assert.equal(store.has(`logic/rule/${linkRuleId(target)}`), false);
  assert.equal(bag.get(), null);
  links.dispose();
});
