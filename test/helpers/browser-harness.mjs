/**
 * Shared test harness: the hub executable, a scratch hub on ephemeral ports, one headless Chromium page
 * driven over CDP, and the polling helpers around them. Zero dependencies, plain Node ESM.
 *
 * `startHub` always runs from its own `STUDIO_HOME` with ephemeral ports (the checkout's data/ is never
 * used); `setup(home)` prepares files or extra extensions before it starts and `env` adds variables.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeState } from './state.mjs';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
export const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until a child process has ended, `ms` at most. Unlike a race with `wait`, it leaves no timer that keeps the test file running. */
export function exited(proc, ms = 10_000) {
  if (!proc || proc.exitCode != null || proc.signalCode != null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      proc.off('exit', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    proc.once('exit', done);
  });
}

/** Ends a browser and waits until it is gone, so that its profile can be deleted. */
export async function killBrowser(chrome) {
  if (!chrome || chrome.exitCode != null || chrome.signalCode != null) return;
  chrome.kill('SIGKILL');
  await exited(chrome, 2000);
}

/**
 * A port nobody listens on. Not one the system gives (`listen(0)`): those are also the ports of outgoing connections, so
 * another process could take it before the test does.
 */
export async function freePort() {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '0.0.0.0', () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
}

/** How long a test waits by default. A CI runner has few cores and starts several hubs and browsers at once: more there. */
const PATIENCE = process.env.CI ? 45_000 : 15_000;

/** Waits until `fn` gives something true. It asks often at first and then less, up to every 100 ms, unless `interval` says how often. */
export async function until(fn, { timeout = PATIENCE, interval = 0, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let pause = interval || 10;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await wait(pause);
    if (!interval) pause = Math.min(100, pause * 1.4);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/**
 * What a failing browser step leaves to look at in a CI log: the station's toasts and console errors, its estimate
 * of the hub clock (writes are stamped with it), the extra values a test names, and the tail of the hub log.
 */
export async function diagnose(page, { what = 'failure', log = '', ...extra } = {}) {
  const station = await page
    .eval(`(async () => {
      const { bus } = await import('/bus-client.js');
      return { toasts: [...document.querySelectorAll('.toast')].map((el) => el.textContent.trim()), busStatus: bus.status, clockSkewMs: Math.round(bus.now() - Date.now()) };
    })()`)
    .catch((err) => ({ unavailable: err.message }));
  console.log(`DIAG ${what}: ${JSON.stringify({ ...extra, station, pageErrors: page.errors?.() ?? [] })}`);
  if (log) console.log(`DIAG hub log (tail):\n${log.slice(-6000)}`);
}

const KEY_CODES ={ Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38, Digit1: 49, Digit2: 50, Digit3: 51 };

export function cdp(wsUrl, { width = 1720, height = 980 } = {}) {
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const warnings = [];
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
      warnings.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.text + ' ' + (msg.params.exceptionDetails.exception?.description ?? ''));
    }
  };
  const send = async (method, params = {}) => {
    await ready;
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };
  const ready = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`CDP connect failed: ${wsUrl}`));
  });
  return {
    errors: () => errors,
    warnings: () => warnings,
    send,
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
    /** Resolves once the new page answers: the old one still does for a moment. */
    async reload() {
      await this.eval('void (window.__reloading = true)');
      await send('Page.reload', { ignoreCache: false });
      await until(() => this.eval('!window.__reloading'), { interval: 20, what: 'the page again' });
    },
    addInitScript: (source) => send('Page.addScriptToEvaluateOnNewDocument', { source }),
    resize: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    mouse(type, x, y, { buttons = 1 } = {}) {
      return send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
    },
    /** Answer a control that asks for a second click (ui-kit confirmable); `js` is its element. */
    async confirm(js) {
      const [x, y] = await this.eval(`(() => { const e = ${js}; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      if (!(await this.eval(`${js}.matches('.confirming')`))) await this.click(x, y);
      await until(() => this.eval(`!!document.querySelector('.confirming') && !!document.querySelector('.confirm-hint:popover-open')`), { what: `the question of ${js}` });
      await wait(350); // the second click of a double-click is no answer
      await this.click(x, y);
    },
    /** Press and release a mouse button at a point (a right press fires `contextmenu` before the release). */
    async click(x, y, button = 'left') {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
    },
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
 * Start the hub executable on a scratch home seeded with `seed` as its saved state (`data/state/`), retrying a
 * couple of times (a port can be taken between `freePort` and the listen). `setup(home)` prepares anything else
 * the test needs before the hub starts; `env` overrides environment variables (or is a function of the home
 * folder); `home` reuses an existing folder, `port` that port. `stop({ keep })` is safe to call more than once.
 */
export async function startHub({ seed = {}, prefix = 'studio-test-', env = {}, setup, home: reuse, port: wanted, attempts = 3 } = {}, attempt = 0) {
  const home = reuse ?? (await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  if (seed && Object.keys(seed).length) await writeState(home, seed);
  if (setup) await setup(home);
  const port = wanted ?? (await freePort());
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
        ...(typeof env === 'function' ? env(home) : env),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    hub.stdout.on('data', (d) => (log += String(d)));
    hub.stderr.on('data', (d) => (log += String(d)));
    await until(async () => (await fetch(`http://127.0.0.1:${port}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    // Ask first: backends outlive a killed agent (local launch), and this one may have started some already.
    if (hub && hub.exitCode == null) {
      hub.kill('SIGINT');
      await exited(hub);
      if (hub.exitCode == null) hub.kill('SIGKILL');
    }
    if (!reuse) await fsp.rm(home, { recursive: true, force: true });
    if (attempt + 1 < attempts) return startHub({ seed, prefix, env, setup, home: reuse, port: wanted, attempts }, attempt + 1);
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port,
    pid: hub.pid,
    logs: () => log,
    async stop({ keep = false } = {}) {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await exited(hub);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      if (!keep) await fsp.rm(home, { recursive: true, force: true });
    },
  };
}
