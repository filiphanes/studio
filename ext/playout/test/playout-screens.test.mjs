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
import { monitorChoices, pinned } from '../monitors.js';
import { createInput, createOutput } from '../server/records.js';
import { consumerSpec, outputRecordProblem, screenSettings } from '../server/templates.js';

const CHANNEL = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
const STATUS = {
  display: { available: true, placement: 'native', screens: [{ index: 0, name: 'Built-in', x: 0, y: 0, width: 1512, height: 982, scale: 2, primary: true }] },
  elements: { glimagesink: true, autoaudiosink: true },
};
const DESK = { index: 0, id: 'Built-in#AAAA-1', name: 'Built-in', x: 0, y: 0, width: 1512, height: 982, primary: true };
const WALL = { index: 1, id: 'EPSON PJ#BBBB-2', name: 'EPSON PJ', x: 1512, y: 0, width: 1920, height: 1080, primary: false };

test('screen: a number becomes the monitor that has it, and only where the engine gives it an id', () => {
  assert.equal(pinned([DESK, WALL], 1), WALL.id);
  assert.equal(pinned([DESK], 1), 1, 'a monitor that is not there yet');
  assert.equal(pinned([DESK], WALL.id), WALL.id, 'an id stays');
  assert.equal(pinned(STATUS.display.screens, 0), 0, 'an engine without ids');
  assert.equal(createOutput({ channel: 'main', kind: 'screen', screens: [DESK, WALL], schema: { schema: { properties: { display: { default: 0 } } } } }).record.display, DESK.id);
  assert.equal(createInput({ kind: 'screen', screens: [DESK, WALL], schema: { schema: { properties: { display: { default: 0 } } } } }).record.display, DESK.id);
});

test('screen: the picker offers the monitors, and the chosen one by its name while it is away', () => {
  const words = { monitor: 'Display', primary: 'Primary', missing: 'not connected' };
  const both = monitorChoices([DESK, WALL], WALL.id, words);
  assert.deepEqual(both.values, [DESK.id, WALL.id]);
  assert.equal(both.labels[DESK.id], '1: Built-in · 1512×982 (Primary)');
  // macOS renumbers the names of two monitors of one model; the record keeps the id it has.
  assert.deepEqual(monitorChoices([DESK, WALL], 'EPSON PJ (2)#BBBB-2', words).values, [DESK.id, 'EPSON PJ (2)#BBBB-2']);
  const away = monitorChoices([DESK], WALL.id, words);
  assert.deepEqual(away.values, [DESK.id, WALL.id]);
  assert.equal(away.labels[WALL.id], 'EPSON PJ (not connected)');
  assert.equal(monitorChoices([], WALL.id, words).labels[WALL.id], 'EPSON PJ', 'without an engine nobody knows');
});

test('screen: the consumer names the chosen monitor whether or not it is connected: the engine waits for it', () => {
  assert.equal(consumerSpec('main', 'wall', { name: 'Wall', kind: 'screen', display: WALL.id }, STATUS).value.kind.display, WALL.id);
});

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
  assert.match(outputRecordProblem({ name: 'x', kind: 'screen', display: '' }), /display/);
  assert.equal(outputRecordProblem({ name: 'x', kind: 'screen', display: WALL.id }), null);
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
