/**
 * The catalog with two real hubs (core/src/catalog.rs): an installed extension's record comes from its folder; the UI of an
 * extension that only the other hub has loads through this one's gateway (/n/<id>/…) from its cache, also once that hub is
 * gone; and then its record can be forgotten.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/catalog.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { startHub as startHarnessHub, until } from './helpers/browser-harness.mjs';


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

async function startHub(t, name, id, env = {}) {
  const hub = await startHarnessHub({
    prefix: 'studio-catalog-',
    env: (home) => ({
      STUDIO_NAMESPACE: 'show-catalog',
      STUDIO_NAME: name,
      STUDIO_EXT_DIR: path.join(home, 'ext'),
      STUDIO_WATCH_MS: '0',
      ...env,
    }),
    setup: async (home) => {
      await writeExtension(path.join(home, 'ext', id), id, { backend: true });
    },
  });
  const base = `http://127.0.0.1:${hub.port}`;
  const info = await (await fetch(`${base}/api/info`)).json();
  const stop = () => hub.stop({ keep: true });
  t.after(async () => {
    await stop();
    await fsp.rm(hub.home, { recursive: true, force: true });
  });
  return { home: hub.home, base, stop, log: hub.logs, endpoint: `tcp/127.0.0.1:${info.zenoh.port}` };
}

test('the catalog: installed extensions, the gateway and its cache', { timeout: 90_000 }, async (t) => {
  const a = await startHub(t, 'agent-a', 'local1');
  const b = await startHub(t, 'agent-b', 'remote1', { ZENOH_CONNECT: a.endpoint });
  const bus = new BusClient(null, { hub: a.base }).connect();
  t.after(() => bus.close());
  await until(() => bus.status === 'online', { what: 'bus' });
  const record = (id) => until(async () => bus.kv.fetch(`catalog/${id}`).catch(() => null), { timeout: 20_000, what: `catalog/${id}\n${a.log()}\n${b.log()}` });

  // An installed extension: its record from the folder, signed by its agent, with the folder's fingerprint.
  const local = await record('local1');
  assert.equal(local.agent, 'agent-a');
  assert.match(local.hash, /^[0-9a-f]{16}$/);
  assert.deepEqual(local.manifest.panels, [{ id: 'hello', module: 'panels/hello.js', icon: 'bolt', role: 'monitor' }]);
  assert.deepEqual(local.manifest.locales, ['en']);
  assert.deepEqual(local.manifest.layouts, ['stage'], 'factory layouts: layouts/*.json with a valid id');
  assert.equal((await (await fetch(`${a.base}/n/local1/layouts/stage.json`)).json()).name, 'Stage');
  assert.equal((await fetch(`${a.base}/n/local1/panels/hello.js`)).status, 200);
  assert.equal((await fetch(`${a.base}/ext/local1/panels/hello.js`)).status, 404, 'the folder route is gone');
  await assert.rejects(bus.request('hub/ext/forget', { id: 'local1' }), /installed/);

  // An extension of the other agent: its UI comes from there and is kept by its hash.
  const remote = await record('remote1');
  assert.equal(remote.agent, 'agent-b');
  const res = await fetch(`${a.base}/n/remote1/panels/hello.js`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /export const icon = 'bolt'/);
  assert.ok(fs.existsSync(path.join(a.home, 'data', 'catalog', 'remote1', remote.hash, 'panels', 'hello.js')), 'cached by hash');
  assert.equal((await fetch(`${a.base}/n/remote1/backend.js`)).status, 404, 'never the backend source');

  // That agent goes away: what was fetched is still served, until the record is forgotten.
  await b.stop();
  assert.equal((await fetch(`${a.base}/n/remote1/panels/hello.js`)).status, 200);
  await bus.request('hub/ext/forget', { id: 'remote1' });
  await until(async () => (await bus.kv.fetch('catalog/remote1').catch(() => null)) == null, { what: 'forgotten' });
  assert.equal((await fetch(`${a.base}/n/remote1/panels/hello.js`)).status, 404);
});
