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

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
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

async function startHub({ prepare = null } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-rundown-'));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await prepare?.(home);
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
      LYRICS_ROOT: path.join(home, 'lenverse'),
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

test('rundown: GO fires actions, chains auto-continue, rundown.cue takes a cue, back/reset, disabled and errors', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = (subject, data, opts) => bus.request(subject, data, opts);
  const fired = []; // { subject, data }
  const errors = []; // event.rundown.error records
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext.rundown').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  // A running backend serves its declared commands (stations list them from the manifest + ext.<id>).
  await until(async () => (await bus.kv.fetch('ext.lyrics').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'the lyrics backend' });
  bus.subscribe('probe.>', (data, subject) => fired.push({ subject, data }));
  bus.subscribe('event.rundown.error', (e) => errors.push(e));

  // The cue list, in the address grammar (format 2): one cue per mechanism under test.
  await bus.kv.put('rundown.list.show', {
    id: 'show',
    name: 'Show',
    items: [
      {
        id: 'cue-a',
        title: 'A',
        actions: [
          { address: 'rundown.probe', value: 'written' }, // a parameter write (KV)
          { address: '$bus.probe.a', value: 1 }, // a publish
          { address: '$command.lyrics.clear' }, // a command of another extension (a request, awaited)
          { address: '', value: null }, // an action still being written: skipped
        ],
      },
      { id: 'cue-b', title: 'B', actions: [{ address: '$bus.probe.b' }], continue: 'follow', postWait: 1000 },
      { id: 'cue-c', title: 'C', actions: [{ address: '$bus.probe.c', value: { n: 3 } }] },
      { id: 'cue-d', title: 'D', enabled: false, actions: [{ address: '$bus.probe.d' }] },
      { id: 'cue-e', title: 'E', actions: [{ address: '$bus.probe.e' }] },
      {
        id: 'cue-x',
        title: 'X',
        actions: [
          { address: 'bad subject', value: 1 },
          { address: '$command.nobody.here' },
          { address: '$bus.probe.x2', value: 2 },
        ],
      },
    ],
  });
  await bus.kv.put('rundown.active', 'show');

  const live = () => bus.kv.fetch('rundown.live');
  const count = (subject) => fired.filter((f) => f.subject === subject).length;
  const go = () => bus.request('command.rundown.go'); // the command replies once the cue has fired

  // GO → cue-a: the parameter write, the publish and the command all happened, playhead on cue-a.
  await bus.kv.put('lyrics.index', 5);
  await go();
  const first = await live();
  assert.equal(first?.cue, 'cue-a');
  assert.equal(first.followAt, 0, 'a manual cue publishes no follow schedule');
  assert.equal(first.followDuration, 0);
  assert.equal(await bus.kv.fetch('rundown.probe'), 'written');
  assert.equal(await bus.kv.fetch('lyrics.index'), -1, 'the lyrics clear command moved its parameter');
  assert.equal(count('probe.a'), 1);
  await until(() => fired.find((f) => f.subject === 'probe.a')?.data === 1, { what: 'probe.a payload' });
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
  await until(() => count('probe.b') === 1, { what: 'probe.b' });
  assert.ok(fired.find((f) => f.subject === 'probe.b')?.data == null, 'no payload arrives as null');
  await until(
    async () => {
      const rec = await live();
      return rec?.cue === 'cue-c' && rec.followAt === 0 && rec.followDuration === 0 ? rec : null;
    },
    { timeout: 5000, what: 'the chain to fire cue-c and clear its schedule' },
  );
  await until(() => count('probe.c') === 1, { what: 'probe.c' });
  assert.deepEqual(fired.find((f) => f.subject === 'probe.c')?.data, { n: 3 });

  // GO → skips the disabled cue-d, fires cue-e.
  await go();
  assert.equal((await live())?.cue, 'cue-e');
  assert.equal(count('probe.d'), 0);

  // GO → cue-x: the invalid address and the command nobody serves are events, the next action still fires.
  await go();
  assert.equal((await live())?.cue, 'cue-x');
  await until(() => count('probe.x2') === 1, { what: 'probe.x2 after the failed actions' });
  await until(() => errors.length >= 2, { what: 'events for the two bad actions' });
  assert.deepEqual(
    errors.map((e) => [e.level, e.address]),
    [
      ['error', 'bad subject'],
      ['error', '$command.nobody.here'],
    ],
  );

  // GO at the end: nothing happens, no error.
  await go();
  await wait(300);
  assert.equal((await live()).cue, 'cue-x');
  assert.equal(errors.length, 2);

  // Writing rundown.cue takes that cue — even a disabled one; back steps the playhead without firing.
  await bus.kv.put('rundown.cue', 'cue-d');
  await until(async () => (await live())?.cue === 'cue-d', { what: 'rundown.cue to take the disabled cue' });
  await until(() => count('probe.d') === 1, { what: 'probe.d' });
  // A write is a take: the same id again fires it again.
  await bus.kv.put('rundown.cue', 'cue-d');
  await until(() => count('probe.d') === 2, { what: 'the repeated take' });
  await bus.request('command.rundown.back');
  assert.equal((await live())?.cue, 'cue-c');
  const firedBefore = fired.length;
  for (let i = 0; i < 4; i++) await bus.request('command.rundown.back');
  assert.equal((await live())?.cue, null);
  assert.equal((await live()).index, -1);
  await wait(300);
  assert.equal(fired.length, firedBefore, 'back never fires');

  // A manual command cancels a pending chain: GO to cue-b, back immediately, cue-c never fires.
  await go();
  await go();
  assert.equal((await live())?.cue, 'cue-b');
  const probeC = count('probe.c');
  await bus.request('command.rundown.back');
  await until(
    async () => {
      const rec = await live();
      return rec?.cue === 'cue-a' && rec.followAt === 0 && rec.followDuration === 0 ? rec : null;
    },
    { what: 'the cancelled follow schedule to clear' },
  );
  await wait(1200);
  assert.equal(count('probe.c'), probeC, 'the cancelled chain did not fire');

  // Taking an unknown cue fails without moving the playhead (the event names the parameter).
  await bus.kv.put('rundown.cue', 'nope');
  await until(() => errors.length >= 3, { what: 'the event for the unknown cue' });
  assert.match(errors[2].message, /unknown cue/);
  assert.equal(errors[2].address, 'rundown.cue');
  assert.equal((await live()).cue, 'cue-a');

  // Reset; the engine registered its commands (GO has Space and g by default) and serves them.
  await bus.request('command.rundown.reset');
  const resetLive = await live();
  assert.equal(resetLive?.cue, null);
  assert.equal(resetLive.followAt, 0);
  assert.equal(resetLive.followDuration, 0);
  const manifest = await (await fetch(`http://127.0.0.1:${hub.port}/ext/rundown/manifest.json`)).json();
  assert.deepEqual(manifest.commands.go.keys, ['space', 'g'], 'the declaration is the manifest');
  assert.equal(manifest.commands.jump, undefined, 'firing a cue is the rundown.cue parameter, not a command');
  assert.deepEqual(await bus.kv.keys('command.>'), [], 'nothing about commands is copied into KV');
  // A GO with no rundown selected fails as a request, so the operator sees it.
  await bus.kv.put('rundown.active', '');
  await assert.rejects(go(), /no rundown is selected/);
  await bus.kv.put('rundown.active', 'show');

  // The hub resolves panels/<id>.js into the served manifest (with their icons), so the shell can offer them.
  const panels = Object.fromEntries(manifest.panels.map((p) => [p.id, p]));
  assert.equal(panels.rundown?.module, 'panels/rundown.js', 'Rundown panel discovered');
  assert.equal(panels.cue, undefined, 'the cue editor is an Inspector contribution, not a panel');
  assert.deepEqual(manifest.contributes['shell.inspector'].cue, { kinds: ['rundown.cue'], module: 'inspect/cue.js' });
  assert.ok(panels.rundown.icon, 'the icon is read from the module');
  assert.equal(panels.rundown.role, 'sequence', 'the role is read from the module');
  assert.deepEqual(manifest.locales, ['en', 'sk']);
  // rev starts at the hub's start time, so it never repeats across hub runs (open stations cache modules by ?rev=).
  assert.ok((await bus.kv.fetch('ext.rundown')).rev > Date.parse('2024-01-01'), 'rev is unique per hub run');
  assert.deepEqual(await bus.kv.keys('panel.>'), [], 'nothing about panels is copied into KV');
});

test('rundown.add: another panel adds a cue with no Rundown panel open, built from the contributed cue items', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext.rundown').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  const manifest = await (await fetch(`http://127.0.0.1:${hub.port}/ext/rundown/manifest.json`)).json();
  assert.deepEqual(manifest.contributes['shell.cueTarget'], { rundown: { request: 'rundown.add' } }, 'the shell finds the request in the manifest');

  await bus.kv.put('rundown.list.prep', { id: 'prep', name: 'Prep', items: [{ id: 'c-first', title: 'First', actions: [] }] });
  await bus.kv.put('rundown.active', 'prep');
  // The Bible's verse item: its value fills the item's empty action.
  const a = await bus.request('rundown.add', { item: 'bible.verse', value: 'jn 3,16-18', title: 'Ján 3,16-18' });
  assert.equal(a.rundown, 'Prep');
  assert.equal(a.title, 'Ján 3,16-18');
  // Inserted at a position; the payload's own actions replace the item's.
  const b = await bus.request('rundown.add', { item: 'bible.verse', at: 0, actions: [{ address: 'bible.ref', value: 'ps 23' }] });
  const list = await bus.kv.fetch('rundown.list.prep');
  assert.deepEqual(list.items.map((c) => c.id), [b.id, 'c-first', a.id]);
  assert.deepEqual(list.items[2], { id: a.id, title: 'Ján 3,16-18', actions: [{ address: 'bible.ref', value: 'jn 3,16-18' }] });
  assert.deepEqual(list.items[0].actions, [{ address: 'bible.ref', value: 'ps 23' }]);
  // An item no running extension contributes, and no rundown selected, are errors the shell toasts.
  await assert.rejects(bus.request('rundown.add', { item: 'nobody.here', value: 1 }), /no cue item/);
  await bus.kv.put('rundown.active', '');
  await assert.rejects(bus.request('rundown.add', { item: 'bible.verse', value: 'jn 1' }), /no rundown is selected/);
});

test('rundown files: lists live in files/rundown, at-end cues keep time, a looping list wraps, playlists are made', { timeout: 60_000 }, async (t) => {
  const { parseRundown, serializeRundown } = await import('../../../public/rundown-format.js');
  const hub = await startHub({
    async prepare(home) {
      // A file from before the start, and a list only the persisted KV still has (from before files): both come in.
      await fsp.mkdir(path.join(home, 'files', 'rundown'), { recursive: true });
      await fsp.writeFile(path.join(home, 'files', 'rundown', 'pre.rundown.json'), serializeRundown({ id: 'pre', name: 'From a file', items: [{ id: 'c-1', actions: [{ address: '$bus.probe.pre' }] }] }));
      await fsp.mkdir(path.join(home, 'data'), { recursive: true });
      await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: { 'rundown.list.old': { id: 'old', name: 'Old', items: [] } } }));
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const fired = [];
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext.rundown').catch(() => null))?.status === 'running', { timeout: 15_000, what: 'rundown engine' });
  bus.subscribe('probe.>', (data, subject) => fired.push({ subject, at: bus.now() }));
  const dir = path.join(hub.home, 'files', 'rundown');
  const onDisk = async (id) => parseRundown(await fsp.readFile(path.join(dir, `${id}.rundown.json`), 'utf8').catch(() => ''));

  assert.equal((await bus.kv.fetch('rundown.list.pre'))?.name, 'From a file', 'a file is loaded at start');
  await until(async () => (await onDisk('old'))?.name === 'Old', { what: 'a KV-only list written out' });

  // An edit is written to the file; an upload is loaded; a deletion removes the file.
  await bus.kv.put('rundown.list.pre', { id: 'pre', name: 'Renamed', loop: true, items: [] });
  await until(async () => (await onDisk('pre'))?.name === 'Renamed', { what: 'the edit in the file' });
  const text = serializeRundown({ id: 'up', name: 'Uploaded', items: [{ id: 'c-u', actions: [{ address: '$bus.probe.up' }] }] });
  assert.ok((await fetch(`http://127.0.0.1:${hub.port}/files/rundown/up.rundown.json`, { method: 'PUT', body: text, headers: { 'content-type': 'application/json' } })).ok);
  await until(async () => (await bus.kv.fetch('rundown.list.up'))?.name === 'Uploaded', { what: 'the upload in KV' });
  await bus.kv.delete('rundown.list.old');
  await until(() => !fs.existsSync(path.join(dir, 'old.rundown.json')), { what: 'the file of a deleted list removed' });

  // "At its end" cues follow on their own length, timed from when each was due; a looping list wraps.
  await bus.kv.put('rundown.list.loop', {
    id: 'loop',
    name: 'Loop',
    loop: true,
    items: [
      { id: 'c-a', actions: [{ address: '$bus.probe.a' }], continue: 'end', duration: 0.4 },
      { id: 'c-b', actions: [{ address: '$bus.probe.b' }], continue: 'end', duration: 0.4 },
      { id: 'c-c', enabled: false, actions: [{ address: '$bus.probe.c' }] },
    ],
  });
  await bus.kv.put('rundown.active', 'loop');
  await bus.request('command.rundown.go');
  const start = (await bus.kv.fetch('rundown.live')).followAt - 400;
  await until(() => fired.filter((f) => f.subject.startsWith('probe.')).length >= 5, { what: 'two rounds of the loop' });
  await bus.request('command.rundown.reset');
  const seq = fired.map((f) => f.subject).slice(0, 5);
  assert.deepEqual(seq, ['probe.a', 'probe.b', 'probe.a', 'probe.b', 'probe.a'], 'a, b, then round again (the disabled cue is skipped)');
  fired.slice(0, 5).forEach((f, i) => assert.ok(Math.abs(f.at - (start + i * 400)) < 150, `cue ${i + 1} on time (${Math.round(f.at - start)} ms, due ${i * 400})`));

  // rundown.create: a playlist of media cues, its file there before the reply; rundown.suggest finds it.
  const made = await bus.request('rundown.create', { name: 'Zq Slides', loop: true, transition: 'dip', cues: [{ item: 'bible.verse', value: 'jn 1', continue: 'end', duration: 8 }] });
  assert.equal(made.n, 1);
  assert.equal(made.url, `/files/rundown/${made.id}.rundown.json`);
  const file = await onDisk(made.id);
  assert.deepEqual({ name: file.name, loop: file.loop, transition: file.transition, cue: { ...file.items[0], id: undefined } }, { name: 'Zq Slides', loop: true, transition: 'dip', cue: { id: undefined, actions: [{ address: 'bible.ref', value: 'jn 1' }], continue: 'end', duration: 8 } });
  assert.equal(await bus.kv.fetch('rundown.active'), 'loop', 'a new list is not made the active one');
  // (the hub seeds files/ from the project folder, so a developer's own rundowns may be there too)
  const found = await bus.request('rundown.suggest', { q: 'zq sli' });
  assert.deepEqual(found.items, [{ value: made.url, label: 'Zq Slides', hint: '1' }]);

  // A file names the media each cue shows, from what the cue items declare (the Media cue's file); the KV record
  // does not carry it. rundown.lists offers the lists with their files, `media: true` only the playlists.
  const listsEvents = [];
  bus.subscribe('event.rundown.lists', () => listsEvents.push(1));
  const pics = await bus.request('rundown.create', { name: 'Zq Pics', loop: true, cues: [{ item: 'media.media', value: '/files/ograf/media/a.jpg', continue: 'end', duration: 5 }] });
  const picsFile = await until(async () => {
    const f = await onDisk(pics.id);
    return f?.items[0]?.media && f;
  }, { what: 'the media in the file' });
  assert.equal(picsFile.items[0].media, '/files/ograf/media/a.jpg');
  assert.equal((await bus.kv.fetch(`rundown.list.${pics.id}`)).items[0].media, undefined, 'not in the KV record');
  assert.equal((await onDisk(made.id)).items[0].media, undefined, 'a cue that shows no file has none');
  const listed = async (media) => (await bus.request('rundown.lists', { media })).items.filter((l) => l.name.startsWith('Zq ')).map((l) => `${l.name}:${l.cues}:${l.loop}:${l.url}`);
  assert.deepEqual(await listed(true), [`Zq Pics:1:true:/files/rundown/${pics.id}.rundown.json`]);
  assert.deepEqual(await listed(false), [`Zq Pics:1:true:/files/rundown/${pics.id}.rundown.json`, `Zq Slides:1:true:${made.url}`]);
  await until(() => listsEvents.length > 0, { what: 'event.rundown.lists' });

  // rundown.delete removes a list and its file; the show's active rundown is refused.
  await bus.kv.put('rundown.active', pics.id);
  await assert.rejects(bus.request('rundown.delete', { id: pics.id }), /show's rundown/);
  await bus.kv.put('rundown.active', 'loop');
  await assert.rejects(bus.request('rundown.delete', { id: '../x' }), /not a rundown id/);
  assert.deepEqual(await bus.request('rundown.delete', { id: pics.id }), { id: pics.id });
  assert.equal(await bus.kv.fetch(`rundown.list.${pics.id}`), undefined);
  await until(() => !fs.existsSync(path.join(dir, `${pics.id}.rundown.json`)), { what: 'its file removed' });

  // A rename follows into the cues: a file renamed anywhere (here a rundown file a Playlist cue plays), and the
  // renamed rundown is the same list under its new id.
  const patch = (url, name) => fetch(`http://127.0.0.1:${hub.port}${url}`, { method: 'PATCH', body: JSON.stringify({ name }), headers: { 'content-type': 'application/json' } });
  await bus.kv.put('rundown.list.plays', { id: 'plays', name: 'Plays', items: [{ id: 'c-p', title: `${made.id}.rundown.json`, actions: [{ address: 'ograf.src.data#playlist', value: `http://127.0.0.1:${hub.port}${made.url}?t=1` }] }] });
  await until(async () => !!(await onDisk('plays')), { what: 'the playing list on disk' });
  assert.ok((await patch(made.url, 'zq-renamed.rundown.json')).ok);
  await until(async () => (await bus.kv.fetch('rundown.list.zq-renamed'))?.name === 'Zq Slides', { what: 'the renamed list under its new id' });
  await until(async () => (await bus.kv.fetch(`rundown.list.${made.id}`)) == null, { what: 'the old id gone' });
  const cue = await until(async () => {
    const c = (await bus.kv.fetch('rundown.list.plays'))?.items[0];
    return c?.actions[0].value.endsWith('/files/rundown/zq-renamed.rundown.json?t=1') && c;
  }, { what: 'the cue follows the rename' });
  assert.equal(cue.title, 'zq-renamed.rundown.json', 'a cue named after the file takes the new name');
  assert.equal(cue.actions[0].value, `http://127.0.0.1:${hub.port}/files/rundown/zq-renamed.rundown.json?t=1`, 'origin and query kept');
});
