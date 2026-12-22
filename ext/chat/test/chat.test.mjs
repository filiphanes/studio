import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../backend.js';
import { byTime, messageOf, normalizeText } from '../common.js';

/**
 * A tiny stand-in for the SDK's params pipeline: one handler queue, writes delivered in order, and a
 * `start()` that replays the stored records first. `flush()` settles the queue like the real pump does.
 */
function harness({ config = {}, stored = [] } = {}) {
  const store = new Map(stored);
  const handlers = [];
  const jobs = [];
  let draining = null;
  let started = null;
  let clock = 1_700_000_000_000;

  const pump = () => {
    if (draining) return draining;
    draining = (async () => {
      while (jobs.length) {
        const { value, meta } = jobs.shift();
        for (const fn of handlers) await fn(value, meta);
      }
    })().finally(() => {
      draining = null;
    });
    return draining;
  };

  const params = {
    on(_pattern, fn) {
      handlers.push(fn);
      return () => {
        const i = handlers.indexOf(fn);
        if (i >= 0) handlers.splice(i, 1);
      };
    },
    async set(key, value) {
      store.set(key, value);
      jobs.push({ value, meta: { key, initial: false, deleted: false } });
      pump();
    },
    async delete(key) {
      if (!store.delete(key)) return;
      jobs.push({ value: undefined, meta: { key, initial: false, deleted: true } });
      pump();
    },
    start() {
      started ??= (async () => {
        for (const [key, value] of store) jobs.push({ value, meta: { key, initial: true, deleted: false } });
        await pump();
      })();
      return started;
    },
  };

  const commands = {};
  const events = [];
  const ctx = {
    bus: { now: () => clock++ },
    params,
    commands: { registerAll: async (defs) => Object.assign(commands, defs) },
    events: { error: (...args) => events.push(args) },
    config,
    log() {},
    warn() {},
  };
  return { ctx, store, commands, events, flush: () => pump() };
}

test('normalizeText has one line-ending form, no edges and a cap', () => {
  assert.equal(normalizeText('  a\r\nb\rc  '), 'a\nb\nc');
  assert.equal(normalizeText('abcdef', 3), 'abc');
  assert.equal(normalizeText('  ', 10), '');
});

test('messageOf accepts only a message record and caps its fields', () => {
  assert.deepEqual(messageOf({ text: ' hi ', author: ' Ada ', station: ' desk ', time: 5 }, 'chat/message/x'), {
    id: 'x',
    text: 'hi',
    author: 'Ada',
    station: 'desk',
    time: 5,
  });
  assert.equal(messageOf({ text: '   ' }), null);
  assert.equal(messageOf('nope'), null);
  assert.equal(messageOf(null), null);
});

test('byTime orders by time and then id', () => {
  const list = [
    { id: 'b', time: 2 },
    { id: 'a', time: 2 },
    { id: 'c', time: 1 },
  ].sort(byTime);
  assert.deepEqual(list.map((m) => m.id), ['c', 'a', 'b']);
});

test('send writes a message and keeps the newest maxMessages', async () => {
  const { ctx, store, commands, flush } = harness({ config: { maxMessages: 3 } });
  await activate(ctx);
  for (const text of ['one', 'two', 'three', 'four']) await commands.send({ text, author: 'Ada', station: 'desk' });
  await flush();

  assert.equal(store.size, 3);
  assert.deepEqual([...store.values()].map((m) => m.text), ['two', 'three', 'four']);
  const last = [...store.values()].at(-1);
  assert.equal(last.author, 'Ada');
  assert.equal(last.station, 'desk');
  assert.ok(last.time > 0);
});

test('startup replay is trimmed to maxMessages', async () => {
  const stored = Array.from({ length: 5 }, (_, i) => [`chat/message/m${i}`, { text: `m${i}`, author: '', station: '', time: i + 1 }]);
  const { ctx, store, flush } = harness({ config: { maxMessages: 2 }, stored });
  await activate(ctx);
  await flush();
  assert.equal(store.size, 2);
  assert.deepEqual([...store.values()].map((m) => m.text), ['m3', 'm4']);
});

test('clear deletes the history', async () => {
  const { ctx, store, commands, flush } = harness({ config: { maxMessages: 5 } });
  await activate(ctx);
  await commands.send({ text: 'hello' });
  await flush();
  const res = await commands.clear();
  await flush();
  assert.deepEqual(res, { deleted: 1 });
  assert.equal(store.size, 0);
});

test('seen adds each station once, and never the sender', async () => {
  const { ctx, store, commands, flush } = harness();
  await activate(ctx);
  const key = await commands.send({ text: 'stand by', author: 'Ada', station: 'desk' });
  await Promise.all([
    commands.seen({ keys: [key, 'chat/message/gone'], station: 'foh', name: ' Bob ' }),
    commands.seen({ keys: [key], station: 'cam' }),
    commands.seen({ keys: [key], station: 'desk', name: 'Ada' }),
  ]);
  await commands.seen({ keys: [key], station: 'foh', name: 'Someone else' });
  await flush();
  assert.deepEqual(store.get(key), { text: 'stand by', author: 'Ada', station: 'desk', time: store.get(key).time, seen: { foh: 'Bob', cam: '' } });
  assert.equal(store.size, 1);
});

test('an empty message is rejected', async () => {
  const { ctx, store, commands } = harness({ config: { maxMessages: 5 } });
  await activate(ctx);
  await assert.rejects(() => commands.send({ text: '   ' }), (err) => err.code === 'invalid');
  assert.equal(store.size, 0);
});
