import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatDuration,
  formatsForItem,
  isUrlLike,
  mediaFilename,
  parsePexelsInput,
  parseYouTubeInput,
  sanitizeFilenamePart,
  uniqueItemKey,
  uniqueMediaName,
} from '../online.js';

test('YouTube links parse videos and playlists across hosts', () => {
  const videoId = 'dQw4w9WgXcQ';
  for (const input of [
    `https://www.youtube.com/watch?v=${videoId}`,
    `https://youtu.be/${videoId}`,
    `https://m.youtube.com/shorts/${videoId}`,
    `https://music.youtube.com/watch?v=${videoId}&feature=share`,
    `https://www.youtube-nocookie.com/embed/${videoId}`,
  ]) {
    assert.deepEqual(parseYouTubeInput(input), {
      type: 'video',
      id: videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  assert.deepEqual(parseYouTubeInput('https://www.youtube.com/playlist?list=PL123abc'), {
    type: 'playlist',
    id: 'PL123abc',
    url: 'https://www.youtube.com/playlist?list=PL123abc',
  });
  assert.equal(parseYouTubeInput(`https://www.youtube.com/watch?list=PL123abc`)?.type, 'playlist');
  assert.equal(parseYouTubeInput('https://vimeo.com/12345'), null);
  assert.equal(parseYouTubeInput('https://www.youtube.com/watch?v=short'), null);
  assert.equal(parseYouTubeInput('hello'), null);
});

test('Pexels links parse photos and videos across slugs and locale prefixes', () => {
  assert.deepEqual(parsePexelsInput('https://www.pexels.com/photo/brown-wooden-house-2014422/'), {
    type: 'photo',
    id: '2014422',
    url: 'https://www.pexels.com/photo/2014422/',
  });
  assert.deepEqual(parsePexelsInput('pexels.com/video/a-man-walking-856973/'), {
    type: 'video',
    id: '856973',
    url: 'https://www.pexels.com/video/856973/',
  });
  assert.deepEqual(parsePexelsInput('https://www.pexels.com/en-us/photo/12345/'), {
    type: 'photo',
    id: '12345',
    url: 'https://www.pexels.com/photo/12345/',
  });
  assert.equal(parsePexelsInput('https://www.pexels.com/search/dog/'), null);
  assert.equal(parsePexelsInput('https://www.pexels.com/@someone/'), null);
  assert.equal(parsePexelsInput('https://example.com/photo/12345/'), null);
  assert.equal(parsePexelsInput('dog'), null);
});

test('input detection chooses links and searches, and unsupported hosts are urls', () => {
  assert.equal(parseYouTubeInput('youtu.be/dQw4w9WgXcQ')?.type, 'video');
  for (const link of ['https://example.com/a', 'example.com/a', 'www.youtube.com/watch?v=x']) assert.equal(isUrlLike(link), true);
  for (const query of ['quiet evening', 'celine dion', '']) assert.equal(isUrlLike(query), false);
});

test('item keys, durations, filenames and format availability follow the panel rules', () => {
  const seen = new Set();
  assert.equal(uniqueItemKey('youtube:x', seen), 'youtube:x');
  assert.equal(uniqueItemKey('youtube:x', seen), 'youtube:x#2');
  assert.equal(uniqueItemKey('youtube:x', seen), 'youtube:x#3');

  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(65000), '1:05');
  assert.equal(formatDuration(3723000), '1:02:03');

  assert.equal(sanitizeFilenamePart('  A/B: "C" *?  '), 'A B C');
  assert.equal(sanitizeFilenamePart('...'), 'media');
  assert.equal(sanitizeFilenamePart('con'), '_con');
  assert.equal(mediaFilename({ artist: 'Artist', title: 'Song/One' }, 'audio'), 'Artist - Song One.mp3');
  assert.equal(mediaFilename({ artist: 'Artist', title: 'Clip' }, 'video'), 'Artist - Clip.mp4');
  assert.equal(mediaFilename({ artist: 'Photographer', title: 'Photo' }, 'image'), 'Photographer - Photo.jpg');
  assert.equal(mediaFilename({ artist: '', title: 'Solo' }, 'audio'), 'Solo.mp3');

  assert.equal(uniqueMediaName('Song.mp3', []), 'Song.mp3');
  assert.equal(uniqueMediaName('Song.mp3', ['song.MP3']), 'Song (2).mp3');
  assert.equal(uniqueMediaName('Song (2).mp3', ['Song.mp3', 'Song (2).mp3']), 'Song (2) (2).mp3');

  assert.deepEqual(formatsForItem({ live: true }), []);
  assert.deepEqual(formatsForItem({ live: false }), ['audio', 'video']);
  assert.deepEqual(formatsForItem({ live: false, provider: 'pexels', kind: 'image' }), ['image']);
  assert.deepEqual(formatsForItem({ live: false, provider: 'pexels', kind: 'video' }), ['video']);
});
