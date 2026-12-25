// Editing songs on a real hub: lyrics/@open and @save, what a save refuses, songs that keep their format, and the
// verse on air following an edit made here or by another program.
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const XML = `<?xml version='1.0' encoding='UTF-8'?>
<song xmlns="http://openlyrics.info/namespace/2009/song"><properties><titles><title>Víno</title></titles><verseOrder>v1 c1 v1</verseOrder><authors><author>N. N.</author></authors></properties>
<lyrics><verse name="v1"><lines>prvý<br/>riadok</lines></verse><verse name="c1"><lines>refrén</lines></verse></lyrics></song>`;

test('songs are edited in their format, and the verse on air follows', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    prefix: 'studio-song-edit-',
    setup: async (home) => {
      const dir = path.join(home, 'files', 'lyrics', 'songs', 'Set');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'Grace.txt'), '[V1]\nAmazing grace\n\n[V2]\nHow swet the sound\n\n[V1]\n');
      await fsp.writeFile(path.join(dir, 'Other.txt'), 'other song\n');
      await fsp.writeFile(path.join(dir, 'Web.txt'), '<p>web line</p>\n\n<h2>Chorus</h2>\n<p>sing<br>it</p>\n');
      await fsp.writeFile(path.join(dir, 'Vino (N. N.).xml'), XML);
      const slides = [{ notes: 'intro' }, { text: 'sung' }];
      await fsp.writeFile(path.join(dir, 'Framed.json'), JSON.stringify({ presentation: { id: { name: 'Framed' }, groups: [{ name: '', slides }] } }));
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const dir = path.join(hub.home, 'files', 'lyrics', 'songs', 'Set');
  const file = (name) => fsp.readFile(path.join(dir, name), 'utf8');
  const running = (id) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: id });
  await until(() => bus.status === 'online', { what: 'bus' });
  await running('lyrics');
  await until(async () => (await bus.request('lyrics/@folder', 'Set')).length === 5, { what: 'the library' });

  const open = (name, more = {}) => bus.request('lyrics/@open', { path: `Set/${name}`, ...more });
  const save = (name, text, base, more = {}) => bus.request('lyrics/@save', { path: `Set/${name}`, text, base, ...more });
  const live = async (want, what) => {
    let last;
    await until(async () => ((last = await bus.kv.fetch('lyrics/live')), Object.entries(want).every(([k, v]) => last?.[k] === v)), { timeout: 6000, what }).catch((err) => {
      throw new Error(`${err.message}: ${JSON.stringify(last)}`);
    });
  };
  const refused = (promise, code) => assert.rejects(promise, (err) => (assert.equal(err.code, code, err.message), true));

  // A typo in the verse on air is on the screen at once; the song keeps its place, blanked or not.
  await bus.kv.put('lyrics/song', 'Set/Grace.txt');
  await bus.kv.put('lyrics/index', 2);
  await live({ text: 'How swet the sound', count: 3, visible: true }, 'the verse on air');
  const first = await open('Grace.txt');
  assert.equal(first.text, '[V1]\nAmazing grace\n\n[V2]\nHow swet the sound\n\n[V1]\n');
  const saved = await save('Grace.txt', first.text.replace('swet', 'sweet'), first.base);
  assert.equal(saved.verses, 3, 'the empty [V1] repeats the verse');
  await live({ text: 'How sweet the sound', index: 2, visible: true }, 'the fix on air');
  assert.deepEqual((await bus.kv.fetch('lyrics/current')).sections, [{ name: 'V1', text: 'Amazing grace' }, { name: 'V2', text: 'How sweet the sound' }, { name: 'V1', text: 'Amazing grace' }]);

  // A save from an older file, or of a song that is there already, is refused and changes nothing; `force` saves.
  await refused(save('Grace.txt', 'mine', first.base), 'exists');
  await refused(save('Other.txt', 'mine', null), 'exists');
  await refused(save('Gone.txt', 'mine', first.base), 'not-found');
  await refused(save('Grace.txt', '[only a name]', saved.base), 'invalid');
  assert.match(await file('Grace.txt'), /sweet/);
  for (const bad of ['../Grace.txt', '.hidden.txt', 'a\\b.txt', 'none.exe', '']) await assert.rejects(save(bad, 'x', null), bad);
  assert.equal((await fsp.readdir(path.join(hub.home, 'files', 'lyrics'))).sort().join(), 'lists,songs');

  // Also while blanked: a verse inserted above moves the place, not the words.
  await bus.kv.put('lyrics/blank', true);
  const moved = await save('Grace.txt', 'new first\n\n[V1]\nAmazing grace\n\n[V2]\nHow sweet the sound!\n', saved.base);
  await live({ path: 'Set/Grace.txt', index: 3, count: 3, text: 'How sweet the sound!', blank: true }, 'the verse followed');

  // Loading the song on air again keeps its verse; another song starts at its empty slide, and NEXT takes verse 1.
  await bus.kv.put('lyrics/song', 'Set/Grace.txt');
  await live({ path: 'Set/Grace.txt', index: 3, blank: true }, 'the same song keeps its verse');
  await bus.kv.put('lyrics/song', 'Set/Other.txt');
  await live({ path: 'Set/Other.txt', index: 0, text: '', visible: false, blank: false }, 'the empty slide of the other song');
  assert.equal(await bus.kv.fetch('lyrics/index'), 0);
  await bus.request('lyrics/@command/next');
  await live({ path: 'Set/Other.txt', index: 1, visible: true }, 'NEXT takes its first verse');

  // Slide 0 of a song that starts with an empty section of its own is that section: verse 1 is the one after it.
  await bus.kv.put('lyrics/song', 'Set/Framed.json');
  await live({ path: 'Set/Framed.json', index: 0, count: 1, text: '', visible: false }, 'its own empty slide');
  await bus.request('lyrics/@command/next');
  await live({ index: 1, text: 'sung', visible: true }, 'NEXT takes its first words');
  await bus.request('lyrics/@command/next');
  await live({ index: 2, text: '', visible: false }, 'the end slide');
  await bus.request('lyrics/@command/next');
  await live({ index: 2 }, 'nothing after the end');

  // A verse removed while it is on air stays on the screen; NEXT goes on from its place.
  await bus.kv.put('lyrics/song', 'Set/Grace.txt');
  await bus.kv.put('lyrics/index', 2);
  await live({ text: 'Amazing grace', blank: false }, 'the second verse on air');
  await save('Grace.txt', 'new first\n\n[V2]\nHow sweet the sound!\n', moved.base);
  await live({ text: 'Amazing grace', index: 1, count: 2, visible: true }, 'the removed verse still on the screen');
  await bus.request('lyrics/@command/next');
  await live({ text: 'How sweet the sound!', index: 2 }, 'NEXT');

  // Another program changes the file: the loaded song and the verse on air follow.
  await fsp.writeFile(path.join(dir, 'Grace.txt'), 'new first\n\n[V2]\nHow sweet the sounds\n');
  await live({ text: 'How sweet the sounds', index: 2 }, 'the change on disk');

  // A song in another format is edited as text and keeps its file and format; the verse on air follows here too.
  await bus.kv.put('lyrics/song', 'Set/Vino (N. N.).xml');
  await bus.kv.put('lyrics/index', 2);
  await live({ title: 'Víno', text: 'refrén' }, 'the XML song on air');
  const xml = await open('Vino (N. N.).xml');
  assert.deepEqual([xml.title, xml.format, xml.text], ['Víno', 'text', '[V1]\nprvý\nriadok\n\n[C1]\nrefrén\n\n[V1]\n']);
  const vino = await save('Vino (N. N.).xml', `${xml.text.replace('refrén', 'refrén opravený')}\n[Most]\nmost\n`, xml.base);
  assert.deepEqual([vino.path, vino.title, vino.verses], ['Set/Vino (N. N.).xml', 'Víno', 4]);
  assert.match(vino.text, /\[B1\]\nmost/, 'the name as the format has it');
  await live({ path: 'Set/Vino (N. N.).xml', title: 'Víno', text: 'refrén opravený', index: 2, count: 4 }, 'the fix on air');
  const written = await file('Vino (N. N.).xml');
  assert.match(written, /<author>N\. N\.<\/author>/);
  assert.match(written, /<verseOrder>v1 c1 v1 b1<\/verseOrder>/);
  assert.equal(vino.base, (await open('Vino (N. N.).xml')).base);

  // A new title from the editor: in the file, in its name, on air and in what is loaded.
  const retitle = (name, title, more = {}) => bus.request('lyrics/@rename', { path: `Set/${name}`, title, ...more });
  const wine = await retitle('Vino (N. N.).xml', ' Nové víno ');
  assert.deepEqual([wine.path, wine.from, wine.title, wine.was, wine.text], ['Set/Nové víno (N. N.).xml', 'Set/Vino (N. N.).xml', 'Nové víno', vino.base, vino.text]);
  assert.equal(await file('Nové víno (N. N.).xml'), written.replace('<title>Víno<', '<title>Nové víno<'));
  await assert.rejects(file('Vino (N. N.).xml'));
  await live({ path: 'Set/Nové víno (N. N.).xml', title: 'Nové víno', text: 'refrén opravený', index: 2 }, 'the new title on air');
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Set/Nové víno (N. N.).xml');
  // Save and rename at once: one after the other, and the title may change where the file name does not.
  const [both, slash] = await Promise.all([save('Nové víno (N. N.).xml', wine.text.replace('most', 'Most'), wine.base), retitle('Nové víno (N. N.).xml', 'Ví/no')]);
  assert.deepEqual([slash.path, slash.was], ['Set/Ví_no (N. N.).xml', both.base]);
  assert.match(slash.text, /\nMost\n/);
  const colon = await retitle('Ví_no (N. N.).xml', 'Ví:no');
  assert.deepEqual([colon.path, colon.title, colon.base === slash.base], [slash.path, 'Ví:no', false]);
  await live({ path: slash.path, title: 'Ví:no' }, 'the title on air');
  assert.equal((await retitle('Ví_no (N. N.).xml', 'Víno')).path, 'Set/Víno (N. N.).xml');
  // Never over another song, or out of the folder; a song with no file yet only has its name checked.
  for (const title of ['Grace', '', '..', 'a/b']) await assert.rejects(retitle('Other.txt', title), undefined, title);
  await assert.rejects(retitle('Nothing.txt', 'Free'));
  await assert.rejects(retitle('Nothing.txt', 'Grace', { create: true }), /already there/);
  const free = await retitle('Nothing.txt', 'Free', { create: true });
  assert.deepEqual([free.path, free.base, free.was], ['Set/Free.txt', null, null]);
  await assert.rejects(file('Free.txt'));

  const web = await open('Web.txt');
  assert.equal(web.text, 'web line\n\n[Chorus]\nsing\nit\n');
  await save('Web.txt', web.text.replace('web', 'WEB'), web.base);
  assert.equal(await file('Web.txt'), '<p>WEB line</p>\n\n<h2>Chorus</h2>\n<p>sing<br>it</p>\n');
  await fsp.rm(path.join(dir, 'Víno (N. N.).xml'));
  await refused(save('Víno (N. N.).xml', vino.text, vino.base), 'not-found');
  assert.equal((await save('Víno (N. N.).xml', vino.text, vino.base, { force: true })).text, vino.text, 'deleted meanwhile, saved again');

  // A new song has no file until it is saved.
  await refused(open('New.txt'), 'not-found');
  assert.equal((await open('New.txt', { create: true })).base, null);
  await save('New.txt', 'fresh words', null);
  await wait(2200); // the watcher's own reindex
  assert.deepEqual((await bus.request('lyrics/@folder', 'Set')).map((s) => s.title).sort(), ['Framed', 'Grace', 'New', 'Other', 'Víno (N. N.)', 'Web']);
  assert.equal((await bus.request('lyrics/@search', { q: 'fresh' })).results[0]?.path, 'Set/New.txt');
  assert.doesNotMatch(hub.logs?.() ?? '', /lyrics.*(TypeError|ReferenceError)/);
});

test('every change of a song file says how it is taken back, and refuses when the file is another one by then', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    prefix: 'studio-song-undo-',
    setup: async (home) => {
      const dir = path.join(home, 'files', 'lyrics', 'songs', 'Set');
      await fsp.mkdir(path.join(dir, 'Deep'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'Grace.txt'), 'Amazing grace\r\n\r\nHow sweet\r\n');
      await fsp.writeFile(path.join(dir, 'Deep', 'Low.txt'), 'low\n');
      await fsp.writeFile(path.join(dir, 'Vino.xml'), XML);
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  const songs = path.join(hub.home, 'files', 'lyrics', 'songs');
  const file = (name) => fsp.readFile(path.join(songs, name), 'utf8').catch(() => null);
  const ask = (op, data) => bus.request(`lyrics/@${op}`, data);
  /** Sends what a reply says takes it back; its reply says how to do it again. */
  const turn = ({ undo }) => bus.request(undo.request, undo.data);
  const refused = (promise, code) => assert.rejects(promise, (err) => (assert.equal(err.code, code, err.message), true));
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'lyrics' });
  const listed = async () => (await ask('folder', 'Set')).map((s) => s.title).sort().join();
  await until(async () => (await listed()) === 'Grace,Vino', { what: 'the library' });

  // A save: the file as it was, to the byte.
  const raw = await file('Set/Grace.txt');
  const opened = await ask('open', { path: 'Set/Grace.txt' });
  const saved = await ask('save', { path: 'Set/Grace.txt', text: 'New words', base: opened.base });
  const back = await turn(saved);
  assert.equal(await file('Set/Grace.txt'), raw);
  const again = await turn(back);
  assert.equal(await file('Set/Grace.txt'), 'New words');
  await ask('save', { path: 'Set/Grace.txt', text: 'Theirs', force: true });
  await refused(turn(again), 'exists');
  assert.equal(await file('Set/Grace.txt'), 'Theirs');

  // A new song goes, and comes back; not while it is loaded, nor when somebody has written into it.
  const added = await ask('upload', { folder: 'Set', name: 'Added.txt', text: 'added' });
  const gone = await turn(added);
  assert.deepEqual([await file('Set/Added.txt'), await listed()], [null, 'Grace,Vino']);
  const here = await turn(gone);
  assert.deepEqual([await file('Set/Added.txt'), await listed()], ['added', 'Added,Grace,Vino']);
  await bus.kv.put('lyrics/song', 'Set/Added.txt');
  await refused(turn(here), 'busy');
  await bus.kv.put('lyrics/song', 'Set/Vino.xml');
  await bus.kv.put('lyrics/index', 0);
  await ask('upload', { folder: 'Set', name: 'Added.txt', text: 'more' });
  await refused(turn(here), 'exists');
  await ask('upload', { folder: 'Set', name: 'Other.txt', text: 'other' }).then(turn);

  // An upload over a song gives the old one back.
  await ask('upload', { folder: 'Set', name: 'Added.txt', text: 'over' }).then(turn);
  assert.equal(await file('Set/Added.txt'), 'more');

  // A title that is in the file too, and a plain rename; the loaded song follows.
  const retitled = await ask('rename', { path: 'Set/Vino.xml', title: 'Chlieb' });
  assert.match(await file('Set/Chlieb.xml'), /Chlieb/);
  const named = await turn(retitled);
  assert.deepEqual([await file('Set/Vino.xml'), await file('Set/Chlieb.xml')], [XML, null]);
  assert.equal(await bus.kv.fetch('lyrics/song'), 'Set/Vino.xml');
  await turn(named);
  assert.match(await file('Set/Chlieb.xml'), /Chlieb/);
  const folder = await ask('rename', { path: 'Set/Deep', name: 'Deeper' });
  await turn(folder);
  assert.equal(await file('Set/Deep/Low.txt'), 'low\n');

  // Deleted: a song, and a folder with its songs, which stays when something was added to it since.
  const deleted = await ask('delete', { path: 'Set/Grace.txt' });
  await ask('save', { path: 'Set/Grace.txt', text: 'another', base: null });
  await refused(turn(deleted), 'exists');
  await ask('delete', { path: 'Set/Grace.txt' });
  await turn(deleted);
  assert.equal(await file('Set/Grace.txt'), 'Theirs');
  await refused(turn(deleted), 'not-found');
  const set = await turn(await ask('delete', { path: 'Set/Deep' }));
  assert.equal(await file('Set/Deep/Low.txt'), 'low\n');
  assert.equal((await ask('folder', 'Set/Deep')).length, 1);
  await ask('upload', { folder: 'Set/Deep', name: 'b.txt', text: 'b' });
  await refused(turn(set), 'exists');
  await refused(ask('restore', { path: '../x.txt', raw: 'x', base: null }), 'failed');
});
