import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { startHub as startHarnessHub, until } from '../../../test/helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));



async function startHub({ prepare = null } = {}) {
  return startHarnessHub({
    prefix: 'studio-oglib-',
    setup: async (home) => {
      await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
      await prepare?.(home);
    },
  });
}

// Rename and Delete in the Library are library state, never the graphic's files: a name replaces the
// manifest's everywhere (an empty one brings it back), and a deleted graphic is hidden like the Server API's DELETE.
test('graphics library: rename gives a graphic the operator\'s name, delete hides it, the files stay', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ prepare: (home) => fsp.cp(path.join(ROOT, 'ograf'), path.join(home, 'files', 'ograf'), { recursive: true }) });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/ograf/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'ograf backend' });
  const list = () => bus.request('ograf/@graphics', {});
  const g = await until(async () => (await list()).find((x) => x.file.endsWith('.ograf.json') && x.name), { what: 'the library' });
  const manifestFile = path.join(hub.home, 'files', 'ograf', g.file);
  const before = await fsp.readFile(manifestFile, 'utf8');
  const nameOf = async () => (await list()).find((x) => x.id === g.id)?.name;

  assert.deepEqual(await bus.request('ograf/@graphicRename', { graphicId: g.id, name: '  Zq Lower  ' }), { graphicId: g.id, name: 'Zq Lower' });
  await until(async () => (await nameOf()) === 'Zq Lower', { what: 'the new name in the list' });
  const listed = await (await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics`)).json();
  assert.equal(listed.graphics.find((x) => x.id === g.id)?.name, 'Zq Lower', 'the Server API lists it by that name');
  const api = await (await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics/${encodeURIComponent(g.id)}`)).json();
  assert.equal(api.graphic.name, JSON.parse(before).name, 'its manifest stays what the file says');
  assert.equal(await fsp.readFile(manifestFile, 'utf8'), before, 'the manifest file is not touched');
  await bus.request('ograf/@graphicRename', { graphicId: g.id, name: '' });
  await until(async () => (await nameOf()) === g.name, { what: 'the manifest\'s name back' });
  await assert.rejects(bus.request('ograf/@graphicRename', { graphicId: '../../x', name: 'y' }), 'an unknown graphic');

  await bus.request('ograf/@graphicDelete', { graphicId: g.id });
  await until(async () => !(await list()).some((x) => x.id === g.id), { what: 'the graphic hidden' });
  assert.deepEqual(await bus.kv.fetch('ograf/hidden'), [g.id]);
  assert.equal(await fsp.readFile(manifestFile, 'utf8'), before, 'its files stay');

  // The graphics folder is not managed (OGraf's manifest opens only media/ to other clients): a browser's delete or
  // rename there is refused, while the OGraf backend's own forced DELETE (its files token) still removes the file.
  const fileUrl = `http://127.0.0.1:${hub.port}/files/ograf/${g.file.split('/').map(encodeURIComponent).join('/')}`;
  assert.equal((await fetch(fileUrl, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(fileUrl, { method: 'PATCH', body: JSON.stringify({ name: 'x.ograf.json' }), headers: { 'content-type': 'application/json' } })).status, 403);
  assert.ok(fs.existsSync(manifestFile), 'refused: the file is still there');
  await bus.kv.put('ograf/hidden', []); // a set request: the backend applies it
  await until(async () => (await list()).some((x) => x.id === g.id), { what: 'the graphic shown again' });
  const forced = await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics/${encodeURIComponent(g.id)}?force=true`, { method: 'DELETE' });
  assert.equal(forced.status, 200, await forced.text());
  await until(() => !fs.existsSync(manifestFile), { what: 'the backend removed the manifest' });
});

test('graphics library: a graphic folder with a dot in its name is found when it is moved in, and gone when it is moved out', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    prepare: async (home) => {
      const dir = path.join(home, 'lower-third.v2');
      await fsp.mkdir(dir);
      await fsp.writeFile(path.join(dir, 'lower.ograf.json'), JSON.stringify({ id: 'dotted', name: 'Dotted', main: 'main.mjs' }));
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/ograf/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'ograf backend' });
  const has = async () => (await bus.request('ograf/@graphics', {})).some((x) => x.id === 'dotted');
  assert.equal(await has(), false);
  const outside = path.join(hub.home, 'lower-third.v2');
  const inside = path.join(hub.home, 'files', 'ograf', 'graphics', 'lower-third.v2');
  await fsp.rename(outside, inside);
  await until(has, { timeout: 8000, what: 'the folder that was moved in' });
  await fsp.rename(inside, outside);
  await until(async () => !(await has()), { timeout: 8000, what: 'the folder that was moved out' });
});
