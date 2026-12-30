/**
 * The shared source-aspect helper: a producer's shape from its record, before the engine reports caps.
 *
 *   node test/run.mjs ext/playout/test/playout-source-aspect.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { capsSize, containRect, parseDeviceMode, sourceAspect } from '../source-aspect.js';

test('a text input keeps its frame aspect before it is live', () => {
  const aspect = sourceAspect(
    { type: 'input', input: 'card' },
    { input: () => ({ kind: 'text', width: 1280, height: 720 }) },
  );
  assert.equal(aspect, 16 / 9);
});

test('what is on air wins over the record, a capture mode over a hint, the device’s caps come last', () => {
  const device = { kind: 'device', device: 'cam', deviceMode: '1280x720@50', aspect: 2 };
  const devices = [{ id: 'cam', caps: ['video/x-raw, format=NV12, width=(int)640, height=(int)480'] }];
  const of = (record, more = {}) => sourceAspect({ type: 'input', input: 'x' }, { input: () => record, devices, ...more });
  assert.equal(of(device, { status: () => ({ video: { width: 1000, height: 1000 } }) }), 1);
  assert.equal(of(device, { status: () => ({ video: { width: 0, height: 0 } }) }), 16 / 9);
  assert.equal(of({ ...device, deviceMode: 'auto' }), 2);
  assert.equal(of({ ...device, deviceMode: null, aspect: null }), 4 / 3);
  assert.equal(of({ kind: 'device', device: 'gone' }), null);
  assert.equal(of({ kind: 'color' }), 16 / 9);
  assert.equal(of({ kind: 'screen', regionX: 0, regionY: 0, regionWidth: 1280, regionHeight: 720 }), 16 / 9);
  assert.equal(of({ kind: 'screen', regionWidth: 0, regionHeight: 0, aspect: 2 }), 2);
  assert.equal(of({ kind: 'screen', regionWidth: 0, regionHeight: 0 }), null);
  assert.equal(of({ kind: 'page', width: 1080, height: 1920 }), 9 / 16);
  assert.equal(of(null), null);
  assert.equal(sourceAspect({ type: 'route', channel: 'main' }, { channel: (id) => id === 'main' && { width: 1920, height: 1080 } }), 16 / 9);
  assert.equal(sourceAspect({ type: 'page', width: 400, height: 100 }), 4);
  for (const producer of [null, [], { type: 'color' }, { type: 'input' }]) assert.equal(sourceAspect(producer), null);
});

test('modes and caps as devices write them', () => {
  assert.deepEqual(parseDeviceMode(' 1920x1080@30 '), { width: 1920, height: 1080, frameRate: 30 });
  assert.deepEqual(parseDeviceMode('1280x720'), { width: 1280, height: 720, frameRate: null });
  for (const bad of ['', null, '1920', '1920x', '00x00', '1920x1080@', 'x1080']) assert.equal(parseDeviceMode(bad), null, String(bad));
  assert.deepEqual(capsSize(['audio/x-raw', 'video/x-raw,width=320,height=240']), { width: 320, height: 240 });
  for (const none of [null, 'width=1,height=1', ['video/x-raw,width=320']]) assert.equal(capsSize(none), null);
});

test('a picture is contained in its place: centred, never stretched', () => {
  const place = { x: 0.5, y: 0, width: 0.5, height: 1, z: 3 };
  assert.deepEqual(containRect(place, 16 / 9, 1920, 1080), { x: 0.5, y: 0.25, width: 0.5, height: 0.5, z: 3 }, 'bars above and below');
  assert.deepEqual(containRect({ x: 0, y: 0, width: 1, height: 1 }, 1, 200, 100), { x: 0.25, y: 0, width: 0.5, height: 1 }, 'bars beside');
  for (const args of [[0, 1, 1], [1, 0, 1], [NaN, 1, 1]]) assert.equal(containRect(place, ...args), place);
});
