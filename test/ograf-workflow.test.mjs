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
import { makeRequest } from './helpers/http-api.mjs';
import { assembleRenderer } from '../ext/ograf/state.js';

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
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** A renderer's state, read straight from its KV keys (channel.ograf.<rid>, ograf.<rid>.<source>.…). */
async function rendererState(bus, rid) {
  const kv = await bus.kv._open();
  const entries = new Map();
  for await (const key of await kv.keys(`ograf.${rid}.>`)) {
    const e = await kv.get(key);
    if (e?.operation === 'PUT') entries.set(key, JSON.parse(new TextDecoder().decode(e.value)));
  }
  const config = await bus.kv.fetch(`channel.ograf.${rid}`);
  return config ? assembleRenderer(rid, entries, config) : null;
}

async function startHub({ seed } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-ograf-'));
  if (seed) {
    await fsp.mkdir(path.join(home, 'data'), { recursive: true });
    await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: seed }));
  }
  const lenverse = path.join(home, 'lenverse');
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await fsp.cp(path.join(ROOT, 'files', 'ograf', 'graphics'), path.join(home, 'files', 'ograf', 'graphics'), { recursive: true });
  await fsp.cp(path.join(ROOT, 'files', 'ograf', 'paper-shaders'), path.join(home, 'files', 'ograf', 'paper-shaders'), { recursive: true });
  await fsp.mkdir(path.join(lenverse, 'songs', 'Test'), { recursive: true });
  await fsp.mkdir(path.join(lenverse, 'var', 'list'), { recursive: true });
  await fsp.writeFile(
    path.join(lenverse, 'songs', 'Test', 'workflow.txt'),
    ['[Verse 1]', 'FIRST VERSE', '', '[Verse 2]', 'SECOND VERSE', '', '[Verse 3]', 'THIRD VERSE', '', '[Verse 4]', 'FOURTH VERSE', '', '[Verse 5]', 'FIFTH VERSE', ''].join('\n'),
  );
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
      LYRICS_ROOT: lenverse,
      BIBLE_ROOT: path.join(home, 'bible'),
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

test('lyrics changes drive an OGraf source, survive move/rename, and keep source links', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  const calls = [];
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );

  // The second graphics root is scanned too: Paper Shaders live in files/ograf/paper-shaders.
  const paperGraphics = (await request('ograf.api', { op: 'graphics' })).filter((g) => g.id.startsWith('paper-'));
  assert.equal(paperGraphics.length, 26);
  const paperMesh = await request('ograf.api', { op: 'graphic', graphicId: 'paper-mesh-gradient' });
  assert.equal(paperMesh.baseUrl, '/files/ograf/paper-shaders/mesh-gradient/');
  assert.equal(paperMesh.mainUrl, '/files/ograf/paper-shaders/mesh-gradient/mesh-gradient.mjs');
  assert.equal(paperMesh.thumbnailUrl, '/files/ograf/paper-shaders/mesh-gradient/thumbnails/paper-mesh-gradient.webp');
  assert.equal(paperMesh.manifest.schema.properties.colors.type, 'string');
  const transparentBack = (v) => typeof v === 'string' && (/^#[0-9a-f]{6}00$/i.test(v) || /^#[0-9a-f]{3}0$/i.test(v) || v === 'transparent');
  for (const paper of paperGraphics) {
    const full = await request('ograf.api', { op: 'graphic', graphicId: paper.id });
    for (const transform of ['position', 'scale', 'rotation', 'originX', 'originY', 'offsetX', 'offsetY', 'fit', 'worldWidth', 'worldHeight']) {
      assert.equal(Object.hasOwn(full.manifest.schema.properties, transform), false, `${paper.id}: ${transform} must not be a data field`);
    }
    const back = full.manifest.schema.properties.colorBack?.default;
    assert.equal(transparentBack(back), false, `${paper.id}: the default colorBack must be opaque`);
    for (const preset of full.manifest.v_presets ?? []) {
      assert.equal(transparentBack(preset.data?.colorBack), false, `${paper.id} ${preset.name}: colorBack must be opaque`);
    }
  }
  const paperPresets = await request('ograf.api', { op: 'presets' });
  const beach = paperPresets.find((p) => p.graphic === 'paper-mesh-gradient' && p.factory && p.name === 'Mesh Gradient · Beach');
  assert.ok(beach, 'paper shader factory preset');
  assert.equal(beach.thumbnailUrl, '/files/ograf/paper-shaders/mesh-gradient/thumbnails/presets/beach.webp');

  // Every renderer is registered as an output, so adding/removing a channel updates the output menus.
  const rendererOutputs = new Map();
  const offOutputs = bus.kv.watch('output.ograf.>', (key, value) => (value === undefined ? rendererOutputs.delete(key) : rendererOutputs.set(key, value)));
  t.after(offOutputs);
  await until(() => rendererOutputs.get('output.ograf.main'), { what: 'output for the default renderer' });
  assert.deepEqual(rendererOutputs.get('output.ograf.main'), { url: 'renderer.html?renderer=main', title: 'Program' });
  assert.equal(rendererOutputs.has('output.ograf.program'), false);
  // Renderers are instances: writing or deleting channel.ograf.<id> adds or removes a channel.
  assert.equal(await bus.kv.fetch('config.ograf.renderers'), undefined, 'the old renderer list is not used');
  assert.equal((await bus.kv.fetch('channel.ograf.main'))?.name, 'Program');
  await bus.kv.put('channel.ograf.stage', { name: 'Stage', width: 1920, height: 1080, frameRate: 50 });
  await until(() => rendererOutputs.get('output.ograf.stage'), { what: 'output for an added renderer' });
  await bus.kv.delete('channel.ograf.stage');
  await until(() => !rendererOutputs.has('output.ograf.stage'), { what: 'removal of a deleted renderer output' });

  await until(
    async () => {
      try {
        const folders = await request('lyrics.folders', null, { timeout: 500 });
        return Array.isArray(folders) && folders.length;
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'lyrics extension' },
  );

  // A renderer page, faked: it answers the backend's method requests and records them.
  stopRenderer = bus.serve('ograf.renderer.main.exec', (msg) => {
    calls.push(msg);
    if (msg.method === 'ping') return { pages: 1 };
    if (msg.method === 'playAction') return { statusCode: 200, currentStep: 0 };
    return { statusCode: 200 };
  });
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const state = () => rendererState(bus, 'main');
  const source = async (key) => (await state())?.sources?.[key];
  const links = async () => (await state())?.links ?? {};
  let lyricId = null;
  const lastTextCall = () => [...calls].reverse().find((c) => c.method === 'updateAction' && c.instanceId === lyricId)?.params?.data?.text ?? '';

  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });

  // A lyric graphic with a source key of its own. Its links are stored on the source.
  const loaded = await request('ograf.api', { op: 'load', renderer: 'main', layer: 2, graphicId: 'text' });
  lyricId = loaded.graphicInstanceId;
  const renamed = await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: loaded.graphicInstanceId, layer: 2, label: 'Lyrics' });
  assert.equal(renamed.key, 'lyrics');
  await request('ograf.api', { op: 'link', renderer: 'main', key: 'lyrics', field: 'text', link: 'lyrics.live#text' });
  await bus.kv.put('ograf.main.lyrics.link.=24visible', 'lyrics.live#visible'); // a link is a parameter write too

  const folders = await request('lyrics.folders');
  const songs = await request('lyrics.folder', folders[0].folder);
  await bus.kv.put('lyrics.song', songs[0].path); // load the song, then take its first verse
  await bus.kv.put('lyrics.index', 0);

  await until(async () => (await source('lyrics'))?.data.text?.includes('FIRST'), { what: 'first lyric on the layer' });
  assert.equal((await source('lyrics')).playing, true);
  await until(() => lastTextCall().includes('FIRST'), { what: 'first lyric in the renderer' });

  // Reordering keeps the source key and the source-owned links.
  const before = await links();
  await request('ograf.api', { op: 'move', renderer: 'main', key: 'lyrics', layer: 2, to: 7 });
  assert.deepEqual(await links(), before);
  assert.equal((await source('lyrics')).instanceId, loaded.graphicInstanceId);
  await bus.request('action.lyrics.next');
  await until(async () => (await source('lyrics'))?.data.text?.includes('SECOND'), { what: 'second lyric after move' });
  await until(() => lastTextCall().includes('SECOND'), { what: 'second lyric in the renderer after move' });

  // Renaming moves the link map entry with the source; no address rewriting is involved.
  const renamed2 = await request('ograf.api', { op: 'rename', renderer: 'main', key: 'lyrics', label: 'Main lyrics' });
  assert.equal(renamed2.key, 'main-lyrics');
  await until(async () => !!(await links())['main-lyrics']?.text, { what: 'moved source links' });
  await bus.request('action.lyrics.next');
  await until(async () => (await source('main-lyrics'))?.data.text?.includes('THIRD'), { what: 'third lyric after rename' });

  // Clearing the graphic does not delete the source's links; reloading the same key reattaches them.
  await request('ograf.api', { op: 'clear', renderer: 'main', key: 'main-lyrics' });
  assert.ok((await links())['main-lyrics']?.text);
  const reloaded = await request('ograf.api', { op: 'load', renderer: 'main', layer: 7, graphicId: 'text' });
  lyricId = reloaded.graphicInstanceId;
  const renamed3 = await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: reloaded.graphicInstanceId, layer: 7, label: 'Main lyrics' });
  assert.equal(renamed3.key, 'main-lyrics');
  await bus.request('action.lyrics.next');
  await until(async () => (await source('main-lyrics'))?.data.text?.includes('FOURTH'), { what: 'fourth lyric after clear/reload' });
  await until(() => lastTextCall().includes('FOURTH'), { what: 'fourth lyric in the renderer after clear/reload' });
});

test('startup migrates old presenter targets into source links', { timeout: 60_000 }, async (t) => {
  const layer = (n, instanceId, graphicId, name, extra = {}) => ({ layer: n, instanceId, graphicId, name, data: {}, playing: false, step: null, visible: true, ...extra });
  const hub = await startHub({
    seed: {
      'config.lyrics.targets': [
        { subject: 'ograf.main.3.visible', value: '$visible' },
        { subject: 'ograf.main.1.visible', value: '$visible' },
        { subject: 'ograf.main.2.data.text', value: 'text' },
        { subject: 'ograf.main.5.data.text', value: 'text' },
      ],
      'config.bible.targets': [
        { subject: 'ograf.main.1.data.text', value: 'text' },
        { subject: 'ograf.main.audio.data.reference', value: 'ref' },
        { subject: 'ograf.main.scripture.data.text', value: 'text' },
      ],
      'ograf.renderers.main': {
        id: 'main',
        name: 'LED',
        width: 1920,
        height: 1080,
        frameRate: 50,
        layers: [
          layer(4, 'gi-audio', 'audio', 'Audio'),
          layer(5, 'gi-video', 'video', 'Video'),
          layer(6, 'gi-texty', 'text', 'Media text', { label: 'Texty', playing: true, step: 0 }),
          layer(7, 'gi-scripture', 'scripture', 'Scripture', { playing: true, step: 0 }),
        ],
      },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  await until(
    async () => {
      const state = await rendererState(bus, 'main');
      return !!state?.links?.texty?.text;
    },
    { timeout: 10_000, what: 'startup link migration' },
  );
  const state = await rendererState(bus, 'main');
  assert.equal((await bus.kv.fetch('config.lyrics.targets')) ?? undefined, undefined);
  assert.equal((await bus.kv.fetch('config.bible.targets')) ?? undefined, undefined);
  assert.deepEqual(state.links.texty, { text: 'lyrics.live#text', $visible: 'lyrics.live#visible' });
  assert.deepEqual(state.links.scripture, { text: 'bible.live#text', reference: 'bible.live#ref' });
  assert.deepEqual(Object.keys(state.sources).sort(), ['audio', 'scripture', 'texty', 'video']);
  // The old single-record composition and renderer name became keys and an instance.
  assert.equal(await bus.kv.fetch('ograf.renderers.main'), undefined);
  assert.equal(state.sources.texty.label, 'Texty');

  // The migrated link now carries lyric changes to the Texty source.
  const folders = await request('lyrics.folders');
  const songs = await request('lyrics.folder', folders[0].folder);
  await bus.kv.put('lyrics.song', songs[0].path); // load the song, then take its first verse
  await bus.kv.put('lyrics.index', 0);
  await until(async () => (await rendererState(bus, 'main')).sources.texty.data.text.includes('FIRST'), { what: 'lyrics on the migrated source' });
  await until(async () => (await rendererState(bus, 'main')).sources.texty.playing, { what: 'migrated source playing' });
});

test('old { presenter, value } link keys become KV-key links, and a link can read any key', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({
    seed: {
      'channel.ograf.main': { name: 'Program', width: 1920, height: 1080, frameRate: 50 },
      'ograf.main.texty.graphic': 'text',
      'ograf.main.texty.layer': 1,
      'ograf.main.texty.links.text': { presenter: 'lyrics', value: 'text' },
      'ograf.main.texty.links.=24visible': { presenter: 'lyrics' },
      'ograf.main.texty.links.font': { presenter: 'lyrics', value: 'section' },
      // A renderer removed by an older version left its sources behind: they are stale.
      'ograf.gone.media-text.graphic': 'text',
      'ograf.gone.media-text.links.text': { presenter: 'lyrics', value: 'text' },
      'ograf.presets.mine': { graphic: 'text', name: 'Mine', data: {} },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ograf.main.texty.link.text').catch(() => null)) === 'lyrics.live#text', { timeout: 15_000, what: 'converted link' });
  assert.equal(await bus.kv.fetch('ograf.main.texty.link.=24visible'), 'lyrics.live#visible');
  assert.equal(await bus.kv.fetch('ograf.main.texty.link.font'), 'lyrics.live#name');
  await until(async () => (await bus.kv.fetch('ograf.main.texty.links.text').catch(() => null)) === undefined, { what: 'old link key deleted' });
  assert.equal(await bus.kv.fetch('ograf.main.texty.links.=24visible'), undefined);
  assert.equal(await bus.kv.fetch('ograf.gone.media-text.graphic'), undefined, 'keys of a missing renderer are removed');
  assert.equal(await bus.kv.fetch('ograf.gone.media-text.links.text'), undefined);
  assert.equal(await bus.kv.fetch('ograf.gone.media-text.link.text'), undefined);
  assert.ok(await bus.kv.fetch('ograf.presets.mine'), 'presets are not renderer keys');
  await until(async () => (await rendererState(bus, 'main'))?.sources?.texty, { timeout: 15_000, what: 'the source loaded' });

  // Any key can feed a field: a plain value, or a path into a record. Unlinking stops following the key.
  await bus.kv.put('probe.size', 7);
  await bus.kv.put('ograf.main.texty.link.size', 'probe.size');
  await until(async () => (await rendererState(bus, 'main')).sources.texty.data.size === 7, { what: 'a plain key feeding a field' });
  await bus.kv.put('probe.size', 9);
  await until(async () => (await rendererState(bus, 'main')).sources.texty.data.size === 9, { what: 'the linked key changing' });
  await bus.kv.put('probe.rec', { a: { b: 'left' } });
  await bus.kv.put('ograf.main.texty.link.align', 'probe.rec#a.b');
  await until(async () => (await rendererState(bus, 'main')).sources.texty.data.align === 'left', { what: 'a record path feeding a field' });
  await bus.kv.delete('ograf.main.texty.link.size');
  await until(async () => !(await rendererState(bus, 'main')).links.texty?.size, { what: 'unlinked' });
  await bus.kv.put('probe.size', 3);
  await wait(500);
  assert.equal((await rendererState(bus, 'main')).sources.texty.data.size, 9);

  // A malformed link is rejected (an error event) and not applied.
  const errors = [];
  const offErrors = bus.subscribe('event.ograf.error', (e) => errors.push(e));
  await wait(200);
  await bus.kv.put('ograf.main.texty.link.color', 'not a key');
  await until(() => errors.some((e) => e?.address === 'ograf.main.texty.link.color'), { what: 'error for a bad link' });
  offErrors();
  await until(async () => !(await rendererState(bus, 'main')).links.texty?.color, { what: 'bad link not kept' });
});
test('sources with the same layer number are exclusive', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  stopRenderer = bus.serve('ograf.renderer.main.exec', (msg) => {
    if (msg.method === 'playAction') return { statusCode: 200, currentStep: 0 };
    return { statusCode: 200 };
  });
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const state = () => rendererState(bus, 'main');
  const src = async (key) => (await state())?.sources?.[key];
  const at = async (n) => ((await state())?.layers ?? []).filter((l) => l.layer === n);
  const waitFor = (fn, what) => until(fn, { timeout: 10_000, what });

  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const a = await request('ograf.api', { op: 'load', renderer: 'main', layer: 2, graphicId: 'ograf-media-text' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: a.graphicInstanceId, layer: 2, label: 'Lyrics' });
  const b = await request('ograf.api', { op: 'load', renderer: 'main', layer: 3, graphicId: 'ograf-scripture' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: b.graphicInstanceId, layer: 3, label: 'Scripture' });

  // Moving the visible scripture source onto layer 2 creates the slot and hides the lyrics source.
  await request('ograf.api', { op: 'move', renderer: 'main', key: 'scripture', to: 2 });
  await waitFor(async () => (await at(2)).length === 2, 'two sources in one layer slot');
  assert.equal((await src('scripture')).visible, true);
  assert.equal((await src('lyrics')).visible, false);

  // Playing a keyed source takes the slot; the other is stopped and hidden.
  await request('ograf.api', { op: 'play', renderer: 'main', key: 'lyrics' });
  await waitFor(async () => (await src('lyrics'))?.playing && (await src('lyrics'))?.visible !== false, 'lyrics playing');
  assert.equal((await src('scripture')).playing, false);
  assert.equal((await src('scripture')).visible, false);

  // A data parameter is a plain KV write of one field.
  await bus.kv.put('ograf.main.lyrics.data.text', 'PARAM');
  await waitFor(async () => (await src('lyrics'))?.data?.text === 'PARAM', 'data parameter on the source');

  // Showing the other variant takes the slot without playing it.
  await request('ograf.api', { op: 'visible', renderer: 'main', key: 'scripture', visible: true });
  await waitFor(async () => (await src('scripture'))?.visible !== false, 'scripture shown');
  assert.equal((await src('scripture')).playing, false);
  assert.equal((await src('lyrics')).visible, false);

  // Play always makes its source visible, even after it was hidden.
  await request('ograf.api', { op: 'visible', renderer: 'main', key: 'scripture', visible: false });
  await waitFor(async () => (await src('scripture'))?.visible === false, 'scripture hidden');
  await request('ograf.api', { op: 'play', renderer: 'main', key: 'scripture' });
  await waitFor(async () => (await src('scripture'))?.playing && (await src('scripture'))?.visible !== false, 'scripture played');
  assert.equal((await src('lyrics')).visible, false);

  // Stopping the slot owner leaves the slot empty; there is no automatic fallback.
  await request('ograf.api', { op: 'stop', renderer: 'main', key: 'scripture' });
  await waitFor(async () => (await src('scripture'))?.visible === false && !(await src('scripture'))?.playing, 'scripture off');
  assert.equal((await src('lyrics')).visible, false);
  assert.equal((await src('lyrics')).playing, false);

  // Loading by layer number replaces the active source only; the sibling variant stays.
  await request('ograf.api', { op: 'visible', renderer: 'main', key: 'lyrics', visible: true });
  await waitFor(async () => (await src('lyrics'))?.visible !== false, 'lyrics shown for replace');
  const before = (await at(2)).length;
  const loaded = await request('ograf.api', { op: 'load', renderer: 'main', layer: 2, graphicId: 'ograf-scripture' });
  await waitFor(async () => (await src('lyrics'))?.instanceId === loaded.graphicInstanceId, 'active source replaced');
  assert.equal((await at(2)).length, before);
  assert.ok(await src('scripture'), 'the other variant remains in the slot');
  assert.equal((await src('scripture')).visible, false);
});

test('a swap move exchanges layer numbers instead of merging slots', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  stopRenderer = bus.serve('ograf.renderer.main.exec', () => ({ statusCode: 200 }));
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const state = () => rendererState(bus, 'main');
  const src = async (key) => (await state())?.sources?.[key];
  const waitFor = (fn, what) => until(fn, { timeout: 10_000, what });

  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const a = await request('ograf.api', { op: 'load', renderer: 'main', layer: 2, graphicId: 'ograf-media-text' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: a.graphicInstanceId, layer: 2, label: 'Lower third' });
  const b = await request('ograf.api', { op: 'load', renderer: 'main', layer: 3, graphicId: 'ograf-scripture' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: b.graphicInstanceId, layer: 3, label: 'Scripture' });

  // Bring the lower third forward: both sources keep their own slot, only the numbers exchange.
  await request('ograf.api', { op: 'move', renderer: 'main', key: 'lower-third', layer: 2, to: 3, swap: true });
  await waitFor(async () => (await src('lower-third'))?.layer === 3 && (await src('scripture'))?.layer === 2, 'slots exchanged');
  assert.equal((await src('lower-third')).visible, true);
  assert.equal((await src('scripture')).visible, true);
  const layers = (await state()).layers;
  assert.equal(layers.filter((l) => l.layer === 3).length, 1);
  assert.equal(layers.filter((l) => l.layer === 2).length, 1);

  // A whole slot moves together: make layer 4 a two-source slot, then swap layer 3 with it.
  const ticker = await request('ograf.api', { op: 'load', renderer: 'main', layer: 4, graphicId: 'ograf-media-text' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: ticker.graphicInstanceId, layer: 4, label: 'Ticker' });
  await request('ograf.api', { op: 'move', renderer: 'main', key: 'scripture', to: 4 });
  await waitFor(async () => (await state()).layers.filter((l) => l.layer === 4).length === 2, 'scripture joined layer 4');
  await request('ograf.api', { op: 'move', renderer: 'main', key: 'lower-third', layer: 3, to: 4, swap: true });
  await waitFor(async () => {
    const list = (await state()).layers;
    return list.filter((l) => l.layer === 3).length === 2 && list.filter((l) => l.layer === 4).length === 1;
  }, 'the whole slot swapped down');
  assert.equal((await src('lower-third')).layer, 4);
  assert.equal((await state()).layers.filter((l) => l.layer === 3 && l.visible !== false).length, 1, 'one source still owns the swapped slot');
});

test('startup normalizes sources that share a layer number', { timeout: 60_000 }, async (t) => {
  const transform = { x: 0, y: 0, w: 1920, h: 1080, rotation: 0, opacity: 1, crop: { l: 0, t: 0, r: 0, b: 0 } };
  const mk = (key, instanceId, graphicId, playing, loadedAt) => ({
    key,
    layer: 2,
    instanceId,
    graphicId,
    name: key,
    data: {},
    playing,
    step: playing ? 0 : null,
    visible: true,
    transform,
    loadedAt,
  });
  const layers = [mk('first', 'gi-first', 'ograf-media-text', false, 1), mk('second', 'gi-second', 'ograf-scripture', true, 2)];
  const hub = await startHub({
    seed: {
      'ograf.renderers.main': { id: 'main', name: 'Program', width: 1920, height: 1080, frameRate: 50, layers, sources: Object.fromEntries(layers.map((l) => [l.key, l])) },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  const state = await until(
    async () => {
      const s = await rendererState(bus, 'main').catch(() => null);
      return s?.sources?.first && s?.sources?.second && s.sources.first.visible === false && s.sources.second.playing ? s : null;
    },
    { timeout: 15_000, what: 'the backend to normalize the restored slot' },
  );
  assert.equal(state.sources.first.layer, 2);
  assert.equal(state.sources.second.layer, 2);
  assert.equal(state.sources.second.playing, true);
  assert.equal(state.sources.second.visible, true);
  assert.equal(state.sources.first.playing, false);
  assert.equal(state.sources.first.visible, false);
});

test('parameter writes take a graphic, move and stop it', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  const calls = [];
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  stopRenderer = bus.serve('ograf.renderer.main.exec', (msg) => {
    calls.push(msg);
    if (msg.method === 'ping') return { pages: 1 };
    if (msg.method === 'playAction') return { statusCode: 200, currentStep: 0 };
    return { statusCode: 200 };
  });
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const state = () => rendererState(bus, 'main');
  const sources = async () => Object.values((await state())?.sources ?? {});
  const byKey = async (key) => (await state())?.sources?.[key];
  const findSource = async (fn) => (await sources()).find(fn);
  const execs = (method) => calls.filter((c) => c.method === method);

  // A cue-sized take is a few parameter writes: the graphic (a new key creates the source), its fields, playing.
  await bus.kv.put('ograf.main.hello.graphic', 'text');
  await bus.kv.put('ograf.main.hello.data.text', 'RUNDOWN HELLO');
  await bus.kv.put('ograf.main.hello.playing', true);
  await until(async () => (await byKey('hello'))?.data.text === 'RUNDOWN HELLO' && (await byKey('hello'))?.playing === true, { what: 'param take playing' });
  const first = await byKey('hello');
  assert.equal(first.graphicId, 'text');
  await until(() => execs('playAction').some((c) => c.instanceId === first.instanceId), { what: 'playAction exec' });
  await until(() => execs('updateAction').some((c) => c.instanceId === first.instanceId && c.params?.data?.text === 'RUNDOWN HELLO'), { what: 'field reaches the graphic' });

  // Another key is another source on its own layer.
  await bus.kv.put('ograf.main.clip.graphic', 'video');
  await bus.kv.put('ograf.main.clip.playing', true);
  await until(async () => (await byKey('clip'))?.playing === true, { what: 'video source playing' });
  const video = await byKey('clip');
  assert.notEqual(video.layer, first.layer);

  // A write is a take: the same graphic written again reloads the source in place (a fresh instance).
  const welcomeLayer = first.layer;
  await bus.kv.put('ograf.main.hello.graphic', 'text');
  await bus.kv.put('ograf.main.hello.data.text', 'WELCOME AGAIN');
  await bus.kv.put('ograf.main.hello.playing', true);
  await until(async () => (await byKey('hello'))?.instanceId !== first.instanceId && (await byKey('hello'))?.data.text === 'WELCOME AGAIN' && (await byKey('hello'))?.playing === true, { what: 'reloaded source playing' });
  const replaced = await byKey('hello');
  assert.equal(replaced.layer, welcomeLayer);
  assert.equal((await state()).layers.filter((l) => l.layer === welcomeLayer).length, 1);

  // Stop: off air, no step, and the page is told.
  await bus.kv.put('ograf.main.hello.playing', false);
  // (the client's playing key and the backend's state output are separate keys: wait for both)
  await until(async () => (await byKey('hello'))?.playing === false && (await byKey('hello'))?.step === null, { what: 'keyed source stopped' });
  await until(() => execs('stopAction').some((c) => c.instanceId === replaced.instanceId), { what: 'stopAction exec' });

  // An out-of-range layer is clamped by the parameter schema; a layer write moves the source.
  await bus.kv.put('ograf.main.clip.layer', 5000);
  await until(async () => (await byKey('clip'))?.layer === 999, { what: 'clamped layer' });

  // An unknown graphic is reported as an event; no source appears and the hub stays up.
  const errors = [];
  const offEvents = bus.subscribe('event.ograf.error', (e) => errors.push(e));
  t.after(offEvents);
  const before = (await sources()).length;
  await bus.kv.put('ograf.main.nope.graphic', 'nope');
  await until(() => errors.some((e) => e.level === 'error' && /nope/.test(e.message) && e.address === 'ograf.main.nope.graphic'), { what: 'unknown graphic event' });
  assert.equal((await sources()).length, before);

  // Deleting the graphic key clears the source.
  await bus.kv.delete('ograf.main.clip.graphic');
  await until(async () => !(await byKey('clip')), { what: 'source cleared' });
  assert.doesNotMatch(hub.logs(), /activation failed|panic/i);
  const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 2000 });
  assert.ok(Array.isArray(rs) && rs.some((r) => r.id === 'main'));
});

test('media channels switch only the compatible linked sources and drive transport fields', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  await until(async () => !!(await bus.kv.fetch('channel.media.program').catch(() => null)), { timeout: 15_000, what: 'media channel' });

  const state = () => rendererState(bus, 'main');
  const source = async (key) => (await state())?.sources?.[key];
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const image = await request('ograf.api', { op: 'load', renderer: 'main', graphicId: 'image', layer: 1, label: 'Program image' });
  const video = await request('ograf.api', { op: 'load', renderer: 'main', graphicId: 'video', layer: 2, label: 'Program video' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: image.graphicInstanceId, label: 'Program image' });
  await request('ograf.api', { op: 'rename', renderer: 'main', graphicInstanceId: video.graphicInstanceId, label: 'Program video' });
  for (const [key, field, value] of [
    ['program-image', 'file', 'file'],
    ['program-video', 'file', 'file'],
    ['program-video', 'currentTime', 'position'],
    ['program-video', 'loop', 'loop'],
    ['program-video', 'volume', 'volume'],
    ['program-video', 'speed', 'speed'],
    ['program-video', 'start', 'start'],
    ['program-video', 'end', 'end'],
  ]) {
    await request('ograf.api', { op: 'link', renderer: 'main', key, field, link: `media.program.live#${value}` });
  }

  // Wait for the channel to apply its parameters (the first take also creates its live record).
  await until(async () => {
    await bus.kv.put('media.program.file', '/files/ograf/media/poster.png');
    await new Promise((r) => setTimeout(r, 250));
    return (await bus.kv.fetch('media.program.live'))?.file === '/files/ograf/media/poster.png';
  }, { timeout: 15_000, what: 'media presenter' });
  await until(async () => (await source('program-image'))?.playing && (await source('program-video'))?.visible === false, { what: 'image take' });

  await bus.kv.put('media.program.file', '/files/ograf/media/clip.mp4');
  await bus.kv.put('media.program.duration', 6);
  await until(async () => (await source('program-video'))?.playing && (await source('program-video'))?.data?.file === '/files/ograf/media/clip.mp4' && (await source('program-image'))?.visible === false, { what: 'video take' });
  await bus.kv.put('media.program.position', 12.5);
  await bus.kv.put('media.program.loop', true);
  await bus.kv.put('media.program.volume', 30);
  await bus.kv.put('media.program.speed', 1.5);
  await bus.kv.put('media.program.in', 2);
  await bus.kv.put('media.program.out', 20);
  await until(async () => {
    const d = (await source('program-video'))?.data ?? {};
    return d.currentTime === 12.5 && d.loop === true && d.volume === 30 && d.speed === 1.5 && d.start === 2 && d.end === 20;
  }, { what: 'transport links' });

  // Pause holds the item on air (the source stays visible) and reaches the graphic as data, so
  // renderers freeze the picture instead of hiding it.
  await bus.kv.put('media.program.paused', true);
  await bus.kv.put('media.program.position', 7);
  await until(async () => {
    const live = await bus.kv.fetch('media.program.live');
    const src = await source('program-video');
    return live?.paused === true && live?.position === 7 && src?.visible !== false && src?.data?.paused === true;
  }, { what: 'media pause' });
  await bus.request('action.media.playPause', { channel: 'program' });
  await until(async () => {
    const live = await bus.kv.fetch('media.program.live');
    return live?.paused === false && (await source('program-video'))?.data?.paused === false;
  }, { what: 'media resume' });

  await bus.kv.put('media.program.blank', true);
  await until(async () => (await source('program-video'))?.visible === false, { what: 'media stop' });
  assert.equal((await source('program-image'))?.visible, false);
});

test('Server API clear, step, duration, custom action and epoch details follow the spec', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  const calls = [];
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  stopRenderer = bus.serve('ograf.renderer.main.exec', (msg) => {
    calls.push(msg);
    if (msg.method === 'ping') return { pages: 1 };
    if (msg.method === 'customAction' && msg.params?.id === 'goal-home') return { statusCode: 200, result: { homeScore: 1, awayScore: 0, step: 'first-half', bogus: 9 } };
    if (msg.method === 'customAction' && msg.params?.id === 'goal-away') return { statusCode: 200, result: { v_data: { awayScore: 2 }, bogus: 9 } };
    return { statusCode: 200 };
  });
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const state = () => rendererState(bus, 'main');
  const byId = async (id) => Object.values((await state())?.sources ?? {}).find((l) => l.instanceId === id);
  const load = (layer, graphicId) => request('ograf.api', { op: 'load', renderer: 'main', layer, graphicId });
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });

  // A filter matches only when every property matches (renderTarget AND graphicId).
  await load(2, 'text');
  await load(3, 'scripture');
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [{ renderTarget: { layer: 2 }, graphicId: 'scripture' }] });
  let current = await state();
  assert.ok(current.sources.text, 'the text source at layer 2 must survive a filter for scripture');
  assert.ok(current.sources.scripture, 'the scripture source must survive');
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [{ renderTarget: { layer: 2 }, graphicId: 'text' }] });
  current = await state();
  assert.equal(current.sources.text, undefined);

  // A fresh play with delta follows the step table: -1 + delta, not goto 0.
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const score = await load(4, 'scoreboard');
  calls.length = 0;
  const played = await request('ograf.api', { op: 'play', renderer: 'main', graphicInstanceId: score.graphicInstanceId, key: 'scoreboard', layer: 4, delta: 2 });
  assert.deepEqual(calls.find((c) => c.method === 'playAction')?.params, { delta: 2 });
  assert.equal(played.currentStep, 1);
  assert.equal((await byId(score.graphicInstanceId)).step, 1);
  calls.length = 0;
  const ended = await request('ograf.api', { op: 'play', renderer: 'main', graphicInstanceId: score.graphicInstanceId, key: 'scoreboard', layer: 4, goto: 99 });
  assert.equal(ended.currentStep, undefined);
  assert.equal((await byId(score.graphicInstanceId)).playing, false);
  assert.equal((await byId(score.graphicInstanceId)).step, null);

  // A custom action may return schema-shaped state; it is adopted into the source data.
  const goal = await request('ograf.api', { op: 'custom', renderer: 'main', graphicInstanceId: score.graphicInstanceId, actionId: 'goal-home' });
  assert.equal(goal.result.homeScore, 1);
  let scoreSrc = await byId(score.graphicInstanceId);
  assert.equal(scoreSrc.data.homeScore, 1);
  assert.equal('bogus' in scoreSrc.data, false);
  assert.equal('step' in scoreSrc.data, false);
  await request('ograf.api', { op: 'custom', renderer: 'main', graphicInstanceId: score.graphicInstanceId, actionId: 'goal-away' });
  scoreSrc = await byId(score.graphicInstanceId);
  assert.equal(scoreSrc.data.awayScore, 2);

  // Static action duration reaches the source state for the row progress background.
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const lt = await load(5, 'lower-third');
  const ltSrc = await byId(lt.graphicInstanceId);
  assert.equal(ltSrc.data.v_epochID, lt.graphicInstanceId);
  assert.equal('epochID' in ltSrc.data, false);
  await request('ograf.api', { op: 'play', renderer: 'main', graphicInstanceId: lt.graphicInstanceId, key: 'lower-third', layer: 5 });
  const acting = await until(async () => {
    const l = await byId(lt.graphicInstanceId);
    return l?.action?.type === 'playAction' ? l : null;
  }, { what: 'action duration in state' });
  assert.equal(acting.action.duration, 1000);

  // Instance custom actions carry their payload through the panel API.
  calls.length = 0;
  const rt = await load(6, 'renderer-test');
  await request('ograf.api', { op: 'custom', renderer: 'main', graphicInstanceId: rt.graphicInstanceId, key: 'renderer-test', layer: 6, actionId: 'setColor', payload: { color: 'blue' } });
  assert.deepEqual(calls.find((c) => c.method === 'customAction')?.params, { id: 'setColor', payload: { color: 'blue' } });

  // goToTime is forwarded for a non-realtime-capable graphic in a non-realtime channel.
  await bus.kv.put('channel.ograf.main', { name: 'Program', width: 1920, height: 1080, frameRate: 50, renderType: 'non-realtime' });
  await until(async () => (await state())?.renderType === 'non-realtime', { what: 'non-realtime renderer state' });
  calls.length = 0;
  const l3 = await load(7, 'l3rd-name');
  await request('ograf.api', { op: 'goToTime', renderer: 'main', graphicInstanceId: l3.graphicInstanceId, key: 'l3rd-name', layer: 7, timestamp: 1234 });
  assert.deepEqual(calls.find((c) => c.method === 'goToTime')?.params, { timestamp: 1234 });

  // Thumbnails are the image bytes (200), not a redirect to the file.
  const thumbnail = await fetch(`http://127.0.0.1:${hub.port}/ograf/v1/graphics/l3rd-name/thumbnail?file=${encodeURIComponent('thumbnail.webp')}`, { redirect: 'manual' });
  assert.equal(thumbnail.status, 200);
  assert.match(thumbnail.headers.get('content-type') ?? '', /^image\//);
  assert.ok((await thumbnail.arrayBuffer()).byteLength > 500);
});

test('a stepCount 0 graphic is on air until stopped', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  let stopRenderer;
  t.after(async () => {
    stopRenderer?.();
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );
  stopRenderer = bus.serve('ograf.renderer.main.exec', (msg) => (msg.method === 'ping' ? { pages: 1 } : { statusCode: 200 }));
  await stopRenderer.ready;
  bus.publish('ograf.renderer.main.hello');

  const dir = path.join(hub.home, 'files', 'ograf', 'graphics', 'audit-zero');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, 'zero.ograf.json'),
    JSON.stringify({
      $schema: 'https://ograf.ebu.io/v1/specification/json-schemas/graphics/schema.json',
      id: 'audit-zero',
      name: 'Audit Zero',
      main: 'zero.mjs',
      supportsRealTime: true,
      supportsNonRealTime: false,
      stepCount: 0,
      schema: { type: 'object', properties: {} },
    }),
  );
  await fsp.writeFile(
    path.join(dir, 'zero.mjs'),
    'class G extends HTMLElement { async load() {} async dispose() {} async playAction() { return { statusCode: 200 }; } async stopAction() { return { statusCode: 200 }; } async updateAction() { return { statusCode: 200 }; } async customAction() { return { statusCode: 200 }; } } export default G;\n',
  );
  await request('ograf.api', { op: 'rescan' });
  await until(async () => (await request('ograf.api', { op: 'graphics' })).some((g) => g.id === 'audit-zero'), { what: 'audit-zero scan' });

  const z = await request('ograf.api', { op: 'load', renderer: 'main', layer: 1, graphicId: 'audit-zero' });
  const played = await request('ograf.api', { op: 'play', renderer: 'main', graphicInstanceId: z.graphicInstanceId, key: 'audit-zero', layer: 1 });
  assert.equal(played.currentStep, undefined);
  const state = () => rendererState(bus, 'main');
  const src = async () => Object.values((await state())?.sources ?? {}).find((l) => l.instanceId === z.graphicInstanceId);
  assert.equal((await src()).playing, true);
  assert.equal((await src()).step, null);
  assert.equal((await src()).visible, true);

  await bus.request('action.ograf.stopAll', 'main');
  await until(async () => (await src())?.playing === false, { what: 'zero-step stop' });
  await until(async () => (await src())?.visible === false, { what: 'zero-step off air' });
});

test('graphic presets: factory v_presets and KV user presets', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        const rs = await request('ograf.api', { op: 'renderers' }, { timeout: 500 });
        return Array.isArray(rs) && rs.some((r) => r.id === 'main');
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'ograf renderer' },
  );

  // A graphic that ships a factory preset with its own thumbnail and one preset without a thumbnail.
  const dir = path.join(hub.home, 'files', 'ograf', 'graphics', 'preset-test');
  await fsp.mkdir(path.join(dir, 'thumbnails'), { recursive: true });
  await fsp.writeFile(
    path.join(dir, 'preset_test.ograf.json'),
    JSON.stringify({
      id: 'preset-test',
      name: 'Preset test',
      main: 'preset_test.mjs',
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string', default: 'Default' },
          color: { type: 'string', default: '#ffffff' },
        },
      },
      v_presets: [
        { id: 'house', name: 'House style', thumbnail: 'thumbnails/house.webp', data: { text: 'House', color: '#00ffff', junk: 'not a field' } },
        { name: 'Plain' },
      ],
    }),
  );
  await request('ograf.api', { op: 'rescan' });
  const factory = await until(
    async () => (await request('ograf.api', { op: 'presets' })).find((p) => p.graphic === 'preset-test' && p.factoryId === 'house'),
    { timeout: 10_000, what: 'factory preset scan' },
  );
  assert.equal(factory.factory, true);
  assert.equal(factory.key, null);
  assert.equal(factory.name, 'House style');
  assert.equal(factory.available, true);
  assert.equal(factory.thumbnailUrl, '/files/ograf/graphics/preset-test/thumbnails/house.webp');
  assert.equal(factory.mainUrl, '/files/ograf/graphics/preset-test/preset_test.mjs');
  assert.deepEqual(factory.data, { text: 'House', color: '#00ffff' }); // schema fields only, no junk
  const plain = (await request('ograf.api', { op: 'presets' })).find((p) => p.graphic === 'preset-test' && p.factoryId === 'plain');
  assert.equal(plain.thumbnailUrl, null);
  assert.deepEqual(plain.data, {});

  // Load a real graphic, link one field, and save the rest as a user preset. Linked fields are owned by
  // the presenter and must not be baked into the preset.
  const state = () => rendererState(bus, 'main');
  const source = async (key) => (await state())?.sources?.[key];
  await request('ograf.api', { op: 'clear', renderer: 'main', filters: [] });
  const loaded = await request('ograf.api', { op: 'load', renderer: 'main', layer: 2, graphicId: 'text', data: { text: 'Saved text', color: '#123456', junk: 'nope' } });
  await until(async () => Object.values((await state())?.sources ?? {}).some((l) => l.instanceId === loaded.graphicInstanceId), { what: 'text source' });
  const loadedSource = Object.values((await state()).sources).find((l) => l.instanceId === loaded.graphicInstanceId);
  await request('ograf.api', { op: 'link', renderer: 'main', key: loadedSource.key, field: 'text', link: 'lyrics.live#text' });

  const saved = await request('ograf.api', { op: 'presetSave', name: 'Welcome', renderer: 'main', graphicInstanceId: loaded.graphicInstanceId });
  assert.ok(saved.key);
  assert.equal(saved.preset.factory, false);
  const record = await bus.kv.fetch(`ograf.presets.${saved.key}`);
  assert.equal(record.name, 'Welcome');
  assert.equal(record.graphic, 'text');
  assert.equal(record.data.color, '#123456');
  assert.equal(record.data.text, undefined);
  assert.equal(record.data.junk, undefined);
  assert.equal(record.data.v_epochID, undefined);

  const userPreset = (await request('ograf.api', { op: 'presets' })).find((p) => p.key === saved.key);
  assert.equal(userPreset.factory, false);
  assert.equal(userPreset.available, true);
  assert.equal(userPreset.thumbnailUrl, null);
  assert.equal(userPreset.mainUrl, '/files/ograf/graphics/media/media_text.mjs');

  // Apply the preset to another source: it sets the unlinked fields and leaves the linked one alone.
  const second = await request('ograf.api', { op: 'load', renderer: 'main', layer: 3, graphicId: 'text', data: { text: 'Keep me', color: '#000000' } });
  await until(async () => Object.values((await state())?.sources ?? {}).some((l) => l.instanceId === second.graphicInstanceId), { what: 'second text source' });
  await request('ograf.api', { op: 'presetApply', presetKey: saved.key, renderer: 'main', graphicInstanceId: second.graphicInstanceId });
  const secondSource = Object.values((await state()).sources).find((l) => l.instanceId === second.graphicInstanceId);
  assert.equal(secondSource.data.text, 'Keep me');
  assert.equal(secondSource.data.color, '#123456');

  // Factory presets apply through the same path.
  const factorySource = await request('ograf.api', { op: 'load', renderer: 'main', layer: 4, graphicId: 'preset-test' });
  await request('ograf.api', { op: 'presetApply', renderer: 'main', graphicInstanceId: factorySource.graphicInstanceId, graphic: 'preset-test', factoryId: 'house' });
  const applied = Object.values((await state()).sources).find((l) => l.instanceId === factorySource.graphicInstanceId);
  assert.equal(applied.data.text, 'House');
  assert.equal(applied.data.color, '#00ffff');

  // Thumbnail, rename and delete are backend writes to the same KV record.
  await request('ograf.api', { op: 'presetSave', presetKey: saved.key, thumbnail: '/files/ograf/presets/welcome.png' });
  assert.equal((await bus.kv.fetch(`ograf.presets.${saved.key}`)).thumbnail, '/files/ograf/presets/welcome.png');
  assert.equal((await request('ograf.api', { op: 'presets' })).find((p) => p.key === saved.key).thumbnailUrl, '/files/ograf/presets/welcome.png');
  await request('ograf.api', { op: 'presetSave', presetKey: saved.key, thumbnail: null });
  assert.equal((await bus.kv.fetch(`ograf.presets.${saved.key}`)).thumbnail, null);
  await request('ograf.api', { op: 'presetSave', presetKey: saved.key, name: 'Welcome back' });
  assert.equal((await bus.kv.fetch(`ograf.presets.${saved.key}`)).name, 'Welcome back');
  assert.equal((await bus.kv.fetch(`ograf.presets.${saved.key}`)).graphic, 'text');
  await request('ograf.api', { op: 'presetDelete', presetKey: saved.key });
  assert.equal(await bus.kv.fetch(`ograf.presets.${saved.key}`), undefined);
  assert.equal((await request('ograf.api', { op: 'presets' })).some((p) => p.key === saved.key), false);
});
