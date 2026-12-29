import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { BIN, startHub, until } from '../../../test/helpers/browser-harness.mjs';
import { FAKE_YTDLP } from './fake-ytdlp.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test(
  'media online: search, resolve, and download into the library',
  { timeout: 60_000, skip: (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)') || (process.platform === 'win32' && 'fake yt-dlp uses a POSIX shebang') },
  async (t) => {
    const tools = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-online-tools-'));
    const ytDlp = path.join(tools, 'yt-dlp');
    const ffmpeg = path.join(tools, 'ffmpeg');
    await fsp.writeFile(ytDlp, FAKE_YTDLP, { mode: 0o755 });
    await fsp.writeFile(ffmpeg, '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 });

    const hub = await startHub({
      prefix: 'studio-online-',
      setup: async (home) => {
        const ext = path.join(home, 'ext');
        await fsp.mkdir(ext, { recursive: true });
        await fsp.cp(path.join(ROOT, 'ext', 'media'), path.join(ext, 'media'), { recursive: true });
        // The shared media store is the ograf namespace (`files/ograf/media`); the Media and Online backends use it.
        await fsp.mkdir(path.join(ext, 'ograf'), { recursive: true });
        await fsp.writeFile(path.join(ext, 'ograf', 'manifest.json'), JSON.stringify({ id: 'ograf', name: 'OGraf', version: '1.0.0' }));
        await fsp.symlink(path.join(ROOT, 'public'), path.join(home, 'public'), 'junction');
      },
      env: (home) => ({
        STUDIO_EXT_DIR: path.join(home, 'ext'),
        STUDIO_YTDLP: ytDlp,
        STUDIO_FFMPEG: ffmpeg,
      }),
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(async () => {
      bus.close();
      await hub.stop();
      await fsp.rm(tools, { recursive: true, force: true });
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', {
      timeout: 20_000,
      what: 'media backend',
    });

    // A single video link resolves to a source of one video. What was found goes to who asked, not into the KV.
    const ask = (name, arg) => bus.request(`media/@command/${name}`, arg, { timeout: 15_000 });
    const resolved = await ask('resolve', { input: 'https://youtu.be/abc12345678' });
    assert.deepEqual([resolved.kind, resolved.title, resolved.items.length], ['video', 'Resolved Video', 1]);

    // Words search YouTube; the flat listing includes the live stream the download command must refuse.
    const search = () => ask('search', { query: 'test words' });
    const searched = await search();
    assert.equal(searched.kind, 'search');
    assert.deepEqual(searched.items.map((item) => item.key), ['youtube:abc12345678', 'youtube:live1234567', 'youtube:fail1234567']);
    assert.equal(searched.items[1].live, true);
    assert.deepEqual(searched.items.map((item) => item.formats), [{}, {}, {}]);
    assert.deepEqual((await bus.kv.keys('media/**')).filter((k) => !/^media\/[^/]+\/live$/.test(k)), []);
    const page = (id) => `https://www.youtube.com/watch?v=${id}`;
    assert.deepEqual(searched.items.map((item) => item.pageUrl), ['abc12345678', 'live1234567', 'fail1234567'].map(page));

    await assert.rejects(bus.request('media/@command/search', { query: '   ' }), (err) => err.code === 'invalid');

    // Live streams and unknown formats never reach yt-dlp.
    await assert.rejects(bus.request('media/@command/download', { url: page('live1234567'), format: 'audio' }), (err) => err.code === 'unsupported');
    await assert.rejects(bus.request('media/@command/download', { url: page('abc12345678'), format: 'preview' }), (err) => err.code === 'invalid');

    const waitJob = (id) =>
      until(
        async () => {
          const job = await bus.kv.fetch(`media/job/${id}`).catch(() => null);
          return job && (job.status === 'done' || job.status === 'error') ? job : null;
        },
        { timeout: 15_000, what: `job ${id}` },
      );

    // Audio download: yt-dlp writes the file, the backend uploads it to the media library.
    const audioJob = await bus.request('media/@command/download', { url: page('abc12345678'), format: 'audio' });
    assert.equal(typeof audioJob, 'string');
    const audioDone = await waitJob(audioJob);
    assert.equal(audioDone.status, 'done', audioDone.error);
    assert.equal(audioDone.stage, 'done');
    assert.equal(audioDone.progress, 100);
    const audioUrl = '/files/ograf/media/Test%20Channel%20-%20Test%20Song.mp3';
    assert.equal(audioDone.file, audioUrl);
    const audioFile = await fetch(`http://127.0.0.1:${hub.port}${audioUrl}`);
    assert.equal(audioFile.status, 200);
    assert.equal(await audioFile.text(), 'fake-audio-bytes');
    // Video download uses the mp4 path. The next answer names both files.
    const videoJob = await bus.request('media/@command/download', { url: page('abc12345678'), format: 'video' });
    const videoDone = await waitJob(videoJob);
    assert.equal(videoDone.status, 'done', videoDone.error);
    const videoUrl = '/files/ograf/media/Test%20Channel%20-%20Test%20Song.mp4';
    assert.equal(videoDone.file, videoUrl);
    assert.equal(await (await fetch(`http://127.0.0.1:${hub.port}${videoUrl}`)).text(), 'fake-video-bytes');
    assert.deepEqual((await search()).items[0].formats, {
      audio: { file: audioUrl, name: 'Test Channel - Test Song.mp3' },
      video: { file: videoUrl, name: 'Test Channel - Test Song.mp4' },
    });

    // A failed download becomes an error job with the mapped message.
    const failedJob = await bus.request('media/@command/download', { url: page('fail1234567'), format: 'audio' });
    const failed = await waitJob(failedJob);
    assert.equal(failed.status, 'error');
    assert.equal(failed.stage, 'failed');
    assert.match(failed.error, /Video unavailable/);
    assert.deepEqual((await search()).items[2].formats, {});

    // A page that was in no answer is resolved first, so a download needs no search before it; it has to be one video.
    const direct = await waitJob(await ask('download', { url: 'https://youtu.be/xyz12345678', format: 'audio' }));
    assert.deepEqual([direct.status, direct.title], ['done', 'Resolved Video'], direct.error);
    await assert.rejects(ask('download', { url: 'some words', format: 'audio' }), (err) => err.code === 'invalid');
    await assert.rejects(ask('download', { url: 'https://example.com/x', format: 'audio' }), (err) => err.code === 'unsupported');
  },
);
