import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function until(fn, { timeout = 10_000, interval = 40, what = 'condition' } = {}) {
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
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

async function startHub({ state, home: reuse } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = reuse ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-media-')));
  if (state) {
    await fsp.mkdir(path.join(home, 'data'), { recursive: true });
    await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ kv: state }));
  }
  const ext = path.join(home, 'ext');
  await fsp.mkdir(ext, { recursive: true });
  await fsp.cp(path.join(ROOT, 'ext', 'media'), path.join(ext, 'media'), { recursive: true, force: true });
  // The extension folder is self-contained except for public/ modules (key rules, transport contract).
  await fsp.mkdir(path.join(home, 'public'), { recursive: true });
  for (const file of ['keyexpr.js', 'media-channel.js', 'media-follower.js', 'media-play.js']) {
    await fsp.cp(path.join(ROOT, 'public', file), path.join(home, 'public', file));
  }
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      STUDIO_EXT_DIR: ext,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port: PORT,
    logs: () => log,
    async stop({ keep = false } = {}) {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      if (!keep) await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test('media transport keeps its position and restarts at the out point', { timeout: 30_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => (await bus.kv.fetch('ext/media').catch(() => null))?.status === 'running',
    { timeout: 15_000, what: 'media backend' },
  );

  const live = () => bus.kv.fetch('media/program/live').catch(() => undefined);
  const changed = (fn) => until(async () => {
    const l = await live();
    return fn(l) ? l : null;
  }, { what: 'live record' });

  const set = (param, value) => bus.kv.put(`media/program/${param}`, value);

  // The take is a parameter write; the duration the panel's probe learns follows as another write.
  await set('file', '/files/ograf/media/clip.webm');
  const started = await changed((l) => l?.file);
  assert.equal(started.position, 0);
  assert.equal(started.paused, false);
  assert.equal(started.itemKind, 'video');
  assert.equal(started.title, 'clip.webm');
  await set('duration', 10);
  await changed((l) => Number(l.duration) === 10);

  // Pausing captures the running position.
  await wait(250);
  await set('paused', true);
  const paused = await changed((l) => l?.paused === true);
  assert.ok(paused.position > 0.1 && paused.position < 0.9, `pause kept ${paused.position}`);
  const held = paused.position;

  // Resume continues from the held position and re-anchors the origin.
  await set('paused', false);
  const resumed = await changed((l) => l?.paused === false && l.startedAt !== paused.startedAt);
  assert.ok(Math.abs(resumed.position - held) < 0.02, `resume kept ${resumed.position}`);

  // Invalid writes are rejected by the parameter schema (the last good value is restored, an event names
  // the key) and never reach the live record; out-of-range numbers are clamped.
  const errors = [];
  const offEvents = bus.subscribe('event/media/error', (e) => errors.push(e));
  await set('volume', 'loud');
  await set('position', null);
  await until(() => errors.some((e) => e.address === 'media/program/volume') && errors.some((e) => e.address === 'media/program/position'), { what: 'error events' });
  offEvents();
  const unchanged = await live();
  assert.equal(unchanged.volume, 100);
  assert.ok(Math.abs(unchanged.position - held) < 0.02);
  await set('speed', 9);
  await changed((l) => l.speed === 4);
  await until(async () => (await bus.kv.fetch('media/program/speed')) === 4, { what: 'clamped speed written back' });
  await set('speed', 1);
  await changed((l) => l.speed === 1);

  await set('position', 10);
  await set('paused', true);
  const atEnd = await changed((l) => l?.paused === true && Math.abs(l.position - 10) < 0.02);
  assert.ok(atEnd);

  // Play at the out point restarts from Start instead of pausing or resuming on the end frame.
  await set('paused', false);
  const restarted = await changed((l) => l?.paused === false && l.position < 0.1 && l.startedAt !== atEnd.startedAt);
  assert.ok(restarted);
  assert.equal(restarted.blank, false);

  // Commands are requests: stop holds the position off air, playPause plays again, restart seeks to the in point.
  await set('in', 2);
  await changed((l) => l.start === 2);
  await bus.request('command/media/stop', { channel: 'program' });
  const stopped = await changed((l) => l.blank === true);
  await bus.request('command/media/playPause', 'program');
  await changed((l) => l.blank === false && l.startedAt !== stopped.startedAt);
  await bus.request('command/media/restart', { channel: 'program' });
  await changed((l) => l.blank === false && l.paused === false && Math.abs(l.position - 2) < 0.02);
  await assert.rejects(bus.request('command/media/stop', { channel: 'nope' }), /unknown media channel/);
  // The manifest declares the command's input: a wrongly typed argument is refused before the handler runs.
  await assert.rejects(bus.request('command/media/stop', 42), (err) => err.code === 400 && /invalid argument/.test(err.message));
  await assert.rejects(bus.request('command/media/stop', { channel: 7 }), (err) => err.code === 400);
});

test('channels are instances: restored from state, added and removed by KV writes', { timeout: 30_000 }, async (t) => {
  const hub = await startHub({ state: { 'channel/media/program': { name: 'Program', kind: 'any', order: 0 }, 'channel/media/stage-video': { name: 'Stage Video', kind: 'video', order: 1 } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/media').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend' });

  assert.deepEqual(await bus.kv.fetch('channel/media/stage-video'), { name: 'Stage Video', kind: 'video', order: 1 });
  assert.equal((await bus.kv.fetch('channel/media/program'))?.name, 'Program');

  await bus.kv.put('channel/media/lobby', { name: 'Lobby', kind: 'image' });
  await until(async () => {
    await bus.kv.put('media/lobby/file', '/files/ograf/media/logo.png').catch(() => {});
    return (await bus.kv.fetch('media/lobby/live').catch(() => null))?.itemKind === 'image';
  }, { what: 'the new channel takes a file' });

  await bus.kv.delete('channel/media/lobby');
  await until(async () => (await bus.kv.fetch('media/lobby/live').catch(() => null)) == null && (await bus.kv.fetch('media/lobby/file').catch(() => null)) == null, { what: 'removed channel cleaned up' });
});

test('a restart keeps what is on air: parameters and the live transport record come back unchanged', { timeout: 60_000 }, async (t) => {
  let hub = await startHub();
  let bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/media').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend' });
  await bus.kv.put('media/program/file', '/files/ograf/media/clip.mp4');
  const before = await until(async () => {
    const live = await bus.kv.fetch('media/program/live').catch(() => null);
    return live?.file === '/files/ograf/media/clip.mp4' && live.startedAt ? live : null;
  }, { what: 'the clip on air' });

  bus.close();
  await hub.stop({ keep: true }); // a clean shutdown flushes data/state.json
  const saved = JSON.parse(await fsp.readFile(path.join(hub.home, 'data', 'state.json'), 'utf8')).kv;
  assert.equal(saved['media/program/file'], '/files/ograf/media/clip.mp4');
  assert.deepEqual(saved['media/program/live'], before, 'the read-only live record is saved: outputs resume from it');

  hub = await startHub({ home: hub.home });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  await until(() => bus.status === 'online', { what: 'bus after the restart' });
  await until(async () => (await bus.kv.fetch('ext/media').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend after the restart' });
  assert.equal(await bus.kv.fetch('media/program/file'), '/files/ograf/media/clip.mp4');
  assert.deepEqual(await bus.kv.fetch('media/program/live'), before, 'the playback origin survives, so renderers stay in step');
});
