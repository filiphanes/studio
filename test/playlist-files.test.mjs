/** Playlist files: M3U and rundown files read and loaded as one list, and how long it lasts. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isM3uFile, parseM3u, resolveUrl } from '../public/m3u.js';
import { parseRundown, serializeRundown, wayInto } from '../public/rundown-format.js';
import { loadPlaylist, playlistSeconds, playlistTitle } from '../public/sequence.js';

test('M3U: lengths, titles, comments, Windows lines and a byte order mark', () => {
  const text = '\uFEFF#EXTM3U\r\n#EXTINF:8,Welcome, all\r\nwelcome.jpg\r\n\r\n# a comment\r\n#EXTINF:-1 tvg-id="x",Intro\r\nclips/intro.mp4\r\n#EXTINF:42.5\r\nhttps://cdn.example/a.mp4?x=1\r\n/files/b.png\r\n';
  assert.deepEqual(parseM3u(text, '/files/media/show.m3u'), [
    { url: '/files/media/welcome.jpg', title: 'Welcome, all', duration: 8 },
    { url: '/files/media/clips/intro.mp4', title: 'Intro', duration: null },
    { url: 'https://cdn.example/a.mp4?x=1', title: '', duration: 42.5 },
    { url: '/files/b.png', title: '', duration: null },
  ]);
  for (const nothing of ['', null, undefined, '#EXTM3U\n#EXTINF:3,No file']) assert.deepEqual(parseM3u(nothing), []);
  assert.equal(resolveUrl('../x.png', '/files/a/b.m3u'), '/files/x.png');
});

test('files by their names', () => {
  for (const name of ['a.m3u', 'A.M3U8', '/files/x/a.m3u?v=2']) assert.equal(isM3uFile(name), true, name);
  for (const name of ['a.mp4', 'm3u.txt', '']) assert.equal(isM3uFile(name), false, name);
  assert.deepEqual(['a.m3u8', 'b.rundown.json', 'c.txt', null].map(playlistTitle), ['a', 'b', 'c.txt', '']);
});

test('a rundown file of version 1 had milliseconds: read in seconds, and written so', () => {
  const old = { format: 'studio.rundown', version: 1, id: 'show', name: 'Show', transitionDuration: 1500, items: [
    { id: 'a', actions: [], continue: 'follow', postWait: 250, duration: 30, hold: 7 },
    { id: 'b', actions: [], transitionDuration: 1084, fadeIn: 0, fadeOut: 2000 },
  ] };
  const now = { id: 'show', name: 'Show', transitionDuration: 1.5, items: [
    { id: 'a', actions: [], continue: 'follow', postWait: 0.25, duration: 30, hold: 7 }, // these two were seconds
    { id: 'b', actions: [], transitionDuration: 1.084, fadeIn: 0, fadeOut: 2 },
  ] };
  assert.deepEqual(parseRundown(JSON.stringify(old)), now);
  assert.equal(JSON.parse(serializeRundown(now)).version, 2);
  assert.deepEqual(parseRundown(serializeRundown(now)), now, 'converted once');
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
  assert.deepEqual(await loadPlaylist('/p/a.m3u', { fetch }), [{ url: '/p/a.jpg', title: 'A', duration: 3 }]);
  assert.deepEqual((await loadPlaylist('/p/b.rundown.json', { fetch })).map((x) => x.url), ['/p/x.png'], 'only what is seen, and is on');
  await assert.rejects(loadPlaylist('/p/bad.rundown.json', { fetch }), /not a rundown file/);
  await assert.rejects(loadPlaylist('/p/none.m3u', { fetch }), /404/);
});

test('how long a playlist lasts: its items’ own lengths, the file’s, or a picture’s default', async () => {
  const items = [{ url: 'a.png' }, { url: 'b.mp4' }, { url: 'c.mp4' }, { url: 'd.mp4', duration: 4 }, { url: 'e.mp4', follow: 0 }];
  const probe = async (url) => { if (url === 'c.mp4') throw new Error('unreadable'); return 12; };
  assert.equal(await playlistSeconds(items, { probe }), 5 + 12 + 5 + 4 + 0);
  assert.equal(await playlistSeconds([{ url: 'a.png', duration: 2 }, { url: 'b.png', hold: true }]), 0, 'one that waits has no end');
});
