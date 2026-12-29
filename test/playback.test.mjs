/** Held values without a hub: the arithmetic (public/playback.js), and an owner that applies it (sdk/node/holds.js). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fail } from '../public/codes.js';
import { matchKey } from '../public/keyexpr.js';
import { byOrder, compilePlayback, holdOf, isMoving, playbackOf, resolve } from '../public/playback.js';
import { createParams } from '../sdk/node/params.js';

const hold = (value, record = {}, more = {}) => ({ record: { startedAt: 1000, ...record }, value: typeof value === 'function' ? value : () => value, ...more });

test('a held value fades in over what is beneath, holds, and fades back to it', () => {
  const h = hold(0, { fadeIn: 1000, fadeOut: 2000, releasedAt: 5000 });
  const at = (now) => resolve(10, [h], now);
  assert.deepEqual([0, 1000, 1500, 2000, 4999, 5000, 6000, 7000, 9000].map(at), [10, 10, 5, 0, 0, 0, 5, 10, 10]);
  assert.deepEqual([500, 1500, 3000, 6000, 7000].map((now) => isMoving(h.record, now)), [true, true, false, true, false]);
});

test('one released on its way in turns round where it is', () => {
  const h = hold(0, { fadeIn: 1000, fadeOut: 1000, releasedAt: 1500 });
  assert.deepEqual([1499, 1500, 2000, 2500].map((now) => Math.round(resolve(10, [h], now) * 10) / 10), [5, 5, 7.5, 10]);
});

test('the later one covers the earlier one, a cue covers a rule, and a formula works with what is beneath', () => {
  const rule = { id: 'logic/a', ...hold(3, { band: 'auto', startedAt: 9000 }) };
  const first = { id: 'rundown/b', ...hold(5) };
  const half = { id: 'rundown/a', ...hold((under) => under / 2, { startedAt: 2000 }) };
  assert.deepEqual([half, first, rule].sort(byOrder).map((h) => h.id), ['logic/a', 'rundown/b', 'rundown/a']);
  assert.equal(resolve(10, [half, first, rule].sort(byOrder), 10_000), 2.5);
  assert.equal(resolve(10, [half], 10_000), 5, 'without the one between');
});

test('what is no number applies from the start until the release begins, and so does a number that has nothing in between', () => {
  const h = hold(true, { fadeIn: 1000, fadeOut: 1000, releasedAt: 5000 });
  assert.deepEqual([999, 1000, 4999, 5000].map((now) => resolve(false, [h], now)), [false, true, true, false]);
  const cue = hold(3, { fadeIn: 1000, fadeOut: 1000, releasedAt: 5000 });
  assert.deepEqual([999, 1001, 4999, 5000].map((now) => resolve(1, [cue], now, { mix: 'switch' })), [1, 3, 3, 1]);
});

test('a level in dB fades along the travel of a fader', () => {
  const h = hold(-144, { fadeIn: 1000 });
  assert.equal(resolve(0, [h], 1500, { mix: 'fader' }), -20, 'half of the way from 0.75 to 0');
  assert.equal(resolve(0, [h], 2000, { mix: 'fader' }), -144);
  assert.equal(resolve(-30, [hold(30)], 2000, { mix: 'fader' }), 10, 'the top of the travel');
});

test('its level, a hand on it, and a start while it holds', () => {
  assert.equal(resolve(10, [hold(0, {}, { level: 0.25 })], 2000), 7.5);
  assert.equal(resolve(10, [hold(0, { fadeIn: 9000 }, { hand: { value: 4 } })], 2000), 4, 'a hand counts at once and in full');
  assert.equal(resolve(10, [hold(0, { releasedAt: 2000, fadeOut: 1000 }, { hand: { value: 4 } })], 2500), 7, 'and leaves with what it corrected');
  const again = hold(0, { fadeIn: 1000 }, { entry: { value: 4 } });
  assert.deepEqual([900, 1000, 1500, 2000].map((now) => resolve(10, [again], now)), [4, 4, 2, 0]);
});

test('a playback is compiled once: its sources, its lines, and which of them read the time', () => {
  const { sources, lines } = compilePlayback({ startedAt: 0, in: { a: 'x/a#b', c: ['x/c', 2] }, then: [{ to: 'y/1', formula: 'under * a + t' }, { to: 'y/2', formula: 'c' }, { to: 'y/3', value: 7 }] });
  assert.deepEqual(sources.map((s) => [s.key, s.def]), [['x/a', undefined], ['x/c', 2]]);
  assert.equal(lines.get('y/1').value([3, 2], 10, 5), 35);
  assert.deepEqual([...lines.values()].map((l) => l.timed), [true, false, false]);
  assert.throws(() => compilePlayback({ then: [{ to: 'y/1', formula: 'nobody + 1' }] }), (err) => err.code === 'invalid');
  assert.throws(() => compilePlayback({ then: [{ to: 'y/@command/go', value: 1 }] }), (err) => err.code === 'invalid', 'a command holds nothing');
  assert.deepEqual([playbackOf('playback/a/b'), playbackOf('playback/a/b/level'), playbackOf('playback/a'), playbackOf('playback/a/b/c')], [{ id: 'a/b', level: false }, { id: 'a/b', level: true }, null, null]);
  assert.deepEqual([holdOf({ hold: true }), holdOf({ hold: { mix: 'fader' } }), holdOf({ hold: true, readOnly: true }), holdOf({})], [{ mix: 'linear' }, { mix: 'fader' }, null, null]);
});

// ── an owner ──

/** A show in memory: one KV that every owner writes and follows, as the storages do. */
function show() {
  const store = new Map();
  const watches = new Set();
  let rev = 0;
  const kv = {
    async store(key, value) {
      if (value === undefined) store.delete(key);
      else store.set(key, structuredClone(value));
      const revision = String(++rev);
      for (const w of [...watches]) if (matchKey(w.pattern, key)) queueMicrotask(() => watches.has(w) && w.fn(key, structuredClone(value), { revision, initial: false }));
      return { ok: true, revision };
    },
    keys: async (pattern) => [...store.keys()].filter((k) => matchKey(pattern, k)),
    stamps: async () => new Map(),
    watch(pattern, fn) {
      const w = { pattern, fn };
      for (const [k, v] of store) if (matchKey(pattern, k)) fn(k, structuredClone(v), { revision: '0', initial: true });
      watches.add(w);
      return Object.assign(() => watches.delete(w), { ready: Promise.resolve() });
    },
  };
  return { store, kv };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await wait(10);
  }
  assert.fail(`timed out: ${typeof what === 'function' ? what() : what}`);
}

const PROPERTIES = {
  'desk/level': { type: 'number', minimum: -100, maximum: 100, hold: true },
  'desk/on': { type: 'boolean', default: false, hold: true },
  'desk/song': { type: 'string' },
  'desk/remote': { type: 'number', persist: false, hold: true },
};
async function owner(t, { store, kv }, { on, follow = (key, fn) => kv.watch(key, (_k, v) => fn(v)) } = {}) {
  const seen = [];
  const errors = [];
  const params = createParams({ id: 'desk', kv, properties: PROPERTIES, warn: () => {}, events: { error: (_name, err, more) => errors.push({ message: String(err?.message ?? err), code: err?.code, ...more }) }, follow });
  params.on('desk/**', (value, meta) => {
    if (meta.initial || meta.own) return;
    seen.push([meta.key, value]);
    return on?.(meta.key, value, params);
  });
  await params.start();
  t.after(() => params.stop());
  return { params, seen, errors, set: (key, value, opts) => params.request(key, value, opts), reads: (key, value) => until(() => JSON.stringify(store.get(key)) === JSON.stringify(value), () => `${key} = ${JSON.stringify(value)}, not ${JSON.stringify(store.get(key))}`) };
}
const starter = async (t, { kv }) => {
  const params = createParams({ id: 'rundown', kv, warn: () => {} });
  await params.start();
  t.after(() => params.stop());
  return params.playbacks;
};

test('an owner fades its key in steps, writes what was beneath, and gives it back', async (t) => {
  const s = show();
  s.store.set('desk/level', 10);
  const desk = await owner(t, s);
  const cues = await starter(t, s);
  await cues.start('a', { fadeIn: 600, fadeOut: 200, then: [{ to: 'desk/level', formula: 'under - 10' }, { to: 'desk/on', value: true }, { to: 'other/key', value: 1 }] });
  await desk.reads('desk/on', true);
  assert.deepEqual(s.store.get('held/desk/level'), { under: 10, by: ['rundown/a'] });
  await desk.reads('desk/level', 0);
  const steps = desk.seen.filter(([key]) => key === 'desk/level').map(([, v]) => v);
  assert.ok(steps.length >= 3 && steps.every((v, i) => i === 0 || v < steps[i - 1]), `${steps}`);
  await cues.release('a');
  await desk.reads('desk/on', false);
  await desk.reads('desk/level', 10);
  await until(() => !s.store.has('held/desk/level') && !s.store.has('held/desk/on'), 'no record of it');
  assert.deepEqual(desk.errors, []);
});

test('a set request is a hand on what holds the key: at once, and gone with it; the value beneath can be changed too', async (t) => {
  const s = show();
  s.store.set('desk/level', 10);
  const desk = await owner(t, s);
  const cues = await starter(t, s);
  await cues.start('a', { then: [{ to: 'desk/level', value: 0 }] });
  await desk.reads('desk/level', 0);
  assert.equal((await desk.set('desk/level', 4)).value, 4);
  await wait(60);
  assert.equal(s.store.get('desk/level'), 4, 'the playback does not take it back');
  await cues.start('b', { then: [{ to: 'desk/level', formula: 'under / 2' }] });
  await desk.reads('desk/level', 2);
  await cues.release('b');
  await desk.reads('desk/level', 4);
  await desk.set('held/desk/level', { under: 20 }, { merge: true });
  await cues.release('a');
  await desk.reads('desk/level', 20);
  await assert.rejects(desk.set('held/desk/level', undefined), (err) => err.code === 'not-found');
});

test('one key can be let go of alone, and a playback that is started again holds it again', async (t) => {
  const s = show();
  s.store.set('desk/level', 10);
  const desk = await owner(t, s);
  const cues = await starter(t, s);
  const record = { then: [{ to: 'desk/level', value: 0 }, { to: 'desk/on', value: true }] };
  await cues.start('a', record);
  await desk.reads('desk/level', 0);
  await desk.set('held/desk/level', undefined);
  await desk.reads('desk/level', 10);
  assert.equal(s.store.get('desk/on'), true, 'the other key stays held');
  await desk.set('desk/level', 12);
  await cues.start('a', { ...record, startedAt: Date.now() + 5 });
  await desk.reads('desk/level', 0);
  await cues.release('a');
  await desk.reads('desk/level', 12);
});

test('what the owner reports by itself: an echo of a step is nothing, a hand on the device ends the hold there', async (t) => {
  const s = show();
  const device = { away: false };
  const desk = await owner(t, s, { on: (key, value, params) => {
    if (device.away) throw fail('offline', 'the desk is away');
    if (key === 'desk/remote') return params.set(key, Math.round(value)); // a device with whole steps
  } });
  await desk.params.set('desk/remote', 10);
  const cues = await starter(t, s);
  await cues.start('a', { fadeIn: 150, then: [{ to: 'desk/remote', value: 0.4 }] });
  await until(() => s.store.get('desk/remote') < 8, 'it moves');
  await desk.params.set('desk/remote', 8); // late: where it was just now
  await desk.reads('desk/remote', 0);
  assert.deepEqual(s.store.get('held/desk/remote').by, ['rundown/a']);
  await wait(450); // no echo comes that late
  await desk.params.set('desk/remote', 5);
  await until(() => !s.store.get('held/desk/remote').by, 'let go');
  await cues.release('a');
  await wait(60);
  assert.equal(s.store.get('desk/remote'), 5, 'and nothing is sent after it');
  device.away = true;
  await cues.start('b', { then: [{ to: 'desk/remote', value: 1 }] });
  await until(() => desk.errors.length, 'the refusal');
  device.away = false;
  await wait(60);
  assert.deepEqual([desk.errors[0].code ?? desk.errors[0].message, s.store.get('desk/remote')], ['offline', 5], 'it is not caught up later');
});

test('after a restart it goes on: a key that is saved at once, one of a device when that is back as it should be', async (t) => {
  for (const [back, still] of [[0, true], [7, false]]) {
    const s = show();
    s.store.set('desk/level', 10);
    s.store.set('desk/remote', 10);
    const first = await owner(t, s);
    const cues = await starter(t, s);
    await first.params.set('desk/remote', 10);
    await cues.start('a', { then: [{ to: 'desk/level', value: 0 }, { to: 'desk/remote', value: 0 }] });
    await first.reads('desk/remote', 0);
    await first.reads('desk/level', 0);
    first.params.stop();
    s.store.delete('desk/remote'); // not saved
    const second = await owner(t, s);
    await wait(30);
    assert.deepEqual(second.seen, [], 'nothing is sent by itself');
    await second.params.set('desk/remote', back);
    await until(() => !!s.store.get('held/desk/remote').by === still, `held: ${still}`);
    await cues.release('a');
    await second.reads('desk/level', 10);
    await second.reads('desk/remote', still ? 10 : 7);
  }
});

test('a formula follows its sources and the level its fader; what cannot be held is reported', async (t) => {
  const s = show();
  s.store.set('desk/level', 10);
  s.store.set('mic/live', { on: false });
  const desk = await owner(t, s);
  const cues = await starter(t, s);
  await cues.start('duck', { band: 'auto', in: { talk: 'mic/live#on' }, then: [{ to: 'desk/level', formula: 'if(talk, under - 20, under)' }] });
  await until(() => s.store.has('held/desk/level'), 'held');
  await s.kv.store('mic/live', { on: true });
  await desk.reads('desk/level', -10);
  await s.kv.store('playback/rundown/duck/level', 0.5);
  await desk.reads('desk/level', 0);
  await s.kv.store('mic/live', { on: false });
  await desk.reads('desk/level', 10);
  await cues.start('bad', { then: [{ to: 'desk/song', value: 'x' }, { to: 'desk/on', value: true }] });
  await desk.reads('desk/on', true);
  assert.deepEqual(desk.errors.map((e) => [e.address, e.code]), [['desk/song', 'unsupported']]);
  assert.equal(s.store.get('desk/song'), undefined);
});

test('a source that is still to be read moves nothing: not at a start, and not after one', async (t) => {
  const s = show();
  s.store.set('desk/level', 10);
  s.store.set('mic/live', { on: true });
  let read = 0;
  const follow = (key, fn) => {
    const ready = wait(120).then(() => (read++, fn(s.store.get(key))));
    return Object.assign(() => {}, { ready });
  };
  const first = await owner(t, s, { follow });
  const cues = await starter(t, s);
  await cues.start('duck', { in: { talk: 'mic/live#on' }, then: [{ to: 'desk/level', formula: 'if(talk, under - 20, 99)' }] });
  await first.reads('desk/level', -10);
  assert.deepEqual([read, first.seen], [1, [['desk/level', -10]]]);
  first.params.stop();
  const second = await owner(t, s, { follow });
  await wait(200);
  assert.deepEqual([read, second.seen, s.store.get('desk/level')], [2, [], -10], 'it holds on');
  assert.deepEqual(s.store.get('held/desk/level'), { under: 10, by: ['rundown/duck'] });
  await cues.release('duck');
  await second.reads('desk/level', 10);
});

test('the record of a playback goes when it is over, and its level with it', async (t) => {
  const s = show();
  const params = createParams({ id: 'rundown', kv: s.kv, warn: () => {} });
  await params.start();
  t.after(() => params.stop());
  await params.playbacks.start('a', { fadeOut: 50, then: [{ to: 'desk/level', value: 0 }] });
  await params.request('playback/rundown/a/level', 0.5);
  await params.request('playback/rundown/a', { releasedAt: Date.now() }, { merge: true });
  assert.equal(params.playbacks.entries().length, 1);
  await until(() => ![...s.store.keys()].some((key) => key.startsWith('playback/')), 'removed');
  await assert.rejects(params.request('playback/rundown/a/b/c', 1), (err) => err.code === 'invalid');
});
