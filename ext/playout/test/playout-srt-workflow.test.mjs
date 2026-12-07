/**
 * SRT/RTMP hardening end to end against a scratch hub: an SRT caller output keeps streaming while a
 * local SRT listener is restarted, an invalid URI is refused at the write with `event/playout/error` (and no
 * pipeline), a passphrase-protected stream connects with the right passphrase and not with a wrong one, and an
 * unreachable RTMP server reaches the output's `retry` status through the engine's own rebuild.
 *
 *   node --test ext/playout/test/playout-srt-workflow.test.mjs
 *
 * Skipped when the engine binary for this platform is missing (`node ext/gst/install.mjs` builds it) or when
 * `gst-launch-1.0` (with the SRT plugin) is not installed. The local listeners are `srtsrc` in listener mode
 * writing to a file; nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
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
const GST_LAUNCH = spawnSync('gst-launch-1.0', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = !ENGINE
  ? `gst has no engine binary for ${process.platform}-${process.arch}`
  : !fs.existsSync(ENGINE)
    ? `gst engine binary not found at ${ENGINE}`
    : !GST_LAUNCH
      ? 'gst-launch-1.0 is not installed (the SRT listeners use it)'
      : undefined;

const LIMIT = { hub: 15_000, online: 10_000, engine: 30_000, playing: 20_000, retry: 15_000, disable: 10_000 };
/** The acceptance budget for the output resuming after the listener restarts (a clean stop is ~0.5 s). */
const RESUME_MS = 5000;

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

/** A free UDP port: the SRT sinks and sources use UDP, and a TCP port may be free while the UDP one is not. */
function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
    sock.on('error', reject);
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

async function startHub() {
  if (!fs.existsSync(HUB)) throw new Error(`${HUB} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-srt-'));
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

/** An SRT listener (`srtsrc` in listener mode) writing what it receives to `file`. */
function startListener(port, file, params = '') {
  const uri = `srt://:${port}?mode=listener&latency=200${params}`;
  const child = spawn('gst-launch-1.0', ['-q', 'srtsrc', `uri=${uri}`, '!', 'filesink', `location=${file}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += String(d)));
  child.stderr.on('data', (d) => (log += String(d)));
  return { child, file, uri, log: () => log };
}

/** A listener on a fresh UDP port, retried if the port was taken and `gst-launch` exited at once. */
async function startBoundListener(file, params = '') {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freeUdpPort();
    const listener = startListener(port, file, params);
    await wait(500);
    if (listener.child.exitCode == null) return { port, listener };
    last = listener;
  }
  throw new Error(`could not start an SRT listener: ${last?.log().slice(-1000)}`);
}

async function stopListener(listener) {
  if (!listener || listener.child.exitCode != null) return;
  listener.child.kill('SIGINT');
  await Promise.race([once(listener.child, 'exit'), wait(5000)]);
  if (listener.child.exitCode == null) {
    listener.child.kill('SIGKILL');
    await Promise.race([once(listener.child, 'exit'), wait(2000)]);
  }
}

async function sizeOf(file) {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return 0;
  }
}

test('playout SRT/RTMP: an SRT output survives a listener restart, bad URIs are refused, passphrases work, RTMP retries', { timeout: 240_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'playout-srt-test' }).connect();
  const offs = [];
  const listeners = [];
  t.after(async () => {
    for (const listener of listeners) await stopListener(listener).catch(() => {});
    for (const off of offs) off();
    try {
      if (bus.status === 'online') {
        await bus.kv.put('config/ext/playout', { enabled: false }).catch(() => {});
        await bus.kv.put('config/ext/gst', { enabled: false }).catch(() => {});
        await until(async () => (await bus.kv.fetch('ext/playout'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/playout disabled' }).catch((err) => t.diagnostic(err.message));
        await until(async () => (await bus.kv.fetch('ext/gst'))?.status === 'disabled', { timeout: LIMIT.disable, what: 'ext/gst disabled' }).catch((err) => t.diagnostic(err.message));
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
  const errors = [];
  offs.push(bus.subscribe('event/playout/error', (data) => errors.push(data)));

  await until(() => bus.status === 'online', { timeout: LIMIT.online, what: 'bus online' });
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext/gst'))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/gst running' }).catch(fail);
  await until(async () => (await bus.kv.fetch('gst/status'))?.elements && (await bus.kv.fetch('gst/status')), { timeout: LIMIT.engine, what: 'gst/status' }).catch(fail);
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext/playout'))?.status === 'running', { timeout: LIMIT.engine, what: 'ext/playout running' }).catch(fail);
  await until(async () => bus.kv.fetch('channel/playout/main'), { timeout: LIMIT.playing, what: 'the seeded main channel' }).catch(fail);

  const output = (over = {}) => ({ name: 'SRT', kind: 'srt', mode: 'caller', latency: 200, video: { bitrate: 1500, keyint: 50 }, audio: { bitrate: 128 }, ...over });

  // 1. An invalid URI is refused at the write: event/playout/error with the record's address, and no record.
  await bus.kv.put('playout/main/output/bad', output({ url: 'srt://127.0.0.1:9000?latency' }));
  const rule = await until(() => errors.find((e) => e?.address === 'playout/main/output/bad'), { timeout: 5000, what: 'event/playout/error for the invalid output URI' }).catch(fail);
  assert.equal(rule.code, 'invalid');
  assert.match(rule.message, /no value/);
  assert.equal(await bus.kv.fetch('playout/main/output/bad'), undefined, 'the invalid record was not stored');
  t.diagnostic(`invalid URI refused: ${rule.message}`);

  // 2. A caller output and a local listener: live, and the listener's file grows.
  const fileA = path.join(hub.home, 'listener-a.ts');
  const { port: srtPort, listener: first } = await startBoundListener(fileA);
  let listener = first;
  listeners.push(listener);
  await bus.kv.put('playout/main/output/srt1', output({ url: `srt://127.0.0.1:${srtPort}` }));
  await bus.kv.put('playout/main/output/srt1/on', true);
  const live = await until(async () => {
    const s = await bus.kv.fetch('playout/main/output/srt1/status');
    return s?.state === 'live' && s;
  }, { timeout: LIMIT.playing, what: 'the SRT caller output live' }).catch(fail);
  assert.equal(live.state, 'live');
  await until(async () => (await sizeOf(fileA)) > 100_000, { timeout: LIMIT.playing, what: `the listener to receive data (${await sizeOf(fileA)} bytes)` }).catch(async (err) => {
    t.diagnostic(`listener log: ${listener.log().slice(-1500)}`);
    fail(err);
  });
  t.diagnostic(`listener A received ${await sizeOf(fileA)} bytes`);

  // 3. Restart the listener: the caller reconnects by itself (srtsink auto-reconnect + the leaky queue).
  await stopListener(listener);
  const fileB = path.join(hub.home, 'listener-b.ts');
  const t0 = Date.now();
  listener = startListener(srtPort, fileB);
  listeners.push(listener);
  await until(async () => (await sizeOf(fileB)) > 100_000, { timeout: RESUME_MS, what: `the restarted listener to receive data (${await sizeOf(fileB)} bytes)` }).catch(async (err) => {
    t.diagnostic(`listener log: ${listener.log().slice(-1500)}`);
    fail(err);
  });
  const resumed = Date.now() - t0;
  t.diagnostic(`the output resumed after ${resumed} ms`);
  assert.ok(resumed < RESUME_MS, `resumed in ${resumed} ms (budget ${RESUME_MS} ms)`);
  const stillLive = await until(async () => (await bus.kv.fetch('playout/main/output/srt1/status'))?.state === 'live', { timeout: 5000, what: 'the output live again' }).catch(fail);
  assert.equal(stillLive, true);
  await bus.kv.put('playout/main/output/srt1/on', false);
  await until(async () => (await bus.kv.fetch('playout/main/output/srt1/status')) === undefined, { timeout: 5000, what: 'the output status cleared' }).catch(fail);
  await stopListener(listener);

  // 4. A passphrase-protected stream: the right passphrase connects, a wrong one never does and the hub stays up.
  const fileC = path.join(hub.home, 'listener-c.ts');
  const secret = '0123456789';
  const { port: passPort, listener: right } = await startBoundListener(fileC, `&passphrase=${secret}&pbkeylen=16`);
  listeners.push(right);
  await bus.kv.put('playout/main/output/secure', output({ name: 'Secure', url: `srt://127.0.0.1:${passPort}`, passphrase: secret, pbkeylen: 16 }));
  await bus.kv.put('playout/main/output/secure/on', true);
  await until(async () => (await sizeOf(fileC)) > 50_000, { timeout: LIMIT.playing, what: `the protected listener to receive data (${await sizeOf(fileC)} bytes)` }).catch(async (err) => {
    t.diagnostic(`listener log: ${right.log().slice(-1500)}`);
    t.diagnostic(`status: ${JSON.stringify(await bus.kv.fetch('playout/main/output/secure/status'))}`);
    fail(err);
  });
  t.diagnostic(`protected listener received ${await sizeOf(fileC)} bytes`);
  await stopListener(right);
  await wait(300);
  const fileD = path.join(hub.home, 'listener-d.ts');
  const wrong = startListener(passPort, fileD, '&passphrase=9876543210&pbkeylen=16');
  listeners.push(wrong);
  await wait(500);
  assert.equal(wrong.child.exitCode, null, `the wrong-passphrase listener is up: ${wrong.log().slice(-500)}`);
  await wait(2500);
  assert.ok((await sizeOf(fileD)) < 50_000, 'a wrong passphrase never connects');
  assert.equal((await bus.kv.fetch('ext/gst'))?.status, 'running', 'the engine survived the rejected handshake');
  t.diagnostic(`wrong passphrase received ${await sizeOf(fileD)} bytes`);
  await stopListener(wrong);
  await bus.kv.put('playout/main/output/secure/on', false);

  // 5. RTMP with no server: rtmp2sink (async=false) errors, and the engine's rebuild reaches the output's retry.
  const rtmpPort = await freePort();
  await bus.kv.put('playout/main/output/rtmp1', { name: 'RTMP', kind: 'rtmp', url: `rtmp://127.0.0.1:${rtmpPort}/live`, key: 'test', video: { bitrate: 1500, keyint: 50 }, audio: { bitrate: 128 } });
  await bus.kv.put('playout/main/output/rtmp1/on', true);
  const retry = await until(async () => {
    const s = await bus.kv.fetch('playout/main/output/rtmp1/status');
    return s?.state === 'retry' && s;
  }, { timeout: LIMIT.retry, what: 'the RTMP output retry (no server)' }).catch(fail);
  assert.equal(retry.state, 'retry');
  assert.ok(typeof retry.error === 'string' && retry.error, `the retry names the error: ${JSON.stringify(retry)}`);
  // The engine rebuilds it after 2 s; the second failure is a new `since`, so the retry loop is real.
  const again = await until(async () => {
    const s = await bus.kv.fetch('playout/main/output/rtmp1/status');
    return s?.state === 'retry' && s.since > retry.since ? s : null;
  }, { timeout: LIMIT.retry, what: 'the RTMP output to be rebuilt and fail again' }).catch(fail);
  assert.ok(again.since > retry.since);
  t.diagnostic(`RTMP retried at ${again.since} (first failure at ${retry.since})`);
  await bus.kv.put('playout/main/output/rtmp1/on', false);
});
