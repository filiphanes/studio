/**
 * The undo history (public/undo.js) without a browser: what is one step, what a step takes back while others edit the same
 * records, and what an owner deletes along. The KV is a stand-in that applies a write after a moment, as an owner does.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fail } from '../public/codes.js';
import { matchKey, ownerOf } from '../public/keyexpr.js';
import { createUndo, turned } from '../public/undo.js';
import { clone, mergePatch, patchOf, same } from '../public/util.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** `watch`: the cache follows the store. `delay`: how long a write takes. `refuse(key, value)` → an Error, or nothing. */
function fakeKv({ watch = true, delay = 1, refuse = () => null, cascade = () => [] } = {}) {
  const store = new Map();
  let rev = 1000;
  const put = (key, value) => (rev++, value === undefined ? store.delete(key) : store.set(key, { value: clone(value), revision: String(rev) }));
  const kv = {
    store,
    sent: [],
    observer: null,
    direct: put, // another station
    watched: () => watch,
    entry: (key) => store.get(key),
    entries: (p) => (watch ? [...store].filter(([k]) => matchKey(p, k)).map(([key, e]) => ({ key, ...e })) : []),
    fetchEntry: async (key) => clone(store.get(key)),
    fetchEntries: async (p) => new Map([...store].filter(([k]) => matchKey(p, k)).map(([k, e]) => [k, clone(e)])),
    async send(key, value, opts) {
      if (ownerOf(key) == null && (opts?.create || opts?.merge)) throw fail('unsupported', `"${key}" is a document`); // as kv.js
      kv.sent.push({ key, value: clone(value), ...opts });
      await tick(delay);
      const err = refuse(key, value);
      if (err) throw err;
      if (opts?.create && store.has(key)) throw Object.assign(new Error('exists'), { code: 'exists' });
      const next = value === undefined ? undefined : opts?.merge ? mergePatch(store.get(key)?.value, value) : value;
      if (next === undefined) for (const k of cascade(key, store)) store.delete(k);
      put(key, next);
      return { ok: true, value: next ?? null, revision: String(rev) };
    },
    put: (key, value, opts) => (kv.observer && opts?.undo !== false ? kv.observer(key, value, opts ?? {}, () => kv.send(key, value, opts)) : kv.send(key, value, opts)),
    delete: (key, opts) => kv.put(key, undefined, opts),
    get: (key) => clone(store.get(key)?.value),
  };
  return kv;
}

function setup(opts = {}, more = {}) {
  const kv = fakeKv(opts);
  const hand = { id: 0, held: false };
  let time = 0;
  const undo = createUndo({ kv, about: (key) => (key.startsWith('live/') ? null : {}), parts: (key) => [`${key}/**`], gesture: () => ({ ...hand }), now: () => time, ...more });
  kv.observer = undo.observe;
  const click = () => ((hand.id += 1), (time += 5000));
  return { kv, undo, hand, click, pass: (ms) => (time += ms) };
}

test('patches: nested fields, a removed one, equality whatever the order of keys', () => {
  assert.equal(patchOf({ a: 1, b: { c: 1 } }, { b: { c: 1 }, a: 1 }), null);
  const [before, after] = [{ a: 1, b: { c: 1, d: 2 }, l: [1] }, { b: { c: 1 }, l: [1, 2], e: 5 }];
  assert.deepEqual(patchOf(before, after), { a: null, b: { d: null }, l: [1, 2], e: 5 });
  assert.deepEqual(mergePatch(before, patchOf(before, after)), after);
  assert.ok(same({ a: 1, b: undefined }, { a: 1 }));
  assert.ok(!same([1], { 0: 1 }));
});

test('a record is taken back field by field: what others changed since stays', () => {
  const from = { name: 'B', color: 'red', at: { x: 1, y: 1 } };
  const to = { name: 'A', at: { x: 0, y: 1 } };
  assert.deepEqual(turned(from, from, to), { did: true, clash: false, value: to });
  assert.deepEqual(turned({ ...from, note: 'new' }, from, to).value, { ...to, note: 'new' }, 'a field the change did not touch');
  assert.deepEqual(turned({ ...from, at: { x: 1, y: 9 } }, from, to).value, { name: 'A', at: { x: 0, y: 9 } }, 'inside an object too');
  assert.deepEqual(turned({ ...from, name: 'C' }, from, to), { did: true, clash: true, value: { name: 'C', at: { x: 0, y: 1 } } });
  assert.deepEqual(turned(to, from, to), { did: false, clash: false, value: to }, 'done already');
  assert.deepEqual(turned(undefined, from, to), { did: false, clash: true, value: undefined }, 'deleted since');
  assert.equal(turned({ name: 'B', color: 'blue' }, { name: 'B', color: 'red' }, undefined).clash, true, 'a new record somebody has edited is not deleted');
  const fields = { stamp: null, size: { same: (a, b) => Math.round(a) === Math.round(b), back: (t, n) => t + (n % 1) } };
  assert.deepEqual(turned({ stamp: 9, size: 2.4 }, { stamp: 1, size: 2 }, { stamp: 0, size: 1 }, fields).value, { stamp: 9, size: 1.4 });
});

test('a new record of a key nobody watches is a step, also when the storage is read only after the write', async () => {
  const { kv, undo, click } = setup({ watch: false });
  const { fetchEntry } = kv;
  kv.fetchEntry = async (key) => (await tick(10), fetchEntry(key));
  click();
  await kv.put('cue/1', { name: 'One' }, { create: true });
  click();
  await kv.put('fixture/801', { name: 'New' }, { create: true });
  assert.deepEqual((await undo.undo()).changes.map((c) => c.key), ['fixture/801'], 'not the step before it');
  assert.deepEqual([kv.get('fixture/801'), kv.get('cue/1')], [undefined, { name: 'One' }]);
  click();
  await assert.rejects(kv.put('cue/1', { name: 'Other' }, { create: true }), { code: 'exists' });
  assert.deepEqual((await undo.undo()).changes.map((c) => c.key), ['cue/1'], 'a refused one is no step');
});

test('an edit, a new record and a deleted one: undo and redo', async () => {
  const { kv, undo, click } = setup();
  kv.direct('cue/1', { name: 'One', at: 1 });
  click();
  await kv.put('cue/1', { name: 'First' }, { merge: true });
  click();
  await kv.put('cue/2', { name: 'Two' });
  click();
  await kv.delete('cue/1');
  await tick(5);
  assert.deepEqual(undo.next(true), [{ key: 'cue/1', value: { name: 'First', at: 1 } }]);
  assert.equal(undo.next(false), null);

  assert.deepEqual((await undo.undo()).changes.map((c) => c.key), ['cue/1']);
  assert.deepEqual(kv.get('cue/1'), { name: 'First', at: 1 });
  await undo.undo();
  assert.equal(kv.get('cue/2'), undefined);
  await undo.undo();
  assert.deepEqual(kv.get('cue/1'), { name: 'One', at: 1 });
  assert.equal(await undo.undo(), null, 'nothing left');

  await undo.redo();
  assert.deepEqual(kv.get('cue/1'), { name: 'First', at: 1 });
  await undo.redo();
  assert.deepEqual(kv.get('cue/2'), { name: 'Two' });
  await undo.redo();
  assert.equal(kv.get('cue/1'), undefined);
  assert.equal(await undo.redo(), null);

  await undo.undo();
  click();
  await kv.put('cue/3', { name: 'Three' });
  assert.equal(undo.next(false), null, 'a new edit ends the redo');
});

test('a deleted document comes back, too: it has no owner that could refuse one that is there', async () => {
  const { kv, undo, click } = setup();
  kv.direct('layout/a', { name: 'A', tree: { tabs: [] } });
  click();
  await kv.delete('layout/a');
  const { changes, clash, error } = await undo.undo();
  assert.deepEqual([changes.map((c) => c.key), clash, error], [['layout/a'], false, null]);
  assert.deepEqual(kv.get('layout/a'), { name: 'A', tree: { tabs: [] } });
  await undo.redo();
  assert.equal(kv.get('layout/a'), undefined);
});

test('pressed several times at once, the steps are taken back one after another', async () => {
  const { kv, undo, click } = setup({ delay: 5 });
  kv.direct('cue/1', { n: 0 });
  for (const n of [1, 2, 3]) {
    click();
    await kv.put('cue/1', { n }, { merge: true });
  }
  await Promise.all([undo.undo(), undo.undo()]);
  assert.deepEqual(kv.get('cue/1'), { n: 1 });
  await Promise.all([undo.undo(), undo.redo()]);
  assert.deepEqual(kv.get('cue/1'), { n: 1 });
});

test('what operates the show is no edit, and neither is a write that says so', async () => {
  const { kv, undo } = setup();
  await kv.put('live/index', 4);
  await kv.put('cue/1', { a: 1 }, { undo: false });
  assert.equal(undo.next(true), null);
});

test('one gesture is one step; so is a drag, and typing in one field', async () => {
  const { kv, undo, hand, click, pass } = setup();
  for (const id of [1, 2]) kv.direct(`cue/${id}`, { name: 'x', level: 0 });
  click();
  await Promise.all([1, 2].map((id) => kv.put(`cue/${id}`, { name: 'both' }, { merge: true })));
  click();
  hand.held = true;
  for (const level of [1, 2, 3]) {
    pass(3000); // held still for a while
    await kv.put('cue/1', { level }, { merge: true });
  }
  hand.held = false;
  pass(3000);
  for (const name of ['a', 'ab', 'abc']) {
    hand.id++; // a key press
    pass(200);
    await kv.put('cue/2', { name }, { merge: true });
  }
  hand.id++;
  pass(200);
  await kv.put('cue/2', { level: 7 }, { merge: true }); // another field, at once

  await undo.undo();
  assert.deepEqual(kv.get('cue/2'), { name: 'abc', level: 0 });
  await undo.undo();
  assert.deepEqual(kv.get('cue/2'), { name: 'both', level: 0 });
  assert.equal(kv.get('cue/1').level, 3);
  await undo.undo();
  assert.equal(kv.get('cue/1').level, 0);
  await undo.undo();
  assert.deepEqual([1, 2].map((id) => kv.get(`cue/${id}`).name), ['x', 'x']);
  assert.equal(await undo.undo(), null);
});

test('typing faster than the owner answers, on a key nobody watches', async () => {
  const { kv, undo, hand, pass } = setup({ delay: 20, watch: false });
  kv.direct('cue/1', { name: 'old' });
  const all = [];
  for (const name of ['n', 'ne', 'new']) {
    hand.id++;
    pass(50);
    all.push(kv.put('cue/1', { name }));
    await tick(2);
  }
  await Promise.all(all);
  await undo.undo();
  assert.deepEqual(kv.get('cue/1'), { name: 'old' });
  assert.equal(await undo.undo(), null, 'it was one step');
});

test('a change that comes to nothing is no step', async () => {
  const { kv, undo, hand, pass } = setup();
  kv.direct('cue/1', { name: 'a' });
  for (const name of ['ab', 'a']) {
    hand.id++;
    pass(100);
    await kv.put('cue/1', { name }, { merge: true });
  }
  await tick(5);
  assert.equal(undo.next(true), null);
});

test('a record saved for how it is looked at is no step, not even right after an edit of it', async () => {
  // `view` is how it is looked at: it stays as it is now, whatever is undone.
  const tree = { same: (a, b) => a.size === b.size, back: (to, now) => ({ ...to, view: now.view }) };
  const { kv, undo, hand, click, pass } = setup({}, { about: () => ({ fields: { tree, updated: null } }) });
  const save = (size, view, updated) => (hand.id++, pass(100), kv.put('layout/a', { tree: { size, view }, updated }));
  kv.direct('layout/a', { tree: { size: 1, view: 'x' }, updated: 1 });
  click();
  await save(2, 'x', 2);
  await save(2, 'y', 3);
  assert.deepEqual(undo.next(true).map((c) => c.value.updated), [2], 'the edit alone');
  await undo.undo();
  assert.deepEqual(kv.get('layout/a').tree, { size: 1, view: 'y' });
  await save(1, 'z', 4);
  await undo.redo();
  assert.deepEqual(kv.get('layout/a').tree, { size: 2, view: 'z' }, 'looking elsewhere does not end the redo');
});

test('a refused write is no step, and a step that is refused is not kept for ever', async () => {
  let refused = true;
  const { kv, undo, click } = setup({ refuse: (key, value) => (refused && value?.bad ? Object.assign(new Error('no'), { code: 'invalid' }) : null) });
  kv.direct('cue/1', { a: 1 });
  click();
  await assert.rejects(kv.put('cue/1', { bad: 1 }));
  await tick(5);
  assert.equal(undo.next(true), null);

  refused = false;
  click();
  await kv.put('cue/2', { bad: 1 });
  click();
  await kv.delete('cue/2');
  refused = true;
  const res = await undo.undo();
  assert.equal(res.error.code, 'invalid');
  assert.equal(res.retry, false);
  assert.equal(await undo.undo(), null, 'the step before it made cue/2, which is gone already');
});

test('while the hub is away the step stays', async () => {
  let away = false;
  const { kv, undo } = setup({ refuse: () => (away ? Object.assign(new Error('nobody'), { code: 'offline' }) : null) });
  await kv.put('cue/1', { a: 1 });
  away = true;
  assert.equal((await undo.undo()).retry, true);
  away = false;
  await undo.undo();
  assert.equal(kv.get('cue/1'), undefined);
});

test('another station edits the same record: its fields stay, and a step that is all overtaken is reported', async () => {
  const { kv, undo, click } = setup();
  kv.direct('cue/1', { name: 'a', color: 'red' });
  click();
  await kv.put('cue/1', { name: 'b' }, { merge: true });
  kv.direct('cue/1', { name: 'b', color: 'blue' });
  assert.equal((await undo.undo()).clash, false);
  assert.deepEqual(kv.get('cue/1'), { name: 'a', color: 'blue' });
  await undo.redo();
  kv.direct('cue/1', { name: 'theirs', color: 'blue' });
  await tick(1100); // no echo of ours is still expected
  const res = await undo.undo();
  assert.equal(res.clash, true);
  assert.deepEqual(kv.get('cue/1'), { name: 'theirs', color: 'blue' });
});

test('a value that a patch cannot express is put whole', async () => {
  const { kv, undo } = setup();
  kv.direct('cue/1', { name: 'a', i18n: null });
  await kv.put('cue/1', { name: 'b', i18n: { sk: 'c' } });
  await undo.undo();
  assert.deepEqual(kv.get('cue/1'), { name: 'a', i18n: null });
});

test('what an owner deletes along comes back after the record, in the order it was written', async () => {
  const { kv, undo, click } = setup(
    { cascade: (key, store) => [...store.keys()].filter((k) => k.startsWith(`${key}/`) || (key === 'list/a/g' && store.get(k).value?.parent === 'g')) },
    { restorable: (key) => !key.endsWith('/status') },
  );
  kv.direct('list/a', { name: 'A' });
  kv.direct('list/a/z', { n: 1 });
  kv.direct('list/a/status', 'up');
  kv.direct('list/a/g', { group: true });
  kv.direct('list/a/s', { parent: 'g' });
  click();
  await kv.delete('list/a/g', { along: ['list/a/s'] });
  click();
  await kv.delete('list/a');
  assert.equal(kv.store.size, 0);
  kv.sent.length = 0;
  await undo.undo();
  assert.deepEqual(kv.sent.map((w) => w.key), ['list/a', 'list/a/z']);
  await undo.undo();
  assert.deepEqual([...kv.store.keys()].sort(), ['list/a', 'list/a/g', 'list/a/s', 'list/a/z']);
  await undo.redo();
  await undo.redo();
  assert.equal(kv.store.size, 0);
  await undo.undo();
  await undo.undo();
  assert.deepEqual(kv.get('list/a/s'), { parent: 'g' });
});

test('a record that has been in use since is not deleted: not by undoing its creation, nor by redoing its deletion', async () => {
  const cascade = (key, store) => [...store.keys()].filter((k) => k.startsWith(`${key}/`) || store.get(k).value?.parent === key);
  const { kv, undo, click } = setup({ cascade }, { restorable: (key) => !key.endsWith('/live') });
  const make = async (key, value, opts) => (click(), await kv.put(key, value, { create: true, ...opts }));
  await make('cue/0', { n: 0 });
  await make('channel/demo/a', { name: 'A' });
  kv.direct('channel/demo/a/live', { on: false }); // its owner's own, not writable
  await undo.undo();
  assert.equal(kv.get('channel/demo/a'), undefined, 'nobody has used it');
  await undo.redo();
  kv.direct('channel/demo/a/live', { on: true });
  kv.direct('channel/demo/a/file', 'x.mp4');
  const res = await undo.undo();
  assert.deepEqual([res.clash, res.error, res.changes[0].key], [true, null, 'channel/demo/a']);
  assert.deepEqual([kv.get('channel/demo/a'), kv.get('channel/demo/a/file')], [{ name: 'A' }, 'x.mp4']);
  await undo.undo();
  assert.equal(kv.get('cue/0'), undefined, 'the next press goes on with the step before');

  // What is not below its key, and which of the keys there are its own.
  const along = [{ keys: 'cue/*', where: { parent: 'cue/g' } }];
  await make('cue/g', { group: true }, { along });
  kv.direct('cue/other', { parent: 'cue/h' });
  await undo.undo();
  assert.equal(kv.get('cue/g'), undefined);
  await undo.redo();
  kv.direct('cue/sub', { parent: 'cue/g' });
  assert.equal((await undo.undo()).clash, true);
  assert.deepEqual([...kv.store.keys()].filter((k) => k.startsWith('cue/')).sort(), ['cue/g', 'cue/other', 'cue/sub']);

  click();
  await kv.delete('cue/g', { along });
  assert.deepEqual([kv.get('cue/sub'), kv.get('cue/other')], [undefined, { parent: 'cue/h' }]);
  await undo.undo();
  assert.deepEqual(kv.get('cue/sub'), { parent: 'cue/g' });
  await undo.redo();
  assert.equal(kv.get('cue/g'), undefined, 'what the undo itself wrote is no use of it');

  // Which keys go along may take more than a field to tell.
  kv.direct('cue/h', { group: true });
  click();
  await kv.delete('cue/h', { along: [{ keys: 'cue/*', where: (cue) => cue?.parent?.endsWith('/h') }] });
  assert.equal(kv.get('cue/other'), undefined);
  await undo.undo();
  assert.deepEqual([kv.get('cue/h'), kv.get('cue/other')], [{ group: true }, { parent: 'cue/h' }]);
  await undo.undo();
  kv.direct('cue/sub', { parent: 'cue/g', title: 'theirs' });
  assert.equal((await undo.redo()).clash, true);
  assert.deepEqual(kv.get('cue/sub'), { parent: 'cue/g', title: 'theirs' });
});

test('a list made with its cues in one step stays when somebody has edited one of them', async () => {
  const cascade = (key, store) => [...store.keys()].filter((k) => k.startsWith(`${key}/`));
  const { kv, undo } = setup({ cascade });
  await kv.put('list/a', { name: 'A' }, { create: true });
  await Promise.all(['1', '2'].map((id) => kv.put(`list/a/${id}`, { title: id }, { create: true })));
  await undo.undo();
  assert.equal(kv.store.size, 0);
  await undo.redo();
  assert.equal(kv.store.size, 3);
  kv.direct('list/a/2', { title: 'theirs' });
  assert.equal((await undo.undo()).clash, true);
  assert.deepEqual([kv.get('list/a'), kv.get('list/a/2')], [{ name: 'A' }, { title: 'theirs' }]);
});

test('while the hub does not say what is below a record, it is not deleted, and the step stays', async () => {
  const { kv, undo } = setup();
  await kv.put('list/a', { name: 'A' }, { create: true });
  const { fetchEntries } = kv;
  kv.fetchEntries = async () => { throw new Error('timeout'); };
  assert.equal((await undo.undo()).retry, true);
  assert.deepEqual(kv.get('list/a'), { name: 'A' });
  kv.fetchEntries = fetchEntries;
  await undo.undo();
  assert.equal(kv.get('list/a'), undefined);
});

test('steps on hold are passed over, waiting saves are sent first, and a record a backend made can be taken back', async () => {
  const { kv, undo, click } = setup();
  let locked = true;
  undo.hold((key) => locked && key.startsWith('layout/'));
  await kv.put('cue/1', { a: 1 });
  click();
  await kv.put('layout/x', { a: 1 });
  assert.deepEqual(undo.next(true).map((c) => c.key), ['cue/1']);
  await undo.undo();
  assert.equal(kv.get('cue/1'), undefined);
  assert.deepEqual(kv.get('layout/x'), { a: 1 });
  assert.equal(await undo.undo(), null);
  locked = false;
  let waiting = true;
  undo.flush(() => waiting && ((waiting = false), click(), kv.put('cue/2', { b: 1 })));
  await undo.undo();
  assert.equal(kv.get('cue/2'), undefined, 'the edit that was waiting is the last one');
  kv.direct('cue/3', { made: 'by a backend' });
  await undo.created('cue/3');
  await undo.undo();
  assert.equal(kv.get('cue/3'), undefined);
});

test('a record made here stays when another one names it since; what named it before, or is part of the step, does not count', async () => {
  const store = [];
  const { kv, undo, click } = setup({}, { users: async (key) => store.filter((k) => kv.store.get(k)?.value.uses === key).map((k) => ({ key: k, revision: kv.store.get(k).revision })) });
  store.push('group/1', 'group/2', 'group/3');
  kv.direct('group/1', { uses: 'fixture/5' });
  click();
  await kv.put('fixture/5', { name: 'Spot' }, { create: true });
  assert.equal((await undo.undo()).clash, false);
  assert.equal(kv.get('fixture/5'), undefined);
  await undo.redo();
  click();
  kv.direct('group/2', { uses: 'fixture/5' });
  assert.equal((await undo.undo()).clash, true);
  assert.deepEqual(kv.get('fixture/5'), { name: 'Spot' });
  // Deleting it on purpose, again, is what the operator did.
  await kv.delete('fixture/5');
  await undo.undo();
  kv.direct('group/2', { uses: 'fixture/5', n: 1 });
  assert.equal((await undo.redo()).clash, false);
  assert.equal(kv.get('fixture/5'), undefined);

  kv.direct('group/3', { uses: 'nothing' });
  click();
  await Promise.all([kv.put('fixture/6', { name: 'Wash' }, { create: true }), kv.put('group/3', { uses: 'fixture/6' })]);
  assert.equal((await undo.undo()).clash, false);
  assert.deepEqual([kv.get('fixture/6'), kv.get('group/3')], [undefined, { uses: 'nothing' }]);
});

test('what is no record is taken back by its own request, and done again by the reverse of that', async () => {
  const { kv, undo, click } = setup();
  const log = [];
  let answer = () => {};
  const action = (what, back) => ({ title: 'Song', send: async () => (answer(), log.push(back), action(back, what)) });
  await kv.put('cue/1', { name: 'A' });
  click();
  undo.did(action('delete', 'restore'));
  assert.deepEqual(undo.next(true), [{ title: 'Song' }]);
  assert.deepEqual((await undo.undo()).changes, [{ title: 'Song' }]);
  await undo.redo();
  await undo.undo();
  assert.deepEqual(log, ['restore', 'delete', 'restore']);
  assert.equal(undo.next(true)[0].key, 'cue/1');
  await undo.redo();

  const refuse = (more) => (answer = () => { throw Object.assign(new Error('no'), more); });
  refuse({ code: 'timeout' });
  assert.equal((await undo.undo()).error.code, 'timeout');
  assert.deepEqual(undo.next(true), [{ title: 'Song' }], 'nobody answered: it stays');
  refuse({ status: 412, code: 'failed' }); // the file is another version (public/files.js)
  assert.equal((await undo.undo()).clash, true);
  assert.equal(undo.next(true)[0].key, 'cue/1');
  undo.did(action('delete', 'restore'));
  refuse({ code: 'invalid' });
  assert.equal((await undo.undo()).error.code, 'invalid');
  assert.equal(undo.next(true)[0].key, 'cue/1', 'refused for good: not kept');
});
