/**
 * Hubs as agents of one mesh (docs/MESH.md "Rule 3", "Discovery"): two hubs of one show (namespace) replicate their KV, so one
 * keeps the state when the other stops; a hub whose saved state is past the retention window starts without it
 * when another hub is up; the show file carries the saved key space from one hub to another; and an HTTP mount
 * reaches its backend on whichever agent runs it.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs test/mesh.test.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { exited, freePort, until, wait } from './helpers/browser-harness.mjs';
import { writeState } from './helpers/state.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const DAY = 86_400_000;

/** A hub with no extensions and the `probe` domain; stop() ends it cleanly, rm() also removes its home. */
async function startHub(t, { home, env = {} } = {}) {
  home ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await fsp.mkdir(path.join(home, 'ext'), { recursive: true });
  const port = await freePort();
  let log = '';
  const proc = spawn(BIN, [], {
    env: { ...process.env, PORT: String(port), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_DOMAINS: 'probe', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_EXT_DIR: path.join(home, 'ext'), STUDIO_WATCH_MS: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `hub HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base }).connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  const hub = {
    home,
    info,
    bus,
    base,
    log: () => log,
    endpoint: `tcp/127.0.0.1:${info.zenoh.port}`,
    async stop() {
      bus.close();
      if (proc.exitCode == null) {
        proc.kill('SIGINT');
        await exited(proc);
        if (proc.exitCode == null) proc.kill('SIGKILL');
      }
    },
  };
  t.after(async () => {
    await hub.stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  return hub;
}

test('two hubs of one show replicate their KV: the second keeps the state when the first stops', { timeout: 120_000 }, async (t) => {
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show1', STUDIO_NAME: 'a' } });
  await a.bus.kv.store('probe/r', { n: 1 });
  await a.bus.kv.put('layout/mesh', { id: 'mesh', name: 'Mesh' });
  const b = await startHub(t, {
    env: { STUDIO_NAMESPACE: 'show1', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint, RUST_LOG: 'info,zenoh_plugin_storage_manager::replication::core::aligner_reply=debug' },
  });
  // B's storages align with A's (an empty replica's initial alignment; a domain added at runtime aligns with the
  // next digest, within Zenoh's 10 s interval), then A goes away.
  const aligned = (expr) => new RegExp(`storage="${expr.replace(/[*/]/g, '\\$&')}"[^\n]*Performing initial alignment`).test(b.log().replace(/\x1b\[[0-9;]*m/g, ''));
  await until(() => aligned('layout/**') && aligned('probe/**'), { what: `B's initial alignment\n${b.log()}`, timeout: 30_000 });
  // Alignment then asks for intervals, sub-intervals and values, which takes a few seconds and logs no end. An
  // initial alignment that found no replica yet (A's aligner not routed to B) is repaired by the next digest, within
  // Zenoh's 10 s interval. A read cannot tell: it may be answered by A's storage.
  await wait(14_000);
  // A write made while both are up reaches B's storage at once (both subscribe to the domain).
  await a.bus.kv.store('probe/live', 2);
  await wait(500);
  await a.stop();
  assert.equal(await until(async () => b.bus.kv.fetch('probe/live').catch(() => undefined), { what: 'B holds probe/live' }), 2);
  assert.deepEqual(await until(async () => b.bus.kv.fetch('probe/r').catch(() => undefined), { what: `B holds probe/r\n${b.log().replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((l) => l.includes('probe')).join('\n')}`, timeout: 30_000 }), { n: 1 });
  assert.deepEqual(await b.bus.kv.fetch('layout/mesh'), { id: 'mesh', name: 'Mesh' });
});

test('a hub past the retention window sets its state aside when another hub is up, and keeps it when none is', { timeout: 90_000 }, async (t) => {
  const seed = async (home) => {
    await writeState(home, { 'probe/old': 1 });
    await fsp.writeFile(path.join(home, 'data', 'state', 'alive'), String(Date.now() - 3 * DAY));
  };
  const alone = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await seed(alone);
  const solo = await startHub(t, { home: alone, env: { STUDIO_RETENTION_DAYS: '2', STUDIO_NAMESPACE: 'show2' } });
  assert.equal(await solo.bus.kv.fetch('probe/old'), 1, 'the only copy is restored');
  assert.match(solo.log(), /no other hub is up: restoring it/);
  await solo.stop();

  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show3', STUDIO_NAME: 'a' } });
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await seed(home);
  const b = await startHub(t, { home, env: { STUDIO_RETENTION_DAYS: '2', STUDIO_NAMESPACE: 'show3', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  assert.match(b.log(), /another hub is up: starting without it/);
  assert.equal(await b.bus.kv.fetch('probe/old'), undefined);
  assert.ok((await fsp.readdir(path.join(home, 'data', 'state'))).includes('probe.cbor.stale'));
});

test('the show file carries the saved key space to another hub', { timeout: 60_000 }, async (t) => {
  const a = await startHub(t);
  await a.bus.kv.put('layout/show', { id: 'show', name: 'Show' });
  await a.bus.kv.store('probe/cue/1', { go: true });
  const file = await a.bus.request('hub/show/export', null);
  assert.equal(file['studio-show'], 1);
  assert.deepEqual(file.keys['layout/show'], { id: 'show', name: 'Show' });
  assert.deepEqual(file.keys['probe/cue/1'], { go: true });
  assert.ok(!Object.keys(file.keys).some((k) => k.startsWith('ext/') || k.startsWith('catalog/')), 'nothing derived');

  const b = await startHub(t);
  await assert.rejects(b.bus.request('hub/show/import', { keys: {} }), /not a show file/);
  const res = await b.bus.request('hub/show/import', file);
  assert.equal(res.keys, Object.keys(file.keys).length);
  assert.deepEqual(await until(() => b.bus.kv.fetch('probe/cue/1'), { what: 'imported' }), { go: true });
  assert.deepEqual(await b.bus.kv.fetch('layout/show'), { id: 'show', name: 'Show' });
});

test("an agent that leaves the show takes its status records with it: the others delete them", { timeout: 120_000 }, async (t) => {
  // A deletes a departed agent's records after STUDIO_DEPARTED_MS (60 s by default; short here).
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-departed', STUDIO_NAME: 'a', STUDIO_DEPARTED_MS: '1500' } });
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await fsp.mkdir(path.join(home, 'ext', 'solo'), { recursive: true });
  await fsp.writeFile(path.join(home, 'ext', 'solo', 'manifest.json'), JSON.stringify({ id: 'solo', name: 'Solo' }));
  const b = await startHub(t, { home, env: { STUDIO_NAMESPACE: 'show-departed', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });

  // B's record names B's session, and stays while B is up.
  await until(async () => (await a.bus.kv.fetch('ext/solo/b').catch(() => null))?.zid === b.info.zenoh.zid, { what: `B's record at A\n${b.log()}`, timeout: 30_000 });
  await wait(3000);
  assert.equal((await a.bus.kv.fetch('ext/solo/b'))?.zid, b.info.zenoh.zid, 'a live agent keeps its record');

  // B leaves: A removes what B wrote.
  await b.stop();
  await until(async () => (await a.bus.kv.fetch('ext/solo/b').catch(() => null)) === undefined, { what: `B's record removed\n${a.log()}`, timeout: 20_000 });
  assert.match(a.log(), /removed ext\/solo\/b \(agent b has left the show\)/);
});

test('an HTTP mount reaches its backend on another agent', { timeout: 120_000 }, async (t) => {
  // Both agents install `web` (an HTTP mount at /web); B's launch list leaves it out, so only A runs its backend.
  const web = async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
    const dir = path.join(home, 'ext', 'web');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'web', name: 'Web', backend: 'backend.js', http: ['/web'] }));
    await fsp.writeFile(
      path.join(dir, 'backend.js'),
      `export async function activate(ctx) {
  const stop = ctx.bus.serve('ext/web/@http', async (req) => ({ status: 200, body: { agent: process.env.STUDIO_NAME, method: req.method, path: req.path, query: req.query, body: req.body } }));
  if (stop?.ready) await stop.ready;
  return () => stop?.();
}
`,
    );
    return home;
  };
  const a = await startHub(t, { home: await web(), env: { STUDIO_NAMESPACE: 'show-http', STUDIO_NAME: 'a' } });
  await until(async () => (await a.bus.kv.fetch('ext/web/a').catch(() => null))?.status === 'running', { what: `web running on A\n${a.log()}`, timeout: 30_000 });
  await a.bus.kv.put('config/agent/b', { skip: ['web'] });
  const b = await startHub(t, { home: await web(), env: { STUDIO_NAMESPACE: 'show-http', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  await until(async () => (await b.bus.kv.fetch('ext/web/b').catch(() => null))?.status === 'elsewhere', { what: `web elsewhere on B\n${b.log()}`, timeout: 30_000 });

  // B's gateway forwards to A's backend: a GET with a query, and a JSON POST.
  const got = await until(
    async () => {
      const res = await fetch(`${b.base}/web/hello?x=1`);
      return res.ok ? res.json() : null;
    },
    { what: `GET through B\n${b.log()}`, timeout: 15_000 },
  );
  assert.deepEqual({ agent: got.agent, method: got.method, path: got.path, query: got.query }, { agent: 'a', method: 'GET', path: '/hello', query: { x: '1' } });
  const posted = await (await fetch(`${b.base}/web/cue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ go: 2 }) })).json();
  assert.deepEqual({ agent: posted.agent, body: posted.body }, { agent: 'a', body: { go: 2 } });

  // A stops: nobody serves the mount, and B says what it knows.
  await a.stop();
  const res = await until(
    async () => {
      const r = await fetch(`${b.base}/web/hello`);
      return r.status === 503 ? r : null;
    },
    { what: 'a 503 once A is gone', timeout: 20_000 },
  );
  assert.match((await res.json()).detail, /"web" is elsewhere here, and no other agent answers/);
});

test("an agent serves and lists another agent's files over HTTP: whole, by range, revalidated, and only while that agent is up", { timeout: 120_000 }, async (t) => {
  // A has the files (one in `shared`, one in the namespace of an extension only A installs); B has none of them.
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
  await fsp.mkdir(path.join(home, 'ext', 'only-a'), { recursive: true });
  await fsp.writeFile(path.join(home, 'ext', 'only-a', 'manifest.json'), JSON.stringify({ id: 'only-a', name: 'Only A' }));
  const big = crypto.randomBytes(9 * 1024 * 1024 + 7); // three range queries (4 MiB each)
  await fsp.mkdir(path.join(home, 'files', 'shared', 'media'), { recursive: true });
  await fsp.writeFile(path.join(home, 'files', 'shared', 'media', 'clip a.mp4'), big);
  await fsp.mkdir(path.join(home, 'files', 'only-a'), { recursive: true });
  await fsp.writeFile(path.join(home, 'files', 'only-a', 'note.txt'), 'from a');
  const a = await startHub(t, { home, env: { STUDIO_NAMESPACE: 'show-files', STUDIO_NAME: 'a' } });
  const b = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-files', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  const url = `${b.base}/files/shared/media/clip%20a.mp4`;

  // Whole: the bytes, the type, and A's ETag (the same one A gives).
  const whole = await until(
    async () => {
      const r = await fetch(url);
      return r.ok ? r : null;
    },
    { what: `the file through B\n${b.log()}`, timeout: 15_000 },
  );
  assert.equal(whole.headers.get('x-studio-file-agent'), 'a');
  assert.equal(whole.headers.get('content-type'), 'video/mp4');
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(big), 'the same bytes');
  const etag = whole.headers.get('etag');
  assert.equal(etag, (await fetch(`${a.base}/files/shared/media/clip%20a.mp4`, { method: 'HEAD' })).headers.get('etag'));

  // A range across a query boundary, a suffix, HEAD, revalidation and an unsatisfiable range.
  const part = await fetch(url, { headers: { range: 'bytes=4194300-4194310' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 4194300-4194310/${big.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(big.subarray(4194300, 4194311)));
  const tail = await fetch(url, { headers: { range: 'bytes=-5' } });
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(big.subarray(-5)));
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(big.length));
  assert.equal((await fetch(url, { headers: { 'if-none-match': etag } })).status, 304);
  assert.equal((await fetch(url, { headers: { range: `bytes=${big.length}-` } })).status, 416);

  // A namespace B does not have; a listing holds A's entries, marked with A; a file nobody has is a 404.
  const note = await fetch(`${b.base}/files/only-a/note.txt`);
  assert.equal(await note.text(), 'from a');
  const listed = (await (await fetch(`${b.base}/files/shared/media/`)).json()).entries;
  assert.deepEqual(listed.map((e) => [e.name, e.type, e.size, e.agent]), [['clip a.mp4', 'file', big.length, 'a']]);
  assert.equal(listed[0].url, '/files/shared/media/clip%20a.mp4');
  assert.deepEqual((await (await fetch(`${b.base}/files/only-a/`)).json()).entries.map((e) => [e.name, e.agent]), [['note.txt', 'a']]);
  assert.equal((await fetch(`${b.base}/files/shared/media/none.mp4`)).status, 404);

  // A gone: B has nothing to serve or list.
  await a.stop();
  assert.equal((await fetch(url)).status, 404);
  assert.deepEqual((await (await fetch(`${b.base}/files/shared/media/`)).json()).entries, []);
});

test('the library is one: pulled folders are copied once settled, and a delete or rename reaches every copy of that version', { timeout: 120_000 }, async (t) => {
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-pull', STUDIO_NAME: 'a' } });
  const b = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-pull', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  const at = (hub, rel) => path.join(hub.home, 'files', rel);
  const put = async (hub, rel, bytes, ageMs) => {
    await fsp.mkdir(path.dirname(at(hub, rel)), { recursive: true });
    await fsp.writeFile(at(hub, rel), bytes);
    // Whole seconds: utimes takes seconds as a float, and a time a hair under a millisecond reads back one off.
    const when = new Date(Math.floor((Date.now() - ageMs) / 1000) * 1000);
    await fsp.utimes(at(hub, rel), when, when);
  };
  const done = crypto.randomBytes(5 * 1024 * 1024 + 3); // two range queries
  await put(a, 'shared/recordings/done.ts', done, 60_000);
  await put(a, 'shared/recordings/live.ts', Buffer.from('still being written'), 0);
  await put(a, 'shared/recordings/old/take 1.ts', Buffer.from('a take'), 60_000);
  await until(async () => (await (await fetch(`${b.base}/files/shared/recordings/`)).json()).entries.length === 3, { what: 'b lists a', timeout: 15_000 });

  // 1. b pulls the folder: the settled files with their time, subfolders included; not the one still growing.
  await b.bus.kv.put('config/files', { pull: [{ folder: 'shared/recordings', avoid: ['a'] }] });
  await until(() => fs.existsSync(at(b, 'shared/recordings/old/take 1.ts')), { what: `pulled\n${b.log()}`, timeout: 20_000 });
  await until(() => fs.existsSync(at(b, 'shared/recordings/done.ts')), { what: 'done.ts pulled', timeout: 10_000 });
  assert.ok((await fsp.readFile(at(b, 'shared/recordings/done.ts'))).equals(done));
  const [sa, sb] = await Promise.all([fsp.stat(at(a, 'shared/recordings/done.ts')), fsp.stat(at(b, 'shared/recordings/done.ts'))]);
  assert.equal(sb.mtimeMs, sa.mtimeMs, 'the copy keeps the source time');
  assert.ok(!fs.existsSync(at(b, 'shared/recordings/live.ts')), 'a file changed in the last 10 s waits');
  // Once it has settled, the next pass takes it (a change to the record starts one at once).
  await wait(10_500);
  await b.bus.kv.put('config/files', { pull: [{ folder: 'shared/recordings', avoid: ['a'] }], at: 1 });
  await until(() => fs.existsSync(at(b, 'shared/recordings/live.ts')), { what: 'live.ts pulled once settled', timeout: 15_000 });

  // 2. A delete on b removes a's file of the same version too, and a rename on b renames a's.
  const del = await (await fetch(`${b.base}/files/shared/recordings/done.ts`, { method: 'DELETE' })).json();
  assert.deepEqual(del.agents, ['a']);
  assert.ok(!fs.existsSync(at(a, 'shared/recordings/done.ts')) && !fs.existsSync(at(b, 'shared/recordings/done.ts')));
  const ren = await (await fetch(`${b.base}/files/shared/recordings/old/take%201.ts`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'take 2.ts' }) })).json();
  assert.deepEqual(ren.agents, ['a']);
  assert.ok(fs.existsSync(at(a, 'shared/recordings/old/take 2.ts')) && !fs.existsSync(at(a, 'shared/recordings/old/take 1.ts')));

  // 3. Another version is not the same file: it stays. A file only another agent has is deleted there.
  await put(a, 'shared/notes/x.txt', Buffer.from('a'), 60_000);
  await put(b, 'shared/notes/x.txt', Buffer.from('b'), 30_000);
  assert.deepEqual((await (await fetch(`${b.base}/files/shared/notes/x.txt`, { method: 'DELETE' })).json()).agents, []);
  assert.equal(await fsp.readFile(at(a, 'shared/notes/x.txt'), 'utf8'), 'a');
  assert.deepEqual((await (await fetch(`${b.base}/files/shared/notes/x.txt`, { method: 'DELETE' })).json()).agents, ['a'], 'now only a has it');
  assert.ok(!fs.existsSync(at(a, 'shared/notes/x.txt')));
  assert.equal((await fetch(`${b.base}/files/shared/notes/x.txt`, { method: 'DELETE' })).status, 404);
});

test('the library is on every hub unasked, and a hub that was away learns what was deleted and renamed', { timeout: 120_000 }, async (t) => {
  // `songs` keeps `lib` on every agent, without `lib/takes`.
  const withSongs = async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
    await fsp.mkdir(path.join(home, 'ext', 'songs'), { recursive: true });
    await fsp.writeFile(path.join(home, 'ext', 'songs', 'manifest.json'), JSON.stringify({ id: 'songs', name: 'Songs', files: { library: ['lib', '!lib/takes'] } }));
    return home;
  };
  const at = (home, rel) => path.join(home, 'files', 'songs', 'lib', rel);
  const when = new Date(Math.floor(Date.now() / 1000 - 3600) * 1000);
  const put = async (home, rel, text) => {
    await fsp.mkdir(path.dirname(at(home, rel)), { recursive: true });
    await fsp.writeFile(at(home, rel), text);
    await fsp.utimes(at(home, rel), when, when);
  };
  const names = async (home) => (await fsp.readdir(path.join(home, 'files', 'songs', 'lib'), { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => path.relative(at(home, ''), path.join(e.parentPath, e.name))).sort();
  const send = async (hub, rel, method, body) => (await fetch(`${hub.base}/files/songs/lib/${rel}`, { method, ...(body && { body: JSON.stringify(body) }) })).json();
  const [homeA, homeB] = [await withSongs(), await withSongs()];
  for (const rel of ['one.txt', 'set/two.txt', 'set/three.txt', 'gone.txt', 'old.txt', 'album/four.txt', 'takes/loud.wav']) await put(homeA, rel, `a's ${rel}`);
  await put(homeB, 'mine.txt', "b's mine.txt");
  const env = { STUDIO_NAMESPACE: 'show-library' };
  const a = await startHub(t, { home: homeA, env: { ...env, STUDIO_NAME: 'a' } });
  const startB = () => startHub(t, { home: homeB, env: { ...env, STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  let b = await startB();
  const nudge = (hub) => hub.bus.kv.put('config/files', { at: Date.now() }); // a pass now, not at the next minute

  const all = ['album/four.txt', 'gone.txt', 'mine.txt', 'old.txt', 'one.txt', 'set/three.txt', 'set/two.txt'];
  await nudge(b);
  await until(async () => (await names(homeB)).join() === all.join(), { what: `b has the library\n${b.log()}`, timeout: 20_000 });
  await until(async () => (await names(homeA)).join() === [...all, 'takes/loud.wav'].join(), { what: `a has b's file\n${a.log()}`, timeout: 20_000 });

  // A saved file is on the other hub within seconds, and the version it replaces there is in the trash.
  await send(a, 'one.txt', 'PUT', 'new words');
  await until(async () => (await fsp.readFile(at(homeB, 'one.txt'), 'utf8')) === '"new words"', { what: 'the new version', timeout: 8_000 });
  const trash = path.join(homeB, 'files', 'songs', '.trash');
  assert.equal(await fsp.readFile(path.join(trash, (await fsp.readdir(trash))[0], 'lib', 'one.txt'), 'utf8'), "a's one.txt");

  // A folder is deleted, given back and renamed on both.
  const del = await send(a, 'set', 'DELETE');
  assert.deepEqual([del.agents, fs.existsSync(at(homeB, 'set'))], [['b'], false]);
  assert.deepEqual((await send(b, 'set', 'PATCH', { restore: del.trash })).agents, ['a']);
  assert.deepEqual((await send(a, 'set', 'PATCH', { name: 'sunday' })).agents, ['b']);
  for (const home of [homeA, homeB]) assert.deepEqual([fs.existsSync(at(home, 'set')), await fsp.readFile(at(home, 'sunday/two.txt'), 'utf8')], [false, "a's set/two.txt"]);

  // While b is away: a file and a folder deleted, one renamed. b does as much when it is back, and gives nothing back to a.
  await b.stop();
  await send(a, 'gone.txt', 'DELETE');
  await send(a, 'album', 'DELETE');
  await send(a, 'old.txt', 'PATCH', { name: 'renamed.txt' });
  const left = ['mine.txt', 'one.txt', 'renamed.txt', 'sunday/three.txt', 'sunday/two.txt'];
  b = await startB();
  await nudge(b);
  await until(async () => (await names(homeB)).join() === left.join(), { what: `b learned it: ${await names(homeB)}\n${b.log()}`, timeout: 20_000 });
  assert.ok(!fs.existsSync(at(homeB, 'album')), 'the empty folder went too');
  await nudge(a);
  await wait(2_000);
  assert.deepEqual(await names(homeA), [...left, 'takes/loud.wav']);

  // Put back by hand as it was, a deleted file is a file again, on both.
  await put(homeA, 'gone.txt', "a's gone.txt");
  await nudge(a);
  await wait(1_500);
  await nudge(b);
  await until(() => fs.existsSync(at(homeB, 'gone.txt')), { what: `b has it again\n${b.log()}`, timeout: 10_000 });
  assert.ok(fs.existsSync(at(homeA, 'gone.txt')));
});

/** Two hubs that keep `files/songs/lib` copied, with what a file test needs. */
async function twoLibraries(t, namespace) {
  const withSongs = async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mesh-'));
    await fsp.mkdir(path.join(home, 'ext', 'songs'), { recursive: true });
    await fsp.mkdir(path.join(home, 'files', 'songs', 'lib'), { recursive: true });
    await fsp.writeFile(path.join(home, 'ext', 'songs', 'manifest.json'), JSON.stringify({ id: 'songs', name: 'Songs', files: { library: ['lib'] } }));
    return home;
  };
  const [homeA, homeB] = [await withSongs(), await withSongs()];
  const at = (home, name) => path.join(home, 'files', 'songs', 'lib', name);
  const a = await startHub(t, { home: homeA, env: { STUDIO_NAMESPACE: namespace, STUDIO_NAME: 'a' } });
  return {
    homeA,
    homeB,
    a,
    at,
    startB: () => startHub(t, { home: homeB, env: { STUDIO_NAMESPACE: namespace, STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } }),
    /** Copies a file in by hand, with the time `when` (ms). */
    hand: async (home, name, text, when) => {
      await fsp.writeFile(at(home, name), text);
      await fsp.utimes(at(home, name), when / 1000, when / 1000);
    },
    read: (home, name) => fsp.readFile(at(home, name), 'utf8').catch(() => null),
    /** What the trash of a hub holds of `name`. */
    trashed: async (home, name) => {
      const trash = path.join(home, 'files', 'songs', '.trash');
      const ids = await fsp.readdir(trash).catch(() => []);
      return (await Promise.all(ids.map((id) => fsp.readFile(path.join(trash, id, 'lib', name), 'utf8').catch(() => null)))).filter((text) => text != null);
    },
    pass: (hub) => hub.bus.kv.put('config/files', { at: Date.now() }), // a pass on every hub now, not at the next minute
  };
}

test('an upload replaces a file whose time is ahead of the clock, on every agent, also one that was away', { timeout: 90_000 }, async (t) => {
  const { homeA, homeB, a, at, startB, hand, read, trashed, pass } = await twoLibraries(t, 'show-ahead');
  const send = async (name, method, body) => assert.ok((await fetch(`${a.base}/files/songs/lib/${name}`, { method, body })).ok, `${method} ${name}`);
  const ahead = Math.floor(Date.now() / 1000 + 3600) * 1000; // from a camera or a laptop with a wrong clock
  for (const home of [homeA, homeB]) for (const name of ['here.txt', 'away.txt', 'again.txt']) await hand(home, name, 'old words', ahead);
  let b = await startB();
  await pass(a);
  await wait(1_500);

  await send('here.txt', 'PUT', 'new words');
  await until(async () => (await read(homeB, 'here.txt')) === 'new words', { what: `b has the upload\n${b.log()}`, timeout: 8_000 });
  await pass(a);
  await wait(2_000);
  assert.deepEqual([await read(homeA, 'here.txt'), await read(homeB, 'here.txt')], ['new words', 'new words'], 'the old version does not come back');
  assert.ok((await fsp.stat(at(homeA, 'here.txt'))).mtimeMs > ahead);
  assert.deepEqual(await trashed(homeB, 'here.txt'), ['old words']);

  // b misses these: one is replaced, one is deleted and uploaded again.
  await b.stop();
  await send('away.txt', 'PUT', 'new words');
  await send('again.txt', 'DELETE');
  await send('again.txt', 'PUT', 'new words');
  b = await startB();
  await pass(b);
  const all = async (name) => [await read(homeA, name), await read(homeB, name)].join();
  for (const name of ['away.txt', 'again.txt']) await until(async () => (await all(name)) === 'new words,new words', { what: `${name}: ${await all(name)}\n${b.log()}`, timeout: 40_000 });
});

test('of two files with one time and other content, every agent keeps the same one, and the other is in the trash', { timeout: 60_000 }, async (t) => {
  const { homeA, homeB, a, startB, hand, read, trashed, pass } = await twoLibraries(t, 'show-tie');
  const when = Math.floor(Date.now() / 1000 - 3600) * 1000;
  // One size: the higher SHA-256 stays, whichever hub has it. Two sizes: the larger file.
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const [low, high] = ['text of A', 'TEXT OF B'].sort((x, y) => (sha(x) < sha(y) ? -1 : 1));
  const files = { 'a-wins.txt': [high, low, high], 'b-wins.txt': [low, high, high], 'longer.txt': ['short', 'a longer text', 'a longer text'], 'same.txt': ['same', 'same', 'same'] };
  for (const [name, [ofA, ofB]] of Object.entries(files)) {
    await hand(homeA, name, ofA, when);
    await hand(homeB, name, ofB, when);
  }
  const b = await startB();
  await pass(a);
  for (const [name, [, , stays]] of Object.entries(files)) {
    await until(async () => (await read(homeA, name)) === stays && (await read(homeB, name)) === stays, { what: `${name}: ${await read(homeA, name)} | ${await read(homeB, name)}\n${a.log()}\n${b.log()}`, timeout: 20_000 });
  }
  await pass(a);
  await wait(2_000);
  const trash = async (name) => [await trashed(homeA, name), await trashed(homeB, name)];
  assert.deepEqual(await trash('a-wins.txt'), [[], [low]]);
  assert.deepEqual(await trash('b-wins.txt'), [[low], []]);
  assert.deepEqual(await trash('longer.txt'), [['short'], []]);
  assert.deepEqual(await trash('same.txt'), [[], []]);
});

test('a deleted file comes back from the trash, on every agent that had it', { timeout: 60_000 }, async (t) => {
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-trash', STUDIO_NAME: 'a' } });
  const b = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-trash', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint } });
  const at = (hub, rel) => path.join(hub.home, 'files', 'shared', rel);
  const when = new Date(Math.floor(Date.now() / 1000 - 60) * 1000);
  const put = async (hub, rel, bytes) => {
    await fsp.mkdir(path.dirname(at(hub, rel)), { recursive: true });
    await fsp.writeFile(at(hub, rel), bytes);
    await fsp.utimes(at(hub, rel), when, when);
  };
  const send = async (rel, method, body, headers = {}) => {
    const r = await fetch(`${b.base}/files/shared/${rel}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body && { body: JSON.stringify(body) }) });
    return { status: r.status, ...(await r.json()) };
  };
  for (const hub of [a, b]) await put(hub, 'clips/one.txt', 'one');
  await put(a, 'clips/only-a.txt', 'a');
  await until(async () => (await (await fetch(`${b.base}/files/shared/clips/`)).json()).entries.length === 2, { what: 'b lists a', timeout: 15_000 });

  const gone = await send('clips/one.txt', 'DELETE');
  assert.deepEqual([gone.agents, fs.existsSync(at(a, 'clips/one.txt')), fs.existsSync(at(b, 'clips/one.txt'))], [['a'], false, false]);
  assert.equal((await (await fetch(`${b.base}/files/shared/`)).json()).entries.some((e) => e.name === '.trash'), false);
  assert.notEqual((await fetch(`${b.base}/files/shared/.trash/${gone.trash}/clips/one.txt`)).status, 200);
  await put(b, 'clips/one.txt', 'another');
  assert.equal((await send('clips/one.txt', 'PATCH', { restore: gone.trash })).status, 409, 'never over another file');
  await send('clips/one.txt', 'DELETE');
  const back = await send('clips/one.txt', 'PATCH', { restore: gone.trash });
  assert.deepEqual([back.status, back.agents], [200, ['a']]);
  for (const hub of [a, b]) assert.deepEqual([await fsp.readFile(at(hub, 'clips/one.txt'), 'utf8'), (await fsp.stat(at(hub, 'clips/one.txt'))).mtimeMs], ['one', when.getTime()]);
  assert.equal((await send('clips/one.txt', 'PATCH', { restore: '../..' })).status, 400);

  // Only the version that was meant; the ETag of the reply is the file's.
  assert.equal((await send('clips/one.txt', 'DELETE', null, { 'if-match': 'W/"1-1"' })).status, 412);
  const again = await send('clips/one.txt', 'DELETE', null, { 'if-match': back.etag });
  assert.equal(again.status, 200);
  assert.equal((await send('clips/one.txt', 'PATCH', { restore: gone.trash })).status, 404, 'that one was given back already');

  // One that only another agent has, and a folder with what is in it.
  const theirs = await send('clips/only-a.txt', 'DELETE');
  assert.deepEqual([theirs.agents, fs.existsSync(at(a, 'clips/only-a.txt'))], [['a'], false]);
  assert.deepEqual((await send('clips/only-a.txt', 'PATCH', { restore: theirs.trash })).agents, ['a']);
  assert.equal(await fsp.readFile(at(a, 'clips/only-a.txt'), 'utf8'), 'a');
  await put(b, 'set/deep/x.txt', 'x');
  const folder = await send('set', 'DELETE');
  assert.ok(!fs.existsSync(at(b, 'set')));
  assert.equal((await send('set', 'PATCH', { restore: folder.trash })).status, 200);
  assert.equal(await fsp.readFile(at(b, 'set/deep/x.txt'), 'utf8'), 'x');
});

test('a pull keeps the reserve free: what does not fit is left out and said once', { timeout: 60_000 }, async (t) => {
  const a = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-pull-space', STUDIO_NAME: 'a' } });
  // b keeps more free than any disk has: nothing fits.
  const b = await startHub(t, { env: { STUDIO_NAMESPACE: 'show-pull-space', STUDIO_NAME: 'b', ZENOH_CONNECT: a.endpoint, STUDIO_FILES_RESERVE_MB: String(1024 ** 3) } });
  const at = (hub, rel) => path.join(hub.home, 'files', rel);
  const old = new Date(Date.now() - 60_000);
  for (const name of ['one.ts', 'two.ts']) {
    await fsp.mkdir(path.dirname(at(a, `shared/big/${name}`)), { recursive: true });
    await fsp.writeFile(at(a, `shared/big/${name}`), Buffer.alloc(1000));
    await fsp.utimes(at(a, `shared/big/${name}`), old, old);
  }
  const events = [];
  b.bus.subscribe('event/shared/pull', (e) => events.push(e));
  await until(async () => (await (await fetch(`${b.base}/files/shared/big/`)).json()).entries.length === 2, { what: 'b lists a', timeout: 15_000 });
  await b.bus.kv.put('config/files', { pull: [{ folder: 'shared/big', hosts: ['b'] }] });
  await until(() => events.length > 0, { what: `the no-space event\n${b.log()}`, timeout: 15_000 });
  assert.equal(events[0].code, 'no-space');
  assert.equal(events[0].level, 'warn');
  assert.deepEqual([events[0].data.folder, events[0].data.agent, events[0].data.files, events[0].data.bytes], ['shared/big', 'b', 2, 2000]);
  assert.ok(!fs.existsSync(at(b, 'shared/big/one.ts')) && !fs.existsSync(at(b, 'shared/big/two.ts')), 'nothing was copied');
  // Another pass that finds the same shortfall says nothing new.
  await b.bus.kv.put('config/files', { pull: [{ folder: 'shared/big', hosts: ['b'] }], at: 1 });
  await wait(2_000);
  assert.equal(events.length, 1, 'said once');
});
