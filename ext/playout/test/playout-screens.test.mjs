/**
 * Screen outputs: an output of `kind: 'screen'` is a `gst/consumer` of type `screen`. The engine shows the
 * channel with glimagesink in a window it places on a monitor (ext/gst/engine/src/screen.rs). Here: the record
 * check, the consumer spec, and the derive step writing it (or reporting the output unavailable).
 *
 *   node test/run.mjs ext/playout/test/playout-screens.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { desiredKeys } from '../server/derive.js';
import { consumerSpec, outputRecordProblem, screenSettings } from '../server/templates.js';

const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
const STATUS = {
  display: { available: true, placement: 'native', screens: [{ index: 0, name: 'Built-in', x: 0, y: 0, width: 1512, height: 982, scale: 2, primary: true }] },
  elements: { glimagesink: true, autoaudiosink: true },
};

test('screen: the settings default to full screen on the first monitor, silent', () => {
  assert.deepEqual(screenSettings({ kind: 'screen' }), { display: 0, mode: 'fullscreen', width: 1280, height: 720, sound: false });
  assert.deepEqual(screenSettings({ kind: 'screen', display: 2, screenMode: 'window', width: 960, height: 540, sound: true }), {
    display: 2,
    mode: 'window',
    width: 960,
    height: 540,
    sound: true,
  });
});

test('screen: a bad monitor, mode, size or sound is refused at the write', () => {
  assert.equal(outputRecordProblem({ name: 'x', kind: 'screen' }), null);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', display: -1 }), /display/);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', display: 1.5 }), /display/);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', screenMode: 'kiosk' }), /screenMode/);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', width: 8 }), /width/);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', height: 9000 }), /height/);
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', sound: 'yes' }), /sound/);
});

test('screen: the consumer is a screen kind; sound adds the audio, a window carries its size', () => {
  assert.deepEqual(consumerSpec('main', 'wall', { name: 'Wall', kind: 'screen' }, STATUS), {
    key: 'gst/consumer/out=main=wall',
    value: { owner: 'playout', id: 'out=main=wall', channel: 'main', stream: 'video', kind: { type: 'screen', mode: 'fullscreen', display: 0, title: 'Wall' } },
  });
  const windowed = consumerSpec('main', 'wall', { name: 'Wall', kind: 'screen', display: 1, screenMode: 'window', width: 960, height: 540, sound: true }, STATUS).value;
  assert.equal(windowed.stream, 'audio_video');
  assert.deepEqual(windowed.kind, { type: 'screen', mode: 'window', display: 1, title: 'Wall', width: 960, height: 540 });
});

test('screen: without a window server or glimagesink the output is unavailable, not a broken graph', () => {
  const unavailable = (status, record = { name: 'Wall', kind: 'screen' }) => {
    try {
      consumerSpec('main', 'wall', record, status);
    } catch (err) {
      return { code: err.code, runtime: err.runtime, message: err.message };
    }
    return null;
  };
  assert.deepEqual(unavailable({ ...STATUS, display: { available: false, screens: [] } })?.runtime, 'window-server');
  assert.equal(unavailable({ elements: STATUS.elements })?.code, 'unavailable', 'an engine that reports no display');
  const noGl = unavailable({ ...STATUS, elements: { glimagesink: false } });
  assert.equal(noGl.runtime, 'screen-runtime');
  assert.match(noGl.message, /glimagesink/);
  assert.match(unavailable({ ...STATUS, elements: { glimagesink: true } }, { name: 'Wall', kind: 'screen', sound: true }).message, /autoaudiosink/);
});

test('screen: derive writes the consumer while the output is on', () => {
  const snapshot = (on, status = STATUS) =>
    new Map(
      Object.entries({
        'gst/status': status,
        'channel/playout/main': CHANNEL,
        'playout/main/output/wall': { name: 'Wall', kind: 'screen', display: 0 },
        'playout/main/output/wall/on': on,
      }).map(([k, value]) => [k, { value, updated: 1 }]),
    );
  const consumers = (snap) => {
    const { entries } = desiredKeys(snap, { filesDir: '/tmp', mixers: new Map(), activeInputs: [] });
    return [...entries].filter(([k]) => k.startsWith('gst/consumer/')).map(([k, e]) => [k, e.value]);
  };
  assert.deepEqual(consumers(snapshot(true)), [
    ['gst/consumer/out=main=wall', { owner: 'playout', id: 'out=main=wall', channel: 'main', stream: 'video', kind: { type: 'screen', mode: 'fullscreen', display: 0, title: 'Wall' } }],
  ]);
  assert.deepEqual(consumers(snapshot(false)), []);
  const blind = desiredKeys(snapshot(true, { ...STATUS, display: { available: false, screens: [] } }), { filesDir: '/tmp', mixers: new Map(), activeInputs: [] });
  assert.deepEqual([...blind.entries.keys()].filter((k) => k.startsWith('gst/consumer/')), []);
  assert.ok(blind.problems.some((p) => p.runtime === 'window-server' && p.statusKey === 'playout/main/output/wall/status'), JSON.stringify(blind.problems));
});
