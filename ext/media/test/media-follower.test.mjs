import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaFollower } from '../../../public/media-follower.js';

const liveAt = (overrides = {}) => ({
  file: '/files/ograf/media/clip.webm',
  itemKind: 'video',
  blank: false,
  paused: false,
  loop: false,
  position: 10,
  startedAt: 1000,
  speed: 1,
  start: 0,
  end: 0,
  duration: 100,
  ...overrides,
});

const mediaAt = (overrides = {}) => ({
  src: '/files/ograf/media/clip.webm',
  currentTime: 10,
  duration: 100,
  paused: false,
  seeking: false,
  readyState: 4,
  playbackRate: 1,
  ...overrides,
});

/** Step and apply the actions to a fake element so the next step sees their effect. */
function step(follower, live, media, now, at) {
  const actions = follower.step({ live, media, now, at, frameRate: 50 });
  if (actions.seek != null) media.currentTime = actions.seek;
  if (actions.rate != null) media.playbackRate = actions.rate;
  if (actions.pause) media.paused = true;
  if (actions.play) media.paused = false;
  return actions;
}

test('a target command seeks once; normal drift and volume updates do not', () => {
  const follower = new MediaFollower();
  const live = liveAt();
  const media = mediaAt();
  let at = 10_000;
  let now = 2000;
  const actions = step(follower, live, media, now, at); // target 11, 1 s ahead
  assert.equal(actions.seek, 11);
  assert.equal(media.currentTime, 11);
  assert.equal(actions.play, false); // the graphic is already playing

  let seeks = 0;
  for (let i = 1; i <= 6; i++) {
    at += 100;
    now += 100;
    media.currentTime += 0.1;
    const next = step(follower, { ...live, volume: i % 2 ? 0 : 100 }, media, now, at);
    if (next.seek != null) seeks++;
  }
  assert.equal(seeks, 0, 'volume changes and steady playback must not seek');

  // A real seek command moves the target discontinuously; one seek follows.
  at += 100;
  now = 5000;
  const moved = liveAt({ position: 20, startedAt: 4900 });
  const seek = step(follower, moved, media, now, at);
  assert.equal(seek.seek, 20.1);
  assert.equal(media.currentTime, 20.1);

  // The residual after that seek is smoothed, not sought again.
  at += 100;
  now += 100;
  media.currentTime += 0.1;
  assert.equal(step(follower, moved, media, now, at).seek, null);
});

test('pausing aligns the frozen frame; restarting seeks and plays once', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 12.3 });
  const paused = liveAt({ paused: true, position: 12, startedAt: 2000 });
  const hold = step(follower, paused, media, 2000, 10_000);
  assert.equal(hold.pause, true);
  assert.equal(hold.active, false);
  assert.equal(hold.seek, 12);
  assert.equal(media.currentTime, 12);

  // Restart after the end: a target command while the element is still paused.
  const restart = liveAt({ position: 0, startedAt: 9000 });
  media.currentTime = 12;
  media.paused = true;
  const acted = step(follower, restart, media, 9000, 11_000);
  assert.equal(acted.seek, 0);
  assert.equal(acted.play, true);
  assert.equal(media.paused, false);
});

test('a seek or buffer in progress is left alone', () => {
  const follower = new MediaFollower();
  const live = liveAt();
  const seeking = mediaAt({ seeking: true, currentTime: 10 });
  const actions = step(follower, live, seeking, 2000, 10_000);
  assert.equal(actions.seek, null);
  assert.equal(actions.rate, null);
  assert.equal(actions.pause, false);
  assert.equal(actions.play, false);
  assert.equal(actions.active, true);

  const buffering = mediaAt({ readyState: 1 });
  assert.equal(step(follower, live, buffering, 2000, 10_100).seek, null);
});

test('the out point pauses the element on its last frame', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 80 });
  const live = liveAt({ position: 99.9, startedAt: 1000, duration: 100 });
  const atEnd = step(follower, live, media, 2000, 10_000);
  assert.equal(atEnd.pause, true);
  assert.equal(atEnd.active, false);
  assert.equal(atEnd.seek, 99.98);
});

test('a loop wrap is a phase change, not a full-clip jump', () => {
  const follower = new MediaFollower();
  const live = liveAt({ loop: true, start: 0, end: 10, duration: 10, position: 9.95, startedAt: 1000 });
  const media = mediaAt({ currentTime: 9.95, duration: 10 });
  step(follower, live, media, 1000, 10_000); // establish the phase
  media.currentTime = 9.96;
  const wrapped = step(follower, live, media, 1100, 10_016); // target wraps to 0.05
  assert.equal(wrapped.seek, null);
  assert.ok(wrapped.rate == null || wrapped.rate <= 1.08);
});

test('a new source is realigned like a freshly joined window', () => {
  const follower = new MediaFollower();
  const media = mediaAt();
  step(follower, liveAt(), media, 2000, 10_000);
  media.src = '/files/ograf/media/other.webm';
  media.currentTime = 0;
  const changed = step(follower, liveAt(), media, 2000, 10_016);
  assert.equal(changed.seek, 11);
});

test('a speed change applies the base rate immediately', () => {
  const follower = new MediaFollower();
  const media = mediaAt();
  step(follower, liveAt(), media, 2000, 10_000);
  const faster = liveAt({ speed: 2, startedAt: 500 });
  const actions = step(follower, faster, media, 2000, 10_100);
  assert.ok(actions.rate > 1.9 && actions.rate <= 2.16);
});

test('a normal resume leaves play to the graphic; a graphic pause is never retried per frame', () => {
  const follower = new MediaFollower();
  const held = liveAt({ paused: true, position: 12, startedAt: 2000 });
  const media = mediaAt({ currentTime: 12.2 });
  step(follower, held, media, 2000, 10_000); // pause alignment
  media.paused = true;

  // The channel resumes at the held position after a second. The target did not move; the graphic
  // owns the resume, so the follower must not seek or play.
  const resumed = liveAt({ position: 12, startedAt: 3000 });
  const afterResume = step(follower, resumed, media, 3000, 11_000);
  assert.equal(afterResume.seek, null);
  assert.equal(afterResume.play, false);

  // A graphic that paused itself (its own trim/end) stays paused: no per-frame play retry.
  const graphicPaused = liveAt({ position: 12, startedAt: 3000 });
  for (let i = 0; i < 5; i++) {
    media.currentTime += 0.1;
    const action = step(follower, graphicPaused, media, 3100 + i * 100, 11_100 + i * 100);
    assert.equal(action.play, false);
    assert.equal(action.pause, false);
  }
});

test('seeks are cooled down, and a queued command is applied after the cooldown', () => {
  const follower = new MediaFollower();
  const media = mediaAt();
  const first = step(follower, liveAt(), media, 2000, 10_000);
  assert.equal(first.seek, 11);

  // A second small command 100 ms later wants a seek, but the element just moved; it queues.
  const moved = liveAt({ position: 11, startedAt: 8000 });
  const queued = step(follower, moved, media, 8500, 10_100);
  assert.equal(queued.seek, null);
  assert.equal(queued.active, true);

  // Once the cooldown has passed, the queued command is applied.
  const later = step(follower, moved, media, 8500, 11_300);
  assert.equal(later.seek, 11.5);
});
