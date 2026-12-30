import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { exited, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { readState, writeState } from '../../../test/helpers/state.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));



async function startHub({ state, home: reuse } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = reuse ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-media-')));
  if (state) {
    await writeState(home, state);
  }
  const ext = path.join(home, 'ext');
  await fsp.mkdir(ext, { recursive: true });
  await fsp.cp(path.join(ROOT, 'ext', 'media'), path.join(ext, 'media'), { recursive: true, force: true });
  // The media store is the ograf namespace's `media` folder; the hub serves a namespace once its extension is there.
  await fsp.mkdir(path.join(ext, 'ograf'), { recursive: true });
  await fsp.writeFile(path.join(ext, 'ograf', 'manifest.json'), JSON.stringify({ id: 'ograf', name: 'OGraf', version: '1.0.0' }));
  // The extension folder is self-contained except for public/ modules (key rules, transport contract).
  await fsp.mkdir(path.join(home, 'public'), { recursive: true });
  for (const file of ['files.js', 'keyexpr.js', 'media-channel.js', 'media-follower.js', 'media-play.js', 'util.js']) {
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
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await exited(hub);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await exited(hub);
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
    async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running',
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

  // What a cue sets after its file: it plays from the in point at once, at its speed; the next file has neither.
  await set('in', 4);
  await set('speed', 2);
  const trimmed = await changed((l) => l.start === 4 && l.speed === 2);
  assert.equal(trimmed.position, 4);
  assert.ok(trimmed.startedAt > started.startedAt, 'it starts from there, a moment later');
  await set('file', '/files/ograf/media/clip.webm');
  assert.deepEqual(await changed((l) => l.start === 0).then((l) => [l.position, l.speed]), [0, 1]);
  await set('duration', 10);
  await changed((l) => Number(l.duration) === 10);

  // Pausing captures the running position (the clip starts 150 ms after the take).
  await wait(500);
  await set('paused', true);
  const paused = await changed((l) => l?.paused === true);
  assert.ok(paused.position > 0.1 && paused.position < 0.9, `pause kept ${paused.position}`);
  const held = paused.position;

  // Resume continues from the held position and re-anchors the origin.
  await set('paused', false);
  const resumed = await changed((l) => l?.paused === false && l.startedAt !== paused.startedAt);
  assert.ok(Math.abs(resumed.position - held) < 0.02, `resume kept ${resumed.position}`);

  // Invalid writes are refused by the owner (the reply is the report, nothing is written) and never reach
  // the live record; out-of-range numbers are clamped.
  await assert.rejects(set('volume', 'loud'), (err) => err.code === 'invalid' && /volume/.test(err.message));
  await assert.rejects(set('position', null), (err) => err.code === 'invalid' && /position/.test(err.message));
  assert.equal(await bus.kv.fetch('media/program/volume'), undefined, 'nothing was written');
  const unchanged = await live();
  assert.equal(unchanged.volume, 100);
  assert.ok(Math.abs(unchanged.position - held) < 0.02);
  await assert.rejects(set('stream', 'subtitles'), (err) => err.code === 'invalid');
  await set('stream', 'audio');
  const { stream, startedAt } = await changed((l) => l.stream === 'audio');
  assert.deepEqual({ stream, startedAt }, { stream: 'audio', startedAt: unchanged.startedAt }, 'the clip plays on');
  await set('stream', 'audio_video');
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
  await bus.request('media/@command/stop', { channel: 'program' });
  const stopped = await changed((l) => l.blank === true);
  await bus.request('media/@command/playPause', 'program');
  await changed((l) => l.blank === false && l.startedAt !== stopped.startedAt);
  await bus.request('media/@command/restart', { channel: 'program' });
  await changed((l) => l.blank === false && l.paused === false && Math.abs(l.position - 2) < 0.02);
  await assert.rejects(bus.request('media/@command/stop', { channel: 'nope' }), /unknown media channel/);
  // The manifest declares the command's input: a wrongly typed argument is refused before the handler runs.
  await assert.rejects(bus.request('media/@command/stop', 42), (err) => err.code === 'invalid' && /invalid argument/.test(err.message));
  await assert.rejects(bus.request('media/@command/stop', { channel: 7 }), (err) => err.code === 'invalid');
});

test('channels are instances: restored from state, added and removed by KV writes', { timeout: 30_000 }, async (t) => {
  const hub = await startHub({ state: { 'channel/media/program': { name: 'Program', kind: 'any', order: 0 }, 'channel/media/stage-video': { name: 'Stage Video', kind: 'video', order: 1 } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend' });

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
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend' });
  await bus.kv.put('media/program/file', '/files/ograf/media/clip.mp4');
  const before = await until(async () => {
    const live = await bus.kv.fetch('media/program/live').catch(() => null);
    return live?.file === '/files/ograf/media/clip.mp4' && live.startedAt ? live : null;
  }, { what: 'the clip on air' });

  bus.close();
  await hub.stop({ keep: true }); // a clean shutdown flushes data/state/
  const saved = await readState(hub.home);
  assert.equal(saved['media/program/file'], '/files/ograf/media/clip.mp4');
  assert.deepEqual(saved['media/program/live'], before, 'the read-only live record is saved: outputs resume from it');

  hub = await startHub({ home: hub.home });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  await until(() => bus.status === 'online', { what: 'bus after the restart' });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend after the restart' });
  assert.equal(await bus.kv.fetch('media/program/file'), '/files/ograf/media/clip.mp4');
  assert.deepEqual(await bus.kv.fetch('media/program/live'), before, 'the playback origin survives, so renderers stay in step');
});

test('media/@suggest finds files of the shared media store by name and folder, for the kind the channel plays', { timeout: 30_000 }, async (t) => {
  const hub = await startHub({ state: { 'channel/media/program': { name: 'Program', kind: 'any', order: 0 }, 'channel/media/stage': { name: 'Stage', kind: 'video', order: 1 } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'media backend' });
  const suggest = async (q, more = {}) => (await bus.request('media/@suggest', { q, ...more })).items;
  const store = path.join(hub.home, 'files', 'ograf', 'media');
  await fsp.mkdir(path.join(store, 'summer'), { recursive: true });
  await fsp.mkdir(path.join(store, 'recordings', '2026-12-24 10-00-00'), { recursive: true });
  for (const [i, p] of ['Intro loop.mp4', 'Intro still.png', 'Žalm intro.mp4', 'summer/Beach.mp4', 'notes.json', 'recordings/2026-12-24 10-00-00/01 Kick.flac'].entries()) {
    await fsp.writeFile(path.join(store, p), 'x');
    await fsp.utimes(path.join(store, p), 1_700_000_000 + i, 1_700_000_000 + i);
  }
  const found = await suggest('intro');
  assert.deepEqual(found.map((x) => x.label), ['Intro loop.mp4', 'Intro still.png', 'Žalm intro.mp4'], 'names that start with the query come first');
  assert.equal(found[0].value, '/files/ograf/media/Intro%20loop.mp4', 'the value is the URL the Library writes');
  assert.deepEqual((await suggest('zalm')).map((x) => x.label), ['Žalm intro.mp4'], 'without diacritics');
  assert.deepEqual((await suggest('summer beach')).map((x) => [x.label, x.hint]), [['Beach.mp4', 'summer']], 'the folder counts');
  assert.deepEqual((await suggest('')).map((x) => x.label), ['Beach.mp4', 'Žalm intro.mp4', 'Intro still.png', 'Intro loop.mp4'], 'an empty field lists the media, the newest first, only media, and no recordings');
  assert.deepEqual((await suggest('kick')).map((x) => [x.label, x.hint]), [['01 Kick.flac', 'recordings/2026-12-24 10-00-00']], 'a search finds those too');
  assert.deepEqual((await suggest('intro', { address: 'media/stage/file' })).map((x) => x.label), ['Intro loop.mp4', 'Žalm intro.mp4'], 'a video channel is offered videos');
  assert.deepEqual((await suggest('/files/ograf/media/Intro%20still.png')).map((x) => x.label), ['Intro still.png'], 'a chosen file finds itself');
});
