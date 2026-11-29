/**
 * The gst engine end to end (GSTREAMER.md §3 T18): a scratch hub enables `gst`, a graph `test=bars`
 * (`videotestsrc is-live ! videoconvert ! appsink` with a JPEG tap) reaches `playing` and taps frames, a prop
 * group changes the source's pattern (read back through the tap: black frames are much smaller JPEGs than
 * SMPTE bars), and after `gst-host` is killed with SIGKILL the hub restarts it and the graph plays again with
 * no client writing anything.
 *
 *   node --test test/gst-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`node ext/gst/install.mjs` builds it).
 * GST_HOST_BIN overrides the path checked for it (GST_HOST_BIN=/nonexistent tests the skip); the hub itself
 * always starts the manifest's `backend.command` for this platform. HUB_BIN overrides the hub executable
 * (default dist/studio-hub, built by `npm run test:ograf`).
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
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HUB = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The engine binary for this platform, as the manifest's per-platform `backend.command` map names it. */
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

const GRAPH = 'test=bars';
const GRAPH_KEY = `gst.graph.${GRAPH}`;
const STATUS_KEY = `${GRAPH_KEY}.status`;
const PROP_KEY = `${GRAPH_KEY}.prop.src.look`;
const TAP = 'test.gst.workflow.tap';
const TAP_FPS = 10;

/**
 * Black frames must be under this fraction of the SMPTE frames' median JPEG size. Measured at 160×120 (macOS,
 * GStreamer jpegenc defaults): SMPTE bars 9532 B, black 1677 B, a ratio of 0.18; SMPTE 75 % bars, which a
 * pattern change that did nothing visible would resemble, give 0.82. 0.5 sits between them.
 */
const BLACK_RATIO = 0.5;

/** The waits, each with its own limit (ms). */
const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 15_000, frames: 10_000, restart: 15_000, disable: 10_000 };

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
  if (!fs.existsSync(HUB)) throw new Error(`${HUB} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-gst-'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(HUB, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NATS_PORT: '-1',
      NATS_WS_PORT: '-1',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      LYRICS_ROOT: path.join(home, 'lenverse'),
      BIBLE_ROOT: path.join(home, 'bible'),
    },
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

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

test('gst: a tapped graph plays, takes a prop group, and comes back after the engine is killed', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'gst-workflow-test' }).connect();
  const pids = new Set(); // every gst-host pid seen, checked to be gone at the end
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config.ext.gst', { enabled: false });
        await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext.gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
    for (const pid of pids) {
      if (alive(pid)) {
        process.kill(pid, 'SIGKILL');
        assert.fail(`gst-host ${pid} outlived the hub`);
      }
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-4000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  const kv = await bus.kv._open(); // the nats.js KV handle, for entry revisions

  // Every ext.gst status and graph status as delivered, in order.
  const extLog = [];
  const statusLog = [];
  offs.push(bus.kv.watch('ext.gst', (key, value, meta) => extLog.push({ at: Date.now(), status: value?.status, pid: value?.pid, revision: meta.revision })));
  offs.push(bus.kv.watch(STATUS_KEY, (key, value, meta) => statusLog.push({ at: Date.now(), ...value, revision: meta.revision })));

  // Tap frames, read from the raw message so the Content-Type header is checked too.
  const frames = [];
  const tapSub = bus.nc.subscribe(TAP, {
    callback: (err, m) => {
      if (err) return;
      const d = m.data;
      frames.push({ at: Date.now(), size: d.length, jpeg: d[0] === 0xff && d[1] === 0xd8, type: m.headers?.get('Content-Type') ?? null });
    },
  });
  offs.push(() => tapSub.unsubscribe());
  /** At least `count` frames that arrived after `after`, every one a JPEG marked as raw bytes. */
  const framesAfter = async (after, count, what) => {
    const got = await until(() => {
      const f = frames.filter((x) => x.at > after);
      return f.length >= count && f;
    }, { timeout: LIMIT.frames, what: `${count} tap frames ${what} (${frames.filter((x) => x.at > after).length} arrived)` }).catch(fail);
    for (const f of got) {
      assert.ok(f.jpeg, `a tap frame of ${f.size} bytes does not start with FF D8`);
      assert.equal(f.type, 'application/octet-stream', 'tap frames are marked as raw bytes');
    }
    return got;
  };

  // 1. Enable gst and wait for the engine.
  const engineRunning = (exclude) => until(async () => {
    const rec = await bus.kv.fetch('ext.gst');
    return rec?.status === 'running' && rec.pid && !exclude?.has(rec.pid) && rec;
  }, { timeout: LIMIT.engine, what: 'ext.gst running' }).catch(fail);
  await bus.kv.put('config.ext.gst', { enabled: true });
  const first = await engineRunning();
  pids.add(first.pid);
  const comm = execFileSync('ps', ['-p', String(first.pid), '-o', 'comm='], { encoding: 'utf8' }).trim();
  assert.equal(path.basename(comm), 'gst-host', `ext.gst.pid ${first.pid} is ${comm}, not gst-host`);
  t.diagnostic(`engine running, pid ${first.pid}`);

  // 2. The graph: live SMPTE bars into a tapped appsink.
  const spec = {
    owner: 'test',
    state: 'playing',
    elements: {
      src: { factory: 'videotestsrc', props: { 'is-live': true, pattern: 'smpte' } },
      conv: { factory: 'videoconvert' },
      th: { factory: 'appsink', tap: { subject: TAP, kind: 'jpeg', fps: TAP_FPS, width: 160 } },
    },
    links: [
      ['src', 'conv'],
      ['conv', 'th'],
    ],
  };
  const t0 = Date.now();
  const { revision: specRev } = await bus.kv.put(GRAPH_KEY, spec);
  const playing = await until(() => statusLog.find((s) => s.at >= t0 && s.state === 'playing'), { timeout: LIMIT.playing, what: `${STATUS_KEY} playing (statuses: ${JSON.stringify(statusLog)})` }).catch(fail);
  assert.equal(statusLog.find((s) => s.at >= t0 && s.state === 'error'), undefined, 'no error status on the way');
  t.diagnostic(`graph playing after ${playing.at - t0} ms`);

  const bars = await framesAfter(playing.at + 300, 8, 'of SMPTE bars');
  const barsSize = median(bars.map((f) => f.size));

  // 3. A prop group changes the source's pattern while it plays.
  const t1 = Date.now();
  const { revision: propRev } = await bus.kv.put(PROP_KEY, { values: { pattern: 'black' } });
  const black = await framesAfter(t1 + 500, 8, 'after the pattern change'); // frames in flight at the write are skipped
  const blackSize = median(black.map((f) => f.size));
  t.diagnostic(`median tap frame: SMPTE ${barsSize} B, black ${blackSize} B (ratio ${(blackSize / barsSize).toFixed(3)}, limit ${BLACK_RATIO})`);
  assert.ok(blackSize < barsSize * BLACK_RATIO, `black frames (${blackSize} B) are not under ${BLACK_RATIO} × the SMPTE frames (${barsSize} B): the prop group was not applied`);
  const lastBefore = statusLog.at(-1);
  assert.equal(lastBefore.state, 'playing', 'the prop group does not change the graph state');

  // 4. Kill the engine. From here until the checks the test only reads.
  const statusRevBefore = (await kv.get(STATUS_KEY)).revision;
  const killedAt = Date.now();
  process.kill(first.pid, 'SIGKILL');
  const second = await until(async () => {
    const rec = await bus.kv.fetch('ext.gst');
    return rec?.status === 'running' && rec.pid && rec.pid !== first.pid && rec;
  }, { timeout: LIMIT.restart, what: `ext.gst running with a new pid (statuses: ${JSON.stringify(extLog.filter((e) => e.at >= killedAt))})` }).catch(fail);
  pids.add(second.pid);
  assert.ok(!alive(first.pid), `the killed gst-host ${first.pid} is gone`);
  const between = extLog.filter((e) => e.at >= killedAt).map((e) => e.status);
  assert.ok(between.includes('crashed') || between.includes('restarting'), `ext.gst went through crashed or restarting (saw ${between.join(' → ')})`);
  t.diagnostic(`engine restarted as pid ${second.pid} after ${Date.now() - killedAt} ms (ext.gst: ${between.join(' → ')})`);

  // The new engine writes the graph's status again: a newer revision than the one before the kill.
  const back = await until(async () => {
    const e = await kv.get(STATUS_KEY);
    if (!e || e.operation !== 'PUT' || e.revision <= statusRevBefore) return false;
    const s = JSON.parse(new TextDecoder().decode(e.value));
    return s.state === 'playing' && { ...s, revision: e.revision };
  }, { timeout: LIMIT.restart, what: `${STATUS_KEY} playing again from the new engine (statuses since the kill: ${JSON.stringify(statusLog.filter((s) => s.at >= killedAt))})` }).catch(fail);
  t.diagnostic(`graph playing again ${Date.now() - killedAt} ms after the kill (status revision ${statusRevBefore} → ${back.revision})`);

  // Nothing was written by a client: the spec and the prop group are the revisions written before the kill.
  assert.equal((await kv.get(GRAPH_KEY)).revision, specRev, 'the graph spec was not rewritten');
  assert.equal((await kv.get(PROP_KEY)).revision, propRev, 'the prop group was not rewritten');

  // Frames flow again, and the replayed prop group still holds the pattern at black.
  const playingAgainAt = statusLog.find((s) => s.revision === back.revision)?.at ?? Date.now();
  const after = await framesAfter(Math.max(playingAgainAt, Date.now() - 100), 5, 'after the restart');
  const afterSize = median(after.map((f) => f.size));
  t.diagnostic(`median tap frame after the restart: ${afterSize} B`);
  assert.ok(afterSize < barsSize * BLACK_RATIO, `after the restart the frames (${afterSize} B) are not black: the prop group was not replayed`);
});
