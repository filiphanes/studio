/**
 * Browser windows on two machines (docs/MESH.md "Several instances"): the extension runs one instance on every agent,
 * each reports its own machine in `browser-windows/<agent>/status`, and each opens only the windows whose document
 * (`config/browser-windows/<id>`) names its machine. Commands reach both instances; a window moved to the other
 * machine is that machine's from then on.
 *
 * No browser is ever started: STUDIO_BROWSER names a file that does not exist, so an instance reports
 * `browser-missing`, and a window it opens fails with an error in its own status (url-missing or browser-missing).
 *
 *   HUB_BIN=dist/studio-agent node --test ext/browser-windows/test/browser-windows-agents.test.mjs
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
import { BusClient } from '../../../public/bus-client.js';
import { freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const EXT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const SKIP = fs.existsSync(BIN) ? undefined : `${BIN} not found; run cargo dist`;

/** An agent of the show `show-windows` with only this extension installed (a copy, without its tests). */
async function startAgent(t, name, env = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-windows-'));
  await fsp.cp(EXT, path.join(home, 'ext', 'browser-windows'), { recursive: true, filter: (src) => !src.startsWith(path.join(EXT, 'test')) });
  await fsp.symlink(path.join(ROOT, 'public'), path.join(home, 'public')); // the backend imports ../../../public/…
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
      STUDIO_EXT_DIR: path.join(home, 'ext'),
      STUDIO_WATCH_MS: '0',
      STUDIO_NAMESPACE: 'show-windows',
      STUDIO_NAME: name,
      STUDIO_BROWSER: path.join(home, 'no-such-browser'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(`${base}/api/info`).catch(() => ({}))).ok, { what: `agent ${name} HTTP\n${log}`, timeout: 20_000 });
  const info = await (await fetch(`${base}/api/info`)).json();
  const bus = new BusClient(null, { hub: base }).connect();
  await until(() => bus.status === 'online', { what: `agent ${name} bus` });
  const agent = {
    name,
    bus,
    log: () => log,
    endpoint: `tcp/127.0.0.1:${info.zenoh.port}`,
    async stop() {
      bus.close();
      if (proc.exitCode == null) {
        proc.kill('SIGINT');
        await Promise.race([once(proc, 'exit'), wait(10_000)]);
        if (proc.exitCode == null) proc.kill('SIGKILL');
      }
    },
  };
  t.after(async () => {
    await agent.stop();
    await fsp.rm(home, { recursive: true, force: true });
  });
  return agent;
}

test('browser windows: each machine runs its own instance and opens only its own windows', { timeout: 120_000, skip: SKIP }, async (t) => {
  const a = await startAgent(t, 'a');
  const b = await startAgent(t, 'b', { ZENOH_CONNECT: a.endpoint });
  const bus = a.bus;
  const status = (machine) => bus.kv.fetch(`browser-windows/${machine}/status`).catch(() => undefined);

  // Both instances run (no election: neither stands by), and each reports its own machine.
  for (const machine of ['a', 'b']) {
    await until(async () => (await bus.kv.fetch(`ext/browser-windows/${machine}`).catch(() => null))?.status === 'running', {
      what: `the instance on ${machine}\n${(machine === 'a' ? a : b).log().slice(-3000)}`,
      timeout: 40_000,
    });
    await until(async () => (await status(machine))?.browserError === 'browser-missing', { what: `${machine}'s status`, timeout: 20_000 });
  }
  assert.doesNotMatch(a.log() + b.log(), /standing by/, 'no instance stands by');
  // A machine's status is its instance's alone.
  await assert.rejects(bus.kv.put('browser-windows/a/status', { running: false }), (err) => err.code === 403 || err.code === 400);

  // One window per machine, without a URL: opening one fails in its own machine's status, and only there.
  await bus.kv.put('config/browser-windows/stage', { name: 'Stage', machine: 'a', order: 0, url: '', mode: 'kiosk', browser: 'auto', auto: false });
  await bus.kv.put('config/browser-windows/foh', { name: 'Front of house', machine: 'b', order: 1, url: '', mode: 'kiosk', browser: 'auto', auto: false });
  await wait(600); // each instance applies a burst of edits once it settles (250 ms)
  await bus.request('browser-windows/@command/open', 'stage');
  await until(async () => (await status('a'))?.items?.stage?.error === 'url-missing', { what: 'machine a opened its window' });
  await bus.request('browser-windows/@command/open', 'foh');
  await until(async () => (await status('b'))?.items?.foh?.error === 'url-missing', { what: 'machine b opened its window' });
  await wait(500);
  assert.equal((await status('b'))?.items?.stage, undefined, "machine b left machine a's window alone");
  assert.equal((await status('a'))?.items?.foh, undefined, "machine a left machine b's window alone");

  // Moved to machine b, the window is b's: a forgets it, and b opens it.
  await bus.kv.put('config/browser-windows/stage', { name: 'Stage', machine: 'b', order: 0, url: 'https://example.invalid/', mode: 'kiosk', browser: 'auto', auto: false });
  await until(async () => (await status('a'))?.items?.stage === undefined, { what: 'machine a forgot the moved window' });
  await wait(600);
  await bus.request('browser-windows/@command/open', 'stage');
  await until(async () => (await status('b'))?.items?.stage?.error === 'browser-missing', { what: 'machine b opened the moved window' });

  // Start all: every machine starts its own windows.
  await bus.kv.put('config/browser-windows/side', { name: 'Side', machine: 'a', order: 2, url: '', mode: 'window', browser: 'auto', auto: false });
  await wait(600);
  await bus.request('browser-windows/@command/start');
  await until(async () => (await status('a'))?.items?.side?.error === 'url-missing', { what: "machine a started its window on Start all" });
  assert.equal((await status('b'))?.items?.side, undefined);

  // A machine whose agent stops takes its status with it.
  await b.stop();
  await until(async () => (await status('b')) === undefined, { what: "machine b's status removed", timeout: 20_000 });
  assert.ok(await status('a'), "machine a's status stays");
});
