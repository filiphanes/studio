/**
 * Engines that describe themselves (docs/MESH.md "Self-description"): gst-host and dmx-host run as services beside
 * an agent that has neither extension installed. Each answers `<id>/@info`, `@manifest` and `@ui/**` from the
 * description its build put in the binary and holds `node/<id>/<zid>`, so the agent lists it as pending. Once an
 * operator admits it, the agent stores its domain, the engine writes its keys again (those written before were lost:
 * no storage held its domain), and its panels and locales load through the gateway.
 *
 *   cargo dist && node ext/gst/install.mjs && node ext/dmx/install.mjs && node --test test/engine-describe.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { fingerprint } from '../sdk/node/describe.js';
import { BIN, ROOT, freePort, until, wait } from './helpers/browser-harness.mjs';

const NAMESPACE = 'show-describe';

function engineBinary(id) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', id, 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', id, rel) : null;
}
const skip = (id) => (!fs.existsSync(BIN) ? `${BIN} not found; run cargo dist` : !fs.existsSync(engineBinary(id) ?? '') ? `${id} engine not found; run node ext/${id}/install.mjs` : undefined);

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
      await Promise.race([once(proc, 'exit'), wait(10_000)]);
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
      await Promise.race([once(proc, 'exit'), wait(5000)]);
      if (proc.exitCode == null) proc.kill('SIGKILL');
    }
  });
  return { log: () => log };
}

/** Pending, then admitted: the record is the engine's own description, and the gateway serves its files after. */
async function admit(agent, engine, id, uiFile) {
  const { bus, base } = agent;
  const dir = path.join(ROOT, 'ext', id);
  const what = (w) => `${w}\n--- engine ---\n${engine.log().slice(-3000)}\n--- agent ---\n${agent.log().slice(-3000)}`;
  const pending = await until(async () => bus.kv.fetch(`catalog/${id}`).catch(() => null), { timeout: 30_000, what: what(`pending catalog/${id}`) });
  assert.equal(pending.admitted, false);
  assert.equal(pending.info.id, id);
  assert.equal(pending.info.hash, fingerprint(dir), `the hash an agent with the folder would compute (the folder changed since the build? node ext/${id}/install.mjs)`);
  assert.equal((await fetch(`${base}/n/${id}/${uiFile}`)).status, 404, 'nothing of a pending node is served');

  const rec = await bus.request('hub/ext/admit', { id }, { timeout: 15_000 });
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(rec.admitted, true);
  assert.equal(rec.version, manifest.version);
  assert.deepEqual(Object.keys(rec.manifest.properties).sort(), Object.keys(manifest.properties).sort());
  const res = await fetch(`${base}/n/${id}/${uiFile}`);
  assert.equal(res.status, 200, what(`/n/${id}/${uiFile}`));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(await fsp.readFile(path.join(dir, uiFile))), `${uiFile} as in the folder`);
  return what;
}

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

test('dmx-host as a service runs from the files it carries, describes itself, is admitted and keeps its shows on the agents', { timeout: 90_000, skip: skip('dmx') }, async (t) => {
  const agent = await startAgent(t);
  // No files folder and no HTTP: its show files are the agents', over the bus.
  const engine = startEngine(t, 'dmx', agent.endpoint);
  const what = await admit(agent, engine, 'dmx', 'panels/cues.js');
  const { bus } = agent;
  assert.match(engine.log(), /no STUDIO_EXTENSION: running from the files it carries/);
  await until(async () => (await bus.kv.fetch('dmx/status').catch(() => null)) ?? null, { timeout: 15_000, what: what('dmx/status stored') });
  // Its demo show is one of the files it carries.
  const shows = await bus.request('dmx/@shows', null);
  assert.ok(shows.shows.some((s) => s.name === 'demo' && s.bundled), JSON.stringify(shows));
  await bus.request('dmx/@command/load', { name: 'demo' });
  const demo = JSON.parse(await fsp.readFile(path.join(ROOT, 'ext', 'dmx', 'demo.show.json'), 'utf8')).records;
  const first = Object.keys(demo)[0];
  assert.deepEqual(await until(async () => bus.kv.fetch(`dmx/${first}`).catch(() => null), { timeout: 15_000, what: what(`dmx/${first} stored`) }), demo[first]);

  // A save lands in the agent's files (a service has no agent of its own: every agent takes it), and loads back.
  assert.equal(await bus.request('dmx/@command/save', { name: 'from service' }), null);
  const saved = JSON.parse(await fsp.readFile(path.join(agent.home, 'files', 'dmx', 'shows', 'from service.show.json'), 'utf8'));
  assert.deepEqual(saved.records[first], demo[first]);
  // A show only the agent has (copied there by hand) is listed and loaded.
  await fsp.writeFile(path.join(agent.home, 'files', 'dmx', 'shows', 'by hand.show.json'), JSON.stringify({ format: 1, records: { [first]: demo[first] } }));
  const listed = (await bus.request('dmx/@shows', null)).shows.map((s) => s.name);
  assert.ok(listed.includes('from service') && listed.includes('by hand'), JSON.stringify(listed));
  await bus.request('dmx/@command/load', { name: 'by hand' });
  const second = Object.keys(demo).find((k) => k !== first && !k.endsWith('/live'));
  await until(async () => (await bus.kv.fetch(`dmx/${second}`).catch(() => null)) == null, { timeout: 15_000, what: what('the other demo records gone') });
  await assert.rejects(bus.request('dmx/@command/load', { name: 'nowhere' }), (err) => err.code === 'not-found' && /no agent has/.test(err.message));
});
