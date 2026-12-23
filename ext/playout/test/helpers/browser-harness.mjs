/**
 * Browser-test harness for the playout panel tests: `startStation` starts the shared harness's scratch hub
 * with the playout extension enabled, a bus client and one headless Chromium page on `/<layout>`, and
 * registers their cleanup with `t.after`. The hub, CDP and polling helpers live in the shared harness
 * (test/helpers/browser-harness.mjs).
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BusClient } from '../../../../public/bus-client.js';
import { CHROME, cdp, freePort, startHub, until, wait } from '../../../../test/helpers/browser-harness.mjs';

/**
 * Start a scratch hub, a bus client and one headless Chromium page on `/<layout>`, and register their
 * cleanup with `t.after`. `ready(bus, hub)` overrides the default wait for the playout extension to be
 * enabled (for example to wait for its backend to be `running`); it runs before the browser starts. `args`
 * replaces the browser's graphics switches (a test that draws with WebGL).
 *
 * Returns `{ hub, bus, page, chrome }`.
 */
export async function startStation(t, { seed, prefix, layout, width = 1720, height = 980, ready, args = ['--disable-gpu'] } = {}) {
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
      await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'playout running' });
    }
    profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const debugPort = await freePort();
    chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + debugPort, '--no-first-run', '--no-default-browser-check', ...args, '--user-data-dir=' + profile, 'about:blank']);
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
