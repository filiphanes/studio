import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildYouTubePlaylistSource,
  buildYouTubeSearchSource,
  buildYouTubeVideoSource,
  isYouTubeLive,
  parseProgressLine,
  resolveExecutable,
  youtubeError,
  youtubeItem,
} from '../youtube.js';

const VIDEO = {
  id: 'dQw4w9WgXcQ',
  title: '  A  video  ',
  channel: 'Channel',
  duration: 213.4,
  thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  live_status: 'not_live',
};

test('a YouTube entry becomes a source item, live streams included and flagged', () => {
  assert.deepEqual(youtubeItem(VIDEO), {
    key: '',
    id: 'dQw4w9WgXcQ',
    title: 'A video',
    artist: 'Channel',
    durationMs: 213400,
    thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    live: false,
    formats: {},
  });
  assert.equal(youtubeItem({ ...VIDEO, id: 'bad id!' }), null);
  assert.equal(isYouTubeLive({ is_live: true }), true);
  assert.equal(isYouTubeLive({ live_status: 'is_live' }), true);
  assert.equal(isYouTubeLive({ live_status: 'is_upcoming' }), true);
  assert.equal(isYouTubeLive(VIDEO), false);
  assert.equal(youtubeItem({ ...VIDEO, live_status: 'is_live' }).live, true);
  assert.equal(youtubeItem({ ...VIDEO, channel: '', uploader: 'Uploader' }).artist, 'Uploader');
});

test('sources for a video, a playlist and a search are built from yt-dlp data', () => {
  const video = buildYouTubeVideoSource(VIDEO, { rawInput: 'link', now: () => 11 });
  assert.equal(video.kind, 'video');
  assert.equal(video.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(video.items.length, 1);
  assert.equal(video.items[0].key, 'youtube:dQw4w9WgXcQ');
  assert.equal(video.updatedAt, 11);

  const playlist = buildYouTubePlaylistSource(
    { id: 'PL1', title: 'List', channel: 'Owner', entries: [VIDEO, { ...VIDEO, id: 'abcdefghijk', title: 'Two' }, { ...VIDEO, id: 'abcdefghijk', title: 'Two again' }] },
    { rawInput: 'https://www.youtube.com/playlist?list=PL1', url: 'https://www.youtube.com/playlist?list=PL1', maxItems: 10, now: () => 12 },
  );
  assert.equal(playlist.kind, 'playlist');
  assert.equal(playlist.title, 'List');
  assert.equal(playlist.subtitle, 'Owner');
  assert.deepEqual(playlist.items.map((item) => item.key), ['youtube:dQw4w9WgXcQ', 'youtube:abcdefghijk', 'youtube:abcdefghijk#2']);
  assert.equal(buildYouTubePlaylistSource({ entries: [VIDEO, { ...VIDEO, id: 'abcdefghijk' }] }, { maxItems: 1 }).items.length, 1, 'maxItems caps the items');

  const search = buildYouTubeSearchSource({ entries: [VIDEO] }, { query: 'words', maxItems: 5, now: () => 13 });
  assert.equal(search.kind, 'search');
  assert.equal(search.url, '');
  assert.equal(search.title, 'words');
  assert.equal(search.items[0].key, 'youtube:dQw4w9WgXcQ');
});

test('yt-dlp progress lines give download and processing stages', () => {
  assert.deepEqual(parseProgressLine('[download]  12.5% of 4.00MiB at 1.00MiB/s'), { stage: 'downloading', percent: 12.5 });
  assert.deepEqual(parseProgressLine('[download] 100% of 4.00MiB'), { stage: 'downloading', percent: 100 });
  assert.deepEqual(parseProgressLine('[ExtractAudio] Destination: audio.mp3'), { stage: 'processing', percent: null });
  assert.deepEqual(parseProgressLine('[Merger] Merging formats into "video.mp4"'), { stage: 'processing', percent: null });
  assert.equal(parseProgressLine('[youtube] Extracting URL'), null);
});

test('yt-dlp failures map to readable bus errors', () => {
  const run = (stderr) => ({ code: 1, stdout: '', stderr });
  assert.equal(youtubeError(run('ERROR: Unsupported URL: https://x')).code, 'unsupported');
  assert.equal(youtubeError(run('ERROR: Video unavailable. This video is not available')).code, 'not-found');
  assert.equal(youtubeError(run('ERROR: Private video')).code, 'not-found');
  assert.equal(youtubeError(run('ERROR: something else')).code, 'failed');
  assert.match(youtubeError(run('ERROR: Video unavailable')).message, /^Video unavailable/);
});

test('an executable is found by path or on PATH', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-online-bin-'));
  try {
    const exe = path.join(dir, process.platform === 'win32' ? 'tool.exe' : 'tool');
    await fs.writeFile(exe, '#!/bin/sh\nexit 0\n');
    await fs.chmod(exe, 0o755);
    assert.equal(await resolveExecutable(exe, dir), path.resolve(exe));
    assert.equal(await resolveExecutable(process.platform === 'win32' ? 'tool.exe' : 'tool', dir), path.resolve(exe));
    assert.equal(await resolveExecutable('missing-tool-xyz', dir), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
