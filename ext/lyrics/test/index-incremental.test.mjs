// The song library's watcher updates songs by path: edits, additions, renames, deletions and an undo of a deletion
// update search without rebuilding the whole full-text index.
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

test('songs changed on disk are reindexed by path, not with a full rebuild', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    prefix: 'studio-lyrics-reindex-',
    setup: async (home) => {
      const dir = path.join(home, 'files', 'lyrics', 'songs', 'Set');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'Grace.txt'), 'Amazing grace\n\nHow sweet the sound\n');
      await fsp.writeFile(path.join(dir, 'Other.txt'), 'other song\n');
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const songs = path.join(hub.home, 'files', 'lyrics', 'songs');
  const search = async (q) => (await bus.request('lyrics/@search', { q })).results;
  const fullRebuilds = () => (hub.logs().match(/full-text index ready/g) ?? []).length;
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'lyrics' });
  await until(async () => (await search('amazing'))[0]?.path === 'Set/Grace.txt', { what: 'the initial index' });
  await until(() => fullRebuilds() === 1, { timeout: 5000, what: 'the initial full-text index log' });

  // Another program edits a song: only its text is read again, and the old words leave the index.
  await fsp.writeFile(path.join(songs, 'Set', 'Grace.txt'), 'A new phrase\n');
  await until(async () => (await search('phrase'))[0]?.path === 'Set/Grace.txt', { timeout: 8000, what: 'the external edit indexed' });
  assert.equal((await search('amazing')).length, 0, 'the old words are gone');

  // A save through the editor updates the song at once; the watcher later rescans just that file.
  const opened = await bus.request('lyrics/@open', { path: 'Set/Other.txt' });
  await bus.request('lyrics/@save', { path: 'Set/Other.txt', text: 'saved words', base: opened.base });
  await until(async () => (await search('saved words'))[0]?.path === 'Set/Other.txt', { what: 'the saved song indexed' });
  await wait(2000); // the watcher's own pass settles
  assert.equal(fullRebuilds(), 1, 'no full rebuild for an edit or a save');

  // A folder made, renamed and emptied by another program; discovery walks the folder, unchanged songs keep their text.
  await fsp.mkdir(path.join(songs, 'Set', 'Extra'), { recursive: true });
  await fsp.writeFile(path.join(songs, 'Set', 'Extra', 'Born.txt'), 'born again words\n');
  await until(async () => (await bus.request('lyrics/@folder', 'Set/Extra')).map((s) => s.title).join() === 'Born', { timeout: 8000, what: 'the new folder indexed' });
  assert.equal((await search('born again'))[0]?.path, 'Set/Extra/Born.txt');
  await fsp.rename(path.join(songs, 'Set', 'Extra'), path.join(songs, 'Set', 'Renamed'));
  await until(async () => (await search('born again'))[0]?.path === 'Set/Renamed/Born.txt', { timeout: 8000, what: 'the renamed folder indexed' });
  await fsp.rm(path.join(songs, 'Set', 'Renamed', 'Born.txt'));
  await until(async () => (await search('born again')).length === 0, { timeout: 8000, what: 'the deleted song dropped' });

  // A new spelling of the same name is one song, also where the disk takes both spellings for one file.
  await fsp.writeFile(path.join(songs, 'Set', 'žalm.txt'), 'psalm words\n');
  await until(async () => (await search('psalm words')).length === 1, { timeout: 8000, what: 'the song with an accent' });
  await fsp.rename(path.join(songs, 'Set', 'žalm.txt'), path.join(songs, 'Set', 'Žalm.txt'));
  await until(async () => (await search('psalm words')).some((s) => s.path === 'Set/Žalm.txt'), { timeout: 8000, what: 'the new spelling' });
  assert.deepEqual((await search('psalm words')).map((s) => s.path), ['Set/Žalm.txt'], 'the old spelling is gone');
  await fsp.writeFile(path.join(songs, 'Set', 'Žalm.txt'), 'hymn words\n');
  await until(async () => (await search('hymn words')).length === 1, { timeout: 8000, what: 'its edit' });
  assert.equal((await search('psalm words')).length, 0);

  // A folder replaced while a song beside it goes: the walk starts above both, and the folder's songs are still read again.
  await fsp.writeFile(path.join(songs, 'Loose.txt'), 'loose words\n');
  await until(async () => (await search('loose words')).length === 1, { timeout: 8000, what: 'the song beside the folder' });
  await fsp.cp(path.join(songs, 'Set'), path.join(hub.home, 'Set'), { recursive: true });
  await fsp.writeFile(path.join(hub.home, 'Set', 'Grace.txt'), 'replaced words\n');
  await fsp.rename(path.join(songs, 'Set'), path.join(hub.home, 'Set-old'));
  await fsp.rename(path.join(hub.home, 'Set'), path.join(songs, 'Set'));
  await fsp.rm(path.join(songs, 'Loose.txt'));
  await until(async () => (await search('loose words')).length === 0, { timeout: 8000, what: 'the song beside it dropped' });
  await until(async () => (await search('replaced words'))[0]?.path === 'Set/Grace.txt', { timeout: 4000, what: 'the replaced folder read again' });

  // Undoing a deletion rescans only that path too.
  const deleted = await bus.request('lyrics/@delete', { path: 'Set/Other.txt' });
  await bus.request('lyrics/@restore', { path: 'Set/Other.txt', trash: deleted.undo.data.trash });
  await until(async () => (await search('saved words'))[0]?.path === 'Set/Other.txt', { what: 'the restored song indexed' });
  await wait(2000);
  assert.equal(fullRebuilds(), 1, 'only the initial build was full');
});
