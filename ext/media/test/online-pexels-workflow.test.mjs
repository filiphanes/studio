import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { BIN, startHub, until } from '../../../test/helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test(
  'media online: Pexels search, links and downloads into the library',
  { timeout: 60_000, skip: !fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)' },
  async (t) => {
    const hits = [];
    let base = '';
    const sourcePath = (id) => (id === 889 ? '/media/chunked.jpg' : id === 890 ? '/media/empty.jpg' : '/media/photo.jpg');
    const photo = (id = 2014422) => ({
      id,
      width: 3024,
      height: 4032,
      url: id === 2014422 ? 'https://www.pexels.com/photo/brown-wooden-house-2014422/' : `https://www.pexels.com/photo/photo-${id}/`,
      photographer: 'Jill Burrow',
      photographer_url: 'https://www.pexels.com/@jill-burrow',
      alt: id === 2014422 ? 'Brown wooden house' : `Photo ${id}`,
      src: {
        original: `${base}${sourcePath(id)}`,
        large: `${base}${sourcePath(id)}`,
        medium: `${base}${sourcePath(id)}`,
      },
    });
    const video = () => ({
      id: 856973,
      width: 1920,
      height: 1080,
      duration: 12,
      url: 'https://www.pexels.com/video/a-man-walking-856973/',
      image: `${base}/media/poster.jpg`,
      user: { id: 12, name: 'Jane Doe', url: 'https://www.pexels.com/@jane-doe' },
      video_files: [
        { id: 1, quality: 'hd', file_type: 'video/mp4', width: 1920, height: 1080, link: `${base}/media/video-1080.mp4` },
        { id: 2, quality: 'hd', file_type: 'video/mp4', width: 1280, height: 720, link: `${base}/media/video-720.mp4` },
      ],
    });
    const send = (res, status, body, type = 'application/json') => {
      const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      res.writeHead(status, { 'content-type': type, 'content-length': bytes.length });
      res.end(bytes);
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/videos/')) {
        if (req.headers.authorization !== 'test-pexels-key') return send(res, 401, { error: 'bad key' });
        hits.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
        if (url.pathname === '/v1/search') return send(res, 200, { photos: [photo()] });
        if (url.pathname === '/videos/search') return send(res, 200, { videos: [video()] });
        if (url.pathname.startsWith('/v1/photos/')) {
          const id = Number(url.pathname.split('/').pop());
          if (id === 404) return send(res, 404, { error: 'photo not found' });
          return send(res, 200, photo(id));
        }
        if (url.pathname.startsWith('/videos/videos/')) return send(res, 200, video());
        return send(res, 404, { error: 'not found' });
      }
      if (url.pathname === '/media/photo.jpg') return send(res, 200, 'fake-pexels-photo-bytes', 'image/jpeg');
      if (url.pathname === '/media/chunked.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.write('fake-chunked-');
        res.end('photo');
        return;
      }
      if (url.pathname === '/media/empty.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end();
        return;
      }
      if (url.pathname === '/media/poster.jpg') return send(res, 200, 'fake-pexels-poster', 'image/jpeg');
      if (url.pathname === '/media/video-1080.mp4') return send(res, 200, 'fake-pexels-video-1080', 'video/mp4');
      if (url.pathname === '/media/video-720.mp4') return send(res, 200, 'fake-pexels-video-720', 'video/mp4');
      return send(res, 404, { error: 'not found' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const hub = await startHub({
      prefix: 'studio-online-pexels-',
      setup: async (home) => {
        const ext = path.join(home, 'ext');
        await fsp.mkdir(ext, { recursive: true });
        await fsp.cp(path.join(ROOT, 'ext', 'media'), path.join(ext, 'media'), { recursive: true });
        await fsp.mkdir(path.join(ext, 'ograf'), { recursive: true });
        await fsp.writeFile(path.join(ext, 'ograf', 'manifest.json'), JSON.stringify({ id: 'ograf', name: 'OGraf', version: '1.0.0' }));
        await fsp.symlink(path.join(ROOT, 'public'), path.join(home, 'public'), 'junction');
      },
      env: (home) => ({
        STUDIO_EXT_DIR: path.join(home, 'ext'),
        STUDIO_PEXELS_API_KEY: 'test-pexels-key',
        STUDIO_PEXELS_API_URL: base,
        // Pexels downloads must not need either tool.
        STUDIO_YTDLP: '/nonexistent/yt-dlp',
        STUDIO_FFMPEG: '/nonexistent/ffmpeg',
      }),
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    t.after(async () => {
      bus.close();
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', {
      timeout: 20_000,
      what: 'media backend',
    });

    const ask = (name, arg) => bus.request(`media/@command/${name}`, arg, { timeout: 15_000 });
    const searched = await ask('searchPexels', { query: 'walking', limit: 3 });
    assert.equal(searched.kind, 'search');
    assert.equal(searched.title, 'walking');
    assert.deepEqual(searched.items.map((item) => item.key), ['pexels:photo:2014422', 'pexels:video:856973']);
    assert.deepEqual([searched.items[0].provider, searched.items[0].kind, searched.items[0].preview], ['pexels', 'image', `${base}/media/photo.jpg`]);
    assert.deepEqual([searched.items[1].provider, searched.items[1].kind, searched.items[1].preview, searched.items[1].durationMs], ['pexels', 'video', `${base}/media/video-720.mp4`, 12000]);
    assert.deepEqual(searched.items.map((item) => item.formats), [{}, {}]);
    assert.deepEqual(searched.items.map((item) => item.pageUrl), ['https://www.pexels.com/photo/brown-wooden-house-2014422/', 'https://www.pexels.com/video/a-man-walking-856973/']);
    const searchHits = hits.filter((hit) => hit.path.endsWith('/search'));
    assert.equal(searchHits.length, 2);
    for (const hit of searchHits) {
      assert.equal(hit.auth, 'test-pexels-key');
      assert.equal(hit.query.query, 'walking');
      assert.equal(hit.query.per_page, '3');
    }
    await assert.rejects(ask('searchPexels', { query: '   ' }), (err) => err.code === 'invalid');

    const waitJob = (id) =>
      until(
        async () => {
          const job = await bus.kv.fetch(`media/job/${id}`).catch(() => null);
          return job && (job.status === 'done' || job.status === 'error') ? job : null;
        },
        { timeout: 15_000, what: `job ${id}` },
      );

    // Photo: the original image is streamed into the media store, no yt-dlp/ffmpeg involved.
    const photoJob = await ask('download', { url: searched.items[0].pageUrl, format: 'image' });
    assert.equal(typeof photoJob, 'string');
    const photoDone = await waitJob(photoJob);
    assert.equal(photoDone.status, 'done', photoDone.error);
    assert.equal(photoDone.format, 'image');
    const photoUrl = '/files/ograf/media/Jill%20Burrow%20-%20Brown%20wooden%20house.jpg';
    assert.equal(photoDone.file, photoUrl);
    assert.equal(await (await fetch(`http://127.0.0.1:${hub.port}${photoUrl}`)).text(), 'fake-pexels-photo-bytes');

    // Video: the best file up to the asked height, also streamed straight into the store.
    const videoJob = await ask('download', { url: searched.items[1].pageUrl, format: 'video', height: 1080 });
    const videoDone = await waitJob(videoJob);
    assert.equal(videoDone.status, 'done', videoDone.error);
    const videoUrl = '/files/ograf/media/Jane%20Doe%20-%20A%20man%20walking.mp4';
    assert.equal(videoDone.file, videoUrl);
    assert.equal(await (await fetch(`http://127.0.0.1:${hub.port}${videoUrl}`)).text(), 'fake-pexels-video-1080');
    const again = await ask('searchPexels', { query: 'walking' });
    assert.deepEqual(again.items[0].formats, { image: { file: photoUrl, name: 'Jill Burrow - Brown wooden house.jpg' } });
    assert.deepEqual(again.items[1].formats, { video: { file: videoUrl, name: 'Jane Doe - A man walking.mp4' } });

    // Wrong formats are refused before any job starts.
    await assert.rejects(ask('download', { url: searched.items[0].pageUrl, format: 'video' }), (err) => err.code === 'unsupported');
    await assert.rejects(ask('download', { url: searched.items[1].pageUrl, format: 'audio' }), (err) => err.code === 'unsupported');
    await assert.rejects(ask('download', { url: searched.items[1].pageUrl, format: 'preview' }), (err) => err.code === 'invalid');

    // Pexels links resolve like YouTube links; one not searched before is fetched from the API first.
    const resolvedPhoto = await ask('resolve', { input: 'https://www.pexels.com/photo/brown-wooden-house-2014422/' });
    assert.deepEqual([resolvedPhoto.kind, resolvedPhoto.title, resolvedPhoto.items[0].key], ['photo', 'Brown wooden house', 'pexels:photo:2014422']);
    const resolvedVideo = await ask('resolve', { input: 'https://www.pexels.com/video/a-man-walking-856973/' });
    assert.deepEqual([resolvedVideo.kind, resolvedVideo.title, resolvedVideo.items[0].key], ['video', 'A man walking', 'pexels:video:856973']);
    await assert.rejects(ask('resolve', { input: 'https://www.pexels.com/photo/missing-404/' }), (err) => err.code === 'not-found');
    const direct = await waitJob(await ask('download', { url: 'https://www.pexels.com/photo/photo-777/', format: 'image' }));
    assert.deepEqual([direct.status, direct.title], ['done', 'Photo 777'], direct.error);
    assert.match(direct.file, /Jill%20Burrow%20-%20Photo%20777\.jpg$/);

    // Pexels bytes stream straight into the hub: a reply without a length works, an empty one is refused.
    const chunked = await waitJob(await ask('download', { url: 'https://www.pexels.com/photo/chunked-889/', format: 'image' }));
    assert.equal(chunked.status, 'done', chunked.error);
    assert.match(chunked.file, /Jill%20Burrow%20-%20Photo%20889\.jpg$/);
    assert.equal(await (await fetch(`http://127.0.0.1:${hub.port}${chunked.file}`)).text(), 'fake-chunked-photo');
    const empty = await waitJob(await ask('download', { url: 'https://www.pexels.com/photo/empty-890/', format: 'image' }));
    assert.equal(empty.status, 'error');
    assert.match(empty.error, /Pexels returned an empty file/);
  },
);
