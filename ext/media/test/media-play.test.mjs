import assert from 'node:assert/strict';
import test from 'node:test';
import { playMedia } from '@studio/media-play';

/** A media element stand-in: play() rejects until it is muted, like an autoplay policy. */
function element({ muted = false, block = true } = {}) {
  const el = {
    muted,
    plays: 0,
    play() {
      this.plays++;
      if (block && !this.muted) return Promise.reject(Object.assign(new Error('no gesture'), { name: 'NotAllowedError' }));
      return Promise.resolve();
    },
  };
  return el;
}

test('playMedia leaves normal playback and the mute state alone', async () => {
  const el = element({ block: false });
  assert.equal(await playMedia(el), true);
  assert.equal(el.plays, 1);
  assert.equal(el.muted, false);
});

test('a blocked unmuted autoplay starts muted, then restores the caller’s mute state', async () => {
  const el = element();
  assert.equal(await playMedia(el), true);
  assert.equal(el.plays, 2);
  assert.equal(el.muted, false, 'the element is audible again after it started');
});

test('where unmuting pauses the clip (Safari), it plays on muted until a gesture', async () => {
  const listeners = {};
  globalThis.window = { addEventListener: (type, fn) => (listeners[type] = fn) };
  globalThis.window.parent = globalThis.window;
  let allowed = false;
  let muted = false;
  const el = {
    isConnected: true,
    paused: true,
    get muted() {
      return muted;
    },
    set muted(v) {
      muted = v;
      if (!v && !allowed) this.paused = true;
    },
    async play() {
      if (!muted && !allowed) throw Object.assign(new Error('no gesture'), { name: 'NotAllowedError' });
      this.paused = false;
    },
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  try {
    assert.equal(await playMedia(el), true);
    assert.deepEqual([el.paused, el.muted], [false, true]);
    listeners.keydown(); // a key that is no gesture for the browser
    await settled();
    assert.deepEqual([el.paused, el.muted], [false, true]);
    allowed = true;
    listeners.pointerdown();
    await settled();
    assert.deepEqual([el.paused, el.muted], [false, false]);
  } finally {
    delete globalThis.window;
  }
});

test('an element the caller muted stays muted', async () => {
  const el = element({ muted: true });
  assert.equal(await playMedia(el), true);
  assert.equal(el.muted, true);
});

test('a genuine failure does not retry, and the mute state is restored', async () => {
  const el = element({ block: false });
  el.play = () => Promise.reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
  assert.equal(await playMedia(el), false);
  assert.equal(el.muted, false);
});

test('a failed muted retry restores the caller’s mute state', async () => {
  const el = element();
  el.play = () => Promise.reject(Object.assign(new Error('still blocked'), { name: 'NotAllowedError' }));
  assert.equal(await playMedia(el), false);
  assert.equal(el.muted, false);
});

test('playMedia accepts anything without a play method', async () => {
  assert.equal(await playMedia(null), false);
  assert.equal(await playMedia({}), false);
});
