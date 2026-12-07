/**
 * Shared browser-test harness for the playout panel tests: a scratch hub seeded from KV, one headless
 * Chromium page driven over CDP, and the polling helpers around them. Zero dependencies, plain Node ESM.
 *
 * The hub always runs from its own `STUDIO_HOME` with ephemeral ports (the checkout's data/ is never used),
 * and every process and temporary folder `startStation` creates is released by the `t.after` hook it
 * registers — including when the setup itself throws.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../../public/bus-client.js';

export const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
export const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
export const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export async function until(fn, { timeout = 15_000, interval = 100, what = 'condition' } = {}) {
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

const KEY_CODES = { Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38, Digit1: 49, Digit2: 50, Digit3: 51 };

export function cdp(wsUrl, { width = 1720, height = 980 } = {}) {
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
    send,
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
    async key(key) {
      const code = KEY_CODES[key] ?? 0;
      const actual = key.startsWith('Digit') ? key.slice(5) : key;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: actual, code: key.startsWith('Digit') ? key : undefined, windowsVirtualKeyCode: code });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: actual, code: key.startsWith('Digit') ? key : undefined, windowsVirtualKeyCode: code });
    },
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    async shot(name) {
      if (!process.env.SHOTS) return;
      const res = await send('Page.captureScreenshot', { format: 'png' });
      await fsp.mkdir(path.resolve(process.env.SHOTS), { recursive: true });
      await fsp.writeFile(path.join(path.resolve(process.env.SHOTS), `${name}.png`), Buffer.from(res.data, 'base64'));
    },
    close: () => ws.close(),
  };
}

/**
 * Start the hub executable on a scratch home seeded with `seed` as `data/state.json`, retrying a couple of
 * times (a port can be taken between `freePort` and the listen). `stop()` is safe to call more than once.
 */
export async function startHub({ seed, prefix = 'studio-playout-' }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: seed }));
  const port = await freePort();
  let log = '';
  let hub = null;
  try {
    hub = spawn(BIN, [], {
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
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    hub.stdout.on('data', (d) => (log += String(d)));
    hub.stderr.on('data', (d) => (log += String(d)));
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    if (hub?.exitCode == null) hub?.kill('SIGKILL');
    await fsp.rm(home, { recursive: true, force: true });
    if (attempt < 2) return startHub({ seed, prefix }, attempt + 1);
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port,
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

/**
 * Start a scratch hub, a bus client and one headless Chromium page on `/<layout>`, and register their
 * cleanup with `t.after`. `ready(bus, hub)` overrides the default wait for the playout extension to be
 * enabled (for example to wait for its backend to be `running`); it runs before the browser starts.
 *
 * Returns `{ hub, bus, page, chrome }`.
 */
export async function startStation(t, { seed, prefix, layout, width = 1720, height = 980, ready } = {}) {
  const hub = await startHub({ seed, prefix });
  const base = `http://127.0.0.1:${hub.port}`;
  let bus = null;
  let chrome = null;
  let profile = null;
  let page = null;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try {
      page?.close();
    } catch {}
    if (chrome?.exitCode == null) chrome?.kill('SIGKILL');
    bus?.close();
    await wait(200);
    if (profile) await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  };
  t.after(cleanup);
  try {
    bus = new BusClient(null, { hub: base }).connect();
    await until(() => bus.status === 'online', { what: 'bus' });
    if (ready) {
      await ready(bus, hub);
    } else {
      await until(async () => (await bus.kv.fetch('ext/playout').catch(() => null))?.enabled === true, { timeout: 20_000, what: 'playout enabled' });
    }
    profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const debugPort = await freePort();
    chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + debugPort, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank']);
    chrome.stderr.on('data', () => {});
    const target = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    page = await cdp(target.webSocketDebuggerUrl, { width, height }).init();
    await page.navigate(`${base}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`${base}/${layout}`);
    return { hub, bus, page, chrome };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
