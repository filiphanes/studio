/**
 * Browser test of the playout Multiview panel (GSTREAMER.md §3 T33), over CDP with headless Chromium. A scratch
 * hub serves a seeded multiview channel and a layout with the panel; a real bus client asserts that a click on a
 * cell writes the target layer's `next`, that Build runs `command.playout.grid`, and that overlay.html draws the
 * labels and the clock. No GStreamer engine is started: the WHEP preview stays black, which is the offline path
 * the panel must survive.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/playout-multiview-panel.test.mjs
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

async function until(fn, { timeout = 15_000, interval = 100, what = 'condition' } = {}) {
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
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1720, height: 980, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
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

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-multiview-'));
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
const multi = {
  name: 'Multiview',
  order: 1,
  width: 1920,
  height: 1080,
  frameRate: 50,
  sampleRate: 48000,
  audioChannels: 2,
  background: '#000000',
  tally: false,
};
const channelRecord = (id, rec) => ({ ...rec });
const topLeft = { x: 0, y: 0, width: 0.5, height: 0.5, opacity: 1 };
const topRight = { x: 0.5, y: 0, width: 0.5, height: 0.5, opacity: 1 };

test(
  'playout multiview panel: a cell click writes next, Build runs grid, overlay.html draws labels and the clock',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'pane',
      id: 'p1',
      tabs: [
        {
          id: 't1',
          panel: 'playout/multiview',
          state: { channel: 'mv', layout: '2x2', target: { channel: 'main', layer: 10 }, overlay: true },
        },
      ],
      activePanel: 't1',
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-multiview': { id: 'playout-multiview', name: 'Multiview', order: 0, tree },
        'channel.playout.main': channelRecord('main', channel),
        'channel.playout.mv': channelRecord('mv', multi),
        'playout.input.cam1': { name: 'Camera 1', order: 0, kind: 'rtsp', uri: 'rtsp://example/one', audio: { gain: 0, delay: 0 } },
        'playout.input.cam2': { name: 'Camera 2', order: 1, kind: 'rtsp', uri: 'rtsp://example/two', audio: { gain: 0, delay: 0 } },
        'playout.mv.layer.1.producer': { type: 'input', input: 'cam1' },
        'playout.mv.layer.1.label': 'Camera 1',
        'playout.mv.layer.1.transform': topLeft,
        'playout.mv.layer.2.producer': { type: 'input', input: 'cam2' },
        'playout.mv.layer.2.label': 'Camera 2',
        'playout.mv.layer.2.transform': topRight,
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
    const commandsReady = await until(
      () => bus.request('command.playout.clear', { channel: 'main', layer: 999999 }, { timeout: 800 }).then(() => true).catch(() => false),
      { timeout: 12_000, interval: 300, what: 'playout commands' },
    ).catch(() => false);
    t.diagnostic(commandsReady ? 'playout commands are served: CUT is exercised' : 'playout commands are not served: the double-click check is skipped');

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-multiview`);

    // The panel's 2x2 layout has four cell regions: two with the seeded input producers, two empty.
    await until(() => page.eval(`document.querySelectorAll('.mv-cell[data-cell]').length === 4`), { timeout: 20_000, what: 'the four cell regions' });
    await until(() => page.eval(`document.querySelectorAll('button.mv-cell').length === 2`), { timeout: 10_000, what: 'the two producer cells' });
    assert.equal(await page.eval(`document.querySelectorAll('button.mv-cell').length`), 2, 'two cells have producers');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('button.mv-cell')].map((b) => b.getAttribute('aria-label'))`), ['Camera 1', 'Camera 2']);
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-cell[data-cell]')].map((b) => b.dataset.cell)`), ['1', '2', '3', '4']);
    await page.shot('01-multiview');

    // The regions sit on the video's letterboxed picture (the channel is 1920x1080), not on the whole pane.
    const geometry = await page.eval(`(() => {
      const stage = document.querySelector('.mv-stage').getBoundingClientRect();
      const hit = document.querySelector('.mv-hit').getBoundingClientRect();
      return { sw: stage.width, sh: stage.height, left: hit.left - stage.left, top: hit.top - stage.top, w: hit.width, h: hit.height };
    })()`);
    assert.ok(geometry.w > 0 && geometry.h > 0, 'the hit area has a size');
    assert.ok(Math.abs(geometry.w / geometry.h - 16 / 9) < 0.01, `the hit area is 16:9 (${geometry.w}x${geometry.h})`);
    assert.ok(geometry.left >= 0 && geometry.top >= 0 && geometry.left + geometry.w <= geometry.sw + 0.5, 'the hit area is inside the stage');

    // A click writes the cell's producer to the target layer's next.
    await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').click()`);
    await until(async () => {
      const value = await bus.kv.fetch('playout.main.layer.10.next');
      return value?.type === 'input' && value.input === 'cam1';
    }, { timeout: 5000, what: 'the first cell click write' });
    await page.eval(`document.querySelector('.mv-cell[data-cell="2"]').click()`);
    await until(async () => {
      const value = await bus.kv.fetch('playout.main.layer.10.next');
      return value?.type === 'input' && value.input === 'cam2';
    }, { timeout: 5000, what: 'the second cell click write' });

    // A double-click runs CUT for the target layer (the click before it stages the cell as next).
    if (commandsReady) {
      await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').click()`);
      await until(async () => {
        const value = await bus.kv.fetch('playout.main.layer.10.next');
        return value?.type === 'input' && value.input === 'cam1';
      }, { timeout: 5000, what: 'the cell click before the double-click' });
      await wait(300); // the backend's KV watch before the command
      await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'the double-click CUT' });
    }

    // The layout editor: pick 1+4 and Build; the grid command writes the transforms and the overlay page.
    await page.eval(`(() => { const s = document.querySelector('[data-mv-layout]'); s.value = '1+4'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.eval(`document.querySelector('[data-mv-build]').click()`);
    await until(async () => (await bus.kv.fetch('playout.mv.layer.17.producer'))?.type === 'page', { timeout: 8000, what: 'the overlay page layer' });
    assert.equal(await bus.kv.fetch('playout.mv.layer.17.producer').then((p) => p.url), '/ext/playout/overlay.html?channel=mv');
    const main = await bus.kv.fetch('playout.mv.layer.1.transform');
    assert.ok(Math.abs(main.width - 2 / 3) < 1e-9, 'the main cell takes 2/3 of the frame');
    const small = await bus.kv.fetch('playout.mv.layer.2.transform');
    assert.ok(Math.abs(small.x - 2 / 3) < 1e-9 && Math.abs(small.height - 1 / 4) < 1e-9, 'the second cell is the first small cell');
    await wait(300);
    await page.shot('02-multiview-built');

    // overlay.html draws the two cell labels over a transparent page and a hub clock.
    await page.navigate(`http://127.0.0.1:${hub.port}/ext/playout/overlay.html?channel=mv`);
    await until(() => page.eval(`document.querySelectorAll('#cells .box').length === 2`), { timeout: 10_000, what: 'the two overlay boxes' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('#cells .label')].map((e) => e.textContent)`), ['Camera 1', 'Camera 2']);
    if (commandsReady) {
      // The CUT above put cam1 on program of `main` (a tally channel): the overlay's first box is red, not green.
      assert.equal(await page.eval(`document.querySelector('#cells .box[data-layer="1"]').classList.contains('program')`), true, 'the program input has a red border');
      assert.equal(await page.eval(`document.querySelector('#cells .box[data-layer="2"]').classList.contains('program')`), false);
    }
    assert.match(await page.eval(`document.getElementById('clock').textContent`), /^\d\d:\d\d:\d\d$/);
    assert.equal(await page.eval(`getComputedStyle(document.body).backgroundColor`), 'rgba(0, 0, 0, 0)', 'the overlay page is transparent');
    await page.shot('03-overlay');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
