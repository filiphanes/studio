/**
 * Switcher colour presets browser test: a preset is panel state (`ctx.state.presets`), so the setup menu and a
 * right-click on its source button rename, recolour and remove it. The edited preset stays a usable source (a
 * take writes the ordinary layer `producer` colour record), and the change lands in the layout's saved state.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/playout-presets.test.mjs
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
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);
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

async function until(fn, { timeout = 15_000, interval = 50, what = 'condition' } = {}) {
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
    send,
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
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

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-presets-'));
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: seed }));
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
    if (attempt < 2) return startHub({ seed }, attempt + 1);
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

test(
  'playout switcher presets: right-click renames, recolours and removes a colour preset',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const channel = {
      name: 'Program',
      order: 0,
      width: 1920,
      height: 1080,
      frameRate: 50,
      sampleRate: 48000,
      audioChannels: 2,
      background: '#000000',
      tally: true,
    };
    const tree = {
      type: 'pane',
      id: 'p1',
      tabs: [
        {
          id: 't1',
          panel: 'playout/switcher',
          state: {
            channel: 'main',
            bus: 10,
            keys: [20],
            black: 1000,
            showPreview: false,
            presets: [
              { label: 'Red', producer: { type: 'color', color: '#ff0000' } },
              { label: 'Blue', producer: { type: 'color', color: '#0000ff' } },
            ],
          },
        },
      ],
      activePanel: 't1',
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-presets': { id: 'playout-presets', name: 'Playout presets', order: 0, tree },
        'channel.playout.main': channel,
        'playout.main.layer.10.label': 'Bus',
        'playout.main.layer.10.producer': { type: 'color', color: '#000000' },
        'playout.main.layer.10.on': true,
        'playout.main.layer.10.live': { producer: { type: 'color', color: '#000000' }, next: null, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank']);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    await until(async () => (await bus.kv.fetch('ext.playout').catch(() => null))?.enabled === true, { timeout: 20_000, what: 'playout enabled' });

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-presets`);

    await until(() => page.eval(`!!document.querySelector('.sw-src[data-source="preset:0"]')`), { timeout: 20_000, what: 'the preset source buttons' });
    const label = (i) => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="preset:${i}"] .sw-src-t')?.textContent ?? null`);
    const swatch = (i) => page.eval(`(() => { const s = document.querySelector('.sw-bus.program .sw-src[data-source="preset:${i}"] .sw-swatch'); return s ? getComputedStyle(s).backgroundColor : null; })()`);
    assert.equal(await label(0), 'Red', 'the seeded preset label');
    assert.equal(await swatch(0), 'rgb(255, 0, 0)', 'the seeded preset swatch');
    assert.equal(await label(1), 'Blue');

    // A right-click on a preset source button opens its own edit/remove menu.
    const openMenu = () =>
      page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="preset:0"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await openMenu();
    await until(() => page.eval(`!!document.querySelector('.picker .picker-item')`), { what: 'the preset menu' });
    const items = await page.eval(`[...document.querySelectorAll('.picker .picker-item')].map((b) => b.textContent.trim())`);
    assert.deepEqual(items, ['Edit colour preset: Red', 'Remove colour preset: Red'], 'the preset menu offers both actions');

    // Edit: the first dialog renames, the second recolours.
    await page.eval(`[...document.querySelectorAll('.picker .picker-item')].find((b) => b.textContent.includes('Edit colour preset')).click()`);
    await until(() => page.eval(`!!document.querySelector('dialog.sc-dialog')`), { what: 'the rename dialog' });
    assert.equal(await page.eval(`document.querySelector('dialog.sc-dialog .sc-field-label')?.textContent`), 'Preset name');
    assert.equal(await page.eval(`document.querySelector('dialog.sc-dialog .sc-input')?.value`), 'Red');
    await page.eval(`(() => { const i = document.querySelector('dialog.sc-dialog .sc-input'); i.value = 'Amber'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('dialog.sc-dialog button[type="submit"]').click(); })()`);
    await until(() => page.eval(`document.querySelector('dialog.sc-dialog .sc-field-label')?.textContent.startsWith('Preset colour')`), { what: 'the colour dialog' });
    assert.equal(await page.eval(`document.querySelector('dialog.sc-dialog .sc-input')?.value`), '#ff0000');
    await page.eval(`(() => { const i = document.querySelector('dialog.sc-dialog .sc-input'); i.value = '#ffaa00'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('dialog.sc-dialog button[type="submit"]').click(); })()`);

    await until(async () => (await label(0)) === 'Amber', { what: 'the renamed preset button' });
    assert.equal(await swatch(0), 'rgb(255, 170, 0)', 'the recoloured swatch');
    await until(() => page.eval(`[...document.querySelectorAll('.toast .toast-msg')].some((n) => n.textContent === 'Colour preset updated')`), { what: 'the preset-updated toast' });

    // The edit is panel state, so it lands in the layout's saved state.
    const saved = await until(async () => {
      const layout = await bus.kv.fetch('layout.playout-presets').catch(() => null);
      const presets = layout?.tree?.tabs?.[0]?.state?.presets;
      return presets?.[0]?.label === 'Amber' ? presets : null;
    }, { what: 'the preset in layout state' });
    assert.deepEqual(saved[0], { label: 'Amber', producer: { type: 'color', color: '#ffaa00' } });

    // The edited preset is still a usable source: a program take writes its colour record.
    await page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="preset:0"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.producer');
      return v?.type === 'color' && v.color === '#ffaa00';
    }, { what: 'the edited preset take' });

    // Remove: a right-click on the second preset asks first, then drops it.
    await page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="preset:1"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker .picker-item')].some((b) => b.textContent.includes('Remove colour preset: Blue'))`), { what: 'the second preset menu' });
    await page.eval(`[...document.querySelectorAll('.picker .picker-item')].find((b) => b.textContent.includes('Remove colour preset')).click()`);
    await until(() => page.eval(`!!document.querySelector('dialog.sc-dialog')`), { what: 'the remove confirmation' });
    assert.equal(await page.eval(`document.querySelector('dialog.sc-dialog .sc-dialog-message')?.textContent`), 'Blue');
    await page.eval(`document.querySelector('dialog.sc-dialog button[type="submit"]').click()`);
    await until(() => page.eval(`!document.querySelector('.sw-src[data-source="preset:1"]')`), { what: 'the removed preset button' });
    await until(() => page.eval(`[...document.querySelectorAll('.toast .toast-msg')].some((n) => n.textContent === 'Colour preset removed')`), { what: 'the preset-removed toast' });
    const after = await until(async () => {
      const layout = await bus.kv.fetch('layout.playout-presets').catch(() => null);
      const presets = layout?.tree?.tabs?.[0]?.state?.presets;
      return Array.isArray(presets) && presets.length === 1 ? presets : null;
    }, { what: 'the removed preset in layout state' });
    assert.equal(after[0].label, 'Amber');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
