// Song libraries that are not one text file: SQLite databases become song models the upload turns into text songs.
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { importSongs } from '../importers.js';
import { toSections, toText } from '../format.js';

test('SQLite song libraries: SoftProjector, OpenLP and EasyWorship', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is not available');
    return;
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-importers-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const soft = path.join(dir, 'Songs.sps');
  let db = new DatabaseSync(soft);
  db.exec('CREATE TABLE Songs (title TEXT, number INTEGER, song_text TEXT)');
  db.prepare('INSERT INTO Songs VALUES (?,?,?)').run('Amazing Grace', 42, 'Verse\nLine one\nLine two\n\nChorus\nRefrain');
  db.close();
  let songs = await importSongs(await fsp.readFile(soft), 'Songs.sps');
  assert.equal(songs[0].title, 'Amazing Grace');
  assert.equal(toText(toSections(songs[0])), '[Verse]\nLine one\nLine two\n\n[Chorus]\nRefrain\n');

  const openlp = path.join(dir, 'OpenLP.sqlite');
  db = new DatabaseSync(openlp);
  db.exec('CREATE TABLE songs (title TEXT, alternate_title TEXT, lyrics TEXT)');
  db.prepare('INSERT INTO songs VALUES (?,?,?)').run(
    'OpenLP Song',
    '',
    '<song><lyrics><verse type="v" label="1"><![CDATA[Amazing [G]grace<br/>how sweet]]></verse><verse type="c" label="1"><![CDATA[Sing]]></verse></lyrics></song>',
  );
  db.close();
  songs = await importSongs(await fsp.readFile(openlp), 'OpenLP.sqlite');
  assert.equal(songs[0].title, 'OpenLP Song');
  assert.deepEqual(toSections(songs[0]).map((s) => [s.name, s.text]), [['V1', 'Amazing grace\nhow sweet'], ['C1', 'Sing']]);

  const ew = path.join(dir, 'SongWords.db');
  db = new DatabaseSync(ew);
  db.exec('CREATE TABLE song (title TEXT); CREATE TABLE word (song_id INTEGER, words TEXT)');
  db.prepare('INSERT INTO song VALUES (?)').run('Easy Song');
  db.prepare('INSERT INTO word VALUES (?,?)').run(
    1,
    '{\\pard\\f0 Verse 1\\par}{\\pard\\f0 first line\\par}{\\pard\\f0 second line\\par}{\\pard sdslidemarker\\par}{\\pard Chorus\\par}{\\pard refrain\\par}',
  );
  db.close();
  songs = await importSongs(await fsp.readFile(ew), 'SongWords.db');
  assert.equal(songs[0].title, 'Easy Song');
  assert.deepEqual(toSections(songs[0]).map((s) => [s.name, s.text]), [['Verse 1', 'first line\nsecond line'], ['Chorus', 'refrain']]);
});
