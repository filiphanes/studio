import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPexelsPhotoSource,
  buildPexelsSearchSource,
  buildPexelsVideoSource,
  choosePexelsVideoFile,
  createPexels,
  pexelsPhotoItem,
  pexelsVideoItem,
  pexelsVideoFiles,
} from '../pexels.js';

const PHOTO = {
  id: 2014422,
  width: 3024,
  height: 4032,
  url: 'https://www.pexels.com/photo/brown-wooden-house-2014422/',
  photographer: 'Jill Burrow',
  photographer_url: 'https://www.pexels.com/@jill-burrow',
  src: {
    original: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg',
    large2x: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?auto=compress&h=1300',
    large: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?auto=compress&h=650&w=940',
    medium: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?auto=compress&h=350',
    small: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?auto=compress&h=130',
    portrait: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?fit=crop&h=1200&w=800',
    landscape: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?fit=crop&h=627&w=1200',
    tiny: 'https://images.pexels.com/photos/2014422/pexels-photo-2014422.jpeg?auto=compress&h=200&w=280',
  },
  alt: '  Brown  wooden   house ',
};

const VIDEO = {
  id: 856973,
  width: 3840,
  height: 2160,
  duration: 21.4,
  url: 'https://www.pexels.com/video/a-man-walking-856973/',
  image: 'https://images.pexels.com/videos/856973/free-video-856973.jpeg',
  user: { id: 12, name: 'Jane Doe', url: 'https://www.pexels.com/@jane-doe' },
  video_files: [
    { id: 1, quality: 'uhd', file_type: 'video/mp4', width: 3840, height: 2160, link: 'https://videos.pexels.com/video-files/856973/uhd.mp4' },
    { id: 2, quality: 'hd', file_type: 'video/mp4', width: 1920, height: 1080, link: 'https://videos.pexels.com/video-files/856973/hd.mp4' },
    { id: 3, quality: 'hd', file_type: 'video/mp4', width: 1280, height: 720, link: 'https://videos.pexels.com/video-files/856973/720.mp4' },
    { id: 4, quality: 'sd', file_type: 'video/mp4', width: 960, height: 540, link: 'https://videos.pexels.com/video-files/856973/sd.mp4' },
    { id: 5, quality: 'sd', file_type: 'video/webm', width: 960, height: 540, link: 'https://videos.pexels.com/video-files/856973/other.webm' },
  ],
};

test('Pexels photos and videos become source items with a preview and the right kind', () => {
  assert.deepEqual(pexelsPhotoItem(PHOTO), {
    key: '',
    id: '2014422',
    title: 'Brown wooden house',
    artist: 'Jill Burrow',
    durationMs: 0,
    thumbnail: PHOTO.src.medium,
    pageUrl: PHOTO.url,
    live: false,
    formats: {},
    provider: 'pexels',
    kind: 'image',
    preview: PHOTO.src.large,
  });
  assert.equal(pexelsPhotoItem({ ...PHOTO, alt: '', url: 'https://www.pexels.com/photo/2014422/' }).title, 'Pexels photo 2014422');
  assert.equal(pexelsPhotoItem({ ...PHOTO, id: 'bad' }), null);

  assert.deepEqual(pexelsVideoItem(VIDEO), {
    key: '',
    id: '856973',
    title: 'A man walking',
    artist: 'Jane Doe',
    durationMs: 21400,
    thumbnail: VIDEO.image,
    pageUrl: VIDEO.url,
    live: false,
    formats: {},
    provider: 'pexels',
    kind: 'video',
    preview: 'https://videos.pexels.com/video-files/856973/720.mp4',
  });
  assert.deepEqual(pexelsVideoFiles(VIDEO).map((file) => file.height), [2160, 1080, 720, 540], 'MP4 files only');
  assert.equal(choosePexelsVideoFile(pexelsVideoFiles(VIDEO), 1080).link, VIDEO.video_files[1].link);
  assert.equal(choosePexelsVideoFile(pexelsVideoFiles(VIDEO), 500).link, VIDEO.video_files[3].link, 'smallest above when none fits');
  assert.equal(choosePexelsVideoFile([], 720), null);
});

test('Pexels sources interleave photos and videos up to the limit', () => {
  const photo = buildPexelsPhotoSource(PHOTO, { rawInput: 'link', now: () => 11 });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.url, PHOTO.url);
  assert.equal(photo.title, 'Brown wooden house');
  assert.equal(photo.items[0].key, 'pexels:photo:2014422');
  assert.equal(photo.updatedAt, 11);

  const video = buildPexelsVideoSource(VIDEO, { rawInput: 'link', now: () => 12 });
  assert.equal(video.kind, 'video');
  assert.equal(video.title, 'A man walking');
  assert.equal(video.subtitle, 'Jane Doe');
  assert.equal(video.items[0].key, 'pexels:video:856973');

  const second = { ...PHOTO, id: 2014423, url: 'https://www.pexels.com/photo/2014423/' };
  const search = buildPexelsSearchSource([PHOTO, second], [VIDEO], { query: 'walking', maxItems: 3, now: () => 13 });
  assert.equal(search.kind, 'search');
  assert.equal(search.url, '');
  assert.equal(search.title, 'walking');
  assert.equal(search.updatedAt, 13);
  assert.deepEqual(search.items.map((item) => item.key), ['pexels:photo:2014422', 'pexels:video:856973', 'pexels:photo:2014423']);
});

test('Pexels API search, links and downloads use the API key and the chosen file', async () => {
  const requests = [];
  const fakeFetch = async (url, options) => {
    requests.push({ url, options });
    const parsed = new URL(url);
    if (parsed.pathname === '/v1/search') {
      return new Response(JSON.stringify({ photos: [PHOTO] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/videos/search') {
      return new Response(JSON.stringify({ videos: [VIDEO] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.startsWith('/v1/photos/')) {
      const id = Number(parsed.pathname.split('/').pop());
      return new Response(JSON.stringify({ ...PHOTO, id, url: `https://www.pexels.com/photo/${id}/` }), { status: 200 });
    }
    if (parsed.pathname.startsWith('/videos/videos/')) {
      const id = Number(parsed.pathname.split('/').pop());
      return new Response(JSON.stringify({ ...VIDEO, id, url: `https://www.pexels.com/video/${id}/` }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
  const pexels = createPexels({ apiKey: 'secret-key', baseUrl: 'http://api.pexels.test', fetchImpl: fakeFetch });

  const source = await pexels.search('walking', { limit: 2, now: () => 99 });
  assert.equal(source.title, 'walking');
  assert.equal(source.updatedAt, 99);
  assert.deepEqual(source.items.map((item) => item.key), ['pexels:photo:2014422', 'pexels:video:856973']);
  assert.equal(requests.length, 2);
  for (const call of requests) {
    assert.equal(call.options.headers.Authorization, 'secret-key');
    assert.equal(call.options.headers.Accept, 'application/json');
    const url = new URL(call.url);
    assert.equal(url.searchParams.get('query'), 'walking');
    assert.equal(url.searchParams.get('per_page'), '2');
    assert.equal(url.searchParams.get('page'), '1');
  }

  // A result from the search downloads without asking the API again.
  const before = requests.length;
  const photoDownload = await pexels.downloadFor(PHOTO.url, { format: 'image' });
  assert.equal(photoDownload.url, PHOTO.src.original);
  assert.equal(photoDownload.contentType, 'image/jpeg');
  assert.equal(photoDownload.item.key, 'pexels:photo:2014422');
  const videoDownload = await pexels.downloadFor(VIDEO.url, { format: 'video', height: 1080 });
  assert.equal(videoDownload.url, VIDEO.video_files[1].link);
  assert.equal(videoDownload.contentType, 'video/mp4');
  assert.equal(requests.length, before, 'remembered items need no API call');
  await assert.rejects(pexels.downloadFor(VIDEO.url, { format: 'audio' }), (err) => err.code === 'unsupported');
  await assert.rejects(pexels.downloadFor(PHOTO.url, { format: 'video' }), (err) => err.code === 'unsupported');

  // A pasted Pexels link not seen yet is resolved first; then it is remembered.
  const resolved = await pexels.resolvePhoto({ type: 'photo', id: '123456' }, { rawInput: 'link', now: () => 5 });
  assert.equal(resolved.kind, 'photo');
  assert.equal(resolved.items[0].id, '123456');
  assert.equal(resolved.query, 'link');
  const absent = await pexels.downloadFor('https://www.pexels.com/photo/brown-house-999999/', { format: 'image' });
  assert.equal(absent.url, PHOTO.src.original);
  assert.equal(absent.item.id, '999999');
});

test('Pexels API failures map to readable bus errors', async () => {
  const missingKey = createPexels({ apiKey: '' });
  await assert.rejects(missingKey.search('walking'), (err) => err.code === 'unsupported' && /Pexels API key is not set/.test(err.message));

  const status = (code, body = { error: 'nope' }) =>
    createPexels({
      apiKey: 'k',
      baseUrl: 'http://api.pexels.test',
      fetchImpl: async () => new Response(JSON.stringify(body), { status: code }),
    });
  await assert.rejects(status(401).search('x'), (err) => err.code === 'unsupported' && /rejected the API key/.test(err.message));
  await assert.rejects(status(429).search('x'), (err) => err.code === 'busy' && /rate limit/.test(err.message));
  await assert.rejects(status(404).resolveVideo({ type: 'video', id: '1' }), (err) => err.code === 'not-found');
  await assert.rejects(status(500).search('x'), (err) => err.code === 'failed');

  const offline = createPexels({
    apiKey: 'k',
    baseUrl: 'http://api.pexels.test',
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  await assert.rejects(offline.search('x'), (err) => err.code === 'failed' && /cannot reach Pexels/.test(err.message));
});
