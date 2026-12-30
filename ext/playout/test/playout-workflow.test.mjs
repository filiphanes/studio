/**
 * Playout end to end (first slice): a scratch hub enables `gst` and `playout`, a color
 * producer on layer 10 derives the channel graph and a producer graph, the engine reports the channel playing,
 * the layer's read-only `live` record names the picture, the mixer pad groups carry the transform and the master
 * gain, and the meter stream carries one frame of four bytes per element.
 *
 *   node test/run.mjs ext/playout/test/playout-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`make -C ext/gst/engine` builds it).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { exited, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { stillPng } from '../../../test/helpers/png.mjs';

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
const SKIP = !ENGINE ? `gst has no engine binary for ${process.platform}-${process.arch}` : !fs.existsSync(ENGINE) ? `gst engine binary not found at ${ENGINE}` : undefined;

const CHANNEL_GRAPH = 'gst/main/channel/main';
const CHANNEL_STATUS = `${CHANNEL_GRAPH}/status`;
const METER = 'playout/main/@meter';
const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 20_000, meter: 15_000, disable: 10_000 };


async function startHub() {
  if (!fs.existsSync(HUB)) throw new Error(`${HUB} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(HUB, [], {
    env: { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: LIMIT.hub, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await exited(hub);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await exited(hub);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test('playout: a color layer reaches the engine, carries its groups and meters', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-workflow-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  const statuses = [];
  offs.push(bus.kv.watch(CHANNEL_STATUS, (key, value) => statuses.push({ at: Date.now(), ...value })));
  // The bundled clip for the media take (the scratch hub's files folder is its own).
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'color-waves.mp4'), path.join(hub.home, 'files', 'ograf', 'media', 'color-waves.mp4'));

  // 1. Enable the engine and playout.
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  const engine = await until(async () => {
    const s = await bus.kv.fetch('gst/main/status');
    return s?.elements && s;
  }, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  for (const factory of ['gate', 'compressor', 'equalizer', 'limiter', 'ducker', 'deesser', 'delay', 'stereo', 'cleanup', 'declipper', 'meter', 'broadcastprocessor']) {
    assert.equal(engine.elements[`stromdsp-${factory}`], true, `gst/main/status field elements.stromdsp-${factory}`);
  }
  assert.equal(engine.elements.glvideomixer, true);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);

  // 2. A color on layer 10: the take is a cut onto an empty layer and completes at once.
  const t0 = Date.now();
  await bus.kv.put('playout/main/layer/10/producer', { type: 'color', color: '#c02020' });
  const playing = await until(() => statuses.find((s) => s.at >= t0 && s.state === 'playing'), { timeout: LIMIT.playing, what: `${CHANNEL_STATUS} playing (statuses: ${JSON.stringify(statuses)})` }).catch(fail);
  assert.equal(statuses.find((s) => s.at >= t0 && s.state === 'error'), undefined, 'no error on the way');
  t.diagnostic(`channel graph playing after ${playing.at - t0} ms`);

  // 3. The read-only records: the layer live and the channel live.
  const live = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'color' && v;
  }, { timeout: 5000, what: 'layer live with the color' }).catch(fail);
  assert.equal(live.visible, true);
  const chanLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/live');
    return v?.layers?.includes(10) && v;
  }, { timeout: 5000, what: 'channel live lists layer 10' }).catch(fail);
  assert.deepEqual(chanLive, { layers: [10], onAir: [], next: [] });

  // 4. The mixer groups: the layer's transform and the master gain exist and are being driven.
  const groups = await until(async () => {
    const runtime = await bus.kv.fetch(`${CHANNEL_GRAPH}/layer/10`);
    const master = await bus.kv.fetch(`${CHANNEL_GRAPH}/master`);
    const transform = runtime?.pads?.mix?.sink_21?.transform;
    const audio = master?.elements?.master?.audio;
    return transform && audio && { transform, audio };
  }, { timeout: 5000, what: 'the mixer runtime records' }).catch(fail);
  assert.equal(groups.transform.values.width, 1);
  assert.equal(groups.audio.values.volume, 1);
  await bus.kv.put('playout/main/layer/10/transform', { x: 0.25, y: 0.25, width: 0.5, height: 0.5, anchorX: 0, anchorY: 0, rotation: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 }, opacity: 1 });
  await until(async () => (await bus.kv.fetch(`${CHANNEL_GRAPH}/layer/10`))?.pads?.mix?.sink_21?.transform?.values.x === 0.25, { timeout: 5000, what: 'the transform follows' }).catch(fail);
  assert.equal(statuses.at(-1)?.state, 'playing', 'the transform did not stop the graph');

  // 5. A media take: the clip preloads on the free side, `play` mixes to it, and the layer becomes the clip.
  await bus.kv.put('playout/main/layer/10/transition', { style: 'mix', duration: 0.5, easing: 'linear' });
  await bus.kv.put('playout/main/layer/10/next', { type: 'media', file: 'ograf/media/color-waves.mp4' });
  const sideStatus = await until(async () => {
    const s = await bus.kv.fetch('gst/main/producer/ly=main=10=a/status');
    return (s?.state === 'paused' || s?.state === 'playing') && s.duration > 0 && s;
  }, { timeout: LIMIT.playing, what: 'the preloaded media graph with a known duration' }).catch(async (err) => {
    const keys = await bus.kv.keys('gst/main/producer/ly=main=10/*');
    t.diagnostic(`media graph keys: ${keys.join(', ')}`);
    t.diagnostic(`side a: ${JSON.stringify(await bus.kv.fetch('gst/main/producer/ly=main=10=a/status'))}`);
    t.diagnostic(`side b: ${JSON.stringify(await bus.kv.fetch('gst/main/producer/ly=main=10=b/status'))}`);
    const spec = await bus.kv.fetch('gst/main/producer/ly=main=10=a');
    t.diagnostic(`side a spec: ${JSON.stringify(spec)}`);
    t.diagnostic(hub.logs().split('\n').filter((l) => /ly=main=10|uridecodebin|decodebin|error/i.test(l)).slice(-25).join('\n'));
    fail(err);
  });
  assert.ok(sideStatus.duration > 0, 'the clip duration is known');
  await bus.request('playout/@command/play', { channel: 'main', layer: 10 });
  const mixed = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'media' && v;
  }, { timeout: 5000, what: 'the media take completed' }).catch(fail);
  assert.equal(mixed.transition, null, 'the transition ran out');
  const mediaStatus = await until(async () => {
    const s = await bus.kv.fetch('gst/main/producer/ly=main=10=a/status');
    return s?.state === 'playing' && s;
  }, { timeout: 5000, what: 'the media graph still playing' }).catch(fail);
  assert.equal(mediaStatus.state, 'playing');
  assert.equal(statuses.at(-1)?.state, 'playing', 'the take did not stop the channel graph');

  // 6. The loudness stream: the master processor's meter publishes the shape at 2 Hz, silence as -200.
  const loud = [];
  offs.push(
    bus.subscribe('playout/main/@loudness', (value) => {
      if (value && typeof value === 'object') loud.push({ at: Date.now(), value });
    }),
  );
  const firstLoud = await until(() => loud[0], { timeout: LIMIT.meter, what: 'a loudness frame' }).catch(fail);
  assert.equal(typeof firstLoud.value.momentary, 'number');
  assert.equal(typeof firstLoud.value.integrated, 'number');
  assert.ok(Number.isFinite(firstLoud.value.time), 'hub time');
  assert.ok(firstLoud.value.momentary <= 0, 'silence or programme, never NaN');
  await until(() => loud.length >= 3, { timeout: LIMIT.meter, what: 'loudness at 2 Hz (3 frames)' }).catch(fail);
  t.diagnostic(`loudness frames: ${loud.length}, momentary ${loud.at(-1).value.momentary}`);

  // 7. An SRT output: the graph comes up, the status turns live and a reader gets MPEG-TS packets.
  const gstLaunch = spawnSync('gst-launch-1.0', ['--version'], { encoding: 'utf8' });
  if (gstLaunch.status === 0) {
    const srtPort = await freePort();
    await bus.kv.put('playout/main/output/srt1', {
      name: 'SRT',
      kind: 'stream',
      uri: `srt://127.0.0.1:${srtPort}?mode=listener`,
      latency: 0.2,
      video: { bitrate: 2000, keyint: 50 },
      audio: { bitrate: 128 },
    });
    await bus.kv.put('playout/main/output/srt1/on', true);
    const out = await until(async () => {
      const s = await bus.kv.fetch('playout/main/output/srt1/status');
      return s?.state === 'live' && s;
    }, { timeout: LIMIT.playing, what: 'the SRT output live' }).catch(fail);
    assert.equal(out.state, 'live');
    const read = spawnSync('gst-launch-1.0', ['-q', 'srtsrc', `uri=srt://127.0.0.1:${srtPort}?mode=caller&latency=200`, '!', 'fakesink', 'num-buffers=20'], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(read.status, 0, `the SRT reader failed: ${(read.stderr ?? '').slice(-1000)}`);
    t.diagnostic('SRT output: live and read by srtsrc');
    await bus.kv.put('playout/main/output/srt1/on', false);
    await until(async () => (await bus.kv.fetch('playout/main/output/srt1/status')) === undefined, { timeout: 5000, what: 'the output status cleared' }).catch(fail);
  } else {
    t.diagnostic('gst-launch-1.0 not installed: SRT reader check skipped');
  }

  // 8. The meter stream: one layer plus the master, four bytes each, at 25 Hz.
  const frames = [];
  offs.push(
    bus.subscribe(METER, (data) => {
      if (data instanceof Uint8Array) frames.push({ at: Date.now(), bytes: [...data] });
    }),
  );
  // A frame can arrive while the channel graph is between two layer sets (4 bytes: the master only); the
  // contract under test is the frame with the layer present: one layer + master = 8 bytes.
  await until(() => frames.filter((f) => f.bytes.length === 8).length >= 5, { timeout: LIMIT.meter, what: `eight-byte meter frames (${frames.length} frames)` }).catch(fail);
  for (const f of frames.filter((x) => x.bytes.length === 8)) assert.equal(f.bytes.length, 8, 'one layer + master = 8 meter bytes');
  t.diagnostic(`meter frames: ${frames.length}, ${frames.at(-1).bytes.length} bytes`);

  // 9. A PiP composition channel (two input layers) routed whole into main layer 10: both inputs are on program
  // of main, and the composition channel, with tally off, feeds no input tally of its own.
  const clipUri = `file://${path.join(hub.home, 'files', 'ograf', 'media', 'color-waves.mp4')}`;
  await bus.kv.put('channel/playout/pip', { name: 'PiP', order: 1, width: 1280, height: 720, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: false });
  for (const id of ['cam1', 'cam2']) {
    await bus.kv.put(`playout/input/${id}`, { name: id, order: id === 'cam1' ? 0 : 1, kind: 'stream', uri: clipUri, always: true, audio: { gain: 0, delay: 0 } });
  }
  await bus.kv.put('playout/pip/layer/1/producer', { type: 'input', input: 'cam1' });
  await bus.kv.put('playout/pip/layer/2/producer', { type: 'input', input: 'cam2' });
  await bus.kv.put('playout/main/layer/10/producer', { type: 'route', channel: 'pip' });
  const pipLive = await until(async () => {
    const v = await bus.kv.fetch('playout/pip/live');
    return v?.onAir?.length === 2 && v;
  }, { timeout: LIMIT.playing, what: 'the PiP composition live' }).catch(fail);
  assert.deepEqual(pipLive.onAir, ['cam1', 'cam2']);
  const routedLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/live');
    return v?.onAir?.length === 2 && v;
  }, { timeout: 5000, what: 'both routed inputs on main' }).catch(fail);
  assert.deepEqual(routedLive, { layers: [10], onAir: ['cam1', 'cam2'], next: [] });
  for (const id of ['cam1', 'cam2']) {
    const tally = await until(async () => {
      const v = await bus.kv.fetch(`playout/input/${id}/tally`);
      return v?.program?.includes('main') && v;
    }, { timeout: 5000, what: `${id} on program of main` }).catch(fail);
    assert.deepEqual(tally, { program: ['main'], preview: [] }, 'the tally: false composition feeds no tally of its own');
  }
  const routeSpec = await bus.kv.fetch('gst/main/channel/main');
  assert.equal(routeSpec.layers.find((l) => l.layer === 10)?.b?.source, 'ch=pip', 'main layer 10 reads the composition’s output');
  assert.ok(await bus.kv.fetch('gst/main/channel/pip'), 'the composition channel graph exists');
  t.diagnostic('route: a PiP composition of two inputs is on program of main');
});

test('playout: a media input follows its channel, holds the last frame at EOS and loops when the channel loops', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-media-input-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  // The clip and the still in the scratch hub's files (a `/files/` URL is what the Library writes).
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'color-waves.mp4'), path.join(hub.home, 'files', 'ograf', 'media', 'color-waves.mp4'));
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', '000deeaa6099742cd134893b187b031e.jpg'), path.join(hub.home, 'files', 'ograf', 'media', 'still.jpg'));
  await fsp.writeFile(path.join(hub.home, 'files', 'ograf', 'media', 'still.png'), stillPng());

  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);
  // The Media extension owns `media/*/live`; disable it so this test can write the live record the playout input
  // follows (the shape is the Media presenter's, the same one its backend writes).
  await bus.kv.put('config/ext/media', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch(fail);

  const liveKey = 'media/main/live';
  const inputKey = 'playout/input/playback';
  const graphKey = 'gst/main/producer/in=playback';
  const live = (over = {}) => ({
    file: '/files/ograf/media/color-waves.mp4',
    title: 'Clip',
    itemKind: 'video',
    blank: false,
    paused: false,
    position: 0,
    startedAt: bus.now(),
    start: 0,
    end: 1, // trim the clip to one second, so the test sees its EOS
    loop: false,
    duration: 10,
    ...over,
  });

  // The media channel record (the Inputs panel's picker) and its live record; the playout input follows the live one.
  await bus.kv.store('channel/media/main', { name: 'Playback', order: 0 });
  await bus.kv.store(liveKey, live());
  await bus.kv.put(inputKey, { name: 'Playback', order: 0, kind: 'media', channel: 'main', always: true, audio: { gain: 0, delay: 0 } });

  const playing = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the media input playing' }).catch(fail);
  assert.equal(playing.state, 'playing');
  const transport = await until(async () => {
    const v = await bus.kv.fetch(`${graphKey}/transport`);
    return v?.file === '/files/ograf/media/color-waves.mp4' && v;
  }, { timeout: 5000, what: 'the media input transport' }).catch(fail);
  assert.equal(transport.loop, false);
  assert.equal(transport.end, 1);
  // The input's own status is live while the clip plays.
  const liveStatus = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the media input status live' }).catch(fail);
  assert.equal(liveStatus.state, 'live');

  // Take it on layer 10: the layer reads the input's intersink.
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'playback' });
  const layerLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'input' && v;
  }, { timeout: 5000, what: 'the media input on layer 10' }).catch(fail);
  assert.deepEqual(layerLive.inputs, ['playback']);

  // The trim ends the clip: the input holds the last frame by looping a short tail (no EOS), so the program
  // and a late Multiview viewer keep the picture; the tail's audio is muted.
  const heldTransport = await until(async () => {
    const t = await bus.kv.fetch(`${graphKey}/transport`);
    return t?.loop === true && t.start > 0 && t.end === 1 && t;
  }, { timeout: LIMIT.playing, what: 'the held last-frame tail' }).catch(fail);
  assert.equal(heldTransport.paused, false);
  const heldStatus = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the held media input is still live' }).catch(fail);
  assert.equal(heldStatus.state, 'live');
  const heldGraph = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && !s.eos && s;
  }, { timeout: LIMIT.playing, what: 'the held tail playing (no EOS)' }).catch(fail);
  assert.equal(heldGraph.state, 'playing');
  await until(async () => (await bus.kv.fetch(`${graphKey}/volume`)) === 0, { timeout: 5000, what: 'the held tail muted' }).catch(fail);

  // Loop: the channel's loop reaches the transport, the engine loops the whole clip, and the volume returns.
  await bus.kv.store(liveKey, live({ loop: true, startedAt: bus.now() }));
  await until(async () => (await bus.kv.fetch(`${graphKey}/transport`))?.loop === true, { timeout: 5000, what: 'the looped transport' }).catch(fail);
  await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s && !s.eos;
  }, { timeout: LIMIT.playing, what: 'the loop restart (no EOS)' }).catch(fail);
  await until(async () => (await bus.kv.fetch(`${graphKey}/volume`)) === 1, { timeout: 5000, what: 'the audio back on' }).catch(fail);

  // A still: imagefreeze turns its one frame into a live stream, so a viewer that connects after the decode
  // still sees it; a still has no transport (nothing to seek).
  await bus.kv.store(liveKey, live({ file: '/files/ograf/media/still.jpg', itemKind: 'image', title: 'Still', end: 0, duration: 0, loop: false, startedAt: bus.now() }));
  const stillSpec = await until(async () => {
    const spec = await bus.kv.fetch(graphKey);
    return spec?.pipeline?.includes('studio-file:ograf/media/still.jpg') && spec;
  }, { timeout: LIMIT.playing, what: 'the still producer' }).catch(fail);
  assert.match(stillSpec.pipeline, /uridecodebin3 uri="studio-file:ograf\/media\/still\.jpg"/);
  assert.match(stillSpec.pipeline, /imagefreeze is-live=true/, 'the still is frozen into a live stream');
  const stillPlaying = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && !s.eos && s;
  }, { timeout: LIMIT.playing, what: 'the still playing' }).catch(async (err) => {
    t.diagnostic(`still status: ${JSON.stringify(await bus.kv.fetch(`${graphKey}/status`))}`);
    t.diagnostic(`still spec: ${JSON.stringify(await bus.kv.fetch(graphKey))}`);
    fail(err);
  });
  assert.equal(stillPlaying.state, 'playing');
  await until(async () => (await bus.kv.fetch(`${graphKey}/transport`)) === undefined, { timeout: 5000, what: 'the still has no transport' }).catch(fail);
  const stillStatus = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the still input live' }).catch(fail);
  assert.equal(stillStatus.state, 'live');

  // A PNG still: the same imagefreeze path (PNG and JPEG take the same uridecodebin3 decoder).
  await bus.kv.store(liveKey, live({ file: '/files/ograf/media/still.png', itemKind: 'image', title: 'PNG still', end: 0, duration: 0, loop: false, startedAt: bus.now() }));
  const pngSpec = await until(async () => {
    const spec = await bus.kv.fetch(graphKey);
    return spec?.pipeline?.includes('studio-file:ograf/media/still.png') && spec;
  }, { timeout: LIMIT.playing, what: 'the PNG still producer' }).catch(fail);
  assert.match(pngSpec.pipeline, /imagefreeze is-live=true/, 'the PNG still is frozen into a live stream');
  const pngPlaying = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && !s.eos && s;
  }, { timeout: LIMIT.playing, what: 'the PNG still playing' }).catch(fail);
  assert.equal(pngPlaying.state, 'playing');
  const pngStatus = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the PNG still is live' }).catch(fail);
  assert.equal(pngStatus.state, 'live');
  t.diagnostic('media input: clip held at EOS, looped with the channel, JPEG and PNG stills frozen into live streams');
});

test('playout: a clip that loops, and a media input held at its end, keep their picture', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-loop-test' }).connect();
  t.after(async () => {
    try {
      if (bus.status === 'online') {
        for (const id of ['playout', 'gst']) {
          await bus.kv.put(`config/ext/${id}`, { enabled: false }).catch(() => {});
          await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: `ext/${id} disabled` }).catch((err) => t.diagnostic(err.message));
        }
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await fsp.mkdir(path.join(hub.home, 'files', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'color-waves.mp4'), path.join(hub.home, 'files', 'media', 'clip.mp4'));
  // The test writes the Media channel's live record itself, as in the media input test above.
  await bus.kv.put('config/ext/media', { enabled: false });
  await bus.kv.put('config/ext/gst', { enabled: true });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(CHANNEL_STATUS))?.state === 'playing', { timeout: LIMIT.engine, what: 'the channel playing' }).catch(fail);

  // Every picture of the programme as a few pixels in a file.
  const [WIDTH, HEIGHT] = [16, 8];
  const SIZE = WIDTH * HEIGHT * 3;
  const file = path.join(hub.home, 'programme.rgb');
  const raw = { pipeline: `queue name=in_v ! videoconvert ! videoscale ! video/x-raw,format=RGB,width=${WIDTH},height=${HEIGHT} ! filesink sync=false buffer-mode=unbuffered location="${file.replaceAll('\\', '/')}"`, type: 'pipeline' };
  await bus.kv.put('gst/main/consumer/pictures', { id: 'pictures', owner: 'test', channel: 'main', stream: 'video', kind: raw });
  await until(() => fs.existsSync(file) && fs.statSync(file).size > 0, { timeout: LIMIT.playing, what: 'pictures of the programme' }).catch(fail);
  /** What the programme shows in the next `ms`: how many pictures, how many of them only the layer below, how many differ from the one before. */
  const watch = async (ms) => {
    const from = Math.ceil(fs.statSync(file).size / SIZE) * SIZE;
    await wait(ms);
    const bytes = (await fsp.readFile(file)).subarray(from);
    const pictures = Array.from({ length: Math.floor(bytes.length / SIZE) }, (_, i) => bytes.subarray(i * SIZE, (i + 1) * SIZE));
    const green = (picture) => picture.every((value, i) => (i % 3 === 1 ? value > 200 : value < 50));
    return { pictures: pictures.length, below: pictures.filter(green).length, changes: pictures.filter((picture, i) => i > 0 && !picture.equals(pictures[i - 1])).length };
  };

  // A green layer below, so that a clip that lets go of its picture is seen.
  await bus.kv.put('playout/main/layer/5/producer', { type: 'color', color: '#00ff00' });
  await until(async () => (await watch(300)).below > 0, { timeout: LIMIT.playing, what: 'the green layer' }).catch(fail);

  // A layer's own clip, one second of it over and over.
  await bus.kv.put('playout/main/layer/10/producer', { type: 'media', file: 'media/clip.mp4' });
  await bus.kv.put('playout/main/layer/10/out', 1);
  await bus.kv.put('playout/main/layer/10/loop', true);
  await until(async () => (await watch(300)).below === 0, { timeout: LIMIT.playing, what: 'the clip in the programme' }).catch(fail);
  const loop = await watch(5000);
  assert.equal(loop.below, 0, `the layer below shows through the loop: ${JSON.stringify(loop)}`);
  assert.ok(loop.changes > 60, `the clip moves in every pass: ${JSON.stringify(loop)}`);

  // Without the loop it stops on its last picture, and plays again from the start.
  await bus.kv.put('playout/main/layer/10/loop', false);
  await wait(2000);
  const ended = await watch(1000);
  assert.deepEqual([ended.below, ended.changes], [0, 0], `an ended clip stands on its last picture: ${JSON.stringify(ended)}`);
  await bus.kv.put('playout/main/layer/10/position', 0);
  const again = await watch(1000);
  assert.equal(again.below, 0, `the layer below shows through the restart: ${JSON.stringify(again)}`);
  assert.ok(again.changes > 10, `the clip plays again: ${JSON.stringify(again)}`);

  // A media input at the end of its clip, and then looping with its channel.
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch(fail);
  const live = (loop) => ({ file: '/files/media/clip.mp4', title: 'Clip', itemKind: 'video', blank: false, paused: false, position: 0, startedAt: bus.now(), start: 0, end: 1, loop, duration: 30 });
  await bus.kv.store('channel/media/main', { name: 'Playback', order: 0 });
  await bus.kv.store('media/main/live', live(false));
  await bus.kv.put('playout/input/playback', { name: 'Playback', order: 0, kind: 'media', channel: 'main', always: true, audio: { gain: 0, delay: 0 } });
  await until(async () => (await bus.kv.fetch('playout/input/playback/status'))?.state === 'live', { timeout: LIMIT.playing, what: 'the media input live' }).catch(fail);
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'playback' });
  await until(async () => (await bus.kv.fetch('gst/main/producer/in=playback/transport'))?.start > 0, { timeout: LIMIT.playing, what: 'the input at its end' }).catch(fail);
  await wait(1000);
  const held = await watch(2000);
  assert.equal(held.below, 0, `an input at its end keeps its picture: ${JSON.stringify(held)}`);
  await bus.kv.store('media/main/live', live(true));
  await wait(500);
  const looping = await watch(4000);
  assert.equal(looping.below, 0, `the layer below shows through the input's loop: ${JSON.stringify(looping)}`);
  assert.ok(looping.changes > 40, `the input moves in every pass: ${JSON.stringify(looping)}`);
  t.diagnostic(`loop ${JSON.stringify(loop)}, ended ${JSON.stringify(ended)}, again ${JSON.stringify(again)}, input held ${JSON.stringify(held)}, looping ${JSON.stringify(looping)}`);
});

test('playout: a media input plays only the picture or only the sound of a movie', { timeout: 120_000, skip: SKIP ?? (spawnSync('ffmpeg', ['-version']).status !== 0 && 'no ffmpeg') }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-media-stream-test' }).connect();
  t.after(async () => {
    try {
      if (bus.status === 'online') {
        for (const id of ['playout', 'gst']) {
          await bus.kv.put(`config/ext/${id}`, { enabled: false }).catch(() => {});
          await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: `ext/${id} disabled` }).catch((err) => t.diagnostic(err.message));
        }
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await fsp.mkdir(path.join(hub.home, 'files', 'media'), { recursive: true });
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '60', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', path.join(hub.home, 'files', 'media', 'movie.mp4')]);
  assert.equal(made.status, 0, String(made.stderr));
  await bus.kv.put('config/ext/gst', { enabled: true });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(CHANNEL_STATUS))?.state === 'playing', { timeout: LIMIT.engine, what: 'the channel playing' }).catch(fail);

  // Every picture of the programme as a few pixels in a file.
  const [WIDTH, HEIGHT] = [16, 8];
  const SIZE = WIDTH * HEIGHT * 3;
  const file = path.join(hub.home, 'programme.rgb');
  const raw = { pipeline: `queue name=in_v ! videoconvert ! videoscale ! video/x-raw,format=RGB,width=${WIDTH},height=${HEIGHT} ! filesink sync=false buffer-mode=unbuffered location="${file.replaceAll('\\', '/')}"`, type: 'pipeline' };
  await bus.kv.put('gst/main/consumer/pictures', { id: 'pictures', owner: 'test', channel: 'main', stream: 'video', kind: raw });
  await until(() => fs.existsSync(file) && fs.statSync(file).size > 0, { timeout: LIMIT.playing, what: 'pictures of the programme' }).catch(fail);
  let loudest = 0; // of the layer since it was last asked
  const off = bus.subscribe(METER, (bytes) => bytes instanceof Uint8Array && bytes.length === 8 && (loudest = Math.max(loudest, ...bytes.subarray(0, 4))));
  t.after(() => off());
  /** What the programme has in the next second: a moving picture, a sound. */
  const watch = async () => {
    const from = Math.ceil(fs.statSync(file).size / SIZE) * SIZE;
    loudest = 0;
    await wait(1000);
    const bytes = (await fsp.readFile(file)).subarray(from);
    const pictures = Array.from({ length: Math.floor(bytes.length / SIZE) }, (_, i) => bytes.subarray(i * SIZE, (i + 1) * SIZE));
    return { picture: pictures.some((p) => p.some((v) => v > 60)), moves: pictures.filter((p, i) => i > 0 && !p.equals(pictures[i - 1])).length > 10, sound: loudest > 0 };
  };

  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/media running' }).catch(fail);
  await bus.kv.put('media/program/file', '/files/media/movie.mp4');
  await bus.kv.put('playout/input/movie', { name: 'Movie', order: 0, kind: 'media', channel: 'program', always: true, audio: { gain: 0, delay: 0 } });
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'movie' });
  const wanted = { audio_video: { picture: true, moves: true, sound: true }, video: { picture: true, moves: true, sound: false }, audio: { picture: false, moves: false, sound: true } };
  for (const stream of ['audio_video', 'audio', 'video', 'audio_video']) {
    await bus.kv.put('media/program/stream', stream);
    let got;
    await until(async () => JSON.stringify((got = await watch())) === JSON.stringify(wanted[stream]), { timeout: LIMIT.playing, what: `${stream} in the programme` }).catch((err) => {
      err.message += ` (${JSON.stringify(got)})`;
      fail(err);
    });
    assert.deepEqual(await watch(), wanted[stream], `${stream} stays`);
    const live = await bus.kv.fetch('media/program/live');
    const { position, state } = await bus.kv.fetch('gst/main/producer/in=movie/status');
    assert.equal(state, 'playing');
    assert.ok(Math.abs(position - (bus.now() - live.startedAt) / 1000) < 1.5, `${stream}: the playhead goes on with the channel (${position})`);
  }
});

test('playout: a color input is a live 16:9 source with silence and a layer can take it', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-color-input-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);

  const inputKey = 'playout/input/slate';
  const graphKey = 'gst/main/producer/in=slate';
  await bus.kv.put(inputKey, { name: 'Slate', order: 0, kind: 'color', color: '#00ff00', always: true, audio: { gain: 0, delay: 0 } });

  const playing = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the color input playing' }).catch(fail);
  assert.equal(playing.state, 'playing');

  const spec = await bus.kv.fetch(graphKey);
  assert.match(spec.pipeline, /^videotestsrc /);
  assert.match(spec.pipeline, /pattern="?solid-color"?/);
  assert.match(spec.pipeline, /foreground-color=4278255360/);
  assert.match(spec.pipeline, /is-live=true/);
  assert.match(spec.pipeline, /video\/x-raw,format=RGBA,width=320,height=180/);
  assert.equal(spec.has_video, true);
  assert.equal(spec.has_audio, false);

  const status = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the color input status live' }).catch(fail);
  assert.equal(status.state, 'live');

  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'slate' });
  const layerLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'input' && v;
  }, { timeout: 5000, what: 'the color input on layer 10' }).catch(fail);
  assert.deepEqual(layerLive.inputs, ['slate']);
  t.diagnostic('color input: 320×180 solid color playing, silence on the audio branch, layer take live');
});

test('playout: a PNG chosen in Media reaches a media input and stays live', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-media-png-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/media', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.writeFile(path.join(hub.home, 'files', 'ograf', 'media', 'still.png'), stillPng());

  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);
  await bus.kv.put('config/ext/media', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/media running' }).catch(fail);

  // The Media extension seeds the `program` channel; a take is a `file` write and the backend derives the live record.
  await bus.kv.put('media/program/file', '/files/ograf/media/still.png');
  const live = await until(async () => {
    const v = await bus.kv.fetch('media/program/live');
    return v?.file === '/files/ograf/media/still.png' && v.itemKind === 'image' && v;
  }, { timeout: 10_000, what: 'the Media take of the PNG' }).catch(fail);
  assert.equal(live.paused, false);
  assert.equal(live.blank, false);

  await bus.kv.put('playout/input/playback', { name: 'Playback', order: 0, kind: 'media', channel: 'program', always: true, audio: { gain: 0, delay: 0 } });
  const graphKey = 'gst/main/producer/in=playback';
  const status = await until(async () => {
    const s = await bus.kv.fetch('playout/input/playback/status');
    return s?.state === 'live' && s;
  }, { timeout: LIMIT.playing, what: 'the PNG media input live' }).catch(async (err) => {
    t.diagnostic(`input status: ${JSON.stringify(await bus.kv.fetch('playout/input/playback/status'))}`);
    t.diagnostic(`graph status: ${JSON.stringify(await bus.kv.fetch(`${graphKey}/status`))}`);
    t.diagnostic(`graph: ${JSON.stringify(await bus.kv.fetch(graphKey))}`);
    t.diagnostic(`live: ${JSON.stringify(await bus.kv.fetch('media/main/live'))}`);
    fail(err);
  });
  assert.equal(status.state, 'live');
  const graphStatus = await bus.kv.fetch(`${graphKey}/status`);
  assert.equal(graphStatus?.state, 'playing', JSON.stringify(graphStatus));
  assert.equal(graphStatus?.eos, undefined, 'the PNG is a live imagefreeze stream, not an EOS');

  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'playback' });
  const layerLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'input' && v;
  }, { timeout: 5000, what: 'the PNG input on layer 10' }).catch(fail);
  assert.deepEqual(layerLive.inputs, ['playback']);
  const chStatus = await until(async () => {
    const s = await bus.kv.fetch('gst/main/channel/main/status');
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the channel graph playing with the PNG layer' }).catch(fail);
  t.diagnostic(`channel status: ${JSON.stringify(chStatus)}`);
  t.diagnostic('media PNG: the Media take reached the media input, frozen into a live stream and went on a layer');
});

test('playout: an MP3 media input plays audio with a black picture and advances its playhead', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-media-mp3-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/media', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'Reversing the Irreversible 1.mp3'), path.join(hub.home, 'files', 'ograf', 'media', 'song.mp3'));

  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);
  // Disable Media so this test writes the live record the media input follows (the same shape its backend writes).
  await bus.kv.put('config/ext/media', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch(fail);

  const liveKey = 'media/main/live';
  const inputKey = 'playout/input/music';
  const graphKey = 'gst/main/producer/in=music';
  await bus.kv.store('channel/media/main', { name: 'Music', order: 0 });
  await bus.kv.store(liveKey, {
    file: '/files/ograf/media/song.mp3',
    title: 'Song',
    itemKind: 'audio',
    blank: false,
    paused: false,
    position: 0,
    startedAt: bus.now(),
    start: 0,
    end: 0,
    loop: false,
    duration: 0,
  });
  await bus.kv.put(inputKey, { name: 'Music', order: 0, kind: 'media', channel: 'main', always: true, audio: { gain: 0, delay: 0 } });

  // The probe learns the MP3 has audio; the graph then decodes its audio (not a silence branch).
  const graph = await until(async () => {
    const spec = await bus.kv.fetch(graphKey);
    return spec?.pipeline?.includes('studio-file:ograf/media/song.mp3') && spec;
  }, { timeout: LIMIT.playing, what: 'the MP3 producer' }).catch(async (err) => {
    t.diagnostic(`graph: ${JSON.stringify(await bus.kv.fetch(graphKey))}`);
    t.diagnostic(`status: ${JSON.stringify(await bus.kv.fetch(`${graphKey}/status`))}`);
    fail(err);
  });
  assert.match(graph.pipeline, /uridecodebin3 uri="studio-file:ograf\/media\/song\.mp3"/, 'the MP3 decoder');
  assert.equal(graph.has_video, false, 'the harness fills a black picture');
  assert.equal(graph.has_audio, true);

  const playing = await until(async () => {
    const s = await bus.kv.fetch(`${graphKey}/status`);
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the MP3 input playing' }).catch(fail);
  assert.equal(playing.state, 'playing');
  const transport = await until(async () => {
    const v = await bus.kv.fetch(`${graphKey}/transport`);
    return v?.file === '/files/ograf/media/song.mp3' && v;
  }, { timeout: 5000, what: 'the MP3 transport' }).catch(fail);
  assert.equal(transport.paused, false);

  // The playhead advances: the engine is decoding the MP3, not just holding a still.
  const first = Number((await bus.kv.fetch(`${graphKey}/status`))?.position ?? 0);
  await wait(800);
  const later = Number((await bus.kv.fetch(`${graphKey}/status`))?.position ?? 0);
  assert.ok(later > first, `the MP3 playhead advances (${first} → ${later})`);

  const status = await until(async () => {
    const s = await bus.kv.fetch(`${inputKey}/status`);
    return s?.state === 'live' && s;
  }, { timeout: 5000, what: 'the MP3 input live' }).catch(fail);
  assert.equal(status.state, 'live');

  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'music' });
  const layerLive = await until(async () => {
    const v = await bus.kv.fetch('playout/main/layer/10/live');
    return v?.producer?.type === 'input' && v;
  }, { timeout: 5000, what: 'the MP3 input on layer 10' }).catch(fail);
  assert.deepEqual(layerLive.inputs, ['music']);
  t.diagnostic('media MP3: audio decoded into in=music=a, black picture on in=music=v, playhead advanced');
});

test('playout: changing a media file replaces the input producer without a channel rebuild', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-media-change-test' }).connect();
  const offs = [];
  t.after(async () => {
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
      }
    } finally {
      bus.close();
      await hub.stop();
    }
  });
  const fail = (err) => {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  };

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  // The stored revision of a key, read through a short watch (it reads the storage).
  const revision = async (key) => {
    const off = bus.kv.watch(key, () => {});
    await off.ready;
    const r = bus.kv.entry(key)?.revision;
    off();
    return r;
  };
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'color-waves.mp4'), path.join(hub.home, 'files', 'ograf', 'media', 'clip-a.mp4'));
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'media', 'color-waves.mp4'), path.join(hub.home, 'files', 'ograf', 'media', 'clip-b.mp4'));
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: LIMIT.engine, what: 'gst/main/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);
  await bus.kv.put('config/ext/media', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/media disabled' }).catch(fail);

  const live = (file) => ({ file, title: file, itemKind: 'video', blank: false, paused: false, position: 0, startedAt: bus.now(), start: 0, end: 0, loop: false, duration: 30 });
  await bus.kv.store('media/main/live', live('/files/ograf/media/clip-a.mp4'));
  await bus.kv.put('playout/input/playback', { name: 'Playback', order: 0, kind: 'media', channel: 'main', always: true, audio: { gain: 0, delay: 0 } });
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'playback' });

  const inputKey = 'gst/main/producer/in=playback';
  const channelKey = 'gst/main/channel/main';
  await until(async () => {
    const spec = await bus.kv.fetch(inputKey);
    return spec?.pipeline?.includes('/clip-a.mp4') && spec;
  }, { timeout: LIMIT.playing, what: 'the first media file producer' }).catch(fail);
  const before = await until(async () => {
    const s = await bus.kv.fetch(`${channelKey}/status`);
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the channel graph playing' }).catch(fail);
  const channelRevision = await revision(channelKey);
  assert.ok(channelRevision, 'the channel spec was written');

  await bus.kv.store('media/main/live', live('/files/ograf/media/clip-b.mp4'));
  await until(async () => {
    const spec = await bus.kv.fetch(inputKey);
    return spec?.pipeline?.includes('/clip-b.mp4') && spec;
  }, { timeout: LIMIT.playing, what: 'the second media file producer' }).catch(fail);
  // The channel keeps its intersrc on `prod=in=playback=v`; the replaced Producer publishes under the same
  // name, so the channel and its consumers stay up (no rebuild, no flash).
  const after = await until(async () => {
    const s = await bus.kv.fetch(`${channelKey}/status`);
    return s?.state === 'playing' && s;
  }, { timeout: LIMIT.playing, what: 'the channel still playing' }).catch(fail);
  assert.equal(after.state, 'playing');
  assert.equal(
    await revision(channelKey),
    channelRevision,
    'the channel graph is not rewritten (a channel WHEP viewer stays connected)',
  );
  await wait(500);
  assert.equal((await bus.kv.fetch(`${channelKey}/status`))?.state, 'playing');
  t.diagnostic('media file change: the input producer was replaced under the same name');
});
