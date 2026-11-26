/**
 * Browser-level test of the shell's bus contract, driven over CDP with headless Chromium: binary payloads with raw
 * bytes, the hub clock sampled over NATS, events toasted on every station, and commands as requests whose failure
 * is toasted. It mounts only the shell extension's own panels, so the test does not depend on any other extension.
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

test('shell: binary bytes, the hub clock, events and failing commands on a station', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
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
  const WS_PORT = await freePort();
  const hubEnv = { ...process.env, PORT: String(PORT), NATS_PORT: '-1', NATS_WS_PORT: String(WS_PORT), STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
  let hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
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

  // An empty pane is a tab with no panel: the engine renders the panel picker, and picking one mounts it.
  await page.eval(`studio.engine.setTree({ type: 'pane', id: 'p-empty', tabs: [{ id: 't-empty', panel: null }], activePanel: 't-empty' })`);
  await until(() => page.eval(`document.querySelectorAll('.pane-picker-item').length > 0`), { what: 'the empty pane picker' });
  await page.eval(`document.querySelector('.pane-picker-item[data-panel="shell/clock"]').click()`);
  await until(() => page.eval(`!!document.querySelector('.panel-root[data-panel="shell/clock"]') && !document.querySelector('.pane-picker')`), {
    what: 'a panel picked from the empty pane',
  });

  // The hub clock: sampled over NATS, and the page and this process agree on it.
  await until(() => page.eval(`(async () => (await import('/bus-client.js')).bus.clock.source === 'nats')()`), { what: 'NATS clock samples' });
  await until(() => bus.clock.source === 'nats', { what: 'NATS clock samples (node)' });
  const skew = await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); return bus.now() - Date.now(); })()`);
  assert.ok(Math.abs(skew - bus.serverOffset) < 25, `page and node disagree on the hub clock: ${skew} vs ${bus.serverOffset}`);

  // Binary payloads: raw bytes cross from this client to the page as a Uint8Array.
  await page.eval(`(async () => { const { bus } = await import('/bus-client.js'); window.__got = null; bus.subscribe('probe.bytes', (d) => (window.__got = d instanceof Uint8Array ? Array.from(d) : d)); })()`);
  await wait(300);
  bus.publish('probe.bytes', new Uint8Array([0, 255, 7]));
  assert.deepEqual(await until(() => page.eval('window.__got'), { what: 'bytes on the page' }), [0, 255, 7]);

  // Events: a warn/error event from anywhere is toasted on the station.
  bus.publish('event.probe.error', { level: 'error', message: 'the probe failed', address: 'probe.level', time: bus.now() });
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => el.textContent.includes('the probe failed'))`), { what: 'event toast' });

  // Commands are the declared commands of running backends (manifest + ext.<id>, nothing in KV). Running one is
  // a request, and a failure (here the command's own error) is toasted on the station.
  const hasCommand = (id) => page.eval(`(async () => (await import('/commands.js')).has(${JSON.stringify(id)}))()`);
  await until(async () => (await bus.kv.fetch('ext.media').catch(() => null))?.status === 'running', { timeout: 20_000, what: 'the media backend' });
  await until(() => hasCommand('media.playPause'), { what: 'a declared command of a running backend' });
  assert.deepEqual(await bus.kv.keys('command.>'), [], 'no command records in KV');
  await page.eval(`(async () => (await import('/commands.js')).run('media.playPause', 'no-such-channel'))()`);
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => /no-such-channel/.test(el.textContent))`), { what: 'command failure toast' });
  // A served command replies.
  assert.equal(await page.eval(`(async () => (await import('/bus-client.js')).bus.request('command.media.stop', 'program'))()`), null);
  // A disabled extension's commands disappear at once, and come back with it.
  await bus.request('hub.ext.toggle', { id: 'media', enabled: false });
  await until(async () => !(await hasCommand('media.playPause')), { what: 'commands of a disabled extension removed' });
  await bus.request('hub.ext.toggle', { id: 'media', enabled: true });
  await until(() => hasCommand('media.playPause'), { timeout: 20_000, what: 'commands back once the backend runs' });

  // A crash is one error toast (the hub's event), and the restart is reported once the backend runs again.
  await until(async () => (await bus.kv.fetch('ext.media').catch(() => null))?.status === 'running', { timeout: 20_000, what: 'media running before the crash' });
  await bus.request('hub.ext.kill', 'media');
  await until(async () => (await bus.kv.fetch('ext.media').catch(() => null))?.status === 'running' && (await bus.kv.fetch('ext.media')).restarts > 0, { timeout: 20_000, what: 'media restarted' });
  await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((el) => /obnovil|recovered/.test(el.textContent))`), { what: 'the recovered toast' });
  assert.equal(await page.eval(`[...document.querySelectorAll('.toast')].filter((el) => /crashed|spadol/.test(el.textContent)).length`), 1, 'one toast per crash');

  // Panels and output pages come from the resolved manifests too; a `"channel": true` output repeats per channel.
  const catalog = (expr) => page.eval(`(async () => { const x = await import('/extensions.js'); return ${expr}; })()`);
  assert.ok(await catalog(`x.extensionPanels().some((p) => p.id === 'rundown/cue' && p.icon === 'cue' && p.title !== 'cue')`), 'a discovered panel, titled from its catalog');
  const rendererUrl = (id) => `/ext/ograf/renderer.html?renderer=${id}`;
  await until(() => catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('main'))} && o.title === 'Program')`), { what: 'the renderer output of channel.ograf.main' });
  await bus.kv.put('channel.ograf.side', { name: 'Side screen', width: 1920, height: 1080, frameRate: 50 });
  await until(() => catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('side'))} && o.title === 'Side screen')`), { what: 'an output for an added channel' });
  await bus.kv.delete('channel.ograf.side');
  await until(async () => !(await catalog(`x.extensionOutputs().some((o) => o.url === ${JSON.stringify(rendererUrl('side'))})`)), { what: 'the output of a deleted channel gone' });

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

  // Displays: every window is its own channel record, so two stations adding or editing windows never collide.
  await page.navigate(`http://127.0.0.1:${PORT}/panel.html?panel=displays/displays`);
  await until(() => page.eval(`!!document.querySelector('.disp-add')`), { what: 'the Displays panel' });
  const windowKeys = async () => (await bus.kv.keys('channel.displays.*')).sort();
  await page.eval(`document.querySelector('.disp-add').click()`);
  await until(async () => (await windowKeys()).length === 1, { what: 'one window record' });
  await bus.kv.put('channel.displays.other', { name: 'Other station', order: 5, url: '/ext/lyrics/output.html', mode: 'window', auto: false });
  await until(() => page.eval(`document.querySelectorAll('.disp-card, .disp-list > *').length >= 2`), { what: 'a window added elsewhere shows up' });
  await page.eval(`document.querySelector('.disp-add').click()`);
  await until(async () => (await windowKeys()).length === 3, { what: 'a second window record next to the other one' });
  assert.equal((await bus.kv.fetch('channel.displays.other')).name, 'Other station', 'the other station\'s window is untouched');
  assert.equal(await bus.kv.fetch('config.displays.plan'), undefined, 'no single plan record');

  // The panel page with no panel is the same picker; the URL carries no panel until one is chosen.
  await page.navigate(`http://127.0.0.1:${PORT}/panel.html`);
  await until(() => page.eval(`document.querySelectorAll('.pane-picker-item').length > 0`), { what: 'the picker on the panel page' });
  await page.eval(`document.querySelector('.pane-picker-item[data-panel="shell/health"]').click()`);
  await until(() => page.eval(`new URLSearchParams(location.search).get('panel') === 'shell/health'`), { what: 'the panel page URL' });
  await until(() => page.eval(`!!document.querySelector('.panel-root[data-panel="shell/health"]')`), { what: 'the health panel mounted' });

  // Going offline and back: both the shell and the panel page share the same boot, so the banner and
  // the offline class follow the bus and clear again when the hub returns.
  hub.kill('SIGKILL');
  await Promise.race([once(hub, 'exit'), wait(3000)]);
  await until(() => page.eval(`document.body.classList.contains('bus-offline')`), { timeout: 20_000, what: 'the offline class' });
  await until(() => page.eval(`!!document.getElementById('workspace')?.dataset.offlineText`), { what: 'the offline banner text' });
  await wait(500);
  hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: `restarted hub HTTP\n${log}` });
  await until(() => page.eval(`!document.body.classList.contains('bus-offline')`), { timeout: 30_000, what: 'the station back online' });

  assert.deepEqual(page.errors(), []);
});
