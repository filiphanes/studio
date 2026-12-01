/**
 * Colour inputs browser test: a colour source is an ordinary `playout.input.<i>` record (`kind: "color"`), so the
 * Inputs panel adds it, the Inspector recolours it and the Switcher lists it as a source with a swatch and takes it
 * as the normal input producer. Removing the record removes the source.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-colours.test.mjs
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
import { BusClient } from '../../../public/bus-client.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-colours-'));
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
  'playout colour inputs: the Inputs panel adds one, the Inspector recolours it and the Switcher takes it',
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
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.3,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/inputs' }], activePanel: 't1' },
      b: {
        type: 'split',
        id: 's2',
        direction: 'horizontal',
        ratio: 0.55,
        a: {
          type: 'pane',
          id: 'p2',
          tabs: [{ id: 't2', panel: 'playout/switcher', state: { channel: 'main', bus: 10, keys: [20], black: 1000, showPreview: false } }],
          activePanel: 't2',
        },
        b: { type: 'pane', id: 'p3', tabs: [{ id: 't3', panel: 'playout/inspector' }], activePanel: 't3' },
      },
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-colours': { id: 'playout-colours', name: 'Playout colours', order: 0, tree },
        'channel.playout.main': channel,
        'playout.main.layer.10.label': 'Bus',
        'playout.main.layer.10.producer': { type: 'color', color: '#000000' },
        'playout.main.layer.10.on': true,
        'playout.main.layer.10.live': { producer: { type: 'color', color: '#000000' }, next: null, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
        'playout.input.red': { name: 'Red', order: 0, kind: 'color', color: '#ff0000', audio: { gain: 0, delay: 0 } },
        'playout.input.blue': { name: 'Blue', order: 1, kind: 'color', color: '#0000ff', audio: { gain: 0, delay: 0 } },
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
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-colours`);
    await until(() => page.eval(`!!document.querySelector('.sw') && !!document.querySelector('.pi') && !!document.querySelector('.px')`), { timeout: 20_000, what: 'the three panels' });

    // The seeded colour inputs are Switcher sources with their swatches.
    await until(() => page.eval(`!!document.querySelector('.sw-bus.program .sw-src[data-source="input:red"]')`), { timeout: 20_000, what: 'the red source' });
    const label = (id) => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:${id}"] .sw-src-t')?.textContent ?? null`);
    const swatch = (id) => page.eval(`(() => { const s = document.querySelector('.sw-bus.program .sw-src[data-source="input:${id}"] .sw-swatch'); return s ? getComputedStyle(s).backgroundColor : null; })()`);
    assert.equal(await label('red'), 'Red');
    assert.equal(await swatch('red'), 'rgb(255, 0, 0)');
    assert.equal(await label('blue'), 'Blue');

    // A program take writes the ordinary input producer.
    await page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:red"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.producer');
      return v?.type === 'input' && v.input === 'red';
    }, { what: 'the red take' });

    // The Inputs panel's Add menu adds a colour source.
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add input').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === 'Colour')`), { what: 'the colour add item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === 'Colour').click()`);
    const added = await until(async () => {
      for (const key of await bus.kv.keys('playout.input.>')) {
        const rec = await bus.kv.fetch(key);
        if (rec?.kind === 'color' && !['red', 'blue'].includes(key.slice('playout.input.'.length))) return { key, rec };
      }
      return null;
    }, { timeout: 10_000, what: 'the added colour input' });
    const addedId = added.key.slice('playout.input.'.length);
    assert.equal(added.rec.color, '#ff0000');
    assert.equal(added.rec.name, 'Colour 1');
    assert.deepEqual(added.rec.audio, { gain: 0, delay: 0 });
    assert.equal(Number.isInteger(added.rec.order), true);

    // The new row is selected; the Inspector recolours it.
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record="playout.input.${addedId}"] input[id$="-color"]')`), { timeout: 10_000, what: 'the colour field' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record="playout.input.${addedId}"] input[id$="-color"]'); i.value = '#ffaa00'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(added.key))?.color === '#ffaa00', { timeout: 5000, what: 'the colour write' });

    // The Switcher's source follows the record: a new button, the new label and swatch.
    await until(() => page.eval(`!!document.querySelector('.sw-bus.program .sw-src[data-source="input:${addedId}"]')`), { timeout: 10_000, what: 'the added source button' });
    assert.equal(await label(addedId), 'Colour 1');
    assert.equal(await swatch(addedId), 'rgb(255, 170, 0)');
    await page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:${addedId}"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.producer');
      return v?.type === 'input' && v.input === addedId;
    }, { what: 'the added colour take' });

    // Removing the record removes the source (the row action is a hold).
    await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .sc-tbl-row')].some((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1')`), { what: 'the added row' });
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1');
      row.querySelector('.sc-act').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    })()`);
    await wait(700);
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.pi-tbl .sc-tbl-row')].find((r) => r.querySelector('.pi-name')?.textContent === 'Colour 1');
      row?.querySelector('.sc-act')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
    })()`);
    await until(async () => (await bus.kv.fetch(added.key).catch(() => null)) == null, { what: 'the removed colour record' });
    await until(() => page.eval(`!document.querySelector('.sw-bus.program .sw-src[data-source="input:${addedId}"]')`), { what: 'the removed source button' });

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
