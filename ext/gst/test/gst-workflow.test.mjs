/**
 * The gst engine end to end: a scratch hub enables `gst`, a Producer/Channel/Consumer chain reaches
 * `playing`, a prop group changes the mixer pad (the JPEG frames shrink to black), and after `gst-host` is killed
 * with SIGKILL the hub restarts it and the primitives are replayed from KV with no client writing anything.
 *
 *   node --test ext/gst/test/gst-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`node ext/gst/install.mjs` builds it).
 * GST_HOST_BIN overrides the path checked for it; HUB_BIN overrides the hub executable.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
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
const SKIP = !ENGINE ? `gst has no engine binary for ${process.platform}-${process.arch}` : !fs.existsSync(ENGINE) ? `gst engine binary not found at ${ENGINE} (node ext/gst/install.mjs builds it)` : undefined;

const PRODUCER = 'test=bars';
const PRODUCER_KEY = `gst/producer/${PRODUCER}`;
const CHANNEL_KEY = 'gst/channel/test';
const CONSUMER_KEY = 'gst/consumer/out=test=frames';
const RUNTIME_KEY = 'gst/channel/test/layer/1';
const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 15_000, restart: 15_000, disable: 10_000 };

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

async function until(fn, { timeout = 10_000, interval = 50, what = 'condition' } = {}) {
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

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function startHub() {
  if (!fs.existsSync(HUB)) throw new Error(`${HUB} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-gst-'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(HUB, [], {
    env: { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, LYRICS_ROOT: path.join(home, 'lenverse'), BIBLE_ROOT: path.join(home, 'bible') },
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
    home,
    port: PORT,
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

test('gst: a producer/channel/consumer chain plays, takes a pad group, and is replayed after the engine is killed', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'gst-workflow-test' }).connect();
  const pids = new Set();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/gst', { enabled: false });
        await until(async () => (await bus.kv.fetch('ext/gst'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
    for (const pid of pids) if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
      assert.fail(`gst-host ${pid} outlived the hub`);
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-5000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  // Revisions are read back from the KV watch cache, so a watch on the namespace keeps it current.
  const watch = bus.kv.watch('gst/**', () => {});
  offs.push(watch);
  await watch.ready;
  const frames = path.join(hub.home, 'frames.jpg');

  const status = (key, state = 'playing') =>
    until(async () => {
      const rec = await bus.kv.fetch(key);
      if (rec?.state === 'error') throw new Error(`${key}: ${JSON.stringify(rec.error ?? rec)}`);
      return rec?.state === state ? rec : null;
    }, { timeout: LIMIT.playing, what: `${key} ${state}` }).catch(fail);

  await bus.kv.put('config/ext/gst', { enabled: true });
  const first = await until(async () => {
    const rec = await bus.kv.fetch('ext/gst');
    return rec?.status === 'running' && rec.pid && rec;
  }, { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  pids.add(first.pid);
  assert.equal(path.basename(execFileSync('ps', ['-p', String(first.pid), '-o', 'comm='], { encoding: 'utf8' }).trim()), 'gst-host');
  t.diagnostic(`engine running, pid ${first.pid}`);

  // One producer: a live videotestsrc. It has no audio, so the harness publishes silence on prod=test=bars=a.
  const producer = { owner: 'test', id: PRODUCER, pipeline: 'videotestsrc is-live=true pattern=smpte', has_video: true, has_audio: false };
  const { revision: producerRev } = await bus.kv.put(PRODUCER_KEY, producer);
  await status(`${PRODUCER_KEY}/status`);

  // One channel: layer 1 reads the producer. Its two runtime groups arrive as prop groups.
  const channel = {
    owner: 'test', id: 'test', width: 320, height: 180, fps: '25/1', sample_rate: 48000, audio_channels: 2,
    background: '#000000', layers: [{ layer: 1, front: 'a', a: { source: `prod=${PRODUCER}`, audio: false } }], meter: 'test/gst/workflow/meter',
  };
  const { revision: channelRev } = await bus.kv.put(CHANNEL_KEY, channel);
  await status(`${CHANNEL_KEY}/status`);

  // One consumer: the channel picture to a JPEG file.
  const consumer = {
    owner: 'test', id: 'out=test=frames', channel: 'test', stream: 'video',
    kind: { type: 'pipeline', pipeline: `videoconvert name=in_v ! jpegenc ! filesink location="${frames}"` },
  };
  const { revision: consumerRev } = await bus.kv.put(CONSUMER_KEY, consumer);
  await status(`${CONSUMER_KEY}/status`);

  const size = () => (fs.existsSync(frames) ? fs.statSync(frames).size : 0);
  await until(() => size() > 10_000, { timeout: LIMIT.playing, what: 'JPEG frames in the file' }).catch(fail);
  await wait(1200);
  const before = size();
  t.diagnostic(`frames: ${before} bytes`);

  // The mixer pad, hidden over the black background: the JPEGs of black frames are much smaller. The whole
  // layer runtime is one record, applied in one step.
  const runtime = (opacity) => ({
    front: 'a',
    pads: { mix: { sink_2: { identity: { values: { layer: 1, side: 'a' } }, look: { values: { opacity, blend: 'normal' } } } } },
    elements: {},
  });
  const { revision: runtimeRev } = await bus.kv.put(RUNTIME_KEY, runtime(0));
  await wait(300);
  const hiddenStart = size();
  await wait(1200);
  const hiddenGrowth = size() - hiddenStart;
  t.diagnostic(`frames hidden: ${hiddenGrowth} bytes/s (before ${before} bytes)`);
  assert.ok(hiddenGrowth < 150_000, `a hidden 320×180 layer still writes ${hiddenGrowth} bytes/s of picture`);
  // And visible again.
  const { revision: visibleRev } = await bus.kv.put(RUNTIME_KEY, runtime(1));
  await wait(800);

  // 4. Kill the engine: everything must be replayed from KV, and the statuses must come back.
  const killedAt = Date.now();
  process.kill(first.pid, 'SIGKILL');
  const second = await until(async () => {
    const rec = await bus.kv.fetch('ext/gst');
    return rec?.status === 'running' && rec.pid !== first.pid && rec;
  }, { timeout: LIMIT.restart, what: 'ext/gst running with a new pid' }).catch(fail);
  pids.add(second.pid);
  assert.ok(!alive(first.pid), 'the killed gst-host is gone');
  t.diagnostic(`engine restarted as ${second.pid} after ${Date.now() - killedAt} ms`);
  await status(`${PRODUCER_KEY}/status`);
  await status(`${CHANNEL_KEY}/status`);
  await status(`${CONSUMER_KEY}/status`);
  // The consumer's filesink is recreated by the new process; frames flow again.
  const restartedSize = size();
  await wait(1200);
  assert.ok(size() > restartedSize, 'frames flow again after the restart');

  // Nothing was rewritten by a client: the specs and the groups are the revisions written before the kill.
  assert.equal(bus.kv.entry(PRODUCER_KEY)?.revision, producerRev, 'the producer spec was not rewritten');
  assert.equal(bus.kv.entry(CHANNEL_KEY)?.revision, channelRev, 'the channel spec was not rewritten');
  assert.equal(bus.kv.entry(CONSUMER_KEY)?.revision, consumerRev, 'the consumer spec was not rewritten');
  assert.equal(bus.kv.entry(RUNTIME_KEY)?.revision, visibleRev, 'the runtime record was replayed, not rewritten');
});

/** The engine's on-screen windows (macOS, through helpers/windows.swift), or null where that cannot be read. */
function engineWindows(pid) {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('swift', [path.join(ROOT, 'ext', 'gst', 'test', 'helpers', 'windows.swift'), String(pid)], { encoding: 'utf8', timeout: 60_000 });
    return JSON.parse(out.trim().split('\n').pop());
  } catch {
    return null;
  }
}

test('gst: a screen consumer opens a glimagesink window on a monitor, windowed or full screen, and closes it', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'gst-screen-test' }).connect();
  t.after(async () => {
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/gst', { enabled: false });
        await until(async () => (await bus.kv.fetch('ext/gst'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-5000)}`;
    throw err;
  };
  const status = (key, state = 'playing') =>
    until(async () => {
      const rec = await bus.kv.fetch(key);
      if (rec?.state === 'error') throw new Error(`${key}: ${JSON.stringify(rec.error ?? rec)}`);
      return rec?.state === state ? rec : null;
    }, { timeout: LIMIT.playing, what: `${key} ${state}` }).catch(fail);

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await bus.kv.put('config/ext/gst', { enabled: true });
  const engine = await until(async () => {
    const rec = await bus.kv.fetch('ext/gst');
    return rec?.status === 'running' && rec.pid && rec;
  }, { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  const display = (await until(async () => (await bus.kv.fetch('gst/status'))?.display, { timeout: LIMIT.engine, what: 'gst/status.display' }).catch(fail));
  t.diagnostic(`display: ${JSON.stringify(display)}`);
  if (!display.available) return t.skip('the engine has no window server (not in a desktop session)');
  if (process.platform === 'darwin') {
    assert.equal(display.placement, 'native');
    assert.ok(display.screens.length >= 1, 'macOS reports its monitors');
    assert.deepEqual(display.screens.map((s) => s.index), display.screens.map((_s, i) => i));
  }

  await bus.kv.put('gst/producer/screen=bars', { owner: 'test', id: 'screen=bars', pipeline: 'videotestsrc is-live=true pattern=smpte', has_video: true, has_audio: false });
  await bus.kv.put('gst/channel/screen', {
    owner: 'test', id: 'screen', width: 640, height: 360, fps: '25/1', sample_rate: 48000, audio_channels: 2,
    background: '#000000', layers: [{ layer: 1, front: 'a', a: { source: 'prod=screen=bars', audio: false } }],
  });
  await status('gst/channel/screen/status');

  // A 640×360 window on the first monitor.
  const KEY = 'gst/consumer/out=screen=wall';
  const spec = (kind) => ({ owner: 'test', id: 'out=screen=wall', channel: 'screen', stream: 'video', kind: { type: 'screen', display: 0, title: 'gst-workflow screen', ...kind } });
  await bus.kv.put(KEY, spec({ mode: 'window', width: 640, height: 360 }));
  await status(`${KEY}/status`);
  const windowed = engineWindows(engine.pid);
  if (windowed) {
    t.diagnostic(`windows: ${JSON.stringify(windowed)}`);
    const w = windowed.find((x) => x.width === 640 && x.height >= 360);
    assert.ok(w, `a 640×360 window is on screen: ${JSON.stringify(windowed)}`);
  }

  // Full screen: the window is replaced by one covering the whole first monitor.
  await bus.kv.put(KEY, spec({ mode: 'fullscreen' }));
  await wait(500);
  await status(`${KEY}/status`);
  const full = engineWindows(engine.pid);
  if (full && display.screens?.[0]) {
    t.diagnostic(`windows: ${JSON.stringify(full)}`);
    const first = display.screens[0];
    assert.ok(full.some((x) => x.width === first.width && x.height === first.height), `a window covers ${first.width}×${first.height}: ${JSON.stringify(full)}`);
    assert.ok(!full.some((x) => x.width === 640), 'the windowed one is closed');
  }

  // Removing the consumer closes its window; the engine keeps running.
  await bus.kv.delete(KEY);
  await until(async () => !(await bus.kv.fetch(`${KEY}/status`)), { timeout: LIMIT.playing, what: 'the consumer status removed' }).catch(fail);
  await wait(500);
  const after = engineWindows(engine.pid);
  if (after) assert.deepEqual(after, [], `no window is left: ${JSON.stringify(after)}`);
  assert.equal((await bus.kv.fetch('ext/gst'))?.pid, engine.pid, 'the engine did not restart');
});
