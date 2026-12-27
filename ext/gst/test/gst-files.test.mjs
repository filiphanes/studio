/**
 * Files a spec names as `studio-file:<ns>/<path>` (ext/gst/engine/src/files.rs): the engine reads its machine's copy, else
 * through its agent's `/files/…`, which streams the file from the agent that has it. Here the file is only on agent `a`,
 * and the engine runs beside agent `b`, whose files folder starts empty.
 *
 * The picture is a PNG of over 4 MiB (an ancillary chunk of noise pads it), so it takes more than one range query.
 *
 *   make -C ext/gst/engine && cargo dist && node --test ext/gst/test/gst-files.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, ROOT, exited, freePort, until } from '../../../test/helpers/browser-harness.mjs';

function engineBinary() {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
}
const ENGINE = engineBinary();
const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !ENGINE || !fs.existsSync(ENGINE) ? 'gst engine binary not found; run make -C ext/gst/engine' : undefined;
const NAMESPACE = 'show-files';
const FILE = 'shared/media/still big.png';
const REF = 'studio-file:shared/media/still%20big.png';

/** A 2×2 PNG padded past one 4 MiB range query with a private ancillary chunk (`stUd`) that decoders skip. */
function png(seed) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]); // 2×2, 8-bit RGB
  const rows = Buffer.from([0, seed, 0, 0, 0, seed, 0, 0, 0, 0, seed, 0, 0, 0, seed]);
  const noise = crypto.randomBytes(4 * 1024 * 1024 + 123_457);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('stUd', noise), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function startAgent(t, name, env = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-gst-files-'));
  const files = path.join(home, 'files');
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(port),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      STUDIO_FILES_DIR: files,
      STUDIO_NAMESPACE: NAMESPACE,
      STUDIO_NAME: name,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `agent ${name} HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const agent = {
    name,
    base,
    files,
    log: () => log,
    endpoint: `tcp/127.0.0.1:${info.zenoh.port}`,
    async stop() {
      if (proc.exitCode == null) {
        proc.kill('SIGINT');
        await exited(proc);
        if (proc.exitCode == null) proc.kill('SIGKILL');
      }
    },
  };
  t.after(async () => {
    await agent.stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  return agent;
}

test('gst: an engine plays a file that only another agent has, and its own copy without it', { timeout: 120_000, skip: SKIP }, async (t) => {
  const a = await startAgent(t, 'a');
  const b = await startAgent(t, 'b', { ZENOH_CONNECT: a.endpoint });
  const original = png(255);
  await fsp.mkdir(path.join(a.files, 'shared', 'media'), { recursive: true });
  await fsp.writeFile(path.join(a.files, FILE), original);

  // The engine beside b: b's files folder is its own.
  const env = { ...process.env, STUDIO_ZENOH_URL: b.endpoint, STUDIO_NAMESPACE: NAMESPACE, STUDIO_GST_NODE: 'out', STUDIO_FILES_DIR: b.files, STUDIO_HTTP_URL: b.base };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const engine = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => (log += String(d)));
  engine.stderr.on('data', (d) => (log += String(d)));
  const bus = new BusClient(null, { hub: b.base, name: 'gst-files-test' }).connect();
  t.after(async () => {
    bus.close();
    if (engine.exitCode == null) {
      engine.kill('SIGTERM');
      await exited(engine, 5000);
      if (engine.exitCode == null) engine.kill('SIGKILL');
    }
  });
  const fail = (err) => {
    err.message += `\n--- engine log (tail) ---\n${log.slice(-4000)}`;
    throw err;
  };
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  await until(async () => (await bus.kv.fetch('gst/out/status')) ?? null, { timeout: 30_000, what: 'gst/out/status' }).catch(fail);

  const spec = (id, ref = REF) => ({ owner: 'test', id, pipeline: `uridecodebin3 uri="${ref}" ! imagefreeze is-live=true`, has_video: true, has_audio: false });
  const playing = async (id) => {
    await bus.kv.put(`gst/out/producer/${id}`, spec(id));
    await until(async () => (await bus.kv.fetch(`gst/out/producer/${id}/status`))?.state === 'playing', { timeout: 30_000, what: `${id} playing` }).catch(fail);
  };

  // 1. Through b, from a: nothing is copied.
  await playing('still');
  assert.equal(fs.existsSync(path.join(b.files, FILE)), false, 'b keeps no copy');

  // 2. A file no agent has is the unit's error; a malformed reference is refused by the set.
  await bus.kv.put('gst/out/producer/none', spec('none', 'studio-file:shared/media/none.png'));
  await until(async () => (await bus.kv.fetch('gst/out/producer/none/status'))?.state === 'error', { timeout: 20_000, what: 'the missing file reported' }).catch(fail);
  await assert.rejects(bus.kv.put('gst/out/producer/bad', spec('bad', 'studio-file:shared/../x.png')), (err) => err.code === 'invalid');

  // 3. The machine's own copy needs no other agent.
  await fsp.mkdir(path.dirname(path.join(b.files, FILE)), { recursive: true });
  await fsp.writeFile(path.join(b.files, FILE), original);
  await a.stop();
  await playing('alone');
});
