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
import { BusClient } from '../../../public/bus-client.js';
import { freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { writeState } from '../../../test/helpers/state.mjs';
import { readRundown, writeRundown } from '../store.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));



async function startHub({ prepare = null, env = () => ({}) } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-rundown-'));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await prepare?.(home);
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
      STUDIO_MDNS: '0',
      STUDIO_ROOT: ROOT,
      STUDIO_HOME: home,
      ...env(home),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test('rundown: GO fires actions, chains auto-continue, rundown.cue takes a cue, back/reset, disabled and errors', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = (key, data, opts) => bus.request(key, data, opts);
  const fired = []; // { key, data }
  const errors = []; // event.rundown.error records
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  // A running backend serves its declared commands (stations list them from the manifest + ext.<id>).
  await until(async () => (await bus.kv.fetch(`ext/lyrics/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'the lyrics backend' });
  // A publish is a stream (an @ chunk); fired keys are recorded without it.
  bus.subscribe('probe/@fire/**', (data, key) => fired.push({ key: key.replace('/@fire/', '/'), data }));
  bus.subscribe('event/rundown/error', (e) => errors.push(e));

  // The cue list, in the address grammar (format 2): one cue per mechanism under test.
  await writeRundown(bus.kv, {
    id: 'show',
    name: 'Show',
    items: [
      {
        id: 'cue-a',
        title: 'A',
        actions: [
          { address: 'rundown/probe', value: 'written' }, // a parameter write (KV)
          { address: '$bus.probe/@fire/a', value: 1 }, // a publish
          { address: '$command.lyrics.clear' }, // a command of another extension (a request, awaited)
          { address: '', value: null }, // an action still being written: skipped
        ],
      },
      { id: 'cue-b', title: 'B', actions: [{ address: '$bus.probe/@fire/b' }], continue: 'follow', postWait: 1000 },
      { id: 'cue-c', title: 'C', actions: [{ address: '$bus.probe/@fire/c', value: { n: 3 } }] },
      { id: 'cue-d', title: 'D', enabled: false, actions: [{ address: '$bus.probe/@fire/d' }] },
      { id: 'cue-e', title: 'E', actions: [{ address: '$bus.probe/@fire/e' }] },
      {
        id: 'cue-x',
        title: 'X',
        actions: [
          { address: 'bad key', value: 1 },
          { address: '$command.nobody.here' },
          { op: 'delete', key: 'probe/@fire/gone' }, // a delete sample on a stream key: no error
          { address: '$bus.probe/@fire/x2', value: 2 },
        ],
      },
    ],
  });
  await bus.kv.put('rundown/active', 'show');

  const live = () => bus.kv.fetch('rundown/live');
  const count = (key) => fired.filter((f) => f.key === key).length;
  const go = () => bus.request('rundown/@command/go'); // the command replies once the cue has fired

  // GO → cue-a: the parameter write, the publish and the command all happened, playhead on cue-a.
  // (Lyrics refuses a verse with no song loaded: the owner's handler is the answer, nothing is written.)
  await assert.rejects(bus.kv.put('lyrics/index', 5), (err) => err.code === 'invalid' && /no song/.test(err.message));
  assert.notEqual(await bus.kv.fetch('lyrics/index'), -1);
  await go();
  const first = await live();
  assert.equal(first?.cue, 'cue-a');
  assert.equal(first.followAt, 0, 'a manual cue publishes no follow schedule');
  assert.equal(first.followDuration, 0);
  assert.equal(await bus.kv.fetch('rundown/probe'), 'written');
  assert.equal(await bus.kv.fetch('lyrics/index'), -1, 'the lyrics clear command moved its parameter');
  assert.equal(count('probe/a'), 1);
  await until(() => fired.find((f) => f.key === 'probe/a')?.data === 1, { what: 'probe/a payload' });
  assert.equal((await live()).index, 0);
  assert.equal((await live()).list, 'show');

  // GO → cue-b; the live record publishes the scheduled follow (hub clock), then the chain fires cue-c.
  await go();
  assert.equal((await live())?.cue, 'cue-b');
  const scheduled = await until(
    async () => {
      const rec = await live();
      return rec?.cue === 'cue-b' && rec.followAt > 0 ? rec : null;
    },
    { what: 'the follow schedule in rundown.live' },
  );
  assert.equal(scheduled.followDuration, 1000, 'the wait is the published schedule duration');
  const remaining = scheduled.followAt - bus.now();
  assert.ok(remaining > 0 && remaining <= 1100, `the follow deadline is ahead of the hub clock (${remaining} ms left)`);
  await until(() => count('probe/b') === 1, { what: 'probe/b' });
  assert.ok(fired.find((f) => f.key === 'probe/b')?.data == null, 'no payload arrives as null');
  await until(
    async () => {
      const rec = await live();
      return rec?.cue === 'cue-c' && rec.followAt === 0 && rec.followDuration === 0 ? rec : null;
    },
    { timeout: 5000, what: 'the chain to fire cue-c and clear its schedule' },
  );
  await until(() => count('probe/c') === 1, { what: 'probe/c' });
  assert.deepEqual(fired.find((f) => f.key === 'probe/c')?.data, { n: 3 });

  // GO → skips the disabled cue-d, fires cue-e.
  await go();
  assert.equal((await live())?.cue, 'cue-e');
  assert.equal(count('probe/d'), 0);

  // GO → cue-x: the invalid address and the command nobody serves are events, the next action still fires.
  await go();
  assert.equal((await live())?.cue, 'cue-x');
  await until(() => count('probe/x2') === 1, { what: 'probe/x2 after the failed actions' });
  await until(() => errors.length >= 2, { what: 'events for the two bad actions' });
  assert.deepEqual(
    errors.map((e) => [e.level, e.address]),
    [
      ['error', 'bad key'],
      ['error', 'nobody/@command/here'],
    ],
  );

  // GO at the end: nothing happens, no error.
  await go();
  await wait(300);
  assert.equal((await live()).cue, 'cue-x');
  assert.equal(errors.length, 2);

  // Writing rundown.cue takes that cue — even a disabled one; back steps the playhead without firing.
  await bus.kv.put('rundown/cue', 'cue-d');
  await until(async () => (await live())?.cue === 'cue-d', { what: 'rundown/cue to take the disabled cue' });
  await until(() => count('probe/d') === 1, { what: 'probe/d' });
  // A write is a take: the same id again fires it again.
  await bus.kv.put('rundown/cue', 'cue-d');
  await until(() => count('probe/d') === 2, { what: 'the repeated take' });
  await bus.request('rundown/@command/back');
  assert.equal((await live())?.cue, 'cue-c');
  const firedBefore = fired.length;
  for (let i = 0; i < 4; i++) await bus.request('rundown/@command/back');
  assert.equal((await live())?.cue, null);
  assert.equal((await live()).index, -1);
  await wait(300);
  assert.equal(fired.length, firedBefore, 'back never fires');

  // A manual command cancels a pending chain: GO to cue-b, back immediately, cue-c never fires.
  await go();
  await go();
  assert.equal((await live())?.cue, 'cue-b');
  const probeC = count('probe/c');
  await bus.request('rundown/@command/back');
  await until(
    async () => {
      const rec = await live();
      return rec?.cue === 'cue-a' && rec.followAt === 0 && rec.followDuration === 0 ? rec : null;
    },
    { what: 'the cancelled follow schedule to clear' },
  );
  await wait(1200);
  assert.equal(count('probe/c'), probeC, 'the cancelled chain did not fire');

  // Taking an unknown cue is refused without moving the playhead (the reply is the report).
  await assert.rejects(bus.kv.put('rundown/cue', 'nope'), (err) => err.code === 'invalid' && /unknown cue/.test(err.message));
  assert.equal((await live()).cue, 'cue-a');

  // A scheduled GO (startAt, the hub clock) fires at that instant, not on arrival, and replies once it has.
  const at = bus.now() + 500;
  await bus.request('rundown/@command/go', null, { parameters: `startAt=${at}`, timeout: 5000 });
  assert.ok(bus.now() >= at - 5, `the scheduled GO replied ${Math.round(at - bus.now())} ms early`);
  assert.equal((await live())?.cue, 'cue-b');
  await assert.rejects(bus.request('rundown/@command/go', null, { parameters: `startAt=${bus.now() + 600_000}` }), (err) => err.code === 'invalid');
  assert.equal((await live())?.cue, 'cue-b', 'a refused schedule moves nothing');

  // Reset; the engine registered its commands (GO has Space and g by default) and serves them.
  await bus.request('rundown/@command/reset');
  const resetLive = await live();
  assert.equal(resetLive?.cue, null);
  assert.equal(resetLive.followAt, 0);
  assert.equal(resetLive.followDuration, 0);
  const manifest = (await bus.kv.fetch('catalog/rundown')).manifest;
  assert.deepEqual(manifest.commands.go.keys, ['space', 'g'], 'the declaration is the manifest');
  assert.equal(manifest.commands.jump, undefined, 'firing a cue is the rundown.cue parameter, not a command');
  assert.ok(!(await bus.kv.keys('rundown/**')).some((k) => k.includes('/@')), 'nothing about commands is copied into KV');
  // A GO with no rundown selected fails as a request, so the operator sees it.
  await bus.kv.put('rundown/active', '');
  await assert.rejects(go(), /no rundown is selected/);
  await bus.kv.put('rundown/active', 'show');

  // The hub resolves panels/<id>.js into the served manifest (with their icons), so the shell can offer them.
  const panels = Object.fromEntries(manifest.panels.map((p) => [p.id, p]));
  assert.equal(panels.rundown?.module, 'panels/rundown.js', 'Rundown panel discovered');
  assert.equal(panels.cue, undefined, 'the cue editor is an Inspector contribution, not a panel');
  assert.deepEqual(manifest.contributes['shell.inspector'].cue, { kinds: ['rundown.cue'], module: 'inspect/cue.js' });
  assert.ok(panels.rundown.icon, 'the icon is read from the module');
  assert.equal(panels.rundown.role, 'sequence', 'the role is read from the module');
  assert.deepEqual(manifest.locales, ['en', 'sk']);
  // Stations cache modules by the catalog hash, a fingerprint of the folder: the same files give the same hash.
  assert.match((await bus.kv.fetch('catalog/rundown')).hash, /^[0-9a-f]{16}$/, 'the catalog carries the fingerprint');
  assert.deepEqual(await bus.kv.keys('panel/**'), [], 'nothing about panels is copied into KV');
});

test('GO: a cue starts at one instant; a slow or silent extension holds up only its own actions, not the next GO', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  for (const id of ['rundown', 'lyrics', 'media']) await until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: id });
  const fired = new Map(); // key → show ms it arrived
  const asked = []; // the parameters the two commands were asked with
  const errors = [];
  bus.subscribe('*/@fire/*', (_data, key) => fired.set(key, bus.now()));
  bus.subscribe('event/rundown/error', (e) => errors.push(e.address));
  await bus.serve('slow/@command/wait', (_arg, _key, { parameters }) => (asked.push(parameters), wait(700))).ready;
  await bus.serve('silent/@command/wait', () => new Promise(() => {})).ready;
  bus.announce();
  const put = (key) => ({ op: 'put', key, value: 1 });
  await writeRundown(bus.kv, {
    id: 'together',
    name: 'Together',
    items: [
      { id: 'c-sync', actions: [{ op: 'set', key: 'lyrics/blank', value: true }, { op: 'set', key: 'media/program/volume', value: 40 }, put('light/@fire/sync'), { op: 'set', key: 'timer/probe', value: 1 }] },
      { id: 'c-stuck', actions: [{ op: 'get', key: 'silent/@command/wait' }, { op: 'get', key: 'slow/@command/wait' }, put('slow/@fire/after'), put('light/@fire/stuck')] },
      { id: 'c-next', actions: [put('light/@fire/next'), put('silent/@fire/next')] },
      { id: 'c-one', actions: [{ op: 'get', key: 'slow/@command/wait' }], continue: 'follow', postWait: 0 },
      { id: 'c-chained', actions: [put('light/@fire/chained')] },
    ],
  });
  await bus.kv.put('rundown/active', 'together');
  const stamps = new Map(); // key → its write's timestamp (show ms)
  for (const key of ['lyrics/blank', 'media/program/volume']) await bus.kv.watch(key, (_k, value, { updated, initial }) => {
      if (initial || value == null) return;
      stamps.set(key, updated);
      fired.set(key, bus.now());
    }).ready;
  const go = () => bus.request('rundown/@command/go', null, { timeout: 8000 });

  // One instant: every owner applies at it (its writes are stamped from it on; params.test.mjs has the exact rule).
  let t0 = bus.now();
  await go();
  await until(() => stamps.size === 2 && fired.has('light/@fire/sync'), { what: 'the synced cue' });
  const at = Math.min(...stamps.values());
  assert.ok(at >= t0 + 20 && at < t0 + 200, `a lead after GO (${Math.round(at - t0)} ms)`);
  // What one observer sees: two owners' writes and a message (each process has its own estimate of the clock).
  const seen = ['lyrics/blank', 'media/program/volume', 'light/@fire/sync'].map((key) => fired.get(key));
  const spread = Math.max(...seen) - Math.min(...seen);
  t.diagnostic(`the cue's effects arrive within ${spread.toFixed(1)} ms of each other`);
  assert.ok(spread < 50, `the cue lands as one (${spread.toFixed(1)} ms apart)`);
  assert.equal(await bus.kv.fetch('timer/probe'), 1, 'and a document');

  // A silent extension: the rest of the cue goes on, GO answers, and the next GO is not held up.
  t0 = bus.now();
  await go();
  const replied = bus.now() - t0;
  assert.ok(replied >= 900 && replied < 2000, `GO answers without waiting out a silent extension (${Math.round(replied)} ms)`);
  assert.ok(fired.get('light/@fire/stuck') - t0 < 300, 'another extension goes at once');
  assert.match(asked[0], /^startAt=\d+(\.\d+)?$/, 'a command of a cue for several extensions is sent ahead');
  assert.ok(fired.get('slow/@fire/after') - t0 >= 700, "an extension's own actions stay in order");
  t0 = bus.now();
  const second = go();
  await until(() => fired.has('light/@fire/next'), { what: 'the next cue', interval: 10 });
  assert.ok(fired.get('light/@fire/next') - t0 < 300, `the next GO fires while an extension is silent (${Math.round(fired.get('light/@fire/next') - t0)} ms)`);
  assert.equal((await bus.kv.fetch('rundown/live')).cue, 'c-next', 'and the playhead is on it');
  assert.ok(!fired.has('silent/@fire/next'), 'the silent extension takes its next action after its last');
  await second;
  await until(() => fired.has('silent/@fire/next'), { what: 'the action behind the silent one' });
  assert.deepEqual(errors, ['silent/@command/wait']);

  // One extension: no lead, so nothing is scheduled. An automatic continue waits for its cue to finish.
  t0 = bus.now();
  await go();
  assert.equal(asked[1] ?? '', '');
  await until(() => fired.has('light/@fire/chained'), { what: 'the chained cue' });
  assert.ok(fired.get('light/@fire/chained') - t0 >= 700, 'the next cue follows once this one is done');
});

test('rundown.add: another panel adds a cue with no Rundown panel open, built from the contributed cue items', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  const manifest = (await bus.kv.fetch('catalog/rundown')).manifest;
  assert.deepEqual(manifest.contributes['shell.cueTarget'], { rundown: { request: 'rundown/@add' } }, 'the shell finds the request in the manifest');

  await writeRundown(bus.kv, { id: 'prep', name: 'Prep', items: [{ id: 'c-first', title: 'First', actions: [] }] });
  await bus.kv.put('rundown/active', 'prep');
  // The Bible's verse item: its value fills the item's empty action.
  const a = await bus.request('rundown/@add', { item: 'bible.verse', value: 'jn 3,16-18', title: 'Ján 3,16-18' });
  assert.equal(a.rundown, 'Prep');
  assert.equal(a.title, 'Ján 3,16-18');
  // Inserted at a position; the payload's own actions replace the item's.
  const b = await bus.request('rundown/@add', { item: 'bible.verse', at: 0, actions: [{ address: 'bible/ref', value: 'ps 23' }] });
  const list = await readRundown(bus.kv, 'prep');
  assert.deepEqual(list.items.map((c) => c.id), [b.id, 'c-first', a.id]);
  const { order, ...third } = list.items[2];
  assert.deepEqual(third, { id: a.id, title: 'Ján 3,16-18', actions: [{ op: 'set', key: 'bible/ref', value: 'jn 3,16-18' }] });
  assert.ok(list.items[0].order < list.items[1].order && list.items[1].order < order, 'each cue is a key of its own, placed by its order');
  // One key per cue: a cue of a list that does not exist is refused; a deleted list takes its cues along.
  await assert.rejects(bus.kv.put('rundown/list/nope/cues/c-1', { order: 1, actions: [] }), (err) => err.code === 'not-found');
  await bus.kv.put(`rundown/list/prep/cues/${a.id}`, { title: 'Renamed' }, { merge: true });
  assert.equal((await readRundown(bus.kv, 'prep')).items[2].title, 'Renamed', 'a merge changes the fields it names');
  assert.deepEqual((await readRundown(bus.kv, 'prep')).items[2].actions, third.actions);
  assert.deepEqual(list.items[0].actions, [{ op: 'set', key: 'bible/ref', value: 'ps 23' }]);
  // An item no running extension contributes, and no rundown selected, are errors the shell toasts.
  await assert.rejects(bus.request('rundown/@add', { item: 'nobody.here', value: 1 }), /no cue item/);
  await bus.kv.put('rundown/active', '');
  await assert.rejects(bus.request('rundown/@add', { item: 'bible.verse', value: 'jn 1' }), /no rundown is selected/);
  await bus.kv.delete('rundown/list/prep');
  await until(async () => (await bus.kv.keys('rundown/list/prep/cues/*')).length === 0, { what: 'the cues of a deleted list gone' });
});

test('rundown files: lists live in files/rundown, at-end cues keep time, a looping list wraps, playlists are made', { timeout: 60_000 }, async (t) => {
  const { parseRundown, serializeRundown } = await import('../../../public/rundown-format.js');
  const hub = await startHub({
    async prepare(home) {
      // A file from before the start, and a list only the persisted KV still has (from before files): both come in.
      await fsp.mkdir(path.join(home, 'files', 'rundown'), { recursive: true });
      await fsp.writeFile(path.join(home, 'files', 'rundown', 'pre.rundown.json'), serializeRundown({ id: 'pre', name: 'From a file', items: [{ id: 'c-1', actions: [{ address: '$bus.probe/@fire/pre' }] }] }));
      await writeState(home, { 'rundown/list/old': { name: 'Old' } });
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const fired = [];
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch(`ext/rundown/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  bus.subscribe('probe/@fire/**', (data, key) => fired.push({ key: key.replace('/@fire/', '/'), at: bus.now() }));
  const dir = path.join(hub.home, 'files', 'rundown');
  const onDisk = async (id) => parseRundown(await fsp.readFile(path.join(dir, `${id}.rundown.json`), 'utf8').catch(() => ''));

  assert.equal((await bus.kv.fetch('rundown/list/pre'))?.name, 'From a file', 'a file is loaded at start');
  await until(async () => (await onDisk('old'))?.name === 'Old', { what: 'a KV-only list written out' });

  // An edit is written to the file; an upload is loaded; a deletion removes the file.
  await bus.kv.put('rundown/list/pre', { name: 'Renamed', loop: true });
  await until(async () => (await onDisk('pre'))?.name === 'Renamed', { what: 'the edit in the file' });
  const text = serializeRundown({ id: 'up', name: 'Uploaded', items: [{ id: 'c-u', actions: [{ address: '$bus.probe/@fire/up' }] }] });
  assert.ok((await fetch(`http://127.0.0.1:${hub.port}/files/rundown/up.rundown.json`, { method: 'PUT', body: text, headers: { 'content-type': 'application/json' } })).ok);
  await until(async () => (await bus.kv.fetch('rundown/list/up'))?.name === 'Uploaded', { what: 'the upload in KV' });
  await bus.kv.delete('rundown/list/old');
  await until(() => !fs.existsSync(path.join(dir, 'old.rundown.json')), { what: 'the file of a deleted list removed' });

  // "At its end" cues follow on their own length, timed from when each was due; a looping list wraps.
  await writeRundown(bus.kv, {
    id: 'loop',
    name: 'Loop',
    loop: true,
    items: [
      { id: 'c-a', actions: [{ address: '$bus.probe/@fire/a' }], continue: 'end', duration: 0.4 },
      { id: 'c-b', actions: [{ address: '$bus.probe/@fire/b' }], continue: 'end', duration: 0.4 },
      { id: 'c-c', enabled: false, actions: [{ address: '$bus.probe/@fire/c' }] },
    ],
  });
  await bus.kv.put('rundown/active', 'loop');
  await bus.request('rundown/@command/go');
  const start = (await bus.kv.fetch('rundown/live')).followAt - 400;
  await until(() => fired.filter((f) => f.key.startsWith('probe/')).length >= 5, { what: 'two rounds of the loop' });
  await bus.request('rundown/@command/reset');
  const seq = fired.map((f) => f.key).slice(0, 5);
  assert.deepEqual(seq, ['probe/a', 'probe/b', 'probe/a', 'probe/b', 'probe/a'], 'a, b, then round again (the disabled cue is skipped)');
  fired.slice(0, 5).forEach((f, i) => assert.ok(Math.abs(f.at - (start + i * 400)) < 150, `cue ${i + 1} on time (${Math.round(f.at - start)} ms, due ${i * 400})`));

  // rundown.create: a playlist of media cues, its file there before the reply; rundown.suggest finds it.
  const made = await bus.request('rundown/@create', { name: 'Zq Slides', loop: true, transition: 'dip', cues: [{ item: 'bible.verse', value: 'jn 1', continue: 'end', duration: 8 }] });
  assert.equal(made.n, 1);
  assert.equal(made.url, `/files/rundown/${made.id}.rundown.json`);
  const file = await onDisk(made.id);
  assert.deepEqual({ name: file.name, loop: file.loop, transition: file.transition, cue: { ...file.items[0], id: undefined } }, { name: 'Zq Slides', loop: true, transition: 'dip', cue: { id: undefined, actions: [{ op: 'set', key: 'bible/ref', value: 'jn 1' }], continue: 'end', duration: 8 } });
  assert.equal(await bus.kv.fetch('rundown/active'), 'loop', 'a new list is not made the active one');
  // (the hub seeds files/ from the project folder, so a developer's own rundowns may be there too)
  const found = await bus.request('rundown/@suggest', { q: 'zq sli' });
  assert.deepEqual(found.items, [{ value: made.url, label: 'Zq Slides', hint: '1' }]);

  // A file names the media each cue shows, from what the cue items declare (the Media cue's file); the KV record
  // does not carry it. rundown.lists offers the lists with their files, `media: true` only the playlists.
  const listsEvents = [];
  bus.subscribe('event/rundown/lists', () => listsEvents.push(1));
  const pics = await bus.request('rundown/@create', { name: 'Zq Pics', loop: true, cues: [{ item: 'media.media', value: '/files/ograf/media/a.jpg', continue: 'end', duration: 5 }] });
  const picsFile = await until(async () => {
    const f = await onDisk(pics.id);
    return f?.items[0]?.media && f;
  }, { what: 'the media in the file' });
  assert.equal(picsFile.items[0].media, '/files/ograf/media/a.jpg');
  assert.equal((await readRundown(bus.kv, pics.id)).items[0].media, undefined, 'not in the KV record');
  assert.equal((await onDisk(made.id)).items[0].media, undefined, 'a cue that shows no file has none');
  const listed = async (media) => (await bus.request('rundown/@lists', { media })).items.filter((l) => l.name.startsWith('Zq ')).map((l) => `${l.name}:${l.cues}:${l.loop}:${l.url}`);
  assert.deepEqual(await listed(true), [`Zq Pics:1:true:/files/rundown/${pics.id}.rundown.json`]);
  assert.deepEqual(await listed(false), [`Zq Pics:1:true:/files/rundown/${pics.id}.rundown.json`, `Zq Slides:1:true:${made.url}`]);
  await until(() => listsEvents.length > 0, { what: 'event/rundown/lists' });

  // rundown.delete removes a list and its file; the show's active rundown is refused.
  await bus.kv.put('rundown/active', pics.id);
  await assert.rejects(bus.request('rundown/@delete', { id: pics.id }), /show's rundown/);
  await bus.kv.put('rundown/active', 'loop');
  await assert.rejects(bus.request('rundown/@delete', { id: '../x' }), /not a rundown id/);
  assert.deepEqual(await bus.request('rundown/@delete', { id: pics.id }), { id: pics.id });
  assert.equal(await bus.kv.fetch(`rundown/list/${pics.id}`), undefined);
  await until(() => !fs.existsSync(path.join(dir, `${pics.id}.rundown.json`)), { what: 'its file removed' });

  // A rename follows into the cues: a file renamed anywhere (here a rundown file a Playlist cue plays), and the
  // renamed rundown is the same list under its new id.
  const patch = (url, name) => fetch(`http://127.0.0.1:${hub.port}${url}`, { method: 'PATCH', body: JSON.stringify({ name }), headers: { 'content-type': 'application/json' } });
  await writeRundown(bus.kv, { id: 'plays', name: 'Plays', items: [{ id: 'c-p', title: `${made.id}.rundown.json`, actions: [{ address: 'ograf/src/data#playlist', value: `http://127.0.0.1:${hub.port}${made.url}?t=1` }] }] });
  await until(async () => !!(await onDisk('plays')), { what: 'the playing list on disk' });
  assert.ok((await patch(made.url, 'zq-renamed.rundown.json')).ok);
  await until(async () => (await bus.kv.fetch('rundown/list/zq-renamed'))?.name === 'Zq Slides', { what: 'the renamed list under its new id' });
  await until(async () => (await bus.kv.fetch(`rundown/list/${made.id}`)) == null, { what: 'the old id gone' });
  const cue = await until(async () => {
    const c = (await readRundown(bus.kv, 'plays'))?.items[0];
    return c?.actions[0].value.endsWith('/files/rundown/zq-renamed.rundown.json?t=1') && c;
  }, { what: 'the cue follows the rename' });
  assert.equal(cue.title, 'zq-renamed.rundown.json', 'a cue named after the file takes the new name');
  assert.equal(cue.actions[0].value, `http://127.0.0.1:${hub.port}/files/rundown/zq-renamed.rundown.json?t=1`, 'origin and query kept');
});

test('rundown/@check: what each cue would run into is found before GO, and nothing is applied', { timeout: 60_000 }, async (t) => {
  const extension = async (home, id, manifest, backend) => {
    await fsp.mkdir(path.join(home, 'ext', id), { recursive: true });
    await fsp.writeFile(path.join(home, 'ext', id, 'manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', backend: 'backend.js', ...manifest }));
    await fsp.writeFile(path.join(home, 'ext', id, 'backend.js'), backend);
  };
  const hub = await startHub({
    env: (home) => ({ STUDIO_EXT_DIR: path.join(home, 'ext') }),
    prepare: async (home) => {
      for (const id of ['rundown', 'lyrics', 'media']) {
        const from = path.join(ROOT, 'ext', id);
        await fsp.cp(from, path.join(home, 'ext', id), { recursive: true, filter: (src) => !src.startsWith(path.join(from, 'test')) });
      }
      for (const name of ['public', 'sdk', 'package.json']) await fsp.symlink(path.join(ROOT, name), path.join(home, name)); // what the backends import
      await fsp.mkdir(path.join(home, 'files', 'lyrics', 'songs'), { recursive: true });
      await fsp.writeFile(path.join(home, 'files', 'lyrics', 'songs', 'Good.txt'), '[V1]\nGood song\n');
      await fsp.mkdir(path.join(home, 'files', 'media'), { recursive: true });
      await fsp.writeFile(path.join(home, 'files', 'media', 'here now.png'), 'x');
      // One extension contributes a check of its own; the backend of another never comes up.
      await extension(home, 'probe-cable', { contributes: { 'rundown.check': { cable: { request: 'probe-cable/{agent}/@check' } } } }, "export function activate({ bus }) { bus.serve('probe-cable/*/@check', (_arg, key) => [{ code: 'cable', port: 3, key }]); }");
      await extension(home, 'probe-dead', {}, "export function activate() { throw new Error('no licence'); }");
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  const running = async (id) => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`).catch(() => null))?.status === 'running';
  for (const id of ['rundown', 'lyrics', 'media', 'probe-cable']) await until(() => running(id), { timeout: 15_000, what: `${id} running` });

  const set = (key, value) => ({ op: 'set', key, value });
  const published = [];
  bus.subscribe('probe/@fire/**', (_data, key) => published.push(key));
  await writeRundown(bus.kv, {
    id: 'show',
    name: 'Show',
    items: [
      { id: 'good', actions: [set('lyrics/song', 'Good.txt'), set('lyrics/index', 0), { op: 'get', key: 'lyrics/@command/clear' }, { op: 'put', key: 'probe/@fire/a', value: '/files/media/here%20now.png' }] },
      { id: 'song-gone', actions: [set('lyrics/song', 'Gone.txt')] },
      { id: 'song-empty', actions: [set('lyrics/song', '')] },
      { id: 'file-gone', actions: [{ op: 'put', key: 'probe/@fire/b', value: { deep: ['/files/media/not%20here.mp4'] } }] },
      { id: 'channel-gone', actions: [set('media/nope/file', '/files/media/here%20now.png')] },
      { id: 'command-gone', actions: [{ op: 'get', key: 'lyrics/@command/nope' }, set('lyrics/index', 1)] },
      { id: 'nobody', actions: [set('nobody/level', 1), set('nobody/mute', true)] },
      { id: 'goto', actions: [set('rundown/cue', 'good')] },
      { id: 'goto-gone', actions: [set('rundown/cue', 'gone')] },
      { id: 'off', enabled: false, actions: [set('lyrics/song', 'Gone.txt')] },
      { id: 'note', actions: [] },
    ],
  });
  await bus.kv.put('rundown/active', 'show');
  /** Everything the cues' owners hold. */
  const shown = async () => Object.fromEntries((await Promise.all(['lyrics', 'media', 'rundown', 'nobody'].map((d) => bus.kv.fetchAll(`${d}/**`)))).flatMap((m) => [...m]));
  const before = await shown();

  const res = await bus.request('rundown/@check', null, { timeout: 20_000 });
  assert.equal(res.list, 'show');
  assert.equal(res.checked, 10, 'the disabled cue is not asked about');
  assert.deepEqual(
    res.cues.map(({ cue, address, code }) => [cue, address, code]),
    [
      ['song-gone', 'lyrics/song', 'invalid'],
      ['song-empty', 'lyrics/song', 'empty'],
      ['file-gone', 'probe/@fire/b', 'file-missing'],
      ['channel-gone', 'media/nope/file', 'invalid'],
      ['command-gone', 'lyrics/@command/nope', 'not-found'],
      ['nobody', 'nobody/level', 'offline'],
      ['nobody', 'nobody/mute', 'offline'],
      ['goto-gone', 'rundown/cue', 'invalid'],
    ],
  );
  assert.equal(res.cues.find((p) => p.cue === 'file-gone').file, 'media/not here.mp4');
  assert.match(res.cues.find((p) => p.cue === 'song-gone').message, /Gone\.txt/);
  const { name } = bus.server;
  assert.deepEqual(res.show.filter((p) => p.extension === 'probe-cable'), [{ extension: 'probe-cable', code: 'cable', port: 3, key: `probe-cable/${name}/@check` }]);
  assert.ok(res.show.some((p) => p.code === 'not-running' && p.about === 'probe-dead' && p.machine === name), JSON.stringify(res.show));

  // Nothing went on air, nothing was written.
  assert.deepEqual(published, []);
  assert.deepEqual(await shown(), before);
  await assert.rejects(bus.request('rundown/@check', { list: 'nope' }), (err) => err.code === 'not-found');
});
