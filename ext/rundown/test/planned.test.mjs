import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimeOfDay } from '../../../public/schema-form.js';
import { nextPlanned, plannedCues } from '../planned.js';

const at = (y, mo, d, h = 0, m = 0, s = 0) => new Date(y, mo - 1, d, h, m, s).getTime();
const list = (cues, fields = {}) => ({ id: 'l', items: cues.map((c, i) => ({ id: `c${i}`, ...c })), ...fields });

test('planned: without a date a time comes every day, today or tomorrow', () => {
  const l = list([{ plannedTime: '09:55' }, {}, { plannedTime: '10:00:30' }, { plannedTime: '11:00', enabled: false }]);
  assert.deepEqual(plannedCues(l, at(2026, 12, 27, 9, 57)), [
    { id: 'c0', index: 0, at: at(2026, 12, 28, 9, 55) },
    { id: 'c2', index: 2, at: at(2026, 12, 27, 10, 0, 30) },
  ]);
});

test('planned: a dated list runs on its day only, and goes on past midnight', () => {
  const l = list([{ plannedTime: '22:00' }, { plannedTime: '23:59' }, { plannedTime: '00:00' }, { plannedTime: '00:30' }], { date: '2026-12-31' });
  assert.deepEqual(plannedCues(l, at(2026, 12, 20)).map((c) => c.at), [at(2026, 12, 31, 22), at(2026, 12, 31, 23, 59), at(2027, 1, 1), at(2027, 1, 1, 0, 30)]);
  assert.deepEqual(plannedCues(l, at(2027, 1, 1, 0, 10)).map((c) => c.id), ['c3']);
  assert.deepEqual(plannedCues(l, at(2027, 1, 2)), []);
});

test('planned: the next is the earliest one ahead of the playhead; a looping list has none behind it', () => {
  const l = list([{ plannedTime: '10:00' }, { plannedTime: '10:05' }, { plannedTime: '10:05' }]);
  const from = at(2026, 12, 27, 9);
  assert.equal(nextPlanned(l, { from }).id, 'c0');
  assert.equal(nextPlanned(l, { from, cur: 0 }).id, 'c1', 'the first in the list of two at one time');
  assert.equal(nextPlanned(l, { from, cur: 0, done: (c) => c.id === 'c1' }).id, 'c2');
  assert.equal(nextPlanned(l, { from, cur: 2 }), null, 'fired early by hand: not again');
  assert.equal(nextPlanned({ ...l, loop: true }, { from, cur: 2 }).id, 'c0');
  assert.equal(nextPlanned(list([{ plannedTime: 'soon' }, {}]), { from }), null);
});

test('planned: a time of day as an operator types it', () => {
  for (const [text, time] of [['9:55', '09:55'], ['9.55', '09:55'], ['955', '09:55'], ['1830', '18:30'], ['18', '18:00'], ['18:30:15', '18:30:15'], ['9:55:00', '09:55'], [' ', '']]) assert.equal(parseTimeOfDay(text), time, text);
  for (const text of ['24:00', '9:60', '9:5', 'noon', '10:00:61']) assert.equal(parseTimeOfDay(text), null, text);
});
