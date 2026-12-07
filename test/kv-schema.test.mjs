/**
 * Browser test of the schema-driven KV Browser: an extension's `properties` entry turns a record into a form
 * in the expanded row, edits go through revision-checked KV writes, and external writes update the form.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/kv-schema.test.mjs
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
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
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
    ready,
    errors: () => errors,
    async init() {
      await this.ready;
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
      if (!SHOTS) return;
      const res = await send('Page.captureScreenshot', { format: 'png' });
      await fsp.mkdir(SHOTS, { recursive: true });
      await fsp.writeFile(path.join(SHOTS, `${name}.png`), Buffer.from(res.data, 'base64'));
    },
    close: () => ws.close(),
  };
}

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-kv-'));
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  // format 2: the key-expression state (core/src/persist.rs FORMAT); without it the hub migrates the seed as a pre-Zenoh file.
  await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ format: 2, savedAt: new Date().toISOString(), kv: seed }));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ZENOH_PORT: '0',
      ZENOH_WS_PORT: '0',
      ZENOH_REST_PORT: '0',
      ZENOH_SCOUTING: '0',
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
  'KV Browser: an extension schema renders an editable form with revision-checked writes',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub({
      seed: {
        'layout/kv-test': {
          id: 'kv-test',
          name: 'KV test',
          order: 9,
          tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'shell/kv-browser' }], activePanel: 't1' },
        },
        'channel/media/program': { name: 'Program', kind: 'any' },
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--remote-debugging-port=' + DEBUG_PORT,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--user-data-dir=' + profile,
      'about:blank',
    ]);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    const target = await until(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        return targets.find((x) => x.type === 'page');
      },
      { what: 'CDP page target' },
    );
    const page = await cdp(target.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/kv-test`);

    const rowExpr = `[...document.querySelectorAll('.sc-tbl-row')].find((r) => r.textContent.includes('channel/media/program'))`;
    await until(() => page.eval(`!!${rowExpr}`), { what: 'the KV row' });
    await page.eval(`(() => { const r = ${rowExpr}; r.scrollIntoView({ block: 'center' }); (r.querySelector('.kv-val') ?? r.querySelectorAll('.sc-cell')[2]).click(); })()`);
    try {
      await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail .sc-field').length >= 2`), { what: 'the generated form' });
    } catch (err) {
      const diag = await page.eval(`JSON.stringify({
        rows: [...document.querySelectorAll('.sc-tbl-row')].map((r) => r.textContent.slice(0, 90)),
        detail: document.querySelector('.sc-tbl-detail')?.innerHTML.slice(0, 2500) ?? null,
        biDetail: document.querySelectorAll('.bi-kv-detail').length,
        fields: document.querySelectorAll('.bi-kv-detail .sc-field').length,
        expandable: document.querySelectorAll('.sc-expandable').length,
      })`);
      throw new Error(`${err.message}\n${diag}\nconsole errors: ${JSON.stringify(page.errors()).slice(0, 3000)}`);
    }

    // The instance schema's labels and the record's values are rendered.
    const labels = await page.eval(`[...document.querySelectorAll('.bi-kv-detail .sc-field-label')].map((e) => e.textContent.trim())`);
    assert.ok(labels.includes('Name') && labels.includes('Kind'), JSON.stringify(labels));
    assert.equal(await page.eval(`[...document.querySelectorAll('.bi-kv-detail select')].map((s) => s.value).join(',')`), 'any');
    await page.shot('kv-01-form');

    // A form edit writes the merged instance record; the media backend keeps it.
    await page.eval(`(() => { const i = [...document.querySelectorAll('.bi-kv-detail input')].find((i) => i.value === 'Program'); i.focus(); i.value = 'Program HD'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('channel/media/program'))?.name === 'Program HD', { what: 'the KV write' });
    await wait(300);
    assert.equal(await page.eval(`document.activeElement?.value`), 'Program HD', 'the echo does not move focus or overwrite the typing');

    // An external write appears in the open form (focus is elsewhere).
    await page.eval(`document.activeElement?.blur()`);
    await bus.kv.put('channel/media/program', { name: 'External', kind: 'video' });
    await until(() => page.eval(`[...document.querySelectorAll('.bi-kv-detail input')].some((i) => i.value === 'External')`), { what: 'the external value in the form' });

    // JSON mode shows the same record; Form mode comes back.
    await page.eval(`[...document.querySelectorAll('.bi-kv-mode')].find((b) => b.textContent === 'JSON').click()`);
    await until(() => page.eval(`document.querySelector('.bi-kv-json')?.textContent.includes('External')`), { what: 'the JSON view' });
    await page.eval(`[...document.querySelectorAll('.bi-kv-mode')].find((b) => b.textContent === 'Form').click()`);
    await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail .sc-field').length >= 2`), { what: 'the form view again' });

    // The OGraf renderer instance (numeric fields, defaults) renders from the same schema machinery.
    const renderers = `[...document.querySelectorAll('.sc-tbl-row')].find((r) => r.textContent.includes('channel/ograf/main'))`;
    await until(() => page.eval(`!!${renderers}`), { what: 'the renderers row' });
    await page.eval(`(() => { const r = ${renderers}; r.scrollIntoView({ block: 'center' }); (r.querySelector('.kv-val') ?? r.querySelectorAll('.sc-cell')[2]).click(); })()`);
    await until(() => page.eval(`document.querySelectorAll('.bi-kv-detail input[type=number]').length >= 3`), { what: 'the numeric schema form' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.bi-kv-detail input[type=number]')].some((i) => i.value === '1920')`), true);

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
