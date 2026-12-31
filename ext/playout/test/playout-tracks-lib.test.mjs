/** What a recording by track is made of, and the bars of its waveform, without an engine: node test/run.mjs ext/playout/test/playout-tracks-lib.test.mjs */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { folderOf } from '../server/tracks.js';
import { FORMATS, channelsOf, fileOf, sizeOf, sourceOf, tracksOf } from '../tracks.js';
import { DEFAULT_RECORDING_FORMAT, RECORDING_FORMAT_LABELS } from '../server/defaults.js';
import { BARS, createWave, historyQuery, parseFrame } from '../waveform.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

test('a device as the engine lists it: its channels and how it is opened', () => {
  assert.equal(channelsOf(['audio/x-raw, format=(string){ F32LE, S24LE }, rate=(int)48000, channels=(int)48, channel-mask=(bitmask)0x0']), 48);
  assert.equal(channelsOf(['audio/x-raw, rate=[ 1, 384000 ], channels=[ 1, 32 ]', 'audio/x-raw, channels=2']), 2, 'a fixed number first');
  assert.equal(channelsOf(['audio/x-raw, rate=(int)[ 1, 384000 ], channels=(int)[ 1, 32 ]']), 32);
  assert.equal(channelsOf([]), 0);
  assert.equal(channelsOf(undefined), 0);
  assert.equal(sourceOf({ element: 'osxaudiosrc', props: { 'unique-id': 'a "b" \\c', loop: true } }), 'osxaudiosrc unique-id="a \\"b\\" \\\\c" loop=true');
});

test('tracks: every channel, a pair as one, and a file name any disk takes', () => {
  const held = { 1: { name: 'Kick' }, 2: { on: false }, 3: { name: 'Keys', stereo: true }, 4: { name: 'hidden by the pair' }, 6: { stereo: true } };
  const tracks = tracksOf((n) => held[n], 6);
  assert.deepEqual(tracks.map(({ n, channels, on }) => [n, channels, on]), [[1, [1], true], [2, [2], false], [3, [3, 4], true], [5, [5], true], [6, [6], true]]);
  assert.deepEqual(tracks.map((track) => fileOf(track, 'flac')), ['01 Kick.flac', '02.flac', '03-04 Keys.flac', '05.flac', '06.flac']);
  assert.equal(fileOf({ channels: [7], name: ' ../Sp:ev*  "Ján" ... ' }, 'opus'), '07 .. Sp ev Ján.opus');
  assert.match(folderOf(Date.now()), /^ograf\/media\/recordings\/\d{4}-\d\d-\d\d \d\d-\d\d-\d\d$/);
});

test('formats: the ones the document takes, each with its chain, and what an hour is', () => {
  const { enum: ids, default: standard, gddOptions } = manifest.properties['config/playout/recording'].properties.format;
  assert.deepEqual([Object.keys(FORMATS), DEFAULT_RECORDING_FORMAT], [ids, standard]);
  assert.deepEqual(RECORDING_FORMAT_LABELS, gddOptions.labels);
  for (const { encoders = [undefined], chain } of Object.values(FORMATS)) assert.ok(!/undefined|NaN/.test(chain(encoders[0], 2)) && chain(encoders[0], 2).includes(encoders[0] ?? 'wavenc'));
  assert.equal(FORMATS.opus96.chain('opusenc', 2).match(/bitrate=(\d+)/)[1], '192000', 'the rate is for each channel');
  const sizes = (channels, rate) => ['wav24', 'wav16', 'wav32', 'flac24', 'opus96', 'aac256'].map((id) => sizeOf(FORMATS[id], channels, rate));
  assert.deepEqual(sizes(48), ['25 GB', '17 GB', '33 GB', '~14 GB', '2.1 GB', '5.5 GB']);
  assert.deepEqual(sizes(2, 96_000), ['2.1 GB', '1.4 GB', '2.8 GB', '~1.2 GB', '86 MB', '230 MB'], 'twice the rate is twice the size, but not where the rate is set');
});

/** A frame as the engine makes it of columns [[channel 1, channel 2], …]. */
function frame(epoch, first, step, columns) {
  const bytes = new Uint8Array(16 + columns.length * 2);
  const view = new DataView(bytes.buffer);
  [epoch, first, step].forEach((n, i) => view.setUint32(i * 4, n, true));
  view.setUint16(12, 2, true);
  view.setUint16(14, columns.length, true);
  bytes.set(columns.flat(), 16);
  return parseFrame(bytes);
}
const merged = (columns, first, step) => {
  const out = [];
  for (let at = 0; at < columns.length; at++) {
    const bar = Math.floor(at / step);
    out[bar] = out[bar] ? [Math.min(out[bar][0], columns[at][0]), Math.min(out[bar][1], columns[at][1])] : [...columns[at]];
  }
  return { first, bars: out };
};
const shown = (wave) => ({ first: wave.columnOf(0), bars: Array.from({ length: wave.count }, (_, bar) => [wave.at(bar, 0), wave.at(bar, 1)]) });
const noise = Array.from({ length: 500 }, (_, i) => [(i * 37) % 200, (i * 91) % 251]);

test('a frame that is not one is nothing', () => {
  assert.equal(parseFrame(null), null);
  assert.equal(parseFrame(new Uint8Array(10)), null);
  assert.equal(parseFrame(new Uint8Array(17)), null);
});

test('the last minute: bars move on, and are the ones the engine would send', () => {
  for (const step of [1, 4]) {
    const wave = createWave({ span: 16 * step, bars: 16 });
    assert.equal(wave.add(frame(1, 0, 1, noise.slice(0, 2))), null, 'the past is asked for first');
    wave.load(frame(1, 0, step, merged(noise.slice(0, 2), 0, step).bars));
    let moved = 0;
    for (let at = 2; at < 400; at += 2) {
      const { shift, from } = wave.add(frame(1, at, 1, noise.slice(at, at + 2)));
      moved += shift;
      assert.ok(from < wave.count && from >= wave.count - 2);
    }
    const first = Math.ceil(400 / step - 16) * step;
    assert.deepEqual(shown(wave), merged(noise.slice(first, 400), first, step));
    assert.equal(moved, 400 / step - merged(noise.slice(0, 2), 0, step).bars.length);
  }
});

test('everything since a beginning: twice the time in the same bars when they are full', () => {
  const wave = createWave({ bars: 16 });
  wave.load(frame(1, 10, 1, noise.slice(10, 13)));
  for (let at = 13; at < 450; at += 2) wave.add(frame(1, at, 1, noise.slice(at, at + 2)));
  assert.equal(wave.step, 32);
  assert.deepEqual(shown(wave), merged(noise.slice(10, 451), 10, 32));
});

test('what does not follow on what is here is asked for again; what is here already changes nothing', () => {
  const wave = createWave({ span: 16, bars: 16 });
  wave.load(frame(1, 0, 1, noise.slice(0, 8)));
  assert.equal(wave.add(frame(1, 10, 1, noise.slice(10, 12))), null, 'a gap');
  assert.equal(wave.add(frame(2, 8, 1, noise.slice(8, 10))), null, 'the device was opened again');
  assert.deepEqual(wave.add(frame(1, 6, 1, noise.slice(6, 8))), { shift: 0, from: 6 });
  assert.deepEqual(shown(wave), merged(noise.slice(0, 8), 0, 1));
});

test('a short time has a bar per column, a long one as many as the picture', () => {
  assert.deepEqual([100, 600, 36_000].map((span) => [createWave({ span }).bars, historyQuery(span).bars]), [[100, 100], [BARS, BARS], [BARS, BARS]]);
  assert.deepEqual([createWave().bars, historyQuery(null)], [BARS, { bars: BARS }]);
});
