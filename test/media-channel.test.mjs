import assert from 'node:assert/strict';
import test from 'node:test';
import {
  channelAccepts,
  formatMediaTime,
  mediaElapsed,
  mediaEnded,
  mediaFields,
  mediaKindOfFile,
  mediaKindOfGraphic,
  mediaLimit,
  mediaPresenterSource,
  mediaSync,
  mediaTitle,
  mediaVisible,
} from '../public/media-channel.js';

test('media files and graphics map to the channel kinds', () => {
  assert.equal(mediaKindOfFile('/files/ograf/media/loop.MP4?x=1'), 'video');
  assert.equal(mediaKindOfFile('cover.webp'), 'image');
  assert.equal(mediaKindOfFile('bed.m4a'), 'audio');
  assert.equal(mediaKindOfFile('notes.pdf'), null);
  assert.equal(mediaKindOfGraphic('video'), 'video');
  assert.equal(mediaKindOfGraphic('image-url'), 'image');
  assert.equal(mediaKindOfGraphic('media-url'), 'any');
  assert.equal(mediaKindOfGraphic('church-bg-aurora'), 'any');
  assert.equal(mediaKindOfGraphic('youtube'), 'external');
  assert.equal(channelAccepts('video', 'video'), true);
  assert.equal(channelAccepts('video', 'image'), false);
  assert.equal(channelAccepts('any', 'audio'), true);
});

test('a media channel exposes the transport values and visibility', () => {
  const source = mediaPresenterSource({ id: 'program', name: 'Program', kind: 'any' });
  assert.equal(source.id, 'media.program');
  assert.equal(source.liveKey, 'media.program.live');
  assert.deepEqual(source.values, ['file', 'loop', 'volume', 'speed', 'start', 'end', 'position']);
  const live = { file: '/files/ograf/media/clip.mp4', blank: false, loop: true, volume: 30, speed: 1.5, start: 2, end: 20, position: 12.5 };
  assert.deepEqual(mediaFields(live), { file: live.file, loop: true, volume: 30, speed: 1.5, start: 2, end: 20, position: 12.5 });
  assert.equal(mediaVisible(live), true);
  assert.equal(mediaVisible({ ...live, blank: true }), false);
  assert.equal(mediaVisible({ ...live, file: null }), false);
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

test('time and title helpers stay compact', () => {
  assert.equal(formatMediaTime(7), '0:07');
  assert.equal(formatMediaTime(62), '1:02');
  assert.equal(formatMediaTime(3661), '1:01:01');
  assert.equal(mediaTitle('/files/ograf/media/My Loop.mp4'), 'My Loop');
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

test('frame sync seeks large jumps and nudges small drift', () => {
  const live = { file: 'clip.webm', blank: false, paused: false, position: 1, startedAt: 1000, speed: 1, start: 0, end: 0, loop: false, duration: 100 };
  const locked = mediaSync(live, 2010, 2.01, 50); // exactly on target
  assert.equal(locked.seek, false);
  assert.equal(locked.rate, 1);
  const nudge = mediaSync(live, 2010, 1.995, 50); // 15 ms behind at 50 fps: inside a frame
  assert.equal(nudge.seek, false);
  assert.ok(nudge.rate > 1 && nudge.rate <= 1.08);
  const smooth = mediaSync(live, 2010, 1.9, 50); // 110 ms behind is still smoothed, not seeked
  assert.equal(smooth.seek, false);
  assert.ok(smooth.rate > 1.05 && smooth.rate <= 1.08);
  assert.equal(mediaSync(live, 2010, 1.8, 50).seek, false); // 210 ms is still smoothed
  assert.equal(mediaSync(live, 2010, 1.6, 50).seek, false); // 410 ms is residual, not a jump
  const seek = mediaSync({ ...live, position: 10 }, 2010, 0, 50); // a catastrophic drift
  assert.equal(seek.seek, true);
  assert.equal(seek.target, 11.01);
  const coarse = mediaSync(live, 2010, 1.98, 25); // 30 ms drift is over half a frame at 25 fps
  assert.equal(coarse.seek, false);
  assert.ok(coarse.rate > 1);
  const held = mediaSync({ ...live, paused: true, position: 2 }, 9000, 2.1, 50);
  assert.equal(held.held, true);
  assert.equal(held.seek, true); // align the frozen frame
  assert.equal(held.playing, false);
  const looped = { ...live, loop: true, start: 1, end: 5, position: 1, startedAt: 1000 };
  const wrapped = mediaSync(looped, 5000, 4.95, 50); // 4.95 s vs 5 s: only 50 ms around the loop
  assert.equal(wrapped.seek, false);
  assert.ok(wrapped.rate > 1 && wrapped.rate < 1.06);
  const ended = mediaSync({ ...live, position: 99.95 }, 9000, 100, 50);
  assert.equal(ended.ended, true);
  assert.equal(ended.playing, false);
  assert.equal(ended.seek, false);
});
