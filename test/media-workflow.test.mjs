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
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

async function startHub() {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-media-'));
  const ext = path.join(home, 'ext');
  await fsp.mkdir(ext, { recursive: true });
  await fsp.cp(path.join(ROOT, 'ext', 'media'), path.join(ext, 'media'), { recursive: true });
  // The extension imports the shared media contract from the app root, two levels up.
  await fsp.mkdir(path.join(home, 'public'), { recursive: true });
  await fsp.cp(path.join(ROOT, 'public', 'media-channel.js'), path.join(home, 'public', 'media-channel.js'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NATS_PORT: '-1',
      NATS_WS_PORT: '-1',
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
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(3000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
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
    async () => (await bus.kv.fetch('ext.media').catch(() => null))?.status === 'running',
    { timeout: 15_000, what: 'media backend' },
  );

  const live = () => bus.kv.fetch('media.program.live').catch(() => undefined);
  const changed = (fn) => until(async () => {
    const l = await live();
    return fn(l) ? l : null;
  }, { what: 'live record' });

  await bus.publish('media.program.cmd.go', { file: '/files/ograf/media/clip.webm', title: 'Clip', kind: 'video', duration: 10 });
  const started = await changed((l) => l?.file);
  assert.equal(started.position, 0);
  assert.equal(started.paused, false);

  // A bare pause (no payload, the documented external control) captures the running position instead
  // of letting Number('') set it to zero.
  await wait(250);
  await bus.publish('media.program.cmd.pause');
  const paused = await changed((l) => l?.paused === true);
  assert.ok(paused.position > 0.1 && paused.position < 0.9, `pause kept ${paused.position}`);
  const held = paused.position;

  // Resume continues from the held position and re-anchors the origin.
  await bus.publish('media.program.cmd.play');
  const resumed = await changed((l) => l?.paused === false && l.startedAt !== paused.startedAt);
  assert.ok(Math.abs(resumed.position - held) < 0.02, `resume kept ${resumed.position}`);

  // Value commands without a value are ignored rather than reading as zero.
  await bus.publish('media.program.cmd.volume');
  await bus.publish('media.program.cmd.speed');
  await bus.publish('media.program.cmd.seek');
  await wait(150);
  const unchanged = await live();
  assert.equal(unchanged.volume, 100);
  assert.equal(unchanged.speed, 1);
  assert.ok(Math.abs(unchanged.position - held) < 0.02);

  await bus.publish('media.program.cmd.seek', 10);
  await bus.publish('media.program.cmd.pause');
  const atEnd = await changed((l) => l?.paused === true && Math.abs(l.position - 10) < 0.02);
  assert.ok(atEnd);

  // Play at the out point restarts from Start instead of pausing or resuming on the end frame.
  await bus.publish('media.program.cmd.play');
  const restarted = await changed((l) => l?.paused === false && l.position < 0.1 && l.startedAt !== atEnd.startedAt);
  assert.ok(restarted);
  assert.equal(restarted.blank, false);

  // Metadata learned later (the panel's poster probe) makes the end state derivable.
  await bus.publish('media.program.cmd.duration', 3);
  const withDuration = await changed((l) => Number(l.duration) === 3);
  assert.ok(withDuration);
});
