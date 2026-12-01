import assert from 'node:assert/strict';
import test from 'node:test';
import { playMedia } from '../../../public/media-play.js';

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
