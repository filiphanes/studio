import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJournal, dayOf, parseJournal } from '../journal.js';
import { until } from '../../../test/helpers/browser-harness.mjs';

const T0 = new Date(2026, 11, 20, 23, 59, 0).getTime();
const verse = (index, more) => ({ time: T0 + index, key: 'lyrics/live', value: { index, updated: T0 + index }, revision: String(index), ...more });

function dirStore(dir) {
  return {
    async read(name) {
      try {
        return await fsp.readFile(path.join(dir, name), 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },
    async write(name, text) {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, name), text);
    },
  };
}

async function scratch(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-journal-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'journal');
  return { root, dir, store: dirStore(dir), read: async (day) => parseJournal(await fsp.readFile(path.join(dir, `${day}.jsonl`), 'utf8')) };
}
const settled = (journal, count) => until(() => journal.status.count === count, { interval: 5, what: `${count} entries` });

test('journal: writes changes only, and a restart goes on in the same file without repeating them', async (t) => {
  const { store, read } = await scratch(t);
  const now = () => T0;
  const day = dayOf(T0);
  assert.equal(day, '2026-12-20');

  const first = createJournal({ store, now });
  first.add(verse(1));
  first.add(verse(1, { revision: '9' })); // the owner wrote its key again: the same value
  first.add(verse(2));
  await first.stop();
  assert.deepEqual((await read(day)).map((e) => e.value.index), [1, 2]);

  const second = createJournal({ store, now });
  second.add(verse(2, { initial: true })); // still live at the restart
  second.add(verse(1)); // back to an earlier verse is a change
  await second.stop();
  assert.deepEqual((await read(day)).map((e) => e.value.index), [1, 2, 1]);
  assert.equal(second.status.count, 3);
});

test('journal: a line cut off by a power loss does not damage the next one', async (t) => {
  const { dir, store, read } = await scratch(t);
  await fsp.mkdir(dir);
  await fsp.writeFile(path.join(dir, `${dayOf(T0)}.jsonl`), `${JSON.stringify(verse(1))}\n{"time":17`);
  const journal = createJournal({ store, now: () => T0 });
  journal.add(verse(2));
  await journal.stop();
  assert.deepEqual((await read(dayOf(T0))).map((e) => e.value.index), [1, 2]);
});

test("journal: a new day's file starts with the state it needs", async (t) => {
  const { store, read } = await scratch(t);
  let clock = T0;
  const journal = createJournal({ store, now: () => clock });
  const song = { time: T0, key: 'lyrics/current', value: { title: 'A', sections: [{ text: 'x' }] }, revision: '1' };
  journal.add(song);
  await settled(journal, 1);
  clock += 2 * 60_000;
  journal.add(verse(3));
  await journal.stop();
  assert.deepEqual(await read('2026-12-21'), [{ ...song, initial: true }, verse(3)]);
});

test('journal: what cannot be written waits, is reported once, and is written when the disk works again', async (t) => {
  const { root, dir, store, read } = await scratch(t);
  await fsp.writeFile(dir, 'a file where the folder should be');
  const errors = [];
  const journal = createJournal({ store, now: () => T0, retryMs: 20, onError: (err) => errors.push(err) });
  journal.add(verse(1));
  await until(() => journal.status.error, { interval: 5, what: 'the failure' });
  journal.add(verse(2));
  await new Promise((r) => setTimeout(r, 100)); // several tries
  assert.equal(errors.length, 1);
  await fsp.rename(dir, path.join(root, 'moved'));
  await settled(journal, 2);
  assert.equal(journal.status.error, null);
  await journal.stop();
  assert.deepEqual((await read(dayOf(T0))).map((e) => e.value.index), [1, 2]);
});
