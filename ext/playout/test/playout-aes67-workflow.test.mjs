/**
 * AES67 end to end: a scratch hub enables `gst` and `playout`, a playout input of kind `aes67` derives an audio-only
 * Producer with an 8-channel L24 RTP pipeline, a synthetic RTP sender feeds it, a layer routes it through a
 * channel and a WAV consumer records it. Checks the derived spec and channel count, the live status, and that the
 * recorded WAV has audio in it.
 *
 *   node test/run.mjs ext/playout/test/playout-aes67-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`make -C ext/gst/engine` builds it) or when
 * `gst-launch-1.0` is not installed (the synthetic sender uses `rtpL24pay`).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { exited, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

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
const GST_LAUNCH = spawnSync('gst-launch-1.0', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = !ENGINE
  ? `gst has no engine binary for ${process.platform}-${process.arch}`
  : !fs.existsSync(ENGINE)
    ? `gst engine binary not found at ${ENGINE}`
    : !GST_LAUNCH
      ? 'gst-launch-1.0 is not installed (the synthetic AES67 sender uses it)'
      : undefined;

const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 20_000, disable: 10_000 };

async function freeUdpPort() {
  const sock = dgram.createSocket('udp4').bind(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    sock.once('listening', resolve);
    sock.once('error', reject);
  });
  const { port } = sock.address();
  await new Promise((resolve) => sock.close(resolve));
  return port;
}

async function startHub() {
  if (!fs.existsSync(HUB)) throw new Error(`${HUB} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-aes67-'));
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
    hub.kill('SIGINT');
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

/** A synthetic AES67 sender: 48 kHz, S24BE, 8 channels, 1 ms (48-sample) RTP packets, payload type 96. */
function startSender(port) {
  const child = spawn('gst-launch-1.0', [
    '-q',
    'audiotestsrc', 'is-live=true', 'wave=sine', 'freq=440', 'samplesperbuffer=48',
    '!', 'audio/x-raw,format=S24BE,rate=48000,channels=8',
    '!', 'rtpL24pay', 'pt=96', 'min-ptime=1000000', 'max-ptime=1000000',
    '!', 'udpsink', 'host=127.0.0.1', `port=${port}`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += String(d)));
  child.stderr.on('data', (d) => (log += String(d)));
  return { child, log: () => log };
}

test('playout: an aes67 input receives RTP PCM into a channel and a WAV output', { timeout: 120_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-aes67-test' }).connect();
  let sender = null;
  t.after(async () => {
    if (sender?.child.exitCode == null) {
      sender.child.kill('SIGTERM');
      await exited(sender.child, 3000);
      if (sender.child.exitCode == null) sender.child.kill('SIGKILL');
    }
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch(() => {});
        await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch(() => {});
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

  const port = await freeUdpPort();
  const wav = path.join(hub.home, 'files', 'shared', 'aes67.wav');
  await bus.kv.put('playout/input/aes', {
    name: 'AES67 Test', order: 0, kind: 'aes67', always: true,
    address: '0.0.0.0', port, encoding: 'L24', channels: 8, sampleRate: 48000, payload: 96, latency: 0.01,
    audio: { gain: 0, delay: 0 },
  });
  // The playout input becomes an audio-only Producer with its audio_channels; the channel is widened to 8 so the
  // channels are kept apart, and a layer routes the input through it.
  const producer = await until(async () => {
    const spec = await bus.kv.fetch('gst/main/producer/in=aes');
    return spec?.pipeline?.includes('rtpL24depay') ? spec : null;
  }, { timeout: LIMIT.playing, what: 'gst/main/producer/in=aes' }).catch(fail);
  assert.equal(producer.has_video, false);
  assert.equal(producer.has_audio, true);
  assert.equal(producer.audio_channels, 8);
  assert.match(producer.pipeline, /^udpsrc address="0\.0\.0\.0" port=\d+ caps="application\/x-rtp,media=audio,clock-rate=48000,encoding-name=L24,encoding-params=\(string\)8,channels=8,payload=96" ! rtpjitterbuffer latency=10 mode="slave" drop-on-latency=true ! rtpL24depay$/);
  // The first RTP packets preroll the live producer and the channel; a receiver is `connecting` until then.
  sender = startSender(port);
  const inputStatus = await until(async () => {
    const s = await bus.kv.fetch('playout/input/aes/status');
    return s && ['live', 'error', 'unavailable'].includes(s.state) ? s : null;
  }, { timeout: LIMIT.playing, what: 'aes67 input status' }).catch(fail);
  assert.equal(inputStatus.state, 'live', `aes67 input: ${JSON.stringify(inputStatus)}`);
  await bus.kv.put('channel/playout/main', {
    name: 'Program', order: 0, width: 320, height: 180, frameRate: 25, sampleRate: 48000, audioChannels: 8, background: '#000000', tally: false,
  });
  await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'aes' });
  await until(async () => (await bus.kv.fetch('gst/main/channel/main'))?.audio_channels === 8, { timeout: LIMIT.playing, what: 'gst/main/channel/main 8 channels' }).catch(fail);
  const channelStatus = await until(async () => {
    const s = await bus.kv.fetch('gst/main/channel/main/status');
    return s && ['playing', 'error', 'unavailable'].includes(s.state) ? s : null;
  }, { timeout: LIMIT.playing, what: 'channel status' }).catch(fail);
  assert.equal(channelStatus.state, 'playing', `channel: ${JSON.stringify(channelStatus)}`);

  // A playout output records the channel's audio into a WAV file.
  await bus.kv.put('playout/main/output/wav', {
    name: 'WAV', kind: 'custom', stream: 'audio',
    pipeline: 'audioconvert name=in_a ! audio/x-raw,format=S16LE,layout=interleaved,rate=48000,channels=8 ! wavenc ! filesink location="studio-file:shared/aes67.wav"',
    video: { bitrate: 6000, keyint: 50 }, audio: { bitrate: 128 },
  });
  await bus.kv.put('playout/main/output/wav/on', true);
  const outputStatus = await until(async () => {
    const s = await bus.kv.fetch('playout/main/output/wav/status');
    return s && ['live', 'error', 'unavailable', 'retry'].includes(s.state) ? s : null;
  }, { timeout: LIMIT.playing, what: 'wav output status' }).catch(fail);
  assert.equal(outputStatus.state, 'live', `wav output: ${JSON.stringify(outputStatus)}`);

  const size = () => (fs.existsSync(wav) ? fs.statSync(wav).size : 0);
  await until(async () => size() > 100_000, { timeout: LIMIT.playing, what: 'WAV audio from the AES67 stream' }).catch((err) => fail(new Error(`${err.message}; sender: ${sender?.log().slice(-1000)}`)));

  // The WAV is 8-channel 48 kHz 16-bit and carries sound (not digital silence).
  await wait(400);
  const data = fs.readFileSync(wav);
  assert.equal(data.toString('ascii', 0, 4), 'RIFF');
  assert.equal(data.readUInt16LE(22), 8, 'WAV channels');
  assert.equal(data.readUInt32LE(24), 48000, 'WAV sample rate');
  assert.equal(data.readUInt16LE(34), 16, 'WAV bits per sample');
  let peak = 0;
  for (let i = 44; i + 1 < Math.min(data.length, 200_000); i += 2) peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
  assert.ok(peak > 100, `the recorded sound is not silence (peak ${peak})`);
});
