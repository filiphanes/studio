/**
 * The catalog against a real hub (core/src/catalog.rs, sdk/node/describe.js): an installed extension's record comes
 * from its folder; a node from elsewhere describes itself, waits as pending, is admitted, gets a storage for its
 * domain, and its UI loads through the gateway (/n/<id>/…) from the agent's cache, also once the node is gone.
 *
 *   HUB_BIN=dist/studio-agent node --test test/catalog.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { fingerprint } from '../sdk/node/describe.js';
import { freePort, until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));

async function writeExtension(dir, id, { backend = false } = {}) {
  await fsp.mkdir(path.join(dir, 'panels'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'locales'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'layouts'), { recursive: true });
  const manifest = { id, name: `Node ${id}`, version: '1.2.3', properties: { [`${id}/value`]: { type: 'number' } } };
  if (backend) manifest.backend = 'backend.js';
  await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await fsp.writeFile(path.join(dir, 'panels', 'hello.js'), "export const icon = 'bolt';\nexport const role = 'monitor';\nexport function mount() {}\n");
  await fsp.writeFile(path.join(dir, 'locales', 'en.json'), JSON.stringify({ 'panels.hello': 'Hello' }));
  await fsp.writeFile(path.join(dir, 'layouts', 'stage.json'), JSON.stringify({ name: 'Stage', tree: { type: 'pane', id: 'p', tabs: [] } }));
  await fsp.writeFile(path.join(dir, 'layouts', 'bad.id.json'), '{}');
  if (backend) await fsp.writeFile(path.join(dir, 'backend.js'), 'export function activate() {}\n');
}

test('the catalog: installed extensions, pending and admitted nodes, the gateway and its cache', { timeout: 90_000 }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-catalog-'));
  const extDir = path.join(home, 'ext');
  await writeExtension(path.join(extDir, 'local1'), 'local1');
  const nodeDir = path.join(home, 'elsewhere', 'remote1');
  await writeExtension(nodeDir, 'remote1', { backend: true });

  const port = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_NAME: 'agent-a', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: extDir, STUDIO_WATCH_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const bus = new BusClient(null, { hub: base });
  let node = null;
  t.after(async () => {
    node?.kill('SIGKILL');
    bus.close();
    if (hub.exitCode == null) {
      hub.kill('SIGINT');
      await Promise.race([once(hub, 'exit'), wait(10_000)]);
      if (hub.exitCode == null) hub.kill('SIGKILL');
    }
    await fsp.rm(home, { recursive: true, force: true });
  });
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `hub HTTP\n${log}` });
  const info = await (await fetch(`${base}/api/info`)).json();
  bus.connect();
  await until(() => bus.status === 'online', { what: 'bus' });

  // An installed extension: its record from the folder, signed by this agent, with the folder's fingerprint.
  const local = await until(async () => bus.kv.fetch('catalog/local1').catch(() => null), { what: `catalog/local1\n${log}` });
  assert.equal(local.admitted, true);
  assert.equal(local.agent, 'agent-a');
  assert.equal(local.hash, fingerprint(path.join(extDir, 'local1')), 'the hub and the SDK fingerprint a folder alike');
  assert.deepEqual(local.manifest.panels, [{ id: 'hello', module: 'panels/hello.js', icon: 'bolt', role: 'monitor' }]);
  assert.deepEqual(local.manifest.locales, ['en']);
  assert.deepEqual(local.manifest.layouts, ['stage'], 'factory layouts: layouts/*.json with a valid id');
  assert.equal((await (await fetch(`${base}/n/local1/layouts/stage.json`)).json()).name, 'Stage');
  assert.equal((await fetch(`${base}/n/local1/panels/hello.js`)).status, 200);
  assert.equal((await fetch(`${base}/ext/local1/panels/hello.js`)).status, 404, 'the folder route is gone');

  // A node started on its own (another machine, as far as the hub knows): pending, and nothing of it is served.
  node = spawn(process.execPath, [path.join(ROOT, 'sdk', 'node', 'host.js')], {
    env: {
      ...process.env,
      STUDIO_EXTENSION: JSON.stringify({ id: 'remote1', dir: nodeDir, backendPath: path.join(nodeDir, 'backend.js') }),
      STUDIO_ZENOH_URL: `tcp/127.0.0.1:${info.zenoh.port}`,
      STUDIO_HTTP_URL: base,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  node.stderr.on('data', (d) => (log += `[node] ${d}`));
  const pending = await until(async () => bus.kv.fetch('catalog/remote1').catch(() => null), { what: `pending catalog/remote1\n${log}` });
  assert.equal(pending.admitted, false);
  assert.equal(pending.info.contract, 1);
  assert.equal(pending.info.hash, fingerprint(nodeDir));
  assert.equal((await fetch(`${base}/n/remote1/panels/hello.js`)).status, 404, 'a pending node gets no code into a station');

  // Admitted: its manifest in the catalog, its domain stored, its UI through the gateway.
  const rec = await bus.request('hub/ext/admit', { id: 'remote1' }, { timeout: 15_000 });
  assert.equal(rec.admitted, true);
  assert.equal(rec.version, '1.2.3');
  assert.deepEqual(rec.manifest.panels, [{ id: 'hello', module: 'panels/hello.js', icon: 'bolt', role: 'monitor' }]);
  assert.deepEqual(rec.manifest.layouts, ['stage'], 'the SDK lists factory layouts as the hub does');
  assert.equal((await bus.kv.fetch('catalog/remote1')).hash, pending.info.hash);
  await bus.kv.put('remote1/value', 7);
  assert.equal(await until(async () => bus.kv.fetch('remote1/value').catch(() => undefined), { what: 'remote1/value stored' }), 7);
  const res = await fetch(`${base}/n/remote1/panels/hello.js`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /export const icon = 'bolt'/);
  assert.ok(fs.existsSync(path.join(home, 'data', 'catalog', 'remote1', pending.info.hash, 'panels', 'hello.js')), 'cached by hash');
  assert.equal((await fetch(`${base}/n/remote1/backend.js`)).status, 404, 'never the backend source');

  // The node goes away: what was fetched is still served.
  node.kill('SIGKILL');
  await once(node, 'exit');
  assert.equal((await fetch(`${base}/n/remote1/panels/hello.js`)).status, 200);

  // Forgotten: out of the catalog.
  await bus.request('hub/ext/forget', { id: 'remote1' });
  await until(async () => (await bus.kv.fetch('catalog/remote1').catch(() => null)) == null, { what: 'forgotten' });
});
