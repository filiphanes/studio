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
import { freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const HUB = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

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
const PRODUCER_KEY = `gst/main/producer/${PRODUCER}`;
const CHANNEL_KEY = 'gst/main/channel/test';
const CONSUMER_KEY = 'gst/main/consumer/out=test=frames';
const RUNTIME_KEY = 'gst/main/channel/test/layer/1';
const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 15_000, restart: 15_000, disable: 10_000 };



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
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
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
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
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
  const watch = bus.kv.watch('gst/main/**', () => {});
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
    const rec = await bus.kv.fetch(`ext/gst/${bus.server.name}`);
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
    const rec = await bus.kv.fetch(`ext/gst/${bus.server.name}`);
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
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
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
    const rec = await bus.kv.fetch(`ext/gst/${bus.server.name}`);
    return rec?.status === 'running' && rec.pid && rec;
  }, { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  const display = (await until(async () => (await bus.kv.fetch('gst/main/status'))?.display, { timeout: LIMIT.engine, what: 'gst/main/status.display' }).catch(fail));
  t.diagnostic(`display: ${JSON.stringify(display)}`);
  if (!display.available) return t.skip('the engine has no window server (not in a desktop session)');
  if (process.platform === 'darwin') {
    assert.equal(display.placement, 'native');
    assert.ok(display.screens.length >= 1, 'macOS reports its monitors');
    assert.deepEqual(display.screens.map((s) => s.index), display.screens.map((_s, i) => i));
  }

  await bus.kv.put('gst/main/producer/screen=bars', { owner: 'test', id: 'screen=bars', pipeline: 'videotestsrc is-live=true pattern=smpte', has_video: true, has_audio: false });
  await bus.kv.put('gst/main/channel/screen', {
    owner: 'test', id: 'screen', width: 640, height: 360, fps: '25/1', sample_rate: 48000, audio_channels: 2,
    background: '#000000', layers: [{ layer: 1, front: 'a', a: { source: 'prod=screen=bars', audio: false } }],
  });
  await status('gst/main/channel/screen/status');

  // A 640×360 window on the first monitor.
  const KEY = 'gst/main/consumer/out=screen=wall';
  const spec = (kind) => ({ owner: 'test', id: 'out=screen=wall', channel: 'screen', stream: 'video', kind: { type: 'screen', display: 0, title: 'gst-workflow screen', ...kind } });
  await bus.kv.put(KEY, spec({ mode: 'window', width: 640, height: 360 }));
  await status(`${KEY}/status`);
  const windowed = engineWindows(engine.pid);
  if (windowed) {
    t.diagnostic(`windows: ${JSON.stringify(windowed)}`);
    const w = windowed.find((x) => x.width === 640 && x.height >= 360);
    assert.ok(w, `a 640×360 window is on screen: ${JSON.stringify(windowed)}`);
    assert.equal(windowed.length, 1, `the picture is in the engine's window, not in one of GStreamer's own: ${JSON.stringify(windowed)}`);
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
    assert.equal(full.length, 1, `the windowed one is closed, and GStreamer opened none of its own: ${JSON.stringify(full)}`);
  }

  // Removing the consumer closes its window; the engine keeps running.
  await bus.kv.delete(KEY);
  await until(async () => !(await bus.kv.fetch(`${KEY}/status`)), { timeout: LIMIT.playing, what: 'the consumer status removed' }).catch(fail);
  await wait(500);
  const after = engineWindows(engine.pid);
  if (after) assert.deepEqual(after, [], `no window is left: ${JSON.stringify(after)}`);
  assert.equal((await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.pid, engine.pid, 'the engine did not restart');
});

test('gst: run as a service, the engine is node video-a of the show and answers on gst/video-a/…', { timeout: 90_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const info = await (await fetch(`http://127.0.0.1:${hub.port}/api/info`)).json();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'gst-service-test' }).connect();
  // What ext/gst/service/ starts: no agent parent (no STUDIO_NAME), the node named in the environment.
  const env = { ...process.env, STUDIO_ZENOH_URL: `tcp/127.0.0.1:${info.zenoh.port}`, STUDIO_GST_NODE: 'video-a' };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const engine = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => (log += String(d)));
  engine.stderr.on('data', (d) => (log += String(d)));
  t.after(async () => {
    bus.close();
    if (engine.exitCode == null) {
      engine.kill('SIGTERM');
      await Promise.race([once(engine, 'exit'), wait(5000)]);
      if (engine.exitCode == null) engine.kill('SIGKILL');
    }
    await hub.stop();
  });
  const fail = (err) => {
    err.message += `\n--- engine log (tail) ---\n${log.slice(-4000)}`;
    throw err;
  };
  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await until(async () => (await bus.kv.fetch('gst/video-a/status')) ?? null, { timeout: LIMIT.engine, what: 'gst/video-a/status' }).catch(fail);
  assert.equal(await bus.kv.fetch('gst/main/status'), undefined, 'nothing is written for the default node');
  assert.equal((await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status, 'disabled', 'the agent did not start an engine of its own');

  const key = 'gst/video-a/producer/test=bars';
  await bus.kv.put(key, { owner: 'test', id: 'test=bars', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false });
  await until(async () => (await bus.kv.fetch(`${key}/status`))?.state === 'playing', { timeout: LIMIT.playing, what: `${key} playing` }).catch(fail);
  // A status is the engine's own, whatever the node.
  await assert.rejects(bus.kv.put(`${key}/status`, { state: 'playing' }), /read-only/);
  // A spec that does not validate is refused in the reply, and the running unit keeps its spec.
  await assert.rejects(bus.kv.put(key, { owner: 'test', id: 'test=other', pipeline: 'videotestsrc' }), (err) => err.code === 'invalid' && /does not match/.test(err.message));
  assert.equal((await bus.kv.fetch(key)).id, 'test=bars');
  // settle: the reply waits for the build. A pipeline that validates but cannot be built is its error.
  const built = await bus.kv.put('gst/video-a/producer/test=settle', { owner: 'test', id: 'test=settle', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false }, { settle: 10_000 });
  assert.deepEqual([built.settled, built.status?.state, built.status?.revision], [true, 'playing', built.revision], JSON.stringify(built));
  const broken = await bus.kv.put('gst/video-a/producer/test=settle', { owner: 'test', id: 'test=settle', pipeline: 'videotestsrc is-live=true ! nosuchelement', has_video: true, has_audio: false }, { settle: 10_000 });
  assert.deepEqual([broken.settled, broken.status?.state, broken.status?.revision], [true, 'error', broken.revision], JSON.stringify(broken));
  assert.match(broken.status.error.message, /nosuchelement/);
  // The same spec again builds nothing new, and the reply still names its own write.
  const same = await bus.kv.put('gst/video-a/producer/test=settle', { owner: 'test', id: 'test=settle', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false }, { settle: 10_000 });
  const again = await bus.kv.put('gst/video-a/producer/test=settle', { owner: 'test', id: 'test=settle', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false }, { settle: 10_000 });
  assert.deepEqual([same.status?.state, again.settled, again.status?.state, again.status?.revision], ['playing', true, 'playing', again.revision]);
  await bus.kv.delete('gst/video-a/producer/test=settle');

  // Fencing: once the owner has a leader (its token lead/<owner>/<rank>/<zid>), only a request carrying that zid
  // changes its specs; another owner's are not affected.
  const spec = (pattern) => ({ owner: 'test', id: 'test=bars', pipeline: `videotestsrc is-live=true pattern=${pattern}`, has_video: true, has_audio: false });
  const offToken = bus.token('lead/test/10/leaderzid');
  const refused = await until(async () => {
    try {
      await bus.kv.put(key, spec('ball'));
      return null;
    } catch (err) {
      return err;
    }
  }, { timeout: LIMIT.online, what: 'a request without the lead refused' });
  assert.match(refused.message, /not from the leader of test/);
  assert.equal(refused.code, 'not-leader');
  bus.kv.lead = 'someoneelse';
  await assert.rejects(bus.kv.put(key, spec('ball')), /someoneelse does not lead/);
  bus.kv.lead = 'leaderzid';
  await bus.kv.put(key, spec('ball'));
  assert.match((await bus.kv.fetch(key)).pipeline, /ball/);
  // A transport below the spec belongs to the same owner.
  bus.kv.lead = null;
  await assert.rejects(bus.kv.put(`${key}/transport`, { paused: true }), /not from the leader/);
  await bus.kv.put('gst/video-a/producer/other=1', { owner: 'other', id: 'other=1', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false });
  // An owner that leads is never idle: the `stopped` record an agent writes when its standby stops does not idle
  // the leader's units. Without a leader, the record idles them again.
  bus.kv.lead = 'leaderzid';
  // A record counts while its agent is up (its zid's svc/studio-agent token): the fake agents borrow the hub's.
  const zid = bus.server.zenoh.zid;
  await bus.kv.put('ext/test/standby', { status: 'stopped', zid });
  await wait(800);
  assert.equal((await bus.kv.fetch(`${key}/status`))?.state, 'playing', 'the leader runs elsewhere');
  bus.kv.lead = null;
  offToken();
  await until(async () => (await bus.kv.fetch(`${key}/status`))?.state === 'idle', { timeout: LIMIT.playing, what: 'idle once no instance leads' }).catch(fail);
  // Each agent writes its own record (ext/<id>/<agent>): an owner is idle only while every agent says so.
  await bus.kv.put('ext/test/foh', { status: 'running', zid });
  await until(async () => (await bus.kv.fetch(`${key}/status`))?.state === 'playing', { timeout: LIMIT.playing, what: 'playing: another agent runs the owner' }).catch(fail);
  await bus.kv.put('ext/test/foh', { status: 'stopped', zid });
  await until(async () => (await bus.kv.fetch(`${key}/status`))?.state === 'idle', { timeout: LIMIT.playing, what: 'idle: every agent stopped it' }).catch(fail);
  // The last record of an agent that left the show says nothing: its `running` keeps nothing on air.
  await bus.kv.put('ext/test/laptop', { status: 'running', zid: '0123456789abcdef' });
  await wait(800);
  assert.equal((await bus.kv.fetch(`${key}/status`))?.state, 'idle', 'a departed agent runs nothing');
  await bus.kv.delete('ext/test/laptop');
  await bus.kv.delete('ext/test/standby');
  await bus.kv.delete('ext/test/foh');
  await until(async () => (await bus.kv.fetch(`${key}/status`))?.state === 'playing', { timeout: LIMIT.playing, what: 'playing again' }).catch(fail);
  await until(async () => {
    try {
      await bus.kv.put(key, spec('smpte'));
      return true;
    } catch {
      return false;
    }
  }, { timeout: LIMIT.online, what: 'no fencing once the leader token is gone' });

  // A second engine with the same node name (gst enabled on two agents of one show) stays inert.
  let second = '';
  const twin = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  twin.stdout.on('data', (d) => (second += String(d)));
  twin.stderr.on('data', (d) => (second += String(d)));
  t.after(() => twin.kill('SIGKILL'));
  await until(() => /already runs on another engine/.test(second), { timeout: LIMIT.engine, what: `the second engine refuses node video-a\n${second}` });
  twin.kill('SIGTERM');
  assert.match((await bus.kv.fetch(key)).pipeline, /smpte/, 'the first engine still holds the node');
});
