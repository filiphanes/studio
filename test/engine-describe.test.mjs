/**
 * Engines that describe themselves (docs/MESH.md "Self-description"): gst-host and dmx-host run as services beside
 * an agent that has neither extension installed. Each answers `<id>/@info`, `@manifest` and `@ui/**` from the
 * description its build put in the binary and holds `node/<id>/<zid>`, so the agent lists it as pending. Once an
 * operator admits it, the agent stores its domain, the engine writes its keys again (those written before were lost:
 * no storage held its domain), and gst-host's panels and locales load through the gateway. dmx-host carries no UI:
 * its panels come from an agent that has ext/dmx installed.
 *
 *   cargo dist && make -C ext/gst/engine && make -C ext/dmx/engine && node --test test/engine-describe.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { BIN, ROOT, exited, freePort, until } from './helpers/browser-harness.mjs';

const NAMESPACE = 'show-describe';

function engineBinary(id) {
  if (id === 'dmx' && process.env.DMX_HOST_BIN) return path.resolve(process.env.DMX_HOST_BIN); // a build not installed yet
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', id, 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', id, rel) : null;
}
const skip = (id) => (!fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(engineBinary(id) ?? '') ? `${id} engine not found; run make -C ext/${id}/engine` : undefined);

/** An agent with no extensions installed: what it knows of an engine is what the engine says. */
async function startAgent(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-describe-'));
  const extDir = path.join(home, 'ext');
  await fsp.mkdir(extDir);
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
      STUDIO_EXT_DIR: extDir,
      STUDIO_WATCH_MS: '0',
      STUDIO_NAMESPACE: NAMESPACE,
      STUDIO_NAME: 'agent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `agent HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base, name: 'engine-describe-test' }).connect();
  t.after(async () => {
    bus.close();
    if (proc.exitCode == null) {
      proc.kill('SIGINT');
      await exited(proc);
      if (proc.exitCode == null) proc.kill('SIGKILL');
    }
    await fsp.rm(home, { recursive: true, force: true });
  });
  await until(() => bus.status === 'online', { timeout: 10_000, what: 'bus online' });
  return { base, home, bus, endpoint: `tcp/127.0.0.1:${info.zenoh.port}`, log: () => log };
}

/** An engine as a service: started by hand, not by an agent (no STUDIO_EXTENSION, no STUDIO_NAME). */
function startEngine(t, id, endpoint, extra = {}) {
  const env = { ...process.env, STUDIO_ZENOH_URL: endpoint, STUDIO_NAMESPACE: NAMESPACE, ...extra };
  delete env.STUDIO_EXTENSION;
  delete env.STUDIO_NAME;
  let log = '';
  const proc = spawn(engineBinary(id), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => (log += String(d)));
  proc.stderr.on('data', (d) => (log += String(d)));
  t.after(async () => {
    if (proc.exitCode == null) {
      proc.kill('SIGTERM');
      await exited(proc, 5000);
      if (proc.exitCode == null) proc.kill('SIGKILL');
    }
  });
  return { log: () => log };
}

/** Pending, then admitted: the record is the engine's own description, and the gateway serves its files after
 * (uiFile null: an engine that carries no UI, so the gateway has nothing of it to serve). */
async function admit(agent, engine, id, uiFile) {
  const probe = uiFile ?? 'panels/cues.js';
  const { bus, base } = agent;
  const dir = path.join(ROOT, 'ext', id);
  const what = (w) => `${w}\n--- engine ---\n${engine.log().slice(-3000)}\n--- agent ---\n${agent.log().slice(-3000)}`;
  const pending = await until(async () => bus.kv.fetch(`catalog/${id}`).catch(() => null), { timeout: 30_000, what: what(`pending catalog/${id}`) });
  assert.equal(pending.admitted, false);
  assert.equal(pending.info.id, id);
  assert.match(pending.info.hash, /^[0-9a-f]{16}$/); // of what the build carries: the folder may have changed since
  assert.equal((await fetch(`${base}/n/${id}/${probe}`)).status, 404, 'nothing of a pending node is served');

  const rec = await bus.request('hub/ext/admit', { id }, { timeout: 15_000 });
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(rec.admitted, true);
  assert.equal(rec.hash, pending.info.hash);
  assert.equal(rec.version, manifest.version);
  assert.deepEqual(Object.keys(rec.manifest.properties).sort(), Object.keys(manifest.properties).sort());
  const res = await fetch(`${base}/n/${id}/${probe}`);
  if (!uiFile) {
    assert.notEqual(res.status, 200, what(`/n/${id}/${probe} (the engine carries no UI)`));
    return what;
  }
  assert.equal(res.status, 200, what(`/n/${id}/${uiFile}`));
  assert.equal(typeof (await res.json()), 'object', `${uiFile} from the engine`);
  return what;
}

test("a C engine's description is its manifest's: an edit of the UI needs no build", async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-bundle-'));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'dmx');
  for (const part of ['manifest.json', 'panels', 'locales', 'lib', 'layouts', 'README.md']) if (fs.existsSync(path.join(ROOT, 'ext/dmx', part))) await fsp.cp(path.join(ROOT, 'ext/dmx', part), path.join(dir, part), { recursive: true });
  const out = path.join(tmp, 'description.c');
  const render = () => (execFileSync(process.execPath, [path.join(ROOT, 'sdk/node/describe-bundle.mjs'), dir, '--c', out]), fs.readFileSync(out, 'utf8'));
  const before = render();
  await fsp.appendFile(path.join(dir, 'panels/color.js'), '// edited\n');
  await fsp.writeFile(path.join(dir, 'panels/another.js'), "export const icon = 'grid';\nexport const role = 'operate';\n");
  await fsp.rm(path.join(dir, 'panels/cues.js'));
  await fsp.writeFile(path.join(dir, 'locales/de.json'), '{}');
  await fsp.mkdir(path.join(dir, 'layouts'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'layouts/another.json'), '{}');
  assert.equal(render(), before);
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(file, 'utf8'));
  await fsp.writeFile(file, JSON.stringify({ ...manifest, properties: { ...manifest.properties, 'dmx/another': { type: 'number' } } }));
  assert.notEqual(render(), before, 'a declaration the engine validates against does');
});

test('gst-host as a service describes itself, is admitted, and its keys are stored after', { timeout: 90_000, skip: skip('gst') }, async (t) => {
  const agent = await startAgent(t);
  const engine = startEngine(t, 'gst', agent.endpoint, { STUDIO_GST_NODE: 'out', STUDIO_FILES_DIR: path.join(agent.home, 'files') });
  const what = await admit(agent, engine, 'gst', 'locales/en.json');
  const { bus } = agent;
  // Written before admission and lost; written again once admitted.
  await until(async () => (await bus.kv.fetch('gst/out/status').catch(() => null)) ?? null, { timeout: 15_000, what: what('gst/out/status stored') });
  assert.match(engine.log(), /admitted: wrote the engine's keys again/);
  await bus.kv.put('gst/out/producer/bars', { owner: 'test', id: 'bars', pipeline: 'videotestsrc is-live=true', has_video: true, has_audio: false });
  await until(async () => (await bus.kv.fetch('gst/out/producer/bars/status').catch(() => null))?.state === 'playing', { timeout: 30_000, what: what('bars playing') });
  assert.equal((await bus.kv.fetch('gst/out/producer/bars')).pipeline, 'videotestsrc is-live=true', 'the spec is stored');
});

test('dmx-host as a service runs from the description it carries, is admitted and writes its keys', { timeout: 90_000, skip: skip('dmx') }, async (t) => {
  const agent = await startAgent(t);
  const engine = startEngine(t, 'dmx', agent.endpoint);
  const what = await admit(agent, engine, 'dmx', null);
  const { bus } = agent;
  assert.match(engine.log(), /no STUDIO_EXTENSION: running from the files it carries/);
  await until(async () => (await bus.kv.fetch('dmx/status').catch(() => null)) ?? null, { timeout: 15_000, what: what('dmx/status stored') });
  // Records go through its set queryable; the agent stores them.
  await bus.kv.put('dmx/family/1', { name: 'Dimmers', blend: 'htp', reactGm: true });
  assert.deepEqual(await until(async () => bus.kv.fetch('dmx/family/1').catch(() => null), { timeout: 15_000, what: what('dmx/family/1 stored') }), { name: 'Dimmers', blend: 'htp', reactGm: true });
  // Show files and GDTF import are ext/dmx-files': the engine answers neither.
  await assert.rejects(bus.request('dmx/@shows', null, { timeout: 2000 }));
});
