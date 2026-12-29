import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaFollower } from '@studio/media-follower';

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
function step(follower, live, media, now, at, latency = 0) {
  const actions = follower.step({ live, media, now, at, frameRate: 50, latency });
  if (actions.seek != null) media.currentTime = actions.seek;
  if (actions.rate != null) media.playbackRate = actions.rate;
  if (actions.pause) media.paused = true;
  return actions;
}

/** A page's 20 ms frames from `from` to `to` (show ms), with a player that moves `lag` ms after play(). Returns the actions that did something. */
function run(follower, live, media, from, to, { latency = 0, lag = 0 } = {}) {
  const did = [];
  let moves = media.paused ? Infinity : from;
  for (let now = from; now <= to; now += 20) {
    if (now >= moves) {
      media.currentTime += Math.min(20, now - moves) / 1000;
      media.paused = false;
    }
    const a = step(follower, live, media, now, now + 50_000, latency);
    if (a.pause) moves = Infinity;
    if (a.play) {
      moves = now + a.playIn + lag;
      media.paused = false;
      did.push({ now, playAt: now + a.playIn });
    }
    if (a.seek != null) did.push({ now, seek: a.seek });
    if (a.learned != null) did.push({ learned: a.learned });
    if (a.rate != null) did.push({ now, rate: a.rate });
  }
  return did;
}
const late = (live, media, now) => Math.round(live.position * 1000 + now - live.startedAt - media.currentTime * 1000);

test('a take waits on its first frame and starts ahead of its moment by the latency', () => {
  const live = liveAt({ position: 0, startedAt: 1150 });
  const media = mediaAt({ currentTime: 0, paused: true });
  const did = run(new MediaFollower(), live, media, 1000, 3000, { latency: 40, lag: 40 });
  assert.deepEqual(did[0], { now: 1100, playAt: 1110 });
  assert.ok(Math.abs(late(live, media, 3000)) <= 1, `late by ${late(live, media, 3000)} ms`);
  assert.ok(Math.abs(did.find((x) => x.learned != null).learned - 40) < 1);
  assert.equal(did.length, 2, 'nothing else is done to it');
});

test('the latency is learned from starts that were in time', () => {
  let latency = 0;
  const lates = [];
  for (let i = 0; i < 4; i++) {
    const live = liveAt({ position: 0, startedAt: 1150 });
    const media = mediaAt({ currentTime: 0, paused: true });
    const did = run(new MediaFollower(), live, media, 1000, 3000, { latency, lag: 41 });
    lates.push(late(live, media, 3000));
    latency = did.find((x) => x.learned != null).learned;
  }
  assert.equal(lates[0], 41);
  assert.ok(Math.abs(lates[3]) <= 2, `${lates}`);
  // One that was not ready in time starts late, and shows the latency too.
  const media = mediaAt({ currentTime: 0, paused: true, readyState: 1 });
  const follower = new MediaFollower();
  const live = liveAt({ position: 0, startedAt: 1150 });
  run(follower, live, media, 1000, 1500);
  media.readyState = 4;
  const did = run(follower, live, media, 1520, 6000, { lag: 41 });
  assert.deepEqual(did[0], { now: 1520, playAt: 1520 }, 'from its beginning');
  assert.ok(Math.abs(did[1].learned - 41) < 2);
  assert.equal(did.length, 2, 'and it is left alone');
});

test('a page that joins a running clip cues it ahead of the clock', () => {
  const live = liveAt();
  const media = mediaAt({ currentTime: 0, paused: true });
  const did = run(new MediaFollower(), live, media, 4000, 6000, { latency: 10, lag: 10 });
  assert.equal(did[0].seek, 13.6);
  assert.equal(did[1].playAt, 4590);
  assert.ok(Math.abs(late(live, media, 6000)) <= 1);
});

test('a seek of a playing clip cues it again; volume, loop and the same record do nothing', () => {
  const follower = new MediaFollower();
  const live = liveAt();
  const media = mediaAt({ currentTime: 11 });
  assert.deepEqual(run(follower, live, media, 2000, 3000), []);
  assert.deepEqual(run(follower, { ...live, volume: 0, loop: true, duration: 100 }, media, 3020, 4000), []);
  const moved = liveAt({ position: 11, startedAt: 4170 });
  const did = run(follower, moved, media, 4020, 6000);
  assert.deepEqual(did.slice(0, 2), [{ now: 4020, seek: 11 }, { now: 4160, playAt: 4170 }]);
  assert.ok(Math.abs(late(moved, media, 6000)) <= 1);
});

test('pausing aligns the frozen frame; play starts from it in step', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 12.3 });
  const hold = step(follower, liveAt({ paused: true, position: 12, startedAt: 2000 }), media, 2000, 52_000);
  assert.deepEqual([hold.pause, hold.active, hold.seek], [true, false, 12]);
  const live = liveAt({ position: 12, startedAt: 3150 });
  assert.deepEqual(run(follower, live, media, 3000, 5000).slice(0, 2), [{ now: 3000, seek: 12 }, { now: 3140, playAt: 3150 }]);
  assert.ok(Math.abs(late(live, media, 5000)) <= 1);
  // A graphic that paused the clip itself (its trim or end) has its way.
  media.paused = true;
  assert.deepEqual(run(follower, live, media, 5020, 6000), []);
});

test('a seek or buffer in progress is left alone', () => {
  for (const busy of [{ seeking: true }, { readyState: 1 }]) {
    const a = step(new MediaFollower(), liveAt(), mediaAt({ currentTime: 11, ...busy }), 2000, 10_000);
    assert.deepEqual([a.seek, a.rate, a.pause, a.play, a.active], [null, null, false, false, true]);
  }
});

test('the out point pauses the element on its last frame', () => {
  const atEnd = step(new MediaFollower(), liveAt({ position: 99.9 }), mediaAt({ currentTime: 80 }), 2000, 10_000);
  assert.deepEqual([atEnd.pause, atEnd.active, atEnd.seek], [true, false, 99.98]);
});

test('a loop wrap is no jump', () => {
  const live = liveAt({ loop: true, end: 10, duration: 10, position: 9.95 });
  const media = mediaAt({ currentTime: 9.95, duration: 10 });
  const follower = new MediaFollower();
  step(follower, live, media, 1000, 10_000);
  const wrapped = step(follower, live, media, 1100, 10_100); // the clock is at 0.05 again
  assert.deepEqual([wrapped.seek, wrapped.rate, wrapped.pause], [null, null, false]);
});

test('a new source starts from the clock', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 11 });
  step(follower, liveAt(), media, 2000, 10_000);
  Object.assign(media, { src: '/files/ograf/media/other.webm', currentTime: 0, paused: true });
  assert.equal(step(follower, liveAt(), media, 2100, 10_100).seek, 11.7);
});

test('a speed change sets the rate and nothing else', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 11 });
  step(follower, liveAt(), media, 2000, 10_000);
  const a = step(follower, liveAt({ speed: 2, startedAt: 1500 }), media, 2000, 10_100);
  assert.deepEqual([a.rate, a.seek, a.pause], [2, null, false]);
});

test('a player that stalled for long is aimed again, not over and over', () => {
  const follower = new MediaFollower();
  const media = mediaAt({ currentTime: 11 });
  step(follower, liveAt(), media, 2000, 52_000);
  media.currentTime = 11.1;
  assert.equal(step(follower, liveAt(), media, 9000, 59_000).seek, 18.6);
  Object.assign(follower, { cue: null });
  Object.assign(media, { paused: false, currentTime: 11.2 });
  assert.equal(step(follower, liveAt(), media, 9100, 59_100).seek, null);
});

test('a clip that started late plays on at its speed, without a seek, to its own end', () => {
  const follower = new MediaFollower();
  const live = liveAt({ position: 0, startedAt: 1000, duration: 10 });
  const media = mediaAt({ currentTime: 0, duration: 10 });
  // 600 ms went into loading; then it plays, never quite in step with the clock.
  for (let t = 600; t < 10_580; t += 20) {
    media.currentTime = (t - 600) / 1000 + (t % 60) / 5000;
    const actions = follower.step({ live, media, now: 1000 + t, at: 50_000 + t, frameRate: 50 });
    assert.deepEqual([actions.seek, actions.rate, actions.pause, actions.active], [null, null, false, true], `at ${t} ms`);
  }
  media.currentTime = 9.99;
  assert.equal(follower.step({ live, media, now: 11_600, at: 60_600, frameRate: 50 }).pause, true);
});

test('a page that finds the clip over holds its end', () => {
  const over = step(new MediaFollower(), liveAt({ position: 0, duration: 3 }), mediaAt({ currentTime: 0, duration: 3 }), 9000, 10_000);
  assert.deepEqual([over.pause, over.seek], [true, 2.98]);
});
