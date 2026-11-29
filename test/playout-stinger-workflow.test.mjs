/**
 * Stinger playback end to end (STROM.md ST09, PLAYOUT.md T50): a scratch hub with the real engine, two generated
 * clips (a classic RGBA PNG-in-MOV and a side-by-side track matte), the real `gst.stinger.analyze` service, and
 * the playout command. Checks the clip on the reserved layer, the program take beneath at the analyzed cut
 * point (within one 50p frame), the clip's clear at its duration, the matte crop, the cancellation and the
 * `event.playout.stinger` record.
 *
 *   node --test test/playout-stinger-workflow.test.mjs
 *
 * Skipped when the hub, the engine binary or GStreamer's clip writers are missing. Generate the clips with
 * `gst-launch-1.0` (pngenc, qtmux, compositor): a classic RGBA clip and the OBS side-by-side layout.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HUB = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function engineBinary() {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
}
const ENGINE = engineBinary();
const Gst = spawnSync('gst-launch-1.0', ['--version'], { encoding: 'utf8' });
const tools = ['pngenc', 'qtmux', 'compositor'].every((name) => spawnSync('gst-inspect-1.0', [name], { stdio: 'ignore' }).status === 0);
const SKIP = !fs.existsSync(HUB)
  ? `${HUB} not found; run npm run build`
  : !ENGINE || !fs.existsSync(ENGINE)
    ? `gst has no engine binary for ${process.platform}-${process.arch}`
    : Gst.status !== 0
      ? 'gst-launch-1.0 is not installed'
      : !tools
        ? 'GStreamer is missing pngenc, qtmux or compositor'
        : undefined;

const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 20_000, take: 5_000, disable: 10_000 };
const FRAME_MS = 1000 / 50;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}
async function until(fn, { timeout = 10_000, interval = 25, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out after ${timeout} ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-stinger-'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(HUB, [], {
    env: { ...process.env, PORT: String(PORT), NATS_PORT: '-1', NATS_WS_PORT: '-1', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, LYRICS_ROOT: path.join(home, 'lenverse'), BIBLE_ROOT: path.join(home, 'bible') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: LIMIT.hub, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    port: PORT,
    home,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(5000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

/** Writes the two clips with gst-launch: a classic RGBA clip and a 2×16:9 side-by-side (graphic | ball matte). */
function writeClips(dir) {
  const run = (args) => {
    const r = spawnSync('gst-launch-1.0', ['-q', ...args], { timeout: 60_000, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`gst-launch failed (${r.status}): ${r.stderr}`);
  };
  run([
    'videotestsrc', 'num-buffers=25', 'pattern=smpte', '!', 'videoconvert', '!',
    'video/x-raw,format=RGBA,width=640,height=360,framerate=50/1', '!', 'pngenc', '!', 'qtmux', '!',
    'filesink', `location=${path.join(dir, 'classic.mov')}`,
  ]);
  // A one-second clip for the cancellation case: the stop lands well before an 800 ms cut.
  run([
    'videotestsrc', 'num-buffers=50', 'pattern=smpte', '!', 'videoconvert', '!',
    'video/x-raw,format=RGBA,width=640,height=360,framerate=50/1', '!', 'pngenc', '!', 'qtmux', '!',
    'filesink', `location=${path.join(dir, 'classic-long.mov')}`,
  ]);
  run([
    'compositor', 'name=c', 'background=black', 'sink_0::xpos=0', 'sink_1::xpos=640', '!',
    'video/x-raw,format=RGBA,width=1280,height=360,framerate=50/1', '!', 'pngenc', '!', 'qtmux', '!',
    'filesink', `location=${path.join(dir, 'matte.mov')}`,
    'videotestsrc', 'num-buffers=25', 'pattern=smpte', '!', 'video/x-raw,width=640,height=360,framerate=50/1', '!', 'videoconvert', '!', 'c.sink_0',
    'videotestsrc', 'num-buffers=25', 'pattern=ball', 'background-color=0x000000ff', 'foreground-color=0xffffffff', '!', 'video/x-raw,width=640,height=360,framerate=50/1', '!', 'videoconvert', '!', 'c.sink_1',
  ]);
}

test('stinger workflow: a classic and a matte clip cut the program on the clip clock', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'stinger-workflow' }).connect();
  const offs = [];
  const events = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config.ext.playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config.ext.gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch('ext.playout'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext.playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext.gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-8000)}`;
    throw err;
  };
  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });

  // The live records are the source of truth; watch them, plus the stinger events.
  const live = new Map();
  offs.push(bus.kv.watch('playout.main.layer.10.live', (key, value) => live.set('program', value)));
  offs.push(bus.kv.watch('playout.main.layer.2000.live', (key, value) => live.set('stinger', value)));
  offs.push(bus.kv.watch('playout.main.layer.2000.transform', (key, value) => live.set('transform', value)));
  offs.push(bus.subscribe('event.playout.stinger', (payload) => events.push(payload)));
  const layerKeys = async (n) => (await bus.kv.keys(`playout.main.layer.${n}.>`)).length;

  // Clips in the scratch hub's files folder.
  const dir = path.join(hub.home, 'files', 'stingers');
  await fsp.mkdir(dir, { recursive: true });
  try {
    writeClips(dir);
  } catch (err) {
    t.skip(`could not generate the clips: ${err.message}`);
    return;
  }

  // 1. Enable the engine and playout; read the two clips' analyses from the real service.
  await bus.kv.put('config.ext.gst', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'running', { timeout: LIMIT.engine, what: 'ext.gst running' }).catch(fail);
  await bus.kv.put('config.ext.playout', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.playout'))?.status === 'running', { timeout: LIMIT.engine, what: 'ext.playout running' }).catch(fail);
  const classicInfo = await bus.request('gst.stinger.analyze', { file: 'stingers/classic.mov' }, { timeout: 30_000 });
  const matteInfo = await bus.request('gst.stinger.analyze', { file: 'stingers/matte.mov' }, { timeout: 30_000 });
  assert.equal(classicInfo.detectedLayout, 'classic');
  assert.equal(classicInfo.hasAlpha, true);
  assert.equal(classicInfo.durationMs, 500);
  assert.equal(matteInfo.detectedLayout, 'side_by_side');
  assert.equal(matteInfo.durationMs, 500);
  t.diagnostic(`classic ${classicInfo.durationMs} ms, cut ${classicInfo.coverPeakMs}; matte ${matteInfo.durationMs} ms, cut ${matteInfo.coverPeakMs}, midpoint ${matteInfo.matteMidpointMs}`);

  // 2. A program colour on the bus layer.
  await bus.kv.put('playout.main.layer.10.producer', { type: 'color', color: '#c02020' });
  await until(() => live.get('program')?.producer?.color === '#c02020', { timeout: LIMIT.playing, what: 'program colour live' }).catch(fail);

  /** Run one stinger and wait for its clip's live record; returns the clip's startedAt and the take's transition. */
  async function take(record, expectedCut) {
    live.delete('stinger');
    live.delete('transform');
    const before = events.length;
    await bus.kv.put('playout.main.stinger', record);
    const result = await bus.request('command.playout.stinger', { channel: 'main' }).catch(fail);
    assert.equal(result.state, 'started');
    const stinger = await until(() => {
      const rec = live.get('stinger');
      return rec && Number.isFinite(rec.startedAt) ? rec : null;
    }, { timeout: LIMIT.take, what: 'stinger live.startedAt' }).catch(fail);
    const transition = await until(() => {
      const rec = live.get('program');
      return rec?.transition?.startedAt != null && rec.transition.startedAt >= stinger.startedAt ? rec.transition : null;
    }, { timeout: LIMIT.take, what: 'the program take beneath' }).catch(fail);
    const offset = transition.startedAt - stinger.startedAt;
    assert.ok(Math.abs(offset - expectedCut) <= FRAME_MS, `cut ${offset} ms vs analysed ${expectedCut} ms (one 50p frame is ${FRAME_MS.toFixed(1)} ms)`);
    t.diagnostic(`cut at ${offset.toFixed(1)} ms (analysed ${expectedCut} ms)`);
    return { result, stinger, transition, before };
  }

  // 3. Classic: the clip is on layer 2000, the program takes the record's producer at the cover peak, the clip
  //    clears at its duration and the take is reported played.
  const classic = await take({ file: 'stingers/classic.mov', layout: 'auto', mix: 100, beneath: { type: 'color', color: '#2a6fdb' } }, classicInfo.coverPeakMs);
  assert.deepEqual(live.get('stinger').producer, { type: 'media', file: 'stingers/classic.mov', transition: { style: 'cut', duration: 0, easing: 'linear' } });
  await until(async () => (await layerKeys(2000)) === 0, { timeout: LIMIT.take, what: 'the stinger layer cleared' }).catch(fail);
  await until(() => events.slice(classic.before).some((e) => e.data?.state === 'played'), { timeout: LIMIT.take, what: 'event.playout.stinger played' }).catch(fail);
  assert.equal(live.get('program').producer.color, '#2a6fdb', 'the program is the take beneath the clip');

  // 4. Matte: the side-by-side clip is detected, its graphic half is cropped out, and the cut is the matte
  //    midpoint (or the cover peak when the matte has no midpoint, as this generated ball matte).
  const matteCut = matteInfo.matteMidpointMs ?? matteInfo.coverPeakMs;
  await take({ file: 'stingers/matte.mov', layout: 'auto', mix: 100, beneath: { type: 'color', color: '#1e9e55' } }, matteCut);
  const transform = live.get('transform');
  assert.deepEqual(transform.crop, { left: 0, top: 0, right: 0.5, bottom: 0 }, 'the side-by-side graphic (left half) fills the layer');
  await until(async () => (await layerKeys(2000)) === 0, { timeout: LIMIT.take, what: 'the matte stinger cleared' }).catch(fail);
  assert.equal(live.get('program').producer.color, '#1e9e55');

  // 5. Stop before the cut: the program stays where it was and the clip layer is cleared.
  const before = live.get('program').producer.color;
  live.delete('stinger');
  await bus.kv.put('playout.main.stinger', { file: 'stingers/classic-long.mov', layout: 'auto', cutPoint: 800, mix: 0, beneath: { type: 'color', color: '#f0a020' } });
  await bus.request('command.playout.stinger', { channel: 'main' }).catch(fail);
  await until(() => Number.isFinite(live.get('stinger')?.startedAt), { timeout: LIMIT.take, what: 'the stopped clip starts' }).catch(fail);
  const cancelledFrom = events.length;
  await bus.request('command.playout.stop', { channel: 'main', layer: 2000 }).catch(fail);
  await until(async () => (await layerKeys(2000)) === 0, { timeout: LIMIT.take, what: 'the cancelled clip layer cleared' }).catch(fail);
  assert.equal(live.get('program').producer.color, before, 'the program never took the beneath producer');
  await until(() => events.slice(cancelledFrom).some((e) => e.data?.state === 'cancelled'), { timeout: LIMIT.take, what: 'event.playout.stinger cancelled' }).catch(fail);
});
