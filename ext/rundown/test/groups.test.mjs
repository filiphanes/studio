/** Groups without a hub (groups.js, store.js):  node --test ext/rundown/test/groups.test.mjs */
import assert from 'node:assert/strict';
import test from 'node:test';
import { sequenceOf } from '../../../public/sequence.js';
import { lengthIn, nextIndex, seek, subcueFrom } from '../groups.js';
import { nextPlanned } from '../planned.js';
import { arrange, assemble, placeIn, split } from '../store.js';

const ids = (items) => items.map((x) => x.id).join(' ');
const list = (group, more = {}) => ({
  items: [{ id: 'a' }, { id: 'g', group, ...more }, { id: 'g1', parent: 'g' }, { id: 'g2', parent: 'g', enabled: false }, { id: 'g3', parent: 'g' }, { id: 'z' }],
});
/** What GO after GO fires. */
const run = (l) => {
  const out = [];
  for (let at = -1; out.length < 10 && (at = nextIndex(l, at)) >= 0; ) out.push(l.items[at].id);
  return out.join(' ');
};

test('GO steps through a step group; it takes any other group as one cue', () => {
  assert.equal(run(list('step')), 'a g1 g3 z');
  assert.equal(run(list('playlist')), 'a g z');
  assert.equal(run(list('together')), 'a g z');
  assert.equal(run(list('step', { enabled: false })), 'a z', 'a group that is off takes its subcues along');
  assert.equal(run({ items: [{ id: 'g', group: 'step' }, { id: 'z' }] }), 'g z', 'an empty group is a note');
  assert.equal(list('step').items[seek(list('step').items, 5, -1)].id, 'g3', 'back goes into the group');
  assert.equal(nextIndex(list('playlist'), 4), 5, 'from a subcue taken by hand');
});

test('a playing group goes over what is off, round the end only when it loops', () => {
  const { items } = list('playlist');
  const next = (from, delta, loop) => subcueFrom(items, { ...items[1], loop }, from, delta)?.id ?? null;
  assert.deepEqual([next(-1, 1), next(0, 1), next(2, 1), next(0, -1)], ['g1', 'g3', null, null]);
  assert.deepEqual([next(2, 1, true), next(0, -1, true)], ['g1', 'g3']);
  assert.deepEqual([lengthIn({ hold: 8 }, {}, 'image'), lengthIn({}, {}, 'image'), lengthIn({ hold: 8 }, { duration: 2 }), lengthIn({}, {}, 'video'), lengthIn({}, {}, 'video', 12)], [8, 5, 2, null, 12]);
});

test('subcues follow their group, by order among themselves; a group moves with one write', () => {
  const cues = [{ id: 'z', order: 3 }, { id: 'g2', order: 2, parent: 'g' }, { id: 'g', order: 2, group: 'step' }, { id: 'g1', order: 1, parent: 'g' }, { id: 'a', order: 1 }];
  assert.equal(ids(arrange(cues)), 'a g g1 g2 z');
  const moved = cues.map((x) => (x.id === 'g' ? { ...x, order: placeIn(arrange(cues).filter((c) => c.id !== 'g'), x, 5).order } : x));
  assert.equal(ids(arrange(moved)), 'a z g g1 g2');
  assert.equal(ids(arrange(cues.filter((x) => x.id !== 'g'))), 'a z', 'a deleted group is gone with its subcues at once');
  assert.deepEqual(arrange(cues.map((x) => (x.id === 'g' ? { id: 'g', order: 2 } : x))).map((x) => x.parent), Array(5).fill(undefined), 'no group any more: its subcues are cues of the list');
  // Between 1 and 2 of the group; numbers used elsewhere in the list do not matter.
  assert.deepEqual(placeIn(arrange(cues), { parent: 'g' }, 3), { order: 1.5, moved: [] });
  const full = [{ id: 'x', order: 1 }, { id: 'y', order: 1 }];
  assert.deepEqual(placeIn(full, {}, 1), { order: 1.5, moved: [{ id: 'y', order: 2 }] });
});

test('a list with groups goes to its keys and back; a parent that is not there is dropped', () => {
  const rec = { id: 'show', name: 'Show', items: [{ id: 'g', group: 'playlist', loop: true }, { id: 'g1', parent: 'g' }, { id: 'lost', parent: 'nobody' }, { id: 'in', parent: 'g', group: 'step' }] };
  const [[, fields], ...cues] = split(rec);
  const back = assemble('show', fields, cues.map(([key, value]) => [key.split('/').at(-1), value]));
  assert.deepEqual(back.items.map(({ id, parent, group }) => [id, parent, group]), [['g', undefined, 'playlist'], ['g1', 'g', undefined], ['in', 'g', undefined], ['lost', undefined, undefined]]);
});

test('planned cues of a group that is off do not go', () => {
  const items = (enabled) => [{ id: 'g', group: 'step', enabled }, { id: 'g1', parent: 'g', plannedTime: '12:00' }];
  assert.equal(nextPlanned({ items: items(true) }, { from: Date.now() })?.id, 'g1');
  assert.equal(nextPlanned({ items: items(false) }, { from: Date.now() }), null);
});

test('a graphic that plays the file goes through a group as the group says', () => {
  const pic = (id, more) => ({ id, media: `/files/ograf/media/${id}.png`, ...more });
  const seq = sequenceOf({ items: [{ id: 'g', group: 'playlist', hold: 8 }, pic('a', { parent: 'g' }), pic('b', { parent: 'g', duration: 3 }), { id: 'h', group: 'playlist', enabled: false }, pic('c', { parent: 'h' }), pic('d')] });
  assert.deepEqual(seq.items.map((x) => [x.duration, x.hold]), [[8, false], [3, false], [null, true]]);
});
