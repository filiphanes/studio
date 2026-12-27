/**
 * The soak: a four-layer channel encodes its programme to a file for a while, and ffprobe, outside the engine,
 * reads the encoded frames back and looks for gaps. It is the acceptance gate the engine's own tests cannot be:
 * the measurement shares no code with gst-host.
 *
 *   node test/run.mjs ext/gst/test/gst-soak.test.mjs          (20 s by default)
 *   GST_SOAK_SECONDS=60 node test/run.mjs ext/gst/test/gst-soak.test.mjs
 *
 * Skipped when the hub or the engine binary for this platform is missing, or when there is no H.264 encoder
 * and mpegtsmux installed (the engine's own `gst/main/status` says what is).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const has = (cmd) => {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const SKIP = !fs.existsSync(BIN)
  ? `${BIN} not found; run cargo dist`
  : !ENGINE || !fs.existsSync(ENGINE)
    ? 'gst engine binary not found; run make -C ext/gst/engine'
    : !has('ffprobe')
      ? 'ffprobe not found (ffmpeg is the external check)'
      : undefined;

const WIDTH = 640;
const HEIGHT = 360;
const FPS = 25;
const LAYERS = 4;
const SECONDS = Number(process.env.GST_SOAK_SECONDS ?? 20);

/** H.264 encoders in preference order, with the properties that keep them low-latency. */
const ENCODERS = [
  ['x264enc', 'tune=zerolatency speed-preset=ultrafast bitrate=2500 key-int-max=25'],
  ['openh264enc', 'bitrate=2500000'],
  ['vtenc_h264_hw', 'realtime=true bitrate=2500'],
  ['vtenc_h264', 'realtime=true bitrate=2500'],
  ['mfh264enc', ''],
  ['qsvh264enc', ''],
  ['d3d11h264enc', ''],
];

test(`gst: a ${LAYERS}-layer channel encodes ${SECONDS} s without a gap in the programme`, { timeout: 60_000 + SECONDS * 1000, skip: SKIP }, async (t) => {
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
  bus = await hub.connect('gst-soak-test');
  await bus.kv.put('config/ext/gst', { enabled: true });
  await hub.running(bus, 'gst');
  const capabilities = await until(() => bus.kv.fetch('gst/main/status'), { timeout: 30_000, what: 'gst/main/status' }).catch(fail);
  const encoder = ENCODERS.find(([name]) => (capabilities.encoders?.video ?? []).includes(name));
  if (!encoder) return t.skip(`no H.264 encoder installed (the engine reports ${JSON.stringify(capabilities.encoders?.video)})`);
  if (!capabilities.elements?.mpegtsmux) return t.skip('mpegtsmux is not installed');
  const [encoderName, encoderProps] = encoder;
  t.diagnostic(`encoder: ${encoderName}${encoderProps ? ` (${encoderProps})` : ''}`);

  const out = path.join(hub.home, 'programme.ts');
  const snap = path.join(hub.home, 'programme-snapshot.ts');
  for (let i = 1; i <= LAYERS; i++) {
    await bus.kv.put(`gst/main/producer/test=soak${i}`, {
      owner: 'test', id: `test=soak${i}`,
      pipeline: `videotestsrc is-live=true pattern=smpte ! capsfilter caps="video/x-raw,width=${WIDTH},height=${HEIGHT},framerate=${FPS}/1"`,
      has_video: true, has_audio: false,
    });
    await status(`gst/main/producer/test=soak${i}/status`);
  }
  await bus.kv.put('gst/main/channel/soak', {
    owner: 'test', id: 'soak', width: WIDTH, height: HEIGHT, fps: `${FPS}/1`, sample_rate: 48000, audio_channels: 2,
    background: '#000000',
    layers: Array.from({ length: LAYERS }, (_, i) => ({ layer: i + 1, front: 'a', a: { source: `prod=test=soak${i + 1}`, audio: false } })),
  });
  await status('gst/main/channel/soak/status');

  // The gauge the engine publishes beside the encoded file: the internal view of the same run.
  const gauges = [];
  const off = bus.subscribe('gst/main/channel/soak/@stats', (value) => gauges.push(value));
  t.after(off);

  await bus.kv.put('gst/main/consumer/out=soak=ts', {
    owner: 'test', id: 'out=soak=ts', channel: 'soak', stream: 'video',
    kind: { type: 'pipeline', pipeline: `videoconvert name=in_v ! ${encoderName}${encoderProps ? ` ${encoderProps}` : ''} ! h264parse ! mpegtsmux ! filesink location="${out}"` },
  });
  await status('gst/main/consumer/out=soak=ts/status');
  await until(() => (fs.existsSync(out) ? fs.statSync(out).size : 0) > 0, { timeout: 30_000, what: 'the first encoded bytes' }).catch(fail);

  await wait(SECONDS * 1000);
  // Copy while it runs: mpegts is made to be cut anywhere, and the live file has no finalized trailer.
  fs.copyFileSync(out, snap);
  const worst = Math.max(...gauges.map((g) => g.worstMs ?? 0));
  const intervals = gauges.map((g) => g.intervalMs);
  t.diagnostic(`gauge: ${gauges.length} samples, interval ${Math.min(...intervals)}..${Math.max(...intervals)} ms, worst window ${worst} ms`);

  await bus.kv.delete('gst/main/consumer/out=soak=ts');
  await bus.kv.delete('gst/main/channel/soak');
  for (let i = 1; i <= LAYERS; i++) await bus.kv.delete(`gst/main/producer/test=soak${i}`);

  // The external check: the encoded programme, frame by frame.
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'json', snap], { encoding: 'utf8', maxBuffer: 64 << 20 }));
  const times = (probe.frames ?? []).map((f) => Number(f.pts_time)).filter(Number.isFinite).sort((a, b) => a - b);
  assert.ok(times.length >= FPS * SECONDS * 0.5, `ffprobe decoded ${times.length} frames of ${FPS * SECONDS} expected`);
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  const largest = gaps.at(-1);
  const span = times.at(-1) - times[0];
  t.diagnostic(`ffprobe: ${times.length} frames over ${span.toFixed(2)} s, gap median ${(median * 1000).toFixed(1)} ms, largest ${(largest * 1000).toFixed(1)} ms`);
  assert.ok(Math.abs(median - 1 / FPS) < 0.01, `the median frame interval is one frame: ${median}`);
  // Three frame periods: a real stall, not one late scheduler wake-up (the audio/video muxer jitter included).
  assert.ok(largest < (3 / FPS), `no gap over three frames in the encoded programme: ${largest} s`);
  assert.ok(worst < 3 * (1000 / FPS), `no stalled window in the engine's gauge: ${worst} ms`);
});
