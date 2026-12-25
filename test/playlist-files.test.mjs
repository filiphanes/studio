/** Playlist files: M3U and rundown files read, written and loaded as one sequence, and where its timeline is. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isM3uFile, parseM3u, resolveUrl, serializeM3u } from '../public/m3u.js';
import { parseRundown, serializeRundown, wayInto } from '../public/rundown-format.js';
import { isPlaylistFile, itemDurations, loadSequence, playlistSeconds, playlistTitle, positionAt } from '../public/sequence.js';

test('M3U: lengths, titles, comments, Windows lines and a byte order mark', () => {
  const text = '\uFEFF#EXTM3U\r\n#EXTINF:8,Welcome, all\r\nwelcome.jpg\r\n\r\n# a comment\r\n#EXTINF:-1 tvg-id="x",Intro\r\nclips/intro.mp4\r\n#EXTINF:42.5\r\nhttps://cdn.example/a.mp4?x=1\r\n/files/b.png\r\n';
  assert.deepEqual(parseM3u(text, '/files/media/show.m3u'), [
    { url: '/files/media/welcome.jpg', title: 'Welcome, all', duration: 8 },
    { url: '/files/media/clips/intro.mp4', title: 'Intro', duration: null },
    { url: 'https://cdn.example/a.mp4?x=1', title: '', duration: 42.5 },
    { url: '/files/b.png', title: '', duration: null },
  ]);
  for (const nothing of ['', null, undefined, '#EXTM3U\n#EXTINF:3,No file']) assert.deepEqual(parseM3u(nothing), []);
});

test('M3U: what is written reads the same, relative and readable in its own folder', () => {
  const at = '/files/media/show.m3u';
  const items = [
    { url: '/files/media/P%C3%ADsne/a%20b.jpg', title: 'Two\nlines', duration: 1.23456 },
    { url: '/files/other/c.mp4', title: '', duration: 0 },
    { url: 'https://cdn.example/d.mp4', title: 'D', duration: null },
    { url: '  ' },
    null,
  ];
  const text = serializeM3u(items, at);
  assert.equal(text, '#EXTM3U\n#EXTINF:1.235,Two lines\nPísne/a b.jpg\n#EXTINF:-1,\n/files/other/c.mp4\n#EXTINF:-1,D\nhttps://cdn.example/d.mp4\n');
  const back = parseM3u(text, at);
  assert.deepEqual(back.map((x) => x.url), items.slice(0, 3).map((x) => x.url));
  assert.equal(serializeM3u(back, at), text);
  assert.equal(serializeM3u(null), '#EXTM3U\n');
  assert.equal(resolveUrl('../x.png', '/files/a/b.m3u'), '/files/x.png');
});

test('files by their names', () => {
  for (const name of ['a.m3u', 'A.M3U8', '/files/x/a.m3u?v=2']) assert.equal(isM3uFile(name), true, name);
  for (const name of ['a.mp4', 'm3u.txt', '']) assert.equal(isM3uFile(name), false, name);
  assert.equal(isPlaylistFile('/files/rundown/show.rundown.json'), true);
  assert.equal(isPlaylistFile('show.json'), false);
  assert.deepEqual(['a.m3u8', 'b.rundown.json', 'c.txt', null].map(playlistTitle), ['a', 'b', 'c.txt', '']);
});

test('a rundown file: written and read back, and nothing else taken for one', () => {
  const record = { id: 'show', name: 'Show', items: [{ id: 'a', actions: [] }] };
  assert.deepEqual(parseRundown(`\uFEFF${serializeRundown({ ...record, format: 'other', version: 9 })}`), record, 'the header is the format’s own');
  for (const text of ['', '{', 'null', '[]', '{"items":{}}', '{"format":"other","items":[]}']) assert.equal(parseRundown(text), null, text);
  assert.deepEqual(wayInto({ transition: 'spin', transitionDuration: '' }, { transition: 'fade', transitionDuration: -5 }, { transition: 'cut', transitionDuration: 9 }), { transition: 'fade', transitionDuration: 0 });
});

test('a playlist is loaded by what it is; a missing or broken one says so', async () => {
  const files = { '/p/a.m3u': '#EXTINF:3,A\na.jpg\n', '/p/b.rundown.json': serializeRundown({ name: 'B', loop: true, items: [{ id: '1', media: 'x.png', duration: 2, continue: 'end' }, { id: '2', media: 'x.mp3' }, { id: '3', enabled: false, media: 'y.png' }] }), '/p/bad.rundown.json': '{}' };
  const fetch = async (url) => (url in files ? { ok: true, text: async () => files[url] } : { ok: false, status: 404, statusText: 'Not Found' });
  assert.deepEqual(await loadSequence('/p/a.m3u', { fetch }), { name: 'a', loop: null, transition: null, transitionDuration: null, items: [{ url: '/p/a.jpg', title: 'A', duration: 3 }] });
  const rundown = await loadSequence('/p/b.rundown.json', { fetch });
  assert.deepEqual([rundown.name, rundown.loop, rundown.items.map((x) => x.url)], ['B', true, ['/p/x.png']], 'only what is seen, and is on');
  await assert.rejects(loadSequence('/p/bad.rundown.json', { fetch }), /not a rundown file/);
  await assert.rejects(loadSequence('/p/none.m3u', { fetch }), /404/);
});

test('how long items last: their own, the file’s, or a picture’s default', async () => {
  const items = [{ url: 'a.png' }, { url: 'b.mp4' }, { url: 'c.mp4' }, { url: 'd.mp4', duration: 4 }, { url: 'e.mp4', follow: 0 }];
  const probe = async (url) => { if (url === 'c.mp4') throw new Error('unreadable'); return 12; };
  assert.deepEqual(await itemDurations(items, { imageSeconds: 7, probe }), [7, 12, 7, 4, 0.04]);
  assert.deepEqual(itemDurations(items, { imageSeconds: -1 }), [5, 5, 5, 4, 0.04], 'without a probe at once');
  assert.equal(await playlistSeconds([{ url: 'a.png', duration: 2 }, { url: 'b.png', duration: 3 }]), 5);
  assert.equal(await playlistSeconds([{ url: 'a.png', hold: true }]), 0, 'one that waits has no end');
});

test('a timeline: walked, wrapped, held at its end, and the same after days', () => {
  const lengths = [1, 2, 3];
  const at = (now, opts, anchor = { index: 0, at: 0 }) => { const p = positionAt(lengths, anchor, now, opts); return [p.index, p.offset, p.ended]; };
  assert.deepEqual(at(0), [0, 0, false]);
  assert.deepEqual(at(1000), [1, 0, false], 'the next one begins on the instant');
  assert.deepEqual(at(5999), [2, 2.999, false]);
  assert.deepEqual(at(6000), [0, 0, false]);
  assert.deepEqual(at(6000 * 100_000 + 1500), [1, 0.5, false]);
  assert.deepEqual(at(6000, { loop: false }), [2, 3, true]);
  assert.deepEqual(at(500, {}, { index: -1, at: 0 }), [2, 0.5, false], 'from the last');
  assert.deepEqual(at(500, { loop: false }, { index: 9, at: 0 }), [2, 0.5, false]);
  assert.deepEqual(at(500, {}, { index: 0, at: 900 }), [0, 0, false], 'one that is yet to begin');
  assert.equal(positionAt([Infinity], { at: 0 }, 1e9).end, null, 'one that waits');
  assert.equal(positionAt([], {}, 0), null);
});
