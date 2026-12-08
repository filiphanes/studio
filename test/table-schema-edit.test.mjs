/**
 * Browser-level test of schema-driven table editing: double-click starts an editable cell only when the
 * record's declared schema says the field is writable, scalar fields use the schema controls inline, and
 * objects/arrays open the record form in a popover. Covers the KV Browser and the playout tables.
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
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function until(fn, { timeout = 25_000, interval = 100, what = 'condition' } = {}) {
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
      await send('Emulation.setDeviceMetricsOverride', { width: 1720, height: 980, deviceScaleFactor: 1, mobile: false });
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

const pane = (id, tabs, active = tabs[0].id) => ({ type: 'pane', id, tabs, activePanel: active });

test('schema table editing: inline scalars, record form popover and writable-only cells', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-schema-edit-'));
  const layoutId = 'schema-edit';
  const channel = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
  const tree = pane('p1', [
    { id: 't-ch', panel: 'playout/channels' },
    { id: 't-in', panel: 'playout/inputs' },
    { id: 't-out', panel: 'playout/outputs', state: { channel: 'main' } },
    { id: 't-layers', panel: 'playout/layers' },
    { id: 't-kv', panel: 'shell/kv-browser' },
  ]);
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(
    path.join(home, 'data', 'state.json'),
    JSON.stringify({
      savedAt: new Date().toISOString(),
      kv: {
        [`layout/${layoutId}`]: { id: layoutId, name: 'Schema edit', order: 9, tree },
        'config/ext/playout': { enabled: true },
        'channel/playout/main': channel,
        'playout/input/cam': { name: 'Camera 1', order: 0, kind: 'srt', uri: 'srt://0.0.0.0:9000', mode: 'listener', audio: { gain: 0, delay: 0 } },
        'playout/input/cam/status': { state: 'idle' },
        'playout/main/output/out': { name: 'Stream', kind: 'srt', url: 'srt://0.0.0.0:9100', mode: 'listener' },
        'playout/main/output/out/on': true,
        'playout/main/layer/30/label': 'Lower',
        'rundown/active': 'test-list',
      },
    }),
  );
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const hubEnv = { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
  const hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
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
  await page.navigate(`http://127.0.0.1:${PORT}/${layoutId}`);
  await until(() => page.eval(`document.readyState === 'complete' && !!studio.engine`), { what: `the shell\n${log}` });
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.status === 'online')()`), { what: 'page bus online' });
  await until(() => page.eval(`(async () => !!(await import('/schemas.js')).schemaFor('rundown/active') && !!(await import('/schemas.js')).schemaFor('channel/playout/main'))()`), {
    timeout: 20_000,
    what: 'the declared schemas',
  });
  const activate = (panel) => page.eval(`(() => {
    const tree = studio.engine.getTree();
    const tab = tree.tabs.find((t) => t.panel === ${JSON.stringify(panel)});
    studio.engine.activateTab(tree.id, tab.id);
  })()`);
  const valueOf = async (key) => bus.kv.fetch(key);

  // ── KV Browser: a scalar schema field edits inline through the schema control ──
  await activate('shell/kv-browser');
  await until(() => page.eval(`[...document.querySelectorAll('.bi-kv .sc-tbl-row')].some((r) => r.querySelector('.kv-key')?.textContent === 'rundown/active')`), { timeout: 20_000, what: 'the KV rows' });
  await page.eval(`(() => {
    const row = [...document.querySelectorAll('.bi-kv .sc-tbl-row')].find((r) => r.querySelector('.kv-key')?.textContent === 'rundown/active');
    row.querySelector('.kv-val').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.bi-kv .kv-val input')`), { what: 'the scalar schema editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.bi-kv .kv-val input');
    input.value = 'next-list';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('rundown/active')) === 'next-list', { what: 'the scalar schema write' });

  // A read-only declared value is not an edit target at all (no pencil, no editor on double-click).
  await until(() => page.eval(`[...document.querySelectorAll('.bi-kv .sc-tbl-row')].some((r) => r.querySelector('.kv-key')?.textContent === 'playout/input/cam/status')`), {
    what: 'the read-only KV row',
  });
  const readOnlyCell = await page.eval(`(() => {
    const row = [...document.querySelectorAll('.bi-kv .sc-tbl-row')].find((r) => r.querySelector('.kv-key')?.textContent === 'playout/input/cam/status');
    const cell = row?.querySelector('.kv-val');
    if (!cell) return null;
    const editable = cell.classList.contains('sc-edit');
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    return editable;
  })()`);
  assert.equal(readOnlyCell, false, 'a read-only schema value is not editable');
  await wait(250);
  assert.equal(await page.eval(`!!document.querySelector('.bi-kv .kv-val input')`), false, 'no editor opens for a read-only value');

  // ── KV Browser: an object opens the schema record form in a popover ──
  await page.eval(`(() => {
    const row = [...document.querySelectorAll('.bi-kv .sc-tbl-row')].find((r) => r.querySelector('.kv-key')?.textContent === 'channel/playout/main');
    row.querySelector('.kv-val').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.sc-tbl-edit-pop:popover-open .sf-form input[id$="-name"]')`), { what: 'the record form popover' });
  await page.eval(`(() => {
    const input = document.querySelector('.sc-tbl-edit-pop:popover-open .sf-form input[id$="-name"]');
    input.value = 'Program A';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.sc-tbl-edit-pop:popover-open .sc-tbl-edit-actions .sc-btn-primary').click();
  })()`);
  await until(async () => (await valueOf('channel/playout/main'))?.name === 'Program A', { what: 'the record form write' });

  // ── Channels: a text cell and a numeric cell inline edit from their schemas ──
  await activate('playout/channels');
  await until(() => page.eval(`[...document.querySelectorAll('.ch-tbl .ch-name')].some((e) => e.textContent === 'Program A')`), { timeout: 20_000, what: 'the channel row' });
  await page.eval(`(() => {
    const name = [...document.querySelectorAll('.ch-tbl .ch-name')].find((e) => e.textContent === 'Program A');
    name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.ch-tbl .sc-cell-main input')`), { what: 'the channel name editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.ch-tbl .sc-cell-main input');
    input.value = 'Program B';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('channel/playout/main'))?.name === 'Program B', { what: 'the channel name write' });

  await until(() => page.eval(`!!document.querySelector('.ch-tbl [data-channel-width]')`), { what: 'the channel width cell' });
  await page.eval(`(() => {
    const cell = document.querySelector('.ch-tbl [data-channel-width]').closest('.sc-cell');
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.ch-tbl .sc-cell-main input[type="number"]')`), { what: 'the channel width editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.ch-tbl .sc-cell-main input[type="number"]');
    input.value = '1280';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('channel/playout/main'))?.width === 1280, { what: 'the channel width write' });

  // ── Inputs: the kind is a schema enum select and writes the record ──
  await activate('playout/inputs');
  await until(() => page.eval(`[...document.querySelectorAll('.pi-tbl .pi-name')].some((e) => e.textContent === 'Camera 1')`), { timeout: 20_000, what: 'the input row' });
  await page.eval(`(() => {
    const name = [...document.querySelectorAll('.pi-tbl .pi-name')].find((e) => e.textContent === 'Camera 1');
    name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.pi-tbl .sc-cell-main input')`), { what: 'the input name editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.pi-tbl .sc-cell-main input');
    input.value = 'Camera A';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('playout/input/cam'))?.name === 'Camera A', { what: 'the input name write' });
  await until(() => page.eval(`!!document.querySelector('.pi-tbl .sc-tbl-row .sc-cell:nth-child(2)')`), { what: 'the input kind cell' });
  // The kind select writes the record. A write lost to a reconnect or a stale revision is retried like an
  // operator would; the KV value is the assertion either way.
  let kind;
  let lastError = null;
  for (let attempt = 0; attempt < 3 && kind !== 'rtsp'; attempt++) {
    await page.eval(`(() => {
      const cell = document.querySelector('.pi-tbl .sc-tbl-row .sc-cell:nth-child(2)');
      if (!cell) return;
      if (!cell.querySelector('.sc-cell-main select')) cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      const select = cell.querySelector('.sc-cell-main select');
      if (!select || ![...select.options].some((o) => o.value === 'rtsp')) return;
      select.value = 'rtsp';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    try {
      await until(async () => ((kind = (await valueOf('playout/input/cam'))?.kind) === 'rtsp'), { timeout: 8000, what: 'the input kind write' });
    } catch (err) {
      lastError = err;
    }
  }
  assert.equal(kind, 'rtsp', `the input kind write (last kind: ${kind}${lastError ? `, ${lastError.message}` : ''})`);

  // ── Outputs: the name cell edits the output record ──
  await activate('playout/outputs');
  await until(() => page.eval(`[...document.querySelectorAll('.po-tbl .po-name')].some((e) => e.textContent === 'Stream')`), { timeout: 20_000, what: 'the output row' });
  await page.eval(`(() => {
    const name = [...document.querySelectorAll('.po-tbl .po-name')].find((e) => e.textContent === 'Stream');
    name.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  })()`);
  await until(() => page.eval(`!!document.querySelector('.po-tbl .sc-cell-main input')`), { what: 'the output name editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.po-tbl .sc-cell-main input');
    input.value = 'Stream A';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('playout/main/output/out'))?.name === 'Stream A', { what: 'the output name write' });

  // ── Layers: the label cell is a schema edit of the layer's own key ──
  await activate('playout/layers');
  await until(() => page.eval(`!!document.querySelector('.pl-row[data-layer="30"] .pl-label')`), { timeout: 20_000, what: 'the layer row' });
  await page.eval(`document.querySelector('.pl-row[data-layer="30"] .pl-label').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))`);
  await until(() => page.eval(`!!document.querySelector('.pl-row[data-layer="30"] .sc-cell-main input')`), { what: 'the layer label editor' });
  await page.eval(`(() => {
    const input = document.querySelector('.pl-row[data-layer="30"] .sc-cell-main input');
    input.value = 'Lower third';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(async () => (await valueOf('playout/main/layer/30/label')) === 'Lower third', { what: 'the layer label write' });

  assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join('\n')}`);
});
