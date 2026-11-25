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

async function startHub() {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-rundown-'));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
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

test('rundown: GO fires effects, chains auto-continue, rundown.cue takes a cue, back/reset, disabled and errors', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  const fired = []; // { subject, data }
  const errors = []; // event.rundown.error records
  t.after(async () => {
    bus.close();
    await hub.stop();
  });

  await until(() => bus.status === 'online', { what: 'bus' });
  await until(
    async () => {
      try {
        return (await request('rundown.info', undefined, { timeout: 500 }))?.ok === true;
      } catch {
        return false;
      }
    },
    { timeout: 15_000, what: 'rundown engine' },
  );
  await until(async () => !!(await bus.kv.fetch('action.rundown.go')), { what: 'the rundown actions' });
  await until(async () => !!(await bus.kv.fetch('action.lyrics.clear')), { what: 'the lyrics actions' });
  bus.subscribe('probe.>', (data, subject) => fired.push({ subject, data }));
  bus.subscribe('event.rundown.error', (e) => errors.push(e));

  // The cue list, in the address grammar (format 2): one cue per mechanism under test.
  await bus.kv.put('rundown.list.show', {
    id: 'show',
    name: 'Show',
    format: 2,
    items: [
      {
        id: 'cue-a',
        title: 'A',
        effects: [
          { address: 'rundown.probe', value: 'written' }, // a parameter write (KV)
          { address: '$bus.probe.a', value: 1 }, // a publish
          { address: '$action.lyrics.clear' }, // an action of another extension (a request, awaited)
          { address: '', value: null }, // an effect still being written: skipped
        ],
      },
      { id: 'cue-b', title: 'B', effects: [{ address: '$bus.probe.b' }], continue: 'follow', postWait: 250 },
      { id: 'cue-c', title: 'C', effects: [{ address: '$bus.probe.c', value: { n: 3 } }] },
      { id: 'cue-d', title: 'D', enabled: false, effects: [{ address: '$bus.probe.d' }] },
      { id: 'cue-e', title: 'E', effects: [{ address: '$bus.probe.e' }] },
      {
        id: 'cue-x',
        title: 'X',
        effects: [
          { address: 'bad subject', value: 1 },
          { address: '$action.nobody.here' },
          { address: '$bus.probe.x2', value: 2 },
        ],
      },
    ],
  });
  await bus.kv.put('rundown.active', 'show');

  const live = () => bus.kv.fetch('rundown.live');
  const count = (subject) => fired.filter((f) => f.subject === subject).length;
  const go = () => bus.request('action.rundown.go'); // the action replies once the cue has fired

  // GO → cue-a: the parameter write, the publish and the action all happened, playhead on cue-a.
  await bus.kv.put('lyrics.index', 5);
  await go();
  assert.equal((await live())?.cue, 'cue-a');
  assert.equal(await bus.kv.fetch('rundown.probe'), 'written');
  assert.equal(await bus.kv.fetch('lyrics.index'), -1, 'the lyrics clear action moved its parameter');
  assert.equal(count('probe.a'), 1);
  await until(() => fired.find((f) => f.subject === 'probe.a')?.data === 1, { what: 'probe.a payload' });
  assert.equal((await live()).index, 0);
  assert.equal((await live()).list, 'show');

  // GO → cue-b; its follow chain fires cue-c by itself after 250 ms.
  await go();
  assert.equal((await live())?.cue, 'cue-b');
  await until(() => count('probe.b') === 1, { what: 'probe.b' });
  assert.ok(fired.find((f) => f.subject === 'probe.b')?.data == null, 'no payload arrives as null');
  await until(async () => (await live())?.cue === 'cue-c', { timeout: 5000, what: 'the chain to fire cue-c' });
  await until(() => count('probe.c') === 1, { what: 'probe.c' });
  assert.deepEqual(fired.find((f) => f.subject === 'probe.c')?.data, { n: 3 });

  // GO → skips the disabled cue-d, fires cue-e.
  await go();
  assert.equal((await live())?.cue, 'cue-e');
  assert.equal(count('probe.d'), 0);

  // GO → cue-x: the invalid address and the action nobody serves are events, the next effect still fires.
  await go();
  assert.equal((await live())?.cue, 'cue-x');
  await until(() => count('probe.x2') === 1, { what: 'probe.x2 after the failed effects' });
  await until(() => errors.length >= 2, { what: 'events for the two bad effects' });
  assert.deepEqual(
    errors.map((e) => [e.level, e.address]),
    [
      ['error', 'bad subject'],
      ['error', '$action.nobody.here'],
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
  await bus.request('action.rundown.back');
  assert.equal((await live())?.cue, 'cue-c');
  const firedBefore = fired.length;
  for (let i = 0; i < 4; i++) await bus.request('action.rundown.back');
  assert.equal((await live())?.cue, null);
  assert.equal((await live()).index, -1);
  await wait(300);
  assert.equal(fired.length, firedBefore, 'back never fires');

  // A manual command cancels a pending chain: GO to cue-b, back immediately, cue-c never fires.
  await go();
  await go();
  assert.equal((await live())?.cue, 'cue-b');
  const probeC = count('probe.c');
  await bus.request('action.rundown.back');
  assert.equal((await live())?.cue, 'cue-a');
  await wait(700);
  assert.equal(count('probe.c'), probeC, 'the cancelled chain did not fire');

  // Taking an unknown cue fails without moving the playhead (the event names the parameter).
  await bus.kv.put('rundown.cue', 'nope');
  await until(() => errors.length >= 3, { what: 'the event for the unknown cue' });
  assert.match(errors[2].message, /unknown cue/);
  assert.equal(errors[2].address, 'rundown.cue');
  assert.equal((await live()).cue, 'cue-a');

  // Reset; the engine registered its actions (GO has Space and g by default) and serves them.
  await bus.request('action.rundown.reset');
  assert.equal((await live())?.cue, null);
  assert.deepEqual(await bus.kv.fetch('action.rundown.go'), { keys: ['space', 'g'] }, 'the action is only its browser metadata; the key is the id');
  assert.equal(await bus.kv.fetch('action.rundown.jump'), undefined, 'firing a cue is the rundown.cue parameter, not an action');
  // A GO with no rundown selected fails as a request, so the operator sees it.
  await bus.kv.put('rundown.active', '');
  await assert.rejects(go(), /no rundown is selected/);
  await bus.kv.put('rundown.active', 'show');

  // A rundown saved before the address grammar is converted once by the engine.
  await bus.kv.put('rundown.list.old', {
    id: 'old',
    name: 'Old',
    items: [
      {
        id: 'o1',
        title: 'Old cue',
        effects: [
          { subject: 'probe.legacy', value: 7 },
          { key: 'rundown.probe.legacy', value: 'k' },
          { address: '$KV.studio.rundown.probe.addr', value: 'a' },
          { subject: 'lyrics.cmd.load', value: { path: 'songs/x.txt', go: 0 } },
        ],
      },
    ],
  });
  const converted = await until(async () => {
    const rec = await bus.kv.fetch('rundown.list.old');
    return rec?.format === 2 && rec;
  }, { what: 'the old rundown converted' });
  assert.deepEqual(converted.items[0].effects, [
    { address: '$bus.probe.legacy', value: 7 },
    { address: 'rundown.probe.legacy', value: 'k' },
    { address: 'rundown.probe.addr', value: 'a' },
    { address: 'lyrics.song', value: 'songs/x.txt' },
    { address: 'lyrics.index', value: 0 },
  ]);

  // The hub registered both panels from the manifest, so the shell can offer them.
  assert.ok(await bus.kv.fetch('panel.rundown.rundown'), 'Rundown panel registered');
  assert.ok(await bus.kv.fetch('panel.rundown.cue'), 'Cue panel registered');
});
