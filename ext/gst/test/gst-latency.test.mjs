/**
 * How long the engine holds a live camera's frame: the part of the camera-to-screen delay (IMAG) that is ours. The
 * test is the camera and the screen. It sends small raw frames over UDP, which a Producer scales to 1080p, turns them
 * from black to white, and times the first white frame a Consumer sends back:
 *
 *   mixed    Producer → Channel → Consumer   what a screen in the room shows
 *   direct   Producer → Consumer             one input alone, as in a preview
 *
 *   node test/run.mjs ext/gst/test/gst-latency.test.mjs
 *
 * The camera has no sound, so the engine's own silence runs beside it, and the Consumer's sink does not wait for the
 * clock, as a screen output without sound does not. A clip that has ended keeps its last picture on the layer below: the
 * mixer must not wait for it. The frames arrive at any phase against the mixer's, as a camera
 * without genlock does. Not in the figure: the camera, its capture card, the display. In it: the test's own scaling
 * and UDP, about 4 ms (measured with the same chain in one gst-launch pipeline).
 *
 * Load on the machine only adds delay, so a format passes with the best of up to ROUNDS rounds.
 *
 * Skipped when the hub is missing (`cargo dist`) or the engine binary for this platform is not built
 * (`make -C ext/gst/engine`). GST_HOST_BIN overrides the engine path checked for; HUB_BIN the hub executable.
 */
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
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

/** The most a frame may be held, as the median of a round (ms). */
const FORMATS = [
  { fps: 60, mixed: 40, direct: 15 },
  { fps: 30, mixed: 60, direct: 15 },
];
const ROUNDS = 3;
const FLIPS = 25;
/** One GRAY8 frame on the wire, a packet each way, and the pixel read from it: the middle one. */
const SIDE = 16;
const PIXEL = (SIDE / 2) * SIDE + SIDE / 2;
const [BLACK, WHITE] = [16, 235];
const SCALE = 'videoscale method=nearest-neighbour add-borders=false';

const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

/** A UDP port nothing listens on. */
async function freeUdpPort() {
  const socket = dgram.createSocket('udp4').bind(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return port;
}

/** The camera: a frame every 1/fps s, all black or all white. */
function camera(port, fps) {
  const socket = dgram.createSocket('udp4');
  let white = false;
  let cut = null; // called with the time the first frame of the other color leaves
  let next = performance.now();
  let timer = null;
  const tick = () => {
    const now = performance.now();
    if (now >= next) {
      if (cut) {
        white = !white;
        cut(performance.now());
        cut = null;
      }
      socket.send(Buffer.alloc(SIDE * SIDE, white ? WHITE : BLACK), port, '127.0.0.1');
      next = Math.max(next + 1000 / fps, now);
    }
    timer = setTimeout(tick, Math.max(0, next - performance.now() - 0.5));
  };
  tick();
  return {
    /** Moves the frames that follow against the mixer's by a random part of one. */
    slip: () => (next += (Math.random() * 1000) / fps),
    /** Changes the color with the next frame → { white, at }. */
    flip: () => new Promise((done) => (cut = (at) => done({ white, at }))),
    stop() {
      clearTimeout(timer);
      socket.close();
    },
  };
}

/** The screen: what color arrives, and since when. */
async function screen() {
  const socket = dgram.createSocket('udp4').bind(0, '127.0.0.1');
  await once(socket, 'listening');
  const seen = { port: socket.address().port, frames: 0, white: null, at: 0, stop: () => socket.close() };
  socket.on('message', (frame) => {
    seen.frames++;
    const white = frame[PIXEL] > 128;
    if (white !== seen.white) Object.assign(seen, { white, at: performance.now() });
  });
  return seen;
}

test('gst: a live camera frame leaves the engine within its delay budget', { timeout: 180_000, skip: SKIP }, async (t) => {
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
  await hub.start();
  bus = await hub.connect('gst-latency-test');
  await bus.kv.put('config/ext/gst', { enabled: true });
  await hub.running(bus, 'gst');

  /** Writes a spec and waits until it plays. */
  const play = async (key, spec) => {
    await bus.kv.put(key, spec);
    await until(async () => {
      const rec = await bus.kv.fetch(`${key}/status`);
      if (rec?.state === 'error') throw new Error(`${key}: ${JSON.stringify(rec.error ?? rec)}`);
      return rec?.state === 'playing';
    }, { what: `${key} playing\n${hub.log().slice(-4000)}` });
  };

  for (const { fps, ...budget } of FORMATS) {
    await t.test(`1080p${fps}`, async (t) => {
      const id = `p${fps}`;
      const port = await freeUdpPort();
      const cam = camera(port, fps);
      const screens = { mixed: await screen(), direct: await screen() };
      const units = [`gst/main/producer/${id}`, `gst/main/channel/${id}`, `gst/main/producer/${id}-ended`, ...Object.keys(screens).map((name) => `gst/main/consumer/${id}-${name}`)];
      t.after(async () => {
        for (const key of units.toReversed()) await bus.kv.delete(key);
        cam.stop();
        for (const s of Object.values(screens)) s.stop();
      });

      const caps = `video/x-raw,format=GRAY8,width=${SIDE},height=${SIDE}`;
      await play(units[0], {
        owner: 'test', id, has_video: true, has_audio: false,
        pipeline: `udpsrc address=127.0.0.1 port=${port} caps="${caps},framerate=${fps}/1" ! videoconvert ! ${SCALE} ! video/x-raw,width=1920,height=1080 ! queue max-size-buffers=1`,
      });
      await play(units[1], {
        owner: 'test', id, width: 1920, height: 1080, fps: `${fps}/1`, sample_rate: 48000, audio_channels: 2, background: '#000000',
        layers: [
          { layer: 1, front: 'a', a: { source: `prod=${id}-ended`, audio: false } },
          { layer: 2, front: 'a', a: { source: `prod=${id}`, audio: false } },
        ],
      });
      await play(units[2], {
        owner: 'test', id: `${id}-ended`, has_video: true, has_audio: true,
        pipeline: 'videotestsrc is-live=true num-buffers=10 ! video/x-raw,width=320,height=180,framerate=25/1 ! queue audiotestsrc is-live=true num-buffers=20',
      });
      await until(async () => (await bus.kv.fetch(`${units[2]}/status`))?.eos === true, { what: 'the end of the clip below' });
      for (const [name, s] of Object.entries(screens)) {
        await play(`gst/main/consumer/${id}-${name}`, {
          owner: 'test', id: `${id}-${name}`, channel: id, stream: 'video', ...(name === 'direct' ? { source: `prod=${id}` } : {}),
          kind: { type: 'pipeline', pipeline: `videoconvert name=in_v ! ${SCALE} ! ${caps} ! udpsink host=127.0.0.1 port=${s.port} sync=false` },
        });
      }
      await until(() => Object.values(screens).every((s) => s.frames > fps), { what: 'a second of frames on every path' });

      const best = Object.fromEntries(Object.keys(screens).map((name) => [name, Infinity]));
      for (let round = 1; round <= ROUNDS; round++) {
        const delays = Object.fromEntries(Object.keys(screens).map((name) => [name, []]));
        for (let i = 0; i < FLIPS; i++) {
          cam.slip();
          await wait(150); // the slipped frames are through before the one that is timed
          const { white, at } = await cam.flip();
          await until(() => Object.values(screens).every((s) => s.white === white && s.at >= at), { timeout: 2000, interval: 5, what: `the ${white ? 'white' : 'black'} frame on every path` });
          for (const [name, s] of Object.entries(screens)) delays[name].push(s.at - at);
        }
        for (const [name, list] of Object.entries(delays)) {
          best[name] = Math.min(best[name], median(list));
          t.diagnostic(`round ${round} ${name}: median ${median(list).toFixed(1)} ms, ${Math.min(...list).toFixed(1)} to ${Math.max(...list).toFixed(1)}`);
        }
        if (Object.entries(best).every(([name, ms]) => ms <= budget[name])) break;
      }
      for (const [name, ms] of Object.entries(best)) assert.ok(ms <= budget[name], `${name}: a frame is held ${ms.toFixed(1)} ms, the budget is ${budget[name]} ms`);
    });
  }
});
