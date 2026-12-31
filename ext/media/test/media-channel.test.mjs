import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  channelAccepts,
  isMediaTransport,
  MEDIA_SPEED,
  mediaElapsed,
  mediaEnded,
  mediaKindOfFile,
  mediaLimit,
  mediaRate,
  mediaSync,
  mediaTitle,
  mediaVisible,
} from '@studio/media-channel';

test('media files map to the channel kinds', () => {
  assert.equal(mediaKindOfFile('/files/ograf/media/loop.MP4?x=1'), 'video');
  assert.equal(mediaKindOfFile('cover.webp'), 'image');
  assert.equal(mediaKindOfFile('cover.jxl'), 'image');
  assert.equal(mediaKindOfFile('bed.m4a'), 'audio');
  assert.equal(mediaKindOfFile('notes.pdf'), null);
  assert.equal(channelAccepts('video', 'video'), true);
  assert.equal(channelAccepts('video', 'image'), false);
  assert.equal(channelAccepts('any', 'audio'), true);
});

test('media visibility follows the file and the blank state', () => {
  const live = { file: '/files/ograf/media/clip.mp4', blank: false, loop: true, volume: 30, speed: 1.5, start: 2, end: 20, position: 12.5 };
  assert.equal(mediaVisible(live), true);
  assert.equal(mediaVisible({ ...live, blank: true }), false);
  assert.equal(mediaVisible({ ...live, file: null }), false);
});

test('a live record shape is a timed transport whatever extension owns it', () => {
  assert.equal(isMediaTransport({ file: 'clip.mp4', startedAt: 1000 }), true);
  assert.equal(isMediaTransport({ file: 'clip.mp4', itemKind: 'video' }), true);
  assert.equal(isMediaTransport({ file: 'clip.mp4', paused: true }), true);
  assert.equal(isMediaTransport({ file: 'clip.mp4' }), false);
  assert.equal(isMediaTransport({ text: 'lyrics', visible: true }), false);
  assert.equal(isMediaTransport(null), false);
});

test('elapsed comes from the playback origin, not from reports', () => {
  const live = { position: 12.5, startedAt: 1000, speed: 2, blank: false, paused: false };
  assert.equal(mediaElapsed(live, 1000), 12.5);
  assert.equal(mediaElapsed(live, 1500), 13.5);
  assert.equal(mediaElapsed({ ...live, paused: true }, 9000), 12.5);
  assert.equal(mediaElapsed({ ...live, blank: true }, 9000), 12.5);
  assert.equal(mediaElapsed({ ...live, startedAt: 0 }, 9000), 12.5); // legacy record
  assert.equal(mediaElapsed(live, 500), 12.5); // clock skew never rewinds
  const looped = { ...live, position: 0, startedAt: 1000, speed: 1, start: 2, end: 6, loop: true };
  assert.equal(mediaElapsed(looped, 5000), 4); // wrapped inside the trim range
  assert.equal(mediaElapsed({ ...looped, loop: false }, 9000), 6); // held at the out point
});

test('a transport plays at the speeds the schemas allow, and its clock and its player agree', () => {
  const { properties } = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  for (const schema of [properties['media/*/speed'], properties['media/*/live'].properties.speed]) {
    assert.deepEqual({ min: schema.minimum, max: schema.maximum }, MEDIA_SPEED);
    assert.equal(mediaRate({}), schema.default);
  }
  for (const [speed, rate] of [[1.5, 1.5], [10, 4], [0, 0.25], [-1, 0.25], ['x', 1], [undefined, 1]]) {
    const live = { file: 'clip.webm', position: 0, startedAt: 1000, speed, duration: 100 };
    assert.equal(mediaRate(live), rate);
    assert.equal(mediaElapsed(live, 2000), rate);
    assert.equal(mediaSync(live, 2000, 0).rate, rate);
  }
});

test('a file is shown by its name', () => {
  assert.equal(mediaTitle('/files/ograf/media/My Loop.mp4'), 'My Loop.mp4');
});

test('the playhead holds at, or loops inside, the file end', () => {
  const live = { file: 'clip.webm', blank: false, paused: false, position: 9, startedAt: 1000, speed: 1, start: 0, end: 0, loop: false, duration: 10 };
  assert.equal(mediaLimit(live), 10);
  assert.equal(mediaLimit({ ...live, end: 6 }), 6);
  assert.equal(mediaLimit({ ...live, duration: 0 }, 7.5), 7.5); // the loaded element's duration
  assert.equal(mediaElapsed(live, 2000), 10); // a finished item holds at its end
  assert.equal(mediaElapsed({ ...live, loop: true }, 2500), 0.5); // a looped item wraps there
  assert.equal(mediaElapsed({ ...live, duration: 0 }, 4000, 2), 2); // fallback duration still bounds it
  const trimmed = { ...live, start: 2, end: 6, position: 2, loop: true };
  assert.equal(mediaElapsed(trimmed, 3000), 4);
  assert.equal(mediaElapsed(trimmed, 5000), 2); // wraps at the trim out point
});

test('an item is ended at its out point, before it or when looping is not', () => {
  const live = { file: 'clip.webm', blank: false, paused: false, position: 9, startedAt: 1000, speed: 1, start: 0, end: 0, loop: false, duration: 10 };
  assert.equal(mediaEnded(live, 1500), false); // 9.5 s
  assert.equal(mediaEnded(live, 2500), true);
  assert.equal(mediaEnded({ ...live, loop: true }, 2500), false);
  assert.equal(mediaEnded({ ...live, position: 10, paused: true }, 2500), true); // paused exactly on the end
  assert.equal(mediaEnded({ ...live, duration: 0 }, 2500, 5), true); // the element's duration fills in
  assert.equal(mediaEnded({ ...live, position: 0, blank: true }, 2500), false); // stopped at the start
});

test('frame sync seeks large jumps and leaves a playing clip at its speed', () => {
  const live = { file: 'clip.webm', blank: false, paused: false, position: 1, startedAt: 1000, speed: 1, start: 0, end: 0, loop: false, duration: 100 };
  for (const at of [2.01, 1.995, 1.9, 1.6, 2.4]) {
    const sync = mediaSync(live, 2010, at, 50);
    assert.equal(sync.seek, false, `at ${at}`);
    assert.equal(sync.rate, 1, `at ${at}`);
  }
  assert.equal(mediaSync({ ...live, speed: 1.5 }, 2010, 1.9, 50).rate, 1.5);
  const seek = mediaSync({ ...live, position: 10 }, 2010, 0, 50); // a catastrophic drift
  assert.equal(seek.seek, true);
  assert.equal(seek.target, 11.01);
  const held = mediaSync({ ...live, paused: true, position: 2 }, 9000, 2.1, 50);
  assert.equal(held.held, true);
  assert.equal(held.seek, true); // align the frozen frame
  assert.equal(held.playing, false);
  const looped = { ...live, loop: true, start: 1, end: 5, position: 1, startedAt: 1000 };
  const wrapped = mediaSync(looped, 5000, 4.95, 50); // 4.95 s vs 5 s: only 50 ms around the loop
  assert.equal(wrapped.seek, false);
  assert.ok(Math.abs(wrapped.drift - 0.05) < 1e-6);
  const ended = mediaSync({ ...live, position: 99.95 }, 9000, 100, 50);
  assert.equal(ended.ended, true);
  assert.equal(ended.playing, false);
  assert.equal(ended.seek, false);
});
