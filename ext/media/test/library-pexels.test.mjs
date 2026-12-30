/**
 * Pexels in the Library's search: its own section beside Online, with its own search button and results. A Pexels photo
 * or video can be previewed here, downloaded into the media library and then taken on a channel like any other file.
 *
 *   node test/run.mjs ext/media/test/library-pexels.test.mjs     (SHOTS=<dir> for screenshots)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BIN, CHROME, until } from '../../../test/helpers/browser-harness.mjs';
import { startStation } from '../../../test/helpers/station.mjs';
import { FAKE_YTDLP } from './fake-ytdlp.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const skip = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)') || (process.platform === 'win32' && 'fake yt-dlp uses a POSIX shebang');

// One 32x18 blue MP4 frame, so the browser can actually load and play the Pexels video preview.
const TINY_MP4 = Buffer.from(
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAN3bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAqF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAASAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAEAAABAAAAAAIZbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAACgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABxG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYRzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAEgBIAAAASAAAAAAAAAABFUxhdmM2My4yNC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqs2Ul+IwEQAAADABAAAAMDIPEiWWABAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAeAAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAUAAAIAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAA4Y3R0cwAAAAAAAAAFAAAAAQAABAAAAAABAAAKAAAAAAEAAAQAAAAAAQAAAAAAAAABAAACAAAAABxzdHNjAAAAAAAAAAEAAAABAAAABQAAAAEAAAAoc3RzegAAAAAAAAAAAAAABQAAAtAAAAAMAAAADAAAAAwAAAAMAAAAFHN0Y28AAAAAAAAAAQAAA6cAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYzLjE2LjEwMAAAAAhmcmVlAAADCG1kYXQAAAKuBgX//6rcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MSByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgzOjB4MTEzIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0xIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTMgYl9weXJhbWlkPTIgYl9hZGFwdD0xIGJfYmlhcz0wIGRpcmVjdD0xIHdlaWdodGI9MSBvcGVuX2dvcD0wIHdlaWdodHA9MiBrZXlpbnQ9MjUwIGtleWludF9taW49MjUgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAaZYiEADP//t8y+BTWhQ50QjNkdLzCWpSSP4EAAAAIQZokbEK//lYAAAAIQZ5CeIX/VcEAAAAIAZ5hdEK/WsAAAAAIAZ5jakK/WsE=',
  'base64',
);

test('library: Pexels has its own search section, preview, download and play', { timeout: 90_000, skip }, async (t) => {
  const photoBytes = await fsp.readFile(path.join(ROOT, 'ext', 'gst', 'engine', 'src', 'tests', 'progressive.jpg'));
  let base = '';
  const join = (part) => `${base}${part}`;
  const photo = () => ({
    id: 2014422,
    width: 3024,
    height: 4032,
    url: 'https://www.pexels.com/photo/brown-wooden-house-2014422/',
    photographer: 'Jill Burrow',
    alt: 'Brown wooden house',
    src: { original: join('/media/photo.jpg'), large: join('/media/photo.jpg'), medium: join('/media/photo.jpg') },
  });
  const video = () => ({
    id: 856973,
    width: 1920,
    height: 1080,
    duration: 12,
    url: 'https://www.pexels.com/video/a-man-walking-856973/',
    image: join('/media/poster.jpg'),
    user: { id: 12, name: 'Jane Doe', url: 'https://www.pexels.com/@jane-doe' },
    video_files: [
      { id: 1, quality: 'hd', file_type: 'video/mp4', width: 1920, height: 1080, link: join('/media/video-1080.mp4') },
      { id: 2, quality: 'hd', file_type: 'video/mp4', width: 1280, height: 720, link: join('/media/video-720.mp4') },
    ],
  });
  const send = (res, status, body, type = 'application/json') => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, { 'content-type': type, 'content-length': bytes.length });
    res.end(bytes);
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/videos/')) {
      if (req.headers.authorization !== 'test-pexels-key') return send(res, 401, { error: 'bad key' });
      if (url.pathname === '/v1/search') return send(res, 200, { photos: [photo()] });
      if (url.pathname === '/videos/search') return send(res, 200, { videos: [video()] });
      if (url.pathname.startsWith('/v1/photos/')) return send(res, 200, photo());
      if (url.pathname.startsWith('/videos/videos/')) return send(res, 200, video());
      return send(res, 404, { error: 'not found' });
    }
    if (url.pathname === '/media/photo.jpg' || url.pathname === '/media/poster.jpg') return send(res, 200, photoBytes, 'image/jpeg');
    if (url.pathname === '/media/video-720.mp4') return send(res, 200, TINY_MP4, 'video/mp4');
    if (url.pathname === '/media/video-1080.mp4') return send(res, 200, 'fake-pexels-video-1080', 'video/mp4');
    return send(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const tools = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-online-tools-'));
  t.after(() => fsp.rm(tools, { recursive: true, force: true }));
  await fsp.writeFile(path.join(tools, 'yt-dlp'), FAKE_YTDLP, { mode: 0o755 });
  await fsp.writeFile(path.join(tools, 'ffmpeg'), '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 });

  const { page, hub, bus } = await startStation(t, {
    prefix: 'studio-library-pexels-',
    layout: 'panel.html?panel=shell/library&source=media/media',
    width: 900,
    height: 600,
    env: () => ({
      STUDIO_YTDLP: path.join(tools, 'yt-dlp'),
      STUDIO_FFMPEG: path.join(tools, 'ffmpeg'),
      STUDIO_PEXELS_API_KEY: 'test-pexels-key',
      STUDIO_PEXELS_API_URL: base,
    }),
    seed: { 'config/ext/ograf': { enabled: true }, 'channel/media/program': { name: 'Program', kind: 'any', order: 0 }, 'rundown/list/show': { name: 'Show' }, 'rundown/active': 'show' },
    ready: (b) => Promise.all(['media', 'ograf', 'rundown'].map((ext) => until(async () => (await b.kv.fetch(`ext/${ext}/${b.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: ext }))),
  });
  const sees = (js, what) => until(() => page.eval(js), { timeout: 15_000, interval: 50, what });
  const type = (text) => page.eval(`(() => { const i = document.querySelector('input[type=search]'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const row = (id) => `document.querySelector('[data-source="media/pexels"] .lib-item[data-id="${id}"]')`;
  const button = (id, act) => `${row(id)}.querySelector('[data-act="${act}"]')`;
  const names = (source) => `[...document.querySelectorAll('[data-source="${source}"] .lib-name')].map((e) => e.textContent).join()`;
  const PHOTO = 'pexels:photo:2014422';
  const VIDEO = 'pexels:video:856973';

  await sees(`!!document.querySelector('.lib-crumb')`, 'the media folder');
  await type('walking');
  await sees(`document.querySelector('[data-source="media/online"] .lib-offer')?.textContent === 'Search YouTube for “walking”'`, 'the YouTube offer');
  await sees(`document.querySelector('[data-source="media/pexels"] .lib-offer')?.textContent === 'Search Pexels for “walking”'`, 'the Pexels offer');

  // The Pexels button searches Pexels alone: YouTube stays at its offer, unasked.
  await page.eval(`document.querySelector('[data-source="media/pexels"] .lib-offer').click()`);
  await sees(`${names('media/pexels')} === 'Brown wooden house,A man walking'`, 'the Pexels results');
  await sees(`document.querySelector('[data-source="media/online"] .lib-offer')?.textContent === 'Search YouTube for “walking”'`, 'the YouTube offer stays');
  assert.equal(await page.eval(names('media/online')), '', 'Pexels did not trigger YouTube');

  // And the YouTube button searches only Online.
  await page.eval(`document.querySelector('[data-source="media/online"] .lib-offer').click()`);
  await sees(`${names('media/online')} === 'Test Song,Live Now,Broken Song'`, 'the Online results');
  await sees(`${names('media/pexels')} === 'Brown wooden house,A man walking'`, 'the Pexels results still there');
  assert.deepEqual(
    await page.eval(`[...document.querySelectorAll('.lib-group:not([hidden]) .lib-title')].map((e) => e.textContent).join()`),
    'Online,Pexels',
    'separate sections',
  );

  // Pexels rows: preview and their own downloadable formats; YouTube rows keep Listen + audio/video.
  assert.deepEqual(
    await page.eval(`[...${row(PHOTO)}.querySelectorAll('.lib-act')].map((b) => b.dataset.act + ':' + b.title).join()`),
    'preview:Preview,image:Download Image',
  );
  assert.deepEqual(
    await page.eval(`[...${row(VIDEO)}.querySelectorAll('.lib-act')].map((b) => b.dataset.act + ':' + b.title).join()`),
    'preview:Preview,video:Download Video',
  );
  assert.equal(await page.eval(`${row(VIDEO)}.querySelector('.lib-sub').textContent`), 'Jane Doe · 0:12');

  // Preview in place: a photo shows below its row, a video plays below its row; Preview again stops it.
  await page.eval(`${button(PHOTO, 'preview')}.click()`);
  await sees(`!!${row(PHOTO)}.querySelector('img.on-player') && !document.querySelector('.lib-item iframe')`, 'the photo preview');
  await page.eval(`${button(PHOTO, 'preview')}.click()`);
  await sees(`!document.querySelector('.lib-item .on-player')`, 'no preview after Stop');
  await page.eval(`${button(VIDEO, 'preview')}.click()`);
  await sees(`!!${row(VIDEO)}.querySelector('video.on-player[src="${base}/media/video-720.mp4"]')`, 'the video preview');
  await page.eval(`${button(VIDEO, 'preview')}.click()`);
  await sees(`!document.querySelector('.lib-item .on-player')`, 'no video preview after Stop');
  await page.shot('library-pexels');

  // The photo downloads and then plays on the channel from its button.
  await page.eval(`${button(PHOTO, 'image')}.click()`);
  await sees(`${button(PHOTO, 'image')}.title === 'Image: Play on Program'`, 'the downloaded photo');
  const photoUrl = '/files/ograf/media/Jill%20Burrow%20-%20Brown%20wooden%20house.jpg';
  const storedPhoto = Buffer.from(await (await fetch(`http://127.0.0.1:${hub.port}${photoUrl}`)).arrayBuffer());
  assert.deepEqual(storedPhoto, photoBytes);
  await page.eval(`${button(PHOTO, 'image')}.click()`);
  await until(async () => (await bus.kv.fetch('media/program/live').catch(() => null))?.file === photoUrl, { what: 'the photo on the channel' });

  // The video asks for quality like YouTube, downloads the chosen Pexels file, and its button then plays it.
  const qualities = `[...document.querySelectorAll('.picker:popover-open .picker-item')]`;
  const pick = (label) => page.eval(`${qualities}.find((b) => b.textContent === '${label}').click()`);
  await page.eval(`${button(VIDEO, 'video')}.click()`);
  await sees(`${qualities}.map((b) => b.textContent).join() === '2160p (4K),1440p,1080p,720p,480p,360p'`, 'the qualities');
  await pick('1080p');
  await sees(`${button(VIDEO, 'video')}.title === 'Video: Play on Program'`, 'the downloaded video');
  const videoUrl = '/files/ograf/media/Jane%20Doe%20-%20A%20man%20walking.mp4';
  assert.equal(await (await fetch(`http://127.0.0.1:${hub.port}${videoUrl}`)).text(), 'fake-pexels-video-1080');
  assert.deepEqual(page.errors(), []);
});
