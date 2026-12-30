/**
 * The web in the Library's search, with a yt-dlp that answers from a list: Enter searches, a result can be listened to,
 * downloaded, taken on a channel and put into the Rundown. What it finds is this panel's own.
 *
 *   node test/run.mjs ext/media/test/library-online.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BIN, CHROME, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { readRundown } from '../../rundown/store.js';
import { FAKE_YTDLP } from './fake-ytdlp.mjs';

const skip = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)') || (process.platform === 'win32' && 'fake yt-dlp uses a POSIX shebang');

test('library: Enter searches the web, and a download is a media file', { timeout: 90_000, skip }, async (t) => {
  const tools = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-online-tools-'));
  t.after(() => fsp.rm(tools, { recursive: true, force: true }));
  await fsp.writeFile(path.join(tools, 'yt-dlp'), FAKE_YTDLP, { mode: 0o755 });
  await fsp.writeFile(path.join(tools, 'ffmpeg'), '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 });
  const { page, bus } = await startStation(t, {
    prefix: 'studio-library-online-',
    layout: 'panel.html?panel=shell/library&source=media/media',
    width: 900,
    height: 600,
    env: () => ({ STUDIO_YTDLP: path.join(tools, 'yt-dlp'), STUDIO_FFMPEG: path.join(tools, 'ffmpeg') }),
    seed: { 'config/ext/ograf': { enabled: true }, 'channel/media/program': { name: 'Program', kind: 'any', order: 0 }, 'rundown/list/show': { name: 'Show' }, 'rundown/active': 'show' },
    ready: (b) => Promise.all(['media', 'ograf', 'rundown'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: ext }))),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 15_000, interval: 50, what });
  const type = (text) => page.eval(`(() => { const i = document.querySelector('input[type=search]'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const row = (key) => `document.querySelector('[data-source="media/online"] .lib-item[data-id="youtube:${key}"]')`;
  const button = (key, act) => `${row(key)}.querySelector('[data-act="${act}"]')`;
  const names = `[...document.querySelectorAll('[data-source="media/online"] .lib-name')].map((e) => e.textContent).join()`;
  const [SONG, LIVE, BROKEN] = ['abc12345678', 'live1234567', 'fail1234567'];

  // Typing asks nobody on the web; Enter does, and so does the button that says what Enter does.
  await sees(`!!document.querySelector('.lib-crumb')`, 'the media folder');
  await type('test words');
  await sees(`document.querySelector('.lib-offer')?.textContent === 'Search YouTube for “test words”'`, 'the offer');
  await wait(300);
  assert.equal(await page.eval(names), '');
  await page.key('Enter');
  await sees(`${names} === 'Test Song,Live Now,Broken Song'`, 'the results');
  await sees(`document.querySelector('[data-source="media/pexels"] .sc-banner')?.textContent.includes('Pexels API key is not set')`, 'why Pexels was skipped');
  assert.doesNotMatch(await page.eval(`document.querySelector('[data-source="media/online"]')?.textContent ?? ''`), /Pexels API key/, 'the sections are apart');
  const acts = (key) => page.eval(`[...${row(key)}.querySelectorAll('.lib-act')].map((b) => b.dataset.act).join()`);
  assert.deepEqual([await acts(SONG), await acts(LIVE)], ['listen,audio,video', 'listen'], 'no + without a file, and no download of a live stream');
  assert.equal(await page.eval(`${row(SONG)}.querySelector('.lib-sub').textContent`), 'Test Channel · 2:05');
  assert.deepEqual((await bus.kv.keys('media/**')).filter((k) => /source|result/.test(k)), [], 'nobody else gets them');

  // Cards or rows, as the header says. A button is an icon: what it does is its tooltip.
  assert.equal(await page.eval(`[...${row(SONG)}.querySelectorAll('.lib-act')].map((b) => b.textContent + b.title).join()`), 'Listen,Download Audio,Download Video');
  const across = `(() => { const [a, b] = [${row(SONG)}, ${row(LIVE)}].map((e) => e.getBoundingClientRect()); return a.top === b.top; })()`;
  await sees(across, 'cards');
  await page.shot('library-online-cards');
  await page.eval(`document.querySelector('.tb-btn[title="Show as rows"]').click()`);
  await sees(`!${across}`, 'rows');
  await page.shot('library-online-rows');
  await page.eval(`document.querySelector('.tb-btn[title="Show as cards"]').click()`);
  await sees(across, 'cards again');

  // Listening plays here. The player stays the same one while downloads run, and goes with Stop.
  await page.eval(`${button(SONG, 'listen')}.click()`);
  await sees(`!!${row(SONG)}.querySelector('iframe')`, 'the player');
  await page.eval(`(() => {
    window.player = document.querySelector('.lib-item iframe');
    window.playerMoves = 0;
    new MutationObserver((records) => {
      for (const r of records) for (const n of [...r.removedNodes, ...r.addedNodes]) if (n.contains(window.player)) window.playerMoves++;
    }).observe(document.body, { childList: true, subtree: true });
  })()`);
  await page.eval(`${button(SONG, 'audio')}.click()`);
  await sees(`${button(SONG, 'audio')}.title === 'Audio: Play on Program' && !!${button(SONG, '+')}`, 'the downloaded sound');
  // A video is asked for in a quality first.
  const qualities = `[...document.querySelectorAll('.picker:popover-open .picker-item')]`;
  const pick = (label) => page.eval(`${qualities}.find((b) => b.textContent === '${label}').click()`);
  await page.eval(`${button(SONG, 'video')}.click()`);
  await sees(`${qualities}.map((b) => b.textContent).join() === '2160p (4K),1440p,1080p,720p,480p,360p'`, 'the qualities');
  await page.shot('library-online-quality');
  await pick('1080p');
  await sees(`${button(SONG, 'video')}.title === 'Video: Play on Program'`, 'the downloaded video');
  const bytes = (name) => page.eval(`fetch('/files/ograf/media/${encodeURIComponent('Test Channel - Test Song')}${name}').then((r) => r.text())`);
  assert.equal(await bytes('.mp4'), 'fake-video-bytes1080');
  // Once it is here, another quality is in the menu of the item.
  await page.eval(`${row(SONG)}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 }))`);
  await sees(`${qualities}.some((b) => b.textContent.startsWith('Download the video'))`, 'the menu of the item');
  await page.eval(`${qualities}.find((b) => b.textContent.startsWith('Download the video')).click()`);
  await sees(`${qualities}.some((b) => b.textContent === '360p')`, 'the qualities again');
  await pick('360p');
  await until(async () => (await bytes('%20(2).mp4')) === 'fake-video-bytes360', { what: 'the second file' });
  await page.eval(`${button(BROKEN, 'video')}.click()`);
  await sees(`${qualities}.some((b) => b.textContent === '480p')`, 'the qualities of the other');
  await pick('480p');
  await sees(`${row(BROKEN)}.querySelector('.lib-fault').textContent === 'Video unavailable' && ${button(BROKEN, 'video')}.title === 'Retry Video'`, 'the reason in the row');
  assert.equal(await page.eval(`document.querySelector('.lib-item iframe') === window.player && window.playerMoves === 0`), true, 'the player was left alone');
  await page.shot('library-online');
  await page.eval(`${button(SONG, 'listen')}.click()`);
  await sees(`!document.querySelector('.lib-item iframe')`, 'no player');

  // The file: on the channel, in the Rundown, and in the media folder like any other.
  const file = '/files/ograf/media/Test%20Channel%20-%20Test%20Song.mp3';
  await page.eval(`${button(SONG, 'audio')}.click()`);
  await until(async () => (await bus.kv.fetch('media/program/live').catch(() => null))?.file === file, { what: 'the sound on the channel' });
  await page.eval(`${button(SONG, '+')}.click()`);
  await until(async () => (await readRundown(bus.kv, 'show')).items[0]?.actions[0].value === file.replace('.mp3', '%20(2).mp4'), { what: 'the cue, of the last video' });
  await type('');
  await sees(`[...document.querySelectorAll('.lib-item')].some((e) => e.dataset.id === 'media/Test Channel - Test Song.mp3' && e.classList.contains('is-live'))`, 'the file in the folder, on air');

  // The next search knows what is there already. A search of its own on another station changes nothing here.
  await bus.request('media/@command/search', { query: 'something else' });
  await type('test words');
  await sees(`!!document.querySelector('.lib-offer')`, 'the offer again');
  await page.eval(`document.querySelector('.lib-offer').click()`);
  await sees(`${button(SONG, 'audio')}?.title === 'Audio: Play on Program' && ${button(SONG, 'video')}.title === 'Video: Play on Program' && ${button(BROKEN, 'video')}.title === 'Retry Video'`, 'the formats that are there');

  // A pasted link is opened, not searched for; one of another site is refused, once.
  await type('https://youtu.be/abc12345678');
  await sees(`document.querySelector('.lib-offer')?.textContent === 'Open the link'`, 'the offer for a link');
  await page.key('Enter');
  await sees(`${names} === 'Resolved Video'`, 'the video of the link');
  await type('https://example.com/x');
  await page.key('Enter');
  await sees(`document.querySelector('[data-source="media/online"] .sc-banner')?.textContent.includes('only YouTube and Pexels')`, 'the refusal');
  assert.doesNotMatch(await page.eval(`document.querySelector('.toasts')?.textContent ?? ''`), /only YouTube and Pexels/, 'said once, in its place');
  assert.deepEqual(page.errors(), []);
});

test('library: the videos of a YouTube playlist, under its name', { timeout: 60_000, skip }, async (t) => {
  // The panel alone: what the backend would answer is given to it, a download that runs is a record.
  const { page, bus } = await startStation(t, {
    prefix: 'studio-library-playlist-',
    layout: 'panel.html?panel=shell/library',
    width: 700,
    height: 400,
    seed: { 'channel/media/program': { name: 'Program', kind: 'any', order: 0 } },
    ready: (b) => until(async () => (await b.kv.fetch(`ext/media/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'media' }),
  });
  const track = (id, more = {}) => ({ key: `youtube:${id}`, id, title: `Track ${id}`, artist: 'Artist', durationMs: 123000, thumbnail: '', pageUrl: `https://www.youtube.com/watch?v=${id}`, live: false, formats: {}, ...more });
  const source = { kind: 'playlist', title: 'Test Playlist', subtitle: 'Curator', items: [track('a', { formats: { audio: { file: '/files/ograf/media/a.mp3', name: 'a.mp3' } } }), track('b')] };
  await until(() => page.eval(`document.querySelectorAll('.lib-item').length >= 2`), { what: 'the folders' });
  await page.eval(`(async () => {
    const { bus } = await import('/bus-client.js');
    const request = bus.request.bind(bus);
    bus.request = (key, ...rest) => (key === 'media/@command/resolve' ? Promise.resolve(${JSON.stringify(source)}) : request(key, ...rest));
    const i = document.querySelector('input[type=search]');
    i.focus();
    i.value = 'https://www.youtube.com/playlist?list=PL123abc';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.key('Enter');
  const looks = () => page.eval(`[document.querySelector('[data-source="media/online"] .lib-title').textContent, ...[...document.querySelectorAll('[data-source="media/online"] .lib-item')].map((e) => e.querySelector('.lib-name').textContent + ': ' + [...e.querySelectorAll('.lib-act')].map((b) => b.title).join(', '))]`);
  const want = ['Test Playlist · Curator', 'Track a: Listen, Audio: Play on Program, Download Video, Add to the Rundown', 'Track b: Listen, Download Audio, Download Video'];
  await until(async () => JSON.stringify(await looks()) === JSON.stringify(want), { timeout: 6000, what: 'the playlist' }).catch(async () => assert.deepEqual(await looks(), want));
  const job = { id: 'j1', itemId: 'youtube:b', format: 'audio', title: 'Track b', status: 'running', progress: 42, stage: 'downloading', error: '', file: '', createdAt: 1700000000000, updatedAt: 1700000000000 };
  await bus.kv.store('media/job/j1', job);
  await until(() => page.eval(`(() => { const b = document.querySelector('[data-id="youtube:b"] [data-act=audio]'); return b.title === 'Audio: Download 42%' && b.querySelector('.lib-act-bar').style.width === '42%' && b.disabled; })()`), { what: 'how far it is' });
  await page.shot('library-playlist');
  assert.deepEqual(page.errors(), []);
});
