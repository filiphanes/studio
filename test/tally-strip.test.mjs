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
const BIBLE = path.resolve(process.env.BIBLE_ROOT ?? path.join(ROOT, '..', 'web-overlays'));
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

async function until(fn, { timeout = 10_000, interval = 50, what = 'condition' } = {}) {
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

async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-tally-'));
  await fsp.mkdir(path.join(home, 'lenverse', 'songs', 'test'), { recursive: true });
  // Two songs with two sections each: one is on air while the other is loaded into the panel.
  await fsp.writeFile(path.join(home, 'lenverse', 'songs', 'test', 'one.txt'), 'Amazing grace\nhow sweet the sound\n\nTwas grace that taught\nmy heart to fear\n');
  await fsp.writeFile(path.join(home, 'lenverse', 'songs', 'test', 'two.txt'), 'Great is thy faithfulness\n\nMorning by morning\nnew mercies I see\n');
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
      LYRICS_ROOT: path.join(home, 'lenverse'),
      BIBLE_ROOT: BIBLE,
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

/** A minimal CDP session over the built-in WebSocket client. */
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
    /** Press a key in the page (the browser, not a synthetic DOM event). */
    async key(name, code, vk) {
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    },
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    close: () => ws.close(),
  };
}

const connect = (hub) => new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
const running = (bus, id) => until(async () => (await bus.kv.fetch(`ext.${id}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });

test(
  'tally: browsing away keeps the live song / passage clickable in the sub-header',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub();
    const bus = connect(hub);
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--lang=en-US', '--accept-lang=en-US', '--user-data-dir=' + profile, 'about:blank']);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });
    await running(bus, 'lyrics');
    await running(bus, 'bible');
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
    const page = await cdp(target.webSocketDebuggerUrl).init();
    const base = `http://127.0.0.1:${hub.port}`;

    // ── Lyrics: Song A verse 2 is live, then Song B is loaded into the panel ──
    await bus.kv.put('lyrics.song', 'test/one.txt');
    await until(async () => (await bus.kv.fetch('lyrics.current'))?.path === 'test/one.txt', { what: 'Song A loaded' });
    await bus.kv.put('lyrics.index', 1);
    await until(async () => {
      const l = await bus.kv.fetch('lyrics.live');
      return l?.path === 'test/one.txt' && l.index === 1 && !!l.text;
    }, { what: 'Song A verse 2 live' });

    await page.navigate(`${base}/panel.html?panel=lyrics/operator`);
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'one'`), { what: 'Song A in the panel' });
    assert.equal(await page.eval(`!document.querySelector('.lyr-tally')?.hidden`), false, 'no redundant tally while the live song is loaded');

    await bus.kv.put('lyrics.song', 'test/two.txt');
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'two'`), { what: 'Song B loaded in the panel' });
    await until(() => page.eval(`!document.querySelector('.lyr-tally')?.hidden`), { what: 'the on-air tally' });
    assert.equal(await page.eval(`document.querySelector('.lyr-tally').textContent`), 'one');
    assert.equal(await page.eval(`document.querySelector('.lyr-tally').classList.contains('blank')`), false);
    assert.match(await page.eval(`document.querySelector('.lyr-tally').title`), /On air: one · verse 2/);

    // Space on the focused tally jumps back instead of firing the panel's NEXT shortcut.
    await page.eval(`document.querySelector('.lyr-tally').focus()`);
    await page.key(' ', 'Space', 32);
    await until(async () => (await bus.kv.fetch('lyrics.current'))?.path === 'test/one.txt', { what: 'Space on the tally to return' });
    assert.equal((await bus.kv.fetch('lyrics.live'))?.path, 'test/one.txt', 'Space did not take Song B live');
    await bus.kv.put('lyrics.song', 'test/two.txt');
    await until(() => page.eval(`!document.querySelector('.lyr-tally')?.hidden`), { what: 'Song B loaded again' });

    await bus.kv.put('lyrics.blank', true);
    await until(() => page.eval(`document.querySelector('.lyr-tally')?.classList.contains('blank') && !document.querySelector('.lyr-tally')?.hidden`), { what: 'the amber BLANK tally' });
    assert.equal(await page.eval(`document.querySelector('.lyr-tally').textContent`), 'BLANK');
    assert.match(await page.eval(`document.querySelector('.lyr-tally').title`), /blanked: one · verse 2/);

    // The amber tally returns to the blanked song and never unblanks it.
    await page.eval(`document.querySelector('.lyr-tally').click()`);
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'one'`), { what: 'the blanked song back in the panel' });
    assert.equal((await bus.kv.fetch('lyrics.live'))?.blank, true);
    assert.equal(await page.eval(`!document.querySelector('.lyr-tally')?.hidden && document.querySelector('.lyr-tally').classList.contains('blank')`), true);
    await until(() => page.eval(`document.activeElement?.classList.contains('lyr-panel')`), { what: 'focus returns to the verse list' });

    // Unblank, browse Song B again, and jump back with the red tally.
    await bus.kv.put('lyrics.blank', false);
    await until(() => page.eval(`document.querySelector('.lyr-tally')?.hidden === true`), { what: 'the tally gone when the live song is loaded' });
    await bus.kv.put('lyrics.song', 'test/two.txt');
    await until(() => page.eval(`!document.querySelector('.lyr-tally')?.hidden`), { what: 'the red tally again' });
    await page.eval(`document.querySelector('.lyr-tally').click()`);
    await until(async () => (await bus.kv.fetch('lyrics.current'))?.path === 'test/one.txt', { what: 'the live song loaded by the tally' });
    assert.equal((await bus.kv.fetch('lyrics.live'))?.path, 'test/one.txt');
    await until(() => page.eval(`document.querySelector('.lyr-v.live .txt')?.textContent.includes('Twas grace')`), { what: 'the live verse highlighted' });

    assert.deepEqual(page.errors(), []);

    // ── Bible: John 3:16 is live, then John 1 is browsed ──
    if (!fs.existsSync(path.join(BIBLE, 'static', 'bible'))) {
      console.log('(skipped the Bible tally: web-overlays Bible data not found)');
      page.close();
      return;
    }
    await bus.kv.put('bible.translation', 'kjv');
    await bus.kv.put('bible.ref', 'Jn 3,16');
    await until(async () => (await bus.kv.fetch('bible.live'))?.ref === 'John 3:16', { what: 'John 3:16 live' });
    await page.navigate(`${base}/panel.html?panel=bible/operator`);
    await until(() => page.eval(`document.querySelector('.scr-v[data-n="16"].live') != null`), { what: 'the live verse highlighted' });
    await until(() => page.eval(`document.querySelector('.scr-tally')?.textContent === 'John 3:16'`), { what: 'the Bible tally' });
    assert.equal(await page.eval(`document.querySelector('.scr-tally').classList.contains('live')`), true);

    await page.eval(`[...document.querySelectorAll('.scr-chaps .scr-chip')].find((b) => b.textContent === '1').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 1'`), { what: 'John 1 browsed' });
    assert.equal(await page.eval(`document.querySelector('.scr-tally')?.textContent`), 'John 3:16');
    assert.equal(await page.eval(`document.querySelector('.scr-tally').classList.contains('live')`), true);

    await bus.kv.put('bible.blank', true);
    await until(() => page.eval(`document.querySelector('.scr-tally')?.classList.contains('blank')`), { what: 'the amber Bible tally' });
    assert.match(await page.eval(`document.querySelector('.scr-tally').title`), /blanked: John 3:16/);
    await page.eval(`document.querySelector('.scr-tally').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 3'`), { what: 'the tally back to John 3' });
    assert.equal((await bus.kv.fetch('bible.live'))?.ref, 'John 3:16');
    assert.equal((await bus.kv.fetch('bible.live'))?.blank, true);

    // Space on the focused tally also returns to the passage instead of advancing the live verse.
    await page.eval(`[...document.querySelectorAll('.scr-chaps .scr-chip')].find((b) => b.textContent === '1').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 1'`), { what: 'John 1 browsed again' });
    await page.eval(`document.querySelector('.scr-tally').focus()`);
    await page.key(' ', 'Space', 32);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 3'`), { what: 'Space on the Bible tally' });
    assert.equal((await bus.kv.fetch('bible.live'))?.ref, 'John 3:16', 'Space did not advance the live passage');
    assert.equal((await bus.kv.fetch('bible.live'))?.blank, true);

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
