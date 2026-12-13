/**
 * An output node's media (docs/MESH.md "Output nodes"): a spec names a file as `studio-file:<ns>/<path>`, and the
 * engine plays it from its own files folder after mirroring it from the agent that has the newest copy
 * (`@files/<agent>`, core/src/files.rs). Here the file is only on agent `a`; the engine runs as a service beside
 * agent `b`, whose files folder starts empty.
 *
 * The picture is a PNG of over 4 MiB (an ancillary chunk of noise pads it), so it takes more than one range query.
 *
 *   node ext/gst/install.mjs && cargo dist && node --test ext/gst/test/gst-mirror.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, ROOT, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

function engineBinary() {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
}
const ENGINE = engineBinary();
const SKIP = !fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !ENGINE || !fs.existsSync(ENGINE) ? 'gst engine binary not found; run node ext/gst/install.mjs' : undefined;
const NAMESPACE = 'show-mirror';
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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mirror-'));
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
      LYRICS_ROOT: path.join(home, 'lenverse'),
      BIBLE_ROOT: path.join(home, 'bible'),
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
        await Promise.race([once(proc, 'exit'), wait(10_000)]);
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

test('gst: an engine plays a file only another agent has, from its own mirrored copy', { timeout: 120_000, skip: SKIP }, async (t) => {
  const a = await startAgent(t, 'a');
  const b = await startAgent(t, 'b', { ZENOH_CONNECT: a.endpoint });
  const original = png(255);
  await fsp.mkdir(path.join(a.files, 'shared', 'media'), { recursive: true });
  await fsp.writeFile(path.join(a.files, FILE), original);

  // The engine as a service beside b: b's files folder is its own.
  const env = { ...process.env, STUDIO_ZENOH_URL: b.endpoint, STUDIO_NAMESPACE: NAMESPACE, STUDIO_GST_NODE: 'out', STUDIO_FILES_DIR: b.files };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const engine = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => (log += String(d)));
  engine.stderr.on('data', (d) => (log += String(d)));
  const bus = new BusClient(null, { hub: b.base, name: 'gst-mirror-test' }).connect();
  t.after(async () => {
    bus.close();
    if (engine.exitCode == null) {
      engine.kill('SIGTERM');
      await Promise.race([once(engine, 'exit'), wait(5000)]);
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
  const mirrored = () => fsp.readFile(path.join(b.files, FILE));

  // 1. Mirrored from a, with a's time, then played.
  await playing('still');
  assert.ok((await mirrored()).equals(original), 'b has the same bytes');
  const [sa, sb] = await Promise.all([fsp.stat(path.join(a.files, FILE)), fsp.stat(path.join(b.files, FILE))]);
  assert.equal(Math.trunc(sb.mtimeMs), Math.trunc(sa.mtimeMs), 'the copy keeps the source time');
  assert.match(log, /mirroring/);

  // 2. A newer upload on a replaces the copy the next time a unit names the file.
  const changed = png(128);
  const put = await fetch(`${a.base}/files/shared/media/still%20big.png`, { method: 'PUT', body: changed });
  assert.equal(put.status, 201);
  await playing('again');
  assert.ok((await mirrored()).equals(changed), 'b has the newer bytes');
  // a reports the upload's SHA-256 with its time (on the show clock), and the copy was checked against it.
  const meta = await bus.request('@files/a', { path: FILE });
  assert.equal(meta.sha256, crypto.createHash('sha256').update(changed).digest('hex'));
  assert.equal(meta.size, changed.length);
  assert.equal(Math.trunc((await fsp.stat(path.join(b.files, FILE))).mtimeMs), meta.mtime);

  // 3. A file no agent has is the unit's error; a malformed reference is refused by the set.
  await bus.kv.put('gst/out/producer/none', spec('none', 'studio-file:shared/media/none.png'));
  const status = await until(
    async () => {
      const s = await bus.kv.fetch('gst/out/producer/none/status');
      return s?.state === 'error' ? s : null;
    },
    { timeout: 20_000, what: 'the missing file reported' },
  ).catch(fail);
  assert.equal(status.error.message, 'file shared/media/none.png: no agent has it');
  await assert.rejects(bus.kv.put('gst/out/producer/bad', spec('bad', 'studio-file:shared/../x.png')), (err) => err.code === 'invalid');

  // 4. With a gone, the copy on the node still plays.
  await a.stop();
  await playing('alone');
});

test('gst: a listing holds what only another agent has, and an engine keeps a prefetched folder copied', { timeout: 120_000, skip: SKIP }, async (t) => {
  const a = await startAgent(t, 'a');
  const b = await startAgent(t, 'b', { ZENOH_CONNECT: a.endpoint });
  const files = { 'shared/clips/one.png': png(10), 'shared/clips/deeper/two.png': png(20) };
  for (const [rel, bytes] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(a.files, rel)), { recursive: true });
    await fsp.writeFile(path.join(a.files, rel), bytes);
  }
  await fsp.mkdir(path.join(b.files, 'shared', 'clips'), { recursive: true });
  await fsp.writeFile(path.join(b.files, 'shared', 'clips', 'local.txt'), 'here');

  // 1. b's listing: its own file, and a's marked with the agent that has them.
  const listing = async (dir) => (await (await fetch(`${b.base}/files/shared/${dir}/`)).json()).entries.map((e) => [e.name, e.type, e.agent ?? null]);
  await until(async () => (await listing('clips')).length === 3, { what: 'a merged listing', timeout: 10_000 });
  assert.deepEqual(await listing('clips'), [['deeper', 'dir', 'a'], ['local.txt', 'file', null], ['one.png', 'file', 'a']]);
  assert.deepEqual(await listing('clips/deeper'), [['two.png', 'file', 'a']]);

  // 2. An engine beside b copies the prefetched folder, subfolders included.
  const env = { ...process.env, STUDIO_ZENOH_URL: b.endpoint, STUDIO_NAMESPACE: NAMESPACE, STUDIO_GST_NODE: 'out', STUDIO_FILES_DIR: b.files };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const engine = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => (log += String(d)));
  engine.stderr.on('data', (d) => (log += String(d)));
  const bus = new BusClient(null, { hub: b.base, name: 'gst-prefetch-test' }).connect();
  t.after(async () => {
    bus.close();
    if (engine.exitCode == null) {
      engine.kill('SIGTERM');
      await Promise.race([once(engine, 'exit'), wait(5000)]);
      if (engine.exitCode == null) engine.kill('SIGKILL');
    }
  });
  const fail = (err) => {
    err.message += `\n--- engine log (tail) ---\n${log.slice(-4000)}`;
    throw err;
  };
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  await until(async () => (await bus.kv.fetch('gst/out/status')) ?? null, { timeout: 30_000, what: 'gst/out/status' }).catch(fail);
  await assert.rejects(bus.kv.put('gst/out/prefetch', { folders: ['shared/../x'] }), (err) => err.code === 'invalid');
  await bus.kv.put('gst/out/prefetch', { folders: ['shared/clips'] });
  const current = (files) =>
    until(
      async () => {
        const s = await bus.kv.fetch('gst/out/prefetch/status');
        return s?.state === 'current' && s.files === files ? s : null;
      },
      { timeout: 30_000, what: `prefetch current with ${files} files` },
    ).catch(fail);
  const status = await current(3);
  assert.deepEqual(status.folders, ['shared/clips']);
  for (const [rel, bytes] of Object.entries(files)) assert.ok((await fsp.readFile(path.join(b.files, rel))).equals(bytes), `${rel} copied`);
  assert.deepEqual(await listing('clips'), [['deeper', 'dir', null], ['local.txt', 'file', null], ['one.png', 'file', null]], 'the copies are b’s own now');

  // 3. An upload on a reaches the node without anything naming it.
  const three = png(30);
  assert.equal((await fetch(`${a.base}/files/shared/clips/three.png`, { method: 'PUT', body: three })).status, 201);
  await current(4);
  assert.ok((await fsp.readFile(path.join(b.files, 'shared/clips/three.png'))).equals(three));
});

test('gst: the copies are a cache: the oldest one goes to make room, and one whose source is deleted goes too', { timeout: 120_000, skip: SKIP }, async (t) => {
  const a = await startAgent(t, 'a');
  const b = await startAgent(t, 'b', { ZENOH_CONNECT: a.endpoint });
  const pics = { 'shared/media/x1.png': png(40), 'shared/media/x2.png': png(50) };
  for (const [rel, bytes] of Object.entries(pics)) {
    await fsp.mkdir(path.dirname(path.join(a.files, rel)), { recursive: true });
    await fsp.writeFile(path.join(a.files, rel), bytes);
  }
  await fsp.mkdir(path.join(b.files, 'shared', 'media'), { recursive: true });
  await fsp.writeFile(path.join(b.files, 'shared', 'media', 'mine.png'), png(60)); // b's own: never touched

  // A cap with room for one picture (4.3 MiB) but not two; no reserve, so the disk's own free space plays no part.
  const env = { ...process.env, STUDIO_ZENOH_URL: b.endpoint, STUDIO_NAMESPACE: NAMESPACE, STUDIO_GST_NODE: 'out', STUDIO_FILES_DIR: b.files, STUDIO_FILES_CACHE_MB: '6', STUDIO_FILES_RESERVE_MB: '0' };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const engine = spawn(ENGINE, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stdout.on('data', (d) => (log += String(d)));
  engine.stderr.on('data', (d) => (log += String(d)));
  const bus = new BusClient(null, { hub: b.base, name: 'gst-cache-test' }).connect();
  t.after(async () => {
    bus.close();
    if (engine.exitCode == null) {
      engine.kill('SIGTERM');
      await Promise.race([once(engine, 'exit'), wait(5000)]);
      if (engine.exitCode == null) engine.kill('SIGKILL');
    }
  });
  const fail = (err) => {
    err.message += `\n--- engine log (tail) ---\n${log.slice(-4000)}`;
    throw err;
  };
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  await until(async () => (await bus.kv.fetch('gst/out/status')) ?? null, { timeout: 30_000, what: 'gst/out/status' }).catch(fail);
  const playing = async (id, file) => {
    await bus.kv.put(`gst/out/producer/${id}`, { owner: 'test', id, pipeline: `uridecodebin3 uri="studio-file:${file}" ! imagefreeze is-live=true`, has_video: true, has_audio: false });
    await until(async () => (await bus.kv.fetch(`gst/out/producer/${id}/status`))?.state === 'playing', { timeout: 30_000, what: `${id} playing` }).catch(fail);
  };
  const here = (rel) => fs.existsSync(path.join(b.files, rel));

  // 1. x1 is copied and played; once no unit names it, it is the copy that makes room for x2.
  await playing('one', 'shared/media/x1.png');
  assert.ok(here('shared/media/x1.png'));
  await bus.kv.delete('gst/out/producer/one');
  await playing('two', 'shared/media/x2.png');
  assert.ok(here('shared/media/x2.png'));
  assert.ok(!here('shared/media/x1.png'), 'x1 evicted: a still has it');
  assert.match(log, /evicted a copy to make room/);
  assert.ok(here('shared/media/mine.png'), 'a file the engine did not copy stays');

  // 2. x2 deleted on a: its copy goes, and no listing shows it any more.
  assert.equal((await fetch(`${a.base}/files/shared/media/x2.png`, { method: 'DELETE' })).status, 200);
  await until(() => !here('shared/media/x2.png'), { timeout: 15_000, what: 'the copy of a deleted file removed' }).catch(fail);
  const names = (await (await fetch(`${b.base}/files/shared/media/`)).json()).entries.map((e) => e.name);
  assert.deepEqual(names, ['mine.png', 'x1.png']);
});
