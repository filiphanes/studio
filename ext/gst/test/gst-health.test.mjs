/**
 * A channel's programme health: `gst/channel/<id>/@stats` (the frame gauge the bus watch publishes) and the
 * picture that keeps coming when every input is gone. The mixer is forced live and has a permanent
 * background pad, so deleting the last Producer (and then every layer) must not stop the frames; the gauge
 * measures the intervals from outside the pipeline and is what a station can watch.
 *
 *   node test/run.mjs ext/gst/test/gst-health.test.mjs   (HUB_BIN=dist/studio-agent by default)
 *
 * Skipped when the hub is missing (`cargo dist`) or the engine binary for this platform is not built
 * (`make -C ext/gst/engine`). GST_HOST_BIN overrides the engine path; HUB_BIN the hub executable.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BIN, ROOT, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { crashableHub } from '../../../test/helpers/crash-hub.mjs';

function engineBinary() {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
}

const ENGINE = engineBinary();
const SKIP = !fs.existsSync(BIN)
  ? `${BIN} not found; run cargo dist`
  : !ENGINE || !fs.existsSync(ENGINE)
    ? 'gst engine binary not found; run make -C ext/gst/engine'
    : undefined;

const WIDTH = 320;
const HEIGHT = 180;
const FPS = 25;
/** One I420 frame as the raw consumer writes it. */
const FRAME_BYTES = (WIDTH * HEIGHT * 3) / 2;
const CHANNEL = 'gst/main/channel/keep';
const PRODUCER = 'gst/main/producer/test=keep';

test('gst: the programme keeps producing when every input is gone, and @stats says so', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await crashableHub();
  let bus = null;
  t.after(async () => {
    try {
      if (bus?.status === 'online') {
        await bus.kv.put('config/ext/gst', { enabled: false });
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: 15_000, what: 'ext/gst disabled' }).catch(() => {});
      }
    } finally {
      bus?.close();
      await hub.cleanup();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.log().slice(-6000)}`;
    throw err;
  };
  const status = (key, state = 'playing') =>
    until(async () => {
      const rec = await bus.kv.fetch(key);
      if (rec?.state === 'error') throw new Error(`${key}: ${JSON.stringify(rec.error ?? rec)}`);
      return rec?.state === state ? rec : null;
    }, { timeout: 30_000, what: `${key} ${state}` }).catch(fail);

  await hub.start();
  bus = await hub.connect('gst-health-test');
  await bus.kv.put('config/ext/gst', { enabled: true });
  await hub.running(bus, 'gst');
  await until(() => bus.kv.fetch('gst/main/status'), { timeout: 30_000, what: 'gst/main/status' }).catch(fail);

  // The gauge of the channel, one JSON record a second, before anything exists on it.
  const gauges = [];
  const off = bus.subscribe(`${CHANNEL}/@stats`, (value) => gauges.push(value));
  t.after(off);
  const latest = () => gauges.at(-1);

  const out = path.join(hub.home, 'programme.i420');
  const size = () => (fs.existsSync(out) ? fs.statSync(out).size : 0);
  const producer = (pipeline) => bus.kv.put(PRODUCER, { owner: 'test', id: 'test=keep', pipeline, has_video: true, has_audio: false });
  const channel = (layers) => bus.kv.put(CHANNEL, {
    owner: 'test', id: 'keep', width: WIDTH, height: HEIGHT, fps: `${FPS}/1`, sample_rate: 48000, audio_channels: 2,
    background: '#000000', layers,
  });

  await producer('videotestsrc is-live=true pattern=smpte');
  await status(`${PRODUCER}/status`);
  await channel([{ layer: 1, front: 'a', a: { source: 'prod=test=keep', audio: false } }]);
  await status(`${CHANNEL}/status`);
  await bus.kv.put('gst/main/consumer/out=keep=raw', {
    owner: 'test', id: 'out=keep=raw', channel: 'keep', stream: 'video',
    kind: { type: 'pipeline', pipeline: `videoconvert name=in_v ! video/x-raw,format=I420 ! filesink location="${out}" buffer-mode=unbuffered` },
  });
  await status('gst/main/consumer/out=keep=raw/status');
  await until(() => size() >= FRAME_BYTES * 10, { timeout: 30_000, what: 'the raw programme frames' }).catch(fail);
  await until(() => latest()?.window === 60, { timeout: 30_000, what: 'a full gauge window' }).catch(fail);
  t.diagnostic(`running: ${JSON.stringify(latest())}`);

  // Every input dies: the last Producer goes.
  await bus.kv.delete(PRODUCER);
  await until(async () => !(await bus.kv.fetch(`${PRODUCER}/status`)), { timeout: 15_000, what: 'the producer status removed' }).catch(fail);
  // The gauge window is two seconds at 25 fps (60 frames): wait one more before trusting the average.
  await wait(3000);
  const before = { frames: latest().frames, size: size(), since: latest().since };
  await wait(2000);
  const after = latest();
  const gained = after.frames - before.frames;
  const rate = gained / ((after.since - before.since) / 1000);
  const bytes = size() - before.size;
  t.diagnostic(`no producer: ${JSON.stringify(after)}, ${gained} frames, ${rate.toFixed(1)} fps, ${bytes} bytes in 2 s`);
  assert.ok(rate > FPS * 0.8 && rate < FPS * 1.2, `the channel produced at ${rate.toFixed(1)} fps in 2 s with no input`);
  assert.ok(bytes >= 40 * FRAME_BYTES, `the consumer got ${bytes} bytes in 2 s with no input`);
  assert.ok(after.intervalMs > 30 && after.intervalMs < 55, `the frame interval stays near 40 ms: ${after.intervalMs}`);
  assert.ok(after.worstMs < 150, `no stalled window while inputs went away: ${after.worstMs}`);
  assert.equal((await bus.kv.fetch(`${CHANNEL}/status`))?.state, 'playing');

  // And every layer goes: the background pad alone still produces.
  await channel([]);
  await wait(3000);
  const empty = { frames: latest().frames, size: size(), since: latest().since };
  await wait(1500);
  const final = latest();
  const emptyRate = (final.frames - empty.frames) / ((final.since - empty.since) / 1000);
  t.diagnostic(`no layers: ${JSON.stringify(final)}, ${final.frames - empty.frames} frames, ${emptyRate.toFixed(1)} fps in 1.5 s`);
  assert.ok(emptyRate > FPS * 0.8 && emptyRate < FPS * 1.2, `the background alone keeps the programme at ${emptyRate.toFixed(1)} fps`);
  assert.ok(size() > empty.size, 'and reaching the consumer');
  assert.ok(final.intervalMs > 30 && final.intervalMs < 55, `the interval stays near 40 ms: ${final.intervalMs}`);
});
