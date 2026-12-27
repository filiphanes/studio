/**
 * A mix of Playout as a desk, with the real engine: sound that is really mixed, and its meters.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/audio/test/playout-engine.test.mjs        needs the engine (make -C ext/gst/engine)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { until } from '../../../test/helpers/browser-harness.mjs';
import { meterReader } from '../lib/model.js';
import { near, startAudio } from './hub.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ENGINE = path.join(ROOT, 'ext/gst/bin', `${{ win32: 'windows' }[process.platform] ?? process.platform}-${{ x64: 'amd64' }[process.arch] ?? process.arch}`, 'gst-host');
const skip = fs.existsSync(ENGINE) ? undefined : 'gst engine binary not found; run make -C ext/gst/engine';
const WAIT = { timeout: 30_000, interval: 50 };

test('sound through the engine: every strip meters its own layer, and faders, mutes and the equaliser change what is heard', { timeout: 90_000, skip }, async (t) => {
  const tone = (freq, volume) => ({ name: 'Tone', order: 0, kind: 'custom', always: true, hasVideo: true, hasAudio: true, pipeline: `videotestsrc is-live=true pattern=black ! video/x-raw,width=320,height=180,framerate=25/1 ! videoconvert name=vout audiotestsrc is-live=true freq=${freq} volume=${volume} ! audioconvert name=aout` });
  const audio = await startAudio('playout', 'main', {
    'config/ext/gst': { enabled: true },
    'config/ext/playout': { enabled: true },
    'playout/input/low': tone(440, 0.5),
    'playout/input/high': tone(3000, 0.125),
    // 15 has a strip and no picture, 20 a picture that is switched off, and both stand between the two that sound.
    'playout/main/layer/10/producer': { type: 'input', input: 'low' },
    'playout/main/layer/15/volume': 0,
    'playout/main/layer/20/producer': { type: 'color', color: '#203040' },
    'playout/main/layer/20/on': false,
    'playout/main/layer/30/producer': { type: 'input', input: 'high' },
  });
  t.after(() => audio.stop());
  const { bus, get, set } = audio;
  let last = null;
  bus.subscribe('audio/desk/@meter', (data) => (last = new Uint8Array(data)));
  const watch = bus.token('audio/desk/@watch/test');
  t.after(watch);
  await until(async () => (await get('audio/desk/about'))?.strips.ch.numbers.join() === '10,15,20,30', { ...WAIT, what: 'the strips' });
  const read = meterReader(await get('audio/desk/about'));
  const out = (kind, n) => (last ? read(new DataView(last.buffer, last.byteOffset, last.byteLength), kind, n).out : null);
  const levels = () => ({ low: out('ch', 10), none: out('ch', 15), off: out('ch', 20), high: out('ch', 30), main: out('main', 1) });
  const settles = (test, what) => until(() => test(levels()), { ...WAIT, what }).catch((err) => assert.fail(`${err.message}: ${JSON.stringify(levels())}`));
  const at = (got, want) => got !== null && Math.abs(got - want) < 0.7;

  await settles((l) => at(l.low, -6) && at(l.high, -18), 'both tones, each on its own strip');
  const { none, off } = levels();
  assert.equal(none, null, 'a strip without a picture has no level');
  assert.ok(off < -59, `one that is switched off is silent: ${off}`);

  await set('audio/desk/ch/10/fader', -20);
  await settles((l) => at(l.low, -26) && at(l.high, -18), 'the fader');
  await set('audio/desk/ch/30/mute', true);
  await settles((l) => l.high < -59 && at(l.low, -26) && at(l.main, -26), 'the mute, and the main has only the other');
  assert.equal((await get('playout/main/layer/30/live')).visible, true, 'the picture stays');
  await set('audio/desk/ch/30/mute', false);
  await settles((l) => at(l.high, -18), 'heard again');

  // 12 dB up where the low tone is: the other strip hears nothing of it.
  await bus.request('audio/desk/@apply', { strip: 'ch/10', values: { 'eq/2/freq': 440, 'eq/2/gain': 12, 'eq/on': true } });
  await settles((l) => at(l.low, -14) && at(l.high, -18), 'the equaliser');

  await set('audio/desk/main/1/mute', true);
  await settles((l) => l.main < -59 && at(l.low, -14), 'the main muted, the strips as they were');
  await set('audio/desk/main/1/mute', false);
  await set('audio/desk/main/1/fader', -10);
  await settles((l) => l.main > -24 && l.main < -17, 'the main lower'); // both tones make a peak of −10 dB at most
  near((await get('playout/main/master')), -10, 0.001);
});

// An operator puts clips on layers of a mix that has been on air for hours: the first layer of all, and one beside it.
test('a layer that gets its sound while the mix is running is heard and metered', { timeout: 90_000, skip }, async (t) => {
  const tone = { name: 'Tone', order: 0, kind: 'custom', always: true, hasVideo: true, hasAudio: true, pipeline: 'videotestsrc is-live=true pattern=black ! video/x-raw,width=320,height=180,framerate=25/1 ! videoconvert name=vout audiotestsrc is-live=true freq=440 volume=0.25 ! audioconvert name=aout' };
  const audio = await startAudio('playout', 'main', { 'config/ext/gst': { enabled: true }, 'config/ext/playout': { enabled: true }, 'playout/input/tone': tone });
  t.after(() => audio.stop());
  const { bus, get, set } = audio;
  for (const unit of ['channel/main', 'producer/in=tone']) await until(async () => (await get(`gst/main/${unit}/status`))?.state === 'playing', { ...WAIT, what: `${unit} playing` });
  // A frame has four bytes per layer in their order, the master last: the left peak first, -60 dB to 0 as 0 to 255.
  let peaks = [];
  let want = [];
  let row = 0; // frames in a row that read what is wanted: a mixer that drops most of a late source lets some through
  bus.subscribe('playout/main/@meter', (data) => {
    peaks = Array.from({ length: data.length / 4 }, (_, i) => (data[i * 4] / 255) * 60 - 60);
    row = peaks.length === want.length && peaks.every((got, i) => Math.abs(got - want[i]) < 0.7) ? row + 1 : 0;
  });
  const reads = (levels, what) => {
    [want, row] = [levels, 0];
    return until(() => row >= 50, { ...WAIT, timeout: 12_000, what: `${what}, for two seconds` }).catch((err) => assert.fail(`${err.message}: ${JSON.stringify(peaks)}`));
  };
  await reads([-60], 'a mix with nothing in it');
  await set('playout/main/layer/10/producer', { type: 'input', input: 'tone' });
  await reads([-12, -12], 'the first layer, and the master');
  await set('playout/main/layer/20/producer', { type: 'input', input: 'tone' });
  await reads([-12, -12, -6], 'two layers of the same tone, 6 dB more in the master');
});
