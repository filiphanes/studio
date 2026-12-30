/**
 * The shared channel picker on the panels that use one (OGraf Sources, Preview, Compositor), and the Player, which shows all channels. A scratch hub, headless Chromium over CDP, zero console errors.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../public/bus-client.js';
import { exited, freePort, until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;




test('one channel picker: every channel panel selects, adds and follows a channel', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-channel-picker-'));
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-channel-picker-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    hub.kill('SIGINT');
    await exited(hub);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
  });
  chrome.stderr.on('data', () => {});
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { what: `hub HTTP\n${log}` });
  bus.connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  for (const ext of ['ograf', 'media']) await until(async () => (await bus.kv.fetch(`ext/${ext}/${bus.server.name}`))?.status === 'running', { what: `${ext} backend` });

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`CDP connect failed: ${target.webSocketDebuggerUrl}`));
  });
  t.after(() => ws.close());
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setLocaleOverride', { locale: 'en-US' });
  // Pin the UI language before any panel loads: the assertions below read English strings.
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/panel.html?panel=shell/clock` });
  await until(() => evaluate(`!!document.querySelector('.panel-root')`), { what: 'the clock panel' });
  await evaluate(`localStorage.setItem('studio.lang', 'en')`);

  const open = async (panel) => {
    await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/panel.html?panel=${panel}` });
    await until(() => evaluate(`!!document.querySelector('.panel-root') && !document.querySelector('.panel-loading')`), { what: `${panel} mounted` });
    await wait(300);
  };
  const selectInfo = () =>
    evaluate(`(() => { const s = document.querySelector('.pane-toolbar select.tb-select'); return s ? { value: s.value, hidden: s.hidden, options: [...s.options].map((o) => o.value) } : null; })()`);
  /** A refresh keeps the channel the panel was on, also when it is not the first one. */
  const staysAfterReload = async (panel, channel) => {
    await until(async () => (await evaluate('location.search')).includes(`=${channel}`), { what: `${panel} saves its channel` });
    await evaluate('window.beforeReload = true');
    await send('Page.reload');
    await until(() => evaluate(`!window.beforeReload && !!document.querySelector('.panel-root') && !document.querySelector('.panel-loading')`), { what: `${panel} mounted again` });
    await until(async () => (await selectInfo())?.options?.length >= 2, { what: `${panel} channels after a reload` });
    await wait(300);
    assert.equal((await selectInfo()).value, channel, `${panel} keeps its channel after a reload`);
  };
  const clickChannelMenu = async () => {
    await wait(450); // a menu just closed suppresses an immediate reopen (openMenu's pickerDismissed guard)
    const clicked = await evaluate(`(async () => {
      const { icon } = await import('/icons.js');
      const svg = icon('more').innerHTML;
      const b = [...document.querySelectorAll('.pane-toolbar .tb-btn')].find((x) => x.querySelector('svg')?.innerHTML === svg);
      b?.click();
      return !!b;
    })()`);
    assert.equal(clicked, true, 'the channel menu button exists');
    await until(() => evaluate(`document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`), { what: 'the channel menu' });
  };
  const pickMenuItem = (match) =>
    evaluate(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.includes(${JSON.stringify(match)}))?.click()`);
  const menuTexts = () => evaluate(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].map((e) => e.textContent)`);

  // OGraf Sources: the menu adds a resolution channel and the select follows it.
  await open('ograf/sources');
  await until(async () => (await selectInfo())?.options?.includes('main'), { what: 'Sources channels' });
  await clickChannelMenu();
  assert.ok((await menuTexts()).some((text) => text.includes('1280')), 'the Sources menu adds a resolution channel');
  await pickMenuItem('1280');
  await until(async () => (await bus.kv.keys('channel/ograf/*')).length >= 2, { what: 'a new OGraf channel' });
  await until(async () => (await selectInfo())?.options?.length >= 2, { what: 'the Sources select options' });
  const ografChannel = (await selectInfo()).value;
  assert.notEqual(ografChannel, 'main', 'the new channel is selected');
  assert.ok((await bus.kv.keys('channel/ograf/*')).includes(`channel/ograf/${ografChannel}`));

  // Rename it inline: the select swaps for an input and the record gets the new name (regression:
  // the picker's element was undefined and the rename threw).
  await clickChannelMenu();
  await pickMenuItem('Rename');
  const diag = await evaluate(`(() => ({
    lang: document.documentElement.lang,
    menu: [...document.querySelectorAll('.picker:not(.ac) .picker-item')].map((e) => e.textContent),
    toolbar: document.querySelector('.pane-toolbar')?.innerHTML?.slice(0, 400) ?? null,
  }))()`);
  const renameStarted = await evaluate(`(() => {
    const input = document.querySelector('.pane-toolbar input.sc-input');
    if (!input) return false;
    input.value = 'Renamed';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  assert.equal(renameStarted, true, `the rename input replaces the select; diag: ${JSON.stringify(diag)} errors: ${JSON.stringify(errors)}`);
  await until(async () => (await bus.kv.fetch(`channel/ograf/${ografChannel}`))?.name === 'Renamed', { what: 'the renamed OGraf channel' });
  await staysAfterReload('ograf/sources', ografChannel);

  // Preview and Compositor follow the selected and then explicitly changed channel.
  await open('ograf/preview');
  await until(async () => (await selectInfo())?.options?.length >= 2, { what: 'Preview channels' });
  await evaluate(`(() => { const s = document.querySelector('.pane-toolbar select.tb-select'); s.value = 'main'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(async () => (await evaluate(`document.querySelector('.og-preview iframe')?.src ?? ''`)).includes('renderer=main'), { what: 'Preview follows main' });
  await evaluate(`(() => { const s = document.querySelector('.pane-toolbar select.tb-select'); s.value = ${JSON.stringify(ografChannel)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await staysAfterReload('ograf/preview', ografChannel);
  await open('ograf/compositor');
  await until(async () => (await selectInfo())?.options?.length >= 2, { what: 'Compositor channels' });
  await evaluate(`(() => { const s = document.querySelector('.pane-toolbar select.tb-select'); s.value = ${JSON.stringify(ografChannel)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(async () => (await evaluate(`document.querySelector('.og-comp iframe')?.src ?? ''`)).includes(`renderer=${ografChannel}`), { what: 'Compositor follows the channel' });
  await staysAfterReload('ograf/compositor', ografChannel);

  // Media shows every channel and has no picker: its ＋ adds one by kind, which is selected then and after a reload.
  const media = () => evaluate(`[...document.querySelectorAll('.md-ch')].map((r) => [r.dataset.channel, r.classList.contains('sel')])`);
  await open('media/player');
  await until(async () => (await media()).some(([id]) => id === 'program'), { what: 'Media channels' });
  await evaluate(`document.querySelector('.pane-toolbar .tb-btn[title="Add channel"], .pane-toolbar .tb-btn[title="New channel"]').click()`);
  await until(async () => (await menuTexts()).some((text) => /video/i.test(text)), { what: 'the kinds' });
  await evaluate(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => /video/i.test(e.textContent)).click()`);
  await until(async () => (await media()).length === 2, { what: 'a new media channel' });
  const chosen = async () => (await media()).filter(([, sel]) => sel).map(([id]) => id).join();
  const mediaChannel = await chosen();
  assert.notEqual(mediaChannel, 'program', 'the new media channel is selected');
  await until(async () => (await evaluate('location.search')).includes(`=${mediaChannel}`), { what: 'the Player saves its channel' });
  await send('Page.reload');
  await wait(500);
  await until(async () => (await chosen()) === mediaChannel, { what: 'the same channel after a reload' });

  // Browser windows: the panel reads its own catalog (no raw keys such as "windows.add").
  await open('browser-windows/windows');
  await until(() => evaluate(`!!document.querySelector('.disp-add')`), { what: 'the Browser windows add button' });
  assert.equal(await evaluate(`document.querySelector('.disp-add').textContent.trim()`), 'Add window');
  const emptyText = await evaluate(`document.querySelector('.sc-empty')?.textContent ?? ''`);
  assert.ok(emptyText.includes('No windows yet'), `the empty list is localized, got: ${emptyText}`);

  assert.deepEqual(errors, []);
});
