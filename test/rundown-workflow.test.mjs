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

test('rundown: GO fires effects, chains auto-continue, jump/back/reset, disabled and errors', { timeout: 60_000 }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const request = makeRequest(`http://127.0.0.1:${hub.port}`);
  const fired = []; // { subject, data }
  const errors = [];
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
  bus.subscribe('probe.>', (data, subject) => fired.push({ subject, data }));
  bus.subscribe('rundown.error', (msg) => errors.push(String(msg)));

  // The cue list: one cue per mechanism under test.
  await bus.kv.put('rundown.list.show', {
    id: 'show',
    name: 'Show',
    items: [
      {
        id: 'cue-a',
        title: 'A',
        effects: [
          { key: 'rundown.probe', value: 'written' }, // legacy KV form
          { subject: 'probe.a', value: 1 }, // legacy bus form
          { address: '$KV.studio.rundown.probe.address', value: 'address-written' }, // unified address, KV
          { address: 'probe.address', value: 2 }, // unified address, bus
        ],
      },
      { id: 'cue-b', title: 'B', effects: [{ subject: 'probe.b' }], continue: 'follow', postWait: 250 },
      { id: 'cue-c', title: 'C', effects: [{ subject: 'probe.c', value: { n: 3 } }] },
      { id: 'cue-d', title: 'D', enabled: false, effects: [{ subject: 'probe.d' }] },
      { id: 'cue-e', title: 'E', effects: [{ subject: 'probe.e' }] },
      { id: 'cue-x', title: 'X', effects: [{ subject: 'bad subject', value: 1 }, { subject: 'probe.x2', value: 2 }] },
    ],
  });
  await bus.kv.put('rundown.active', 'show');

  const live = () => bus.kv.fetch('rundown.live');
  const count = (subject) => fired.filter((f) => f.subject === subject).length;
  const go = () => bus.publish('rundown.cmd.go');

  // GO → cue-a: the KV write and the publish both happened, playhead on cue-a.
  go();
  await until(async () => (await live())?.cue === 'cue-a', { what: 'cue-a live' });
  await until(async () => (await bus.kv.fetch('rundown.probe')) === 'written', { what: 'KV effect written' });
  await until(async () => (await bus.kv.fetch('rundown.probe.address')) === 'address-written', { what: 'KV effect written through its $KV address' });
  assert.equal(count('probe.a'), 1);
  assert.equal(fired.find((f) => f.subject === 'probe.a')?.data, 1);
  assert.equal(count('probe.address'), 1);
  assert.equal(fired.find((f) => f.subject === 'probe.address')?.data, 2);
  assert.equal((await live()).index, 0);
  assert.equal((await live()).list, 'show');

  // GO → cue-b; its follow chain fires cue-c by itself after 250 ms.
  go();
  await until(async () => (await live())?.cue === 'cue-b', { what: 'cue-b live' });
  assert.equal(count('probe.b'), 1);
  assert.ok(fired.find((f) => f.subject === 'probe.b')?.data == null, 'no payload arrives as null, like every no-payload command');
  await until(async () => (await live())?.cue === 'cue-c', { timeout: 5000, what: 'the chain to fire cue-c' });
  assert.equal(count('probe.c'), 1);
  assert.deepEqual(fired.find((f) => f.subject === 'probe.c')?.data, { n: 3 });

  // GO → skips the disabled cue-d, fires cue-e.
  go();
  await until(async () => (await live())?.cue === 'cue-e', { what: 'cue-e live (disabled skipped)' });
  assert.equal(count('probe.d'), 0);

  // GO → cue-x: the invalid subject is reported on rundown.error, the next effect still fires, the playhead advances.
  go();
  await until(async () => (await live())?.cue === 'cue-x', { what: 'cue-x live' });
  assert.equal(count('probe.x2'), 1);
  await until(() => errors.length >= 1, { what: 'rundown.error for the bad effect' });

  // GO at the end: nothing happens, no error.
  go();
  await wait(400);
  assert.equal((await live()).cue, 'cue-x');
  assert.equal(errors.length, 1);

  // Jump fires even a disabled cue; back steps the playhead without firing.
  bus.publish('rundown.cmd.jump', 'cue-d');
  await until(async () => (await live())?.cue === 'cue-d', { what: 'jump to the disabled cue' });
  assert.equal(count('probe.d'), 1);
  bus.publish('rundown.cmd.back');
  await until(async () => (await live())?.cue === 'cue-c', { what: 'back to cue-c' });
  const firedBefore = fired.length;
  bus.publish('rundown.cmd.back');
  bus.publish('rundown.cmd.back');
  bus.publish('rundown.cmd.back');
  bus.publish('rundown.cmd.back');
  await until(async () => (await live())?.cue == null && (await live()).index === -1, { what: 'back to the top' });
  await wait(300);
  assert.equal(fired.length, firedBefore, 'back never fires');

  // A manual command cancels a pending chain: GO to cue-b, back immediately, cue-c never fires.
  go();
  go();
  await until(async () => (await live())?.cue === 'cue-b', { what: 'back on cue-b with a chain pending' });
  const probeC = count('probe.c');
  bus.publish('rundown.cmd.back');
  await until(async () => (await live())?.cue === 'cue-a', { what: 'the manual back to cancel the chain' });
  await wait(700);
  assert.equal(count('probe.c'), probeC, 'the cancelled chain did not fire');

  // Jump to an unknown cue fails without moving the playhead.
  bus.publish('rundown.cmd.jump', 'nope');
  await until(() => errors.length >= 2, { what: 'rundown.error for the unknown cue' });
  assert.match(errors[1], /unknown cue/);
  assert.equal((await live()).cue, 'cue-a');

  // Reset, and the engine registered its actions (GO has Space and g by default).
  bus.publish('rundown.cmd.reset');
  await until(async () => (await live())?.cue == null, { what: 'reset to the top' });
  const action = await bus.kv.fetch('actions.rundown.go');
  assert.deepEqual(action, { keys: ['space', 'g'] }, 'the action is only its browser metadata; the key is the id');
  bus.publish('actions.rundown.go'); // the action subject the shell publishes is handled by the backend
  await until(async () => (await live())?.cue === 'cue-a', { what: 'the backend to execute actions.rundown.go' });

  // The hub registered both panels from the manifest, so the shell can offer them.
  assert.ok(await bus.kv.fetch('panels.rundown.rundown'), 'Rundown panel registered');
  assert.ok(await bus.kv.fetch('panels.rundown.cue'), 'Cue panel registered');
});
