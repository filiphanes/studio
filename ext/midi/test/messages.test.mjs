/** What MIDI messages are on the bus (ext/midi/messages.js) and how ports are named (native.js). No ports. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { endsNotes, quarterFrame, read, write } from '../messages.js';
import { portsOf } from '../native.js';

const plain = (bytes) => read(bytes).map(({ key, value }) => [key, value]);

test('midi: channel messages', () => {
  assert.deepEqual(plain([0x90, 60, 100]), [['note/1/60', 100]]);
  assert.deepEqual(plain([0x9f, 60, 0]), [['note/16/60', 0]], 'a note on with no velocity lets it go');
  assert.deepEqual(plain([0x81, 60, 64]), [['note/2/60', 0]], 'however fast it was let go');
  assert.deepEqual(plain([0xb0, 7, 127]), [['cc/1/7', 127]]);
  assert.deepEqual(plain([0xc9, 0]), [['program/10', 0], ['program/10/0', null]]);
  assert.deepEqual(plain([0xd0, 5]), [['pressure/1', 5]]);
  assert.deepEqual(plain([0xa0, 60, 5]), [['pressure/1/60', 5]]);
  assert.deepEqual([[0, 0], [0, 64], [127, 127]].map(([a, b]) => plain([0xe0, a, b])[0]), [['bend/1', 0], ['bend/1', 8192], ['bend/1', 16383]]);
});

test('midi: system messages, and what is no use', () => {
  assert.deepEqual([[0xfa], [0xfb], [0xfc], [0xf3, 4]].map((m) => plain(m)[0]), [['start', null], ['continue', null], ['stop', null], ['song', 4]]);
  for (const m of [[], [0xf8], [0xf1, 3], [0xf2, 1, 2], [0xfe], [0xff], [0xf0, 0x7e, 0xf7], [60, 100], [0x90], [0x90, 60], [0xb0, 7], [0xc0], [0xe0, 1], [0xf3]]) assert.deepEqual(read(m), [], JSON.stringify(m));
});

test('midi: only a control on its way may be thinned out', () => {
  const position = (...bytes) => read(bytes).map((m) => m.position);
  assert.deepEqual([position(0xb0, 7, 64), position(0xb0, 7, 0), position(0xb0, 7, 127)], [[true], [false], [false]]);
  assert.deepEqual([position(0xe0, 0, 64), position(0xe0, 0, 0), position(0xe0, 127, 127)], [[true], [false], [false]]);
  assert.deepEqual([position(0x90, 60, 64), position(0xc0, 5), position(0xf3, 5)], [[false], [false, false], [false]]);
  assert.deepEqual([119, 120, 121, 122, 123, 127].map(endsNotes), [false, true, false, false, true, true]);
});

test('midi: what is written is what would be read', () => {
  for (const bytes of [[0x90, 60, 100], [0x9f, 60, 0], [0xb0, 7, 127], [0xb3, 7, 64], [0xc9, 3], [0xd0, 5], [0xa0, 60, 5], [0xe0, 0, 64], [0xef, 127, 127], [0xf3, 4], [0xfa], [0xfb], [0xfc]]) {
    const [{ key, value, position }] = read(bytes);
    assert.deepEqual([write(key, value).bytes, write(key, value).position], [bytes, position], key);
  }
  assert.deepEqual(write('program/10/3', null).bytes, [0xc9, 3]);
  assert.deepEqual([true, false, 300, -1, 63.6, '12'].map((v) => write('cc/1/7', v).bytes[2]), [127, 0, 127, 0, 64, 12]);
  assert.deepEqual(write('bend/1', true).bytes, [0xe0, 127, 127]);
  assert.deepEqual(['note/1/1', 'cc/1/7', 'cc/1/123', 'bend/1', 'pressure/1', 'program/1', 'start'].map((k) => write(k, 1).lasts), [true, true, false, true, false, false, false]);
});

test('midi: what is no message is refused', () => {
  for (const key of ['', 'note', 'note/1', 'note/0/1', 'note/17/1', 'note/1/128', 'note/1/1/1', 'cc/1/x', 'cc/1/-1', 'bend/1/1', 'program', 'tick', 'constructor', 'start/1', 'note/1/']) assert.throws(() => write(key, 1), { code: 'invalid' }, key);
  for (const value of [null, undefined, 'on', '', NaN, {}, [1]]) assert.throws(() => write('cc/1/7', value), { code: 'invalid' }, String(value));
});

test('midi: a quarter frame of timecode', () => {
  assert.deepEqual([[0xf1, 0x23], [0xf1, 0], [0xf1], [0xf8], [0x90, 1, 1]].map(quarterFrame), [0x23, 0, null, null, null]);
});

test('midi: a port is known by its name', () => {
  const names = (platform, ...raw) => portsOf({ getPortCount: () => raw.length, getPortName: (i) => raw[i] }, platform).map((p) => p.name);
  assert.deepEqual(names('darwin', 'Pad', 'Keys', 'Pad'), ['Pad', 'Keys', 'Pad (2)']);
  assert.deepEqual(names('linux', 'Launchkey MK3:Launchkey MK3 MIDI 1 20:0', 'Launchkey MK3:Launchkey MK3 MIDI 1 24:0', 'VMPK Output:out 130:0', 'odd'), ['Launchkey MK3 MIDI 1', 'Launchkey MK3 MIDI 1 (2)', 'VMPK Output out', 'odd']);
  assert.deepEqual(names('linux', 'RtMidi Input Client:RtMidi Input 130:0', 'RtMidi Output Client:RtMidi Output 131:0', 'Pad:Pad 20:0'), ['Pad'], "our own connections");
  assert.deepEqual(names('win32', 'Pad 20:0'), ['Pad 20:0'], 'only ALSA adds numbers');
  assert.deepEqual(portsOf({ getPortCount: () => 3, getPortName: (i) => ['Pad', '', 'Pad'][i] }, 'darwin').map((p) => [p.index, p.name]), [[0, 'Pad'], [2, 'Pad (2)']], 'a port that is just going');
});

test('midi: every platform that is released has its library', () => {
  const dir = new URL('../vendor/julusian-midi-3.9.0/', import.meta.url);
  for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']) assert.ok(fs.statSync(new URL(`prebuilds/midi-${platform}/node-napi-v7.node`, dir)).size > 100_000, platform);
  for (const licence of ['LICENSE', 'LICENSE-RtMidi']) assert.match(fs.readFileSync(new URL(licence, dir), 'utf8'), /Permission is hereby granted/);
});
