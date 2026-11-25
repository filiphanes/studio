/**
 * Browser-level test of the shell's bus contract, driven over CDP with headless Chromium: CBOR payloads with raw
 * bytes, the hub clock sampled over NATS, events toasted on every station, and commands as requests whose failure
 * is toasted. Only built-in panels are mounted, so the test does not depend on any extension.
 */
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

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function until(fn, { timeout = 15_000, interval = 100, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await wait(interval);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

function cdp(wsUrl) {
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.text + ' ' + (msg.params.exceptionDetails.exception?.description ?? ''));
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ready = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`CDP connect failed: ${wsUrl}`));
  });
  return {
    errors: () => errors,
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    close: () => ws.close(),
  };
}

test('shell: CBOR bytes, the hub clock, events and failing commands on a station', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-shell-'));
  const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `t-${id}`, panel }], activePanel: `t-${id}` });
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(
    path.join(home, 'data', 'state.json'),
    JSON.stringify({
      kv: {
        'layout.shell-test': {
          id: 'shell-test',
          name: 'Shell test',
          order: 9,
          tree: { type: 'split', id: 's1', direction: 'horizontal', ratio: 0.5, a: pane('p1', 'shell/clock'), b: pane('p2', 'shell/bus-monitor') },
        },
      },
    }),
  );
  const PORT = await freePort();
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(PORT), NATS_PORT: '-1', NATS_WS_PORT: '-1', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    hub.kill('SIGINT');
    await Promise.race([once(hub, 'exit'), wait(3000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { what: `hub HTTP\n${log}` });
  bus.connect();
  await until(() => bus.status === 'online', { what: 'bus' });

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  t.after(() => page.close());
  await page.navigate(`http://127.0.0.1:${PORT}/shell-test`);
  await until(() => page.eval(`!!document.querySelector('.bi-clock')`), { what: 'the clock panel' });
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.status === 'online')()`), { what: 'page bus online' });

  // The hub clock: sampled over NATS, and the page and this process agree on it.
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.clock.source === 'nats')()`), { what: 'NATS clock samples' });
  await until(() => bus.clock.source === 'nats', { what: 'NATS clock samples (node)' });
  const skew = await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); return bus.now() - Date.now(); })()`);
  assert.ok(Math.abs(skew - bus.serverOffset) < 25, `page and node disagree on the hub clock: ${skew} vs ${bus.serverOffset}`);

  // CBOR: raw bytes cross from this client to the page as a Uint8Array.
  await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); window.__got = null; bus.subscribe('probe.bytes', (d) => (window.__got = d instanceof Uint8Array ? Array.from(d) : d)); })()`);
  await wait(300);
  bus.publish('probe.bytes', new Uint8Array([0, 255, 7]));
  assert.deepEqual(await until(() => page.eval('window.__got'), { what: 'bytes on the page' }), [0, 255, 7]);

  // Events: a warn/error event from anywhere is toasted on the station.
  bus.publish('event.probe.error', { level: 'error', message: 'the probe failed', address: 'probe.level', time: bus.now() });
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => el.textContent.includes('the probe failed'))`), { what: 'event toast' });

  // Commands are requests: one nobody serves fails at once, and the station says so.
  await bus.kv.put('command.probe.go', {});
  await until(() => page.eval(`(async () => (await import('/commands.js')).has('probe.go'))()`), { what: 'the command record' });
  await page.eval(`(async () => (await import('/commands.js')).run('probe.go'))()`);
  // (With a Bus Monitor on `>` in the layout NATS sees a subscriber, so the request fails by timeout instead of
  // "no responders"; either way the station reports it.)
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => el.textContent.includes('probe.go') && /no responders|timed out/.test(el.textContent))`), {
    what: 'command failure toast',
  });

  // A command someone serves replies, and no failure is toasted.
  const stop = bus.serve('command.probe.ok', () => 'done');
  await stop.ready;
  await bus.kv.put('command.probe.ok', {});
  await until(() => page.eval(`(async () => (await import('/commands.js')).has('probe.ok'))()`), { what: 'the served command' });
  assert.equal(await page.eval(`(async () => (await import('/bus-client.js')).bus.request('command.probe.ok'))()`), 'done');

  // Key overrides are one KV key per command: keymap.<command id>. A stored override replaces the defaults,
  // a key set on a station is written to its own key, and deleting it brings the defaults back.
  const keysOf = (id) => page.eval(`(async () => (await import('/commands.js')).keysFor(${JSON.stringify(id)}))()`);
  const defaults = await keysOf('shell.layout1');
  assert.deepEqual(defaults, ['alt+1']);
  await bus.kv.put('keymap.shell.layout1', ['ctrl+1']);
  await until(async () => (await keysOf('shell.layout1'))?.[0] === 'ctrl+1', { what: 'the stored override on the station' });
  await page.eval(`(async () => (await import('/commands.js')).setKeys('shell.mode', ['ctrl+m']))()`);
  await until(async () => JSON.stringify(await bus.kv.fetch('keymap.shell.mode').catch(() => null)) === '["ctrl+m"]', { what: 'the override written to its own key' });
  assert.deepEqual(await bus.kv.fetch('keymap.shell.layout1'), ['ctrl+1'], 'other overrides are untouched');
  await bus.kv.delete('keymap.shell.layout1');
  await until(async () => (await keysOf('shell.layout1'))?.[0] === 'alt+1', { what: 'the defaults back' });

  assert.deepEqual(page.errors(), []);
});
