// New song formats through the library backend: upload, load, edit in their format, and rename.
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { startHub, until } from '../../../test/helpers/browser-harness.mjs';

const FILES = {
  'Grace.cho': '{title: Amazing Grace}\n{start_of_verse}\n[G]Amazing grace\n{end_of_verse}\n\n{start_of_chorus}\n[C]Sing\n{end_of_chorus}\n',
  'Nearer.sng': '#Title=Nearer\n---\nVerse 1\nNearer my God\n---\nChorus\nSing\n',
  'Easy.xml': '<Easylides><Item><Title1>Easy</Title1><Contents>[Verse 1]\nEasy line</Contents></Item></Easylides>',
  'Quelea.xml': '<song><title>Quelea</title><lyrics><section title="Verse 1"><lyrics>Quelea line</lyrics></section></lyrics></song>',
  'View.xml': '<songDB><song><name>View</name><slide><![CDATA[View line<BR>second]]></slide></song></songDB>',
  'Psalm.vpc': '{Songs:[{Text:"Psalm",Verses:[{Text:"Psalm line<br>second"}],Sequence:"V"}]}',
  'Shout.ssc': '<MediaShout5_Document><Cues><Cue><Title>Shout</Title><Content><Element><Text>Shout line</Text></Element></Content></Cue></Cues></MediaShout5_Document>',
};

test('songs in other formats upload, load, edit and rename', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ prefix: 'studio-song-formats-' });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'lyrics' });
  for (const [name, text] of Object.entries(FILES)) {
    const r = await bus.request('lyrics/@upload', { folder: 'Mixed', name, text });
    assert.equal(r.path, `Mixed/${name}`);
  }
  const songs = await bus.request('lyrics/@folder', 'Mixed');
  assert.deepEqual(songs.map((s) => s.title).sort(), ['Easy', 'Grace', 'Nearer', 'Psalm', 'Quelea', 'Shout', 'View']);

  // ChordPro is edited as itself; the others as their verses and save back in their format.
  const cho = await bus.request('lyrics/@open', { path: 'Mixed/Grace.cho' });
  assert.equal(cho.format, 'chordpro');
  assert.match(cho.text, /\{title: Amazing Grace\}/);
  const sng = await bus.request('lyrics/@open', { path: 'Mixed/Nearer.sng' });
  assert.deepEqual([sng.title, sng.format], ['Nearer', 'text']);
  assert.equal(sng.text, '[Verse 1]\nNearer my God\n\n[Chorus]\nSing\n');
  await bus.request('lyrics/@save', { path: 'Mixed/Nearer.sng', text: sng.text.replace('God', 'GOD'), base: sng.base });
  const saved = await fsp.readFile(path.join(hub.home, 'files', 'lyrics', 'songs', 'Mixed', 'Nearer.sng'), 'utf8');
  assert.match(saved, /#Title=Nearer/);
  assert.match(saved, /Nearer my GOD/);

  // Loading gives the format and sections; renaming a title changes the file and its name.
  await bus.kv.put('lyrics/song', 'Mixed/Psalm.vpc');
  await until(async () => (await bus.kv.fetch('lyrics/current'))?.path === 'Mixed/Psalm.vpc', { what: 'loaded' });
  const current = await bus.kv.fetch('lyrics/current');
  assert.equal(current.format, 'videopsalm');
  assert.deepEqual(current.sections.map((s) => s.text), ['Psalm line\nsecond']);
  const renamed = await bus.request('lyrics/@rename', { path: 'Mixed/Psalm.vpc', title: 'Psalm Two' });
  assert.equal(renamed.path, 'Mixed/Psalm Two.vpc');
  assert.equal((await bus.kv.fetch('lyrics/current')).title, 'Psalm Two');
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Mixed/Psalm Two.vpc');
  assert.deepEqual((await bus.request('lyrics/@search', { q: 'easy line' })).results[0]?.path, 'Mixed/Easy.xml');
});
