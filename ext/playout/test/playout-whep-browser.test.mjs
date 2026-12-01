/**
 * WHEP end to end (GSTREAMER.md §2.5, §3 T30): a scratch hub with `gst` and `playout` enabled, headless
 * Chromium on `ext/playout/view.html?channel=main`, the channel's H.264 over WebRTC through
 * `/playout/whep`, DELETE closing the session, and the `wr` graph gone 10 s after the last viewer.
 *
 *   node --test ext/playout/test/playout-whep-browser.test.mjs
 *
 * Skips without a Chromium-based browser (`CHROME_BIN`), the hub binary (`HUB_BIN`, default
 * dist/studio-hub) or the engine binary (built by `node ext/gst/install.mjs`).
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
const HUB = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);
const ENGINE = (() => {
  if (process.env.GST_HOST_BIN) return path.resolve(process.env.GST_HOST_BIN);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'ext', 'gst', 'manifest.json'), 'utf8'));
  const goos = { win32: 'windows' }[process.platform] ?? process.platform;
  const goarch = { x64: 'amd64' }[process.arch] ?? process.arch;
  const rel = manifest.backend?.command?.[`${goos}-${goarch}`];
  return rel ? path.join(ROOT, 'ext', 'gst', rel) : null;
})();
const SKIP = !CHROME
  ? 'no Chromium-based browser found (set CHROME_BIN)'
  : !fs.existsSync(HUB)
    ? `${HUB} not found (run npm run test:ograf)`
    : !ENGINE || !fs.existsSync(ENGINE)
      ? `the gst engine binary is missing (${ENGINE ?? 'no build for this platform'}; run node ext/gst/install.mjs)`
      : undefined;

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

/** A minimal CDP session: evaluate and console errors (the rundown test's harness, trimmed). */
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

async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-whep-'));
  const PORT = await freePort();
  let log = '';
  const hub = spawn(HUB, [], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NATS_PORT: '-1',
      NATS_WS_PORT: '-1',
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
    throw new Error(`${err.message}\n${log}`);
  }
  return {
    home,
    port: PORT,
    logs: () => log,
    async stop() {
      if (hub.exitCode == null) {
        hub.kill('SIGINT');
        await Promise.race([once(hub, 'exit'), wait(5000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test('WHEP: view.html plays the channel, getStats decodes frames, DELETE closes, the graph goes after 10 s', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'whep-browser-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=' + DEBUG_PORT,
    '--no-first-run',
    '--no-default-browser-check',
    // S6: headless Chrome needs its GPU path for presented frames; --disable-gpu decodes but never presents.
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--user-data-dir=' + profile,
    'about:blank',
  ]);
  chrome.stderr.on('data', () => {});
  let page = null;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });

  await until(() => bus.status === 'online', { timeout: 20_000, what: 'bus online' });
  await bus.kv.put('config.ext.gst', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'running', { timeout: 30_000, what: 'ext.gst running' });
  await until(async () => (await bus.kv.fetch('gst.status'))?.elements, { timeout: 30_000, what: 'gst.status' });
  await bus.kv.put('config.ext.playout', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.playout'))?.status === 'running', { timeout: 30_000, what: 'ext.playout running' });
  // The seeded `main` channel's graph: its mix is what `view.html?channel=main` streams.
  await until(
    async () => (await bus.kv.fetch('gst.channel.main.status'))?.state === 'playing',
    { timeout: 30_000, what: 'the channel graph playing' },
  );

  const target = await until(
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    },
    { timeout: 15_000, what: 'CDP page target' },
  );
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/ext/playout/view.html?channel=main`);

  try {
    await until(() => page.eval(`document.readyState === 'complete'`), { timeout: 10_000, what: 'the page load' });
    // The video plays: currentTime advances and frames are decoded (the T30 acceptance).
    await until(() => page.eval(`document.querySelector('video')?.currentTime > 0.5`), { timeout: 20_000, what: 'the first video frames' });
    const first = await page.eval(`document.querySelector('video').currentTime`);
    await wait(1000);
    const second = await page.eval(`document.querySelector('video').currentTime`);
    assert.ok(second > first + 0.4, `currentTime advances (${first} → ${second})`);
    assert.equal(await page.eval(`document.querySelector('video').readyState >= 2`), true, 'the video has data');
    assert.equal(await page.eval(`document.querySelector('video').videoWidth > 0`), true, 'the video has a picture');

    const stats = await page.eval(`(async () => {
      const report = [...(await window.whep.stats())];
      const inbound = report.filter((s) => s.type === 'inbound-rtp' && s.kind === 'video');
      return inbound.map((s) => ({ framesDecoded: s.framesDecoded, framesReceived: s.framesReceived, packetsReceived: s.packetsReceived }));
    })()`);
    assert.ok(stats.length, 'an inbound video RTP stat exists');
    assert.ok(stats[0].framesDecoded > 0, `frames are decoded (${JSON.stringify(stats[0])})`);
    const decoded = stats[0].framesDecoded;
    await wait(1000);
    const later = await page.eval(`(async () => {
      const report = [...(await window.whep.stats())];
      return report.filter((s) => s.type === 'inbound-rtp' && s.kind === 'video').map((s) => s.framesDecoded);
    })()`);
    assert.ok(later[0] > decoded, `framesDecoded grows (${decoded} → ${later[0]})`);
    assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join(' | ')}`);

    // DELETE the session from the page, then stop the client: the first DELETE is 200, a second is 404.
    const status = await page.eval(`(async () => {
      const response = await fetch(window.whep.location, { method: 'DELETE' });
      const again = await fetch(window.whep.location, { method: 'DELETE' });
      await window.whep.stop();
      return [response.status, again.status];
    })()`);
    assert.deepEqual(status, [200, 404], 'DELETE closes the session; a second DELETE is 404');
    assert.equal(await page.eval(`window.whep.state`), 'stopped');

    // The graph is removed 10 s after the last session closed (§2.5).
    await until(async () => (await bus.kv.fetch('gst.consumer.wr=main')) === undefined, {
      timeout: 20_000,
      interval: 500,
      what: 'the wr graph removed after the grace period',
    });
  } catch (err) {
    const pageState = await page
      ?.eval(`({
        state: window.whep?.state ?? null,
        location: window.whep?.location ?? null,
        ready: document.querySelector('video')?.readyState ?? null,
        time: document.querySelector('video')?.currentTime ?? null,
        width: document.querySelector('video')?.videoWidth ?? null,
        paused: document.querySelector('video')?.paused ?? null,
        error: document.querySelector('video')?.error?.message ?? null,
      })`)
      .catch((error) => ({ evalError: error.message }));
    const graphKeys = (await bus.kv.keys('gst.consumer.>').catch(() => [])).filter((key) => key.startsWith('gst.consumer.wr='));
    const graphStatus = await bus.kv.fetch('gst.consumer.wr=main.status').catch(() => null);
    err.message += `\n--- page ---\n${JSON.stringify(pageState)}\n--- wr keys ---\n${graphKeys.join(', ')}\n--- wr status ---\n${JSON.stringify(graphStatus)}\n--- hub log (tail) ---\n${hub.logs().slice(-8000)}`;
    throw err;
  }
});

test('WHEP: a still media input has a picture at input/<i>', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'whep-still-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=' + DEBUG_PORT,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--user-data-dir=' + profile,
    'about:blank',
  ]);
  chrome.stderr.on('data', () => {});
  let page = null;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });

  await until(() => bus.status === 'online', { timeout: 20_000, what: 'bus online' });
  await fsp.mkdir(path.join(hub.home, 'files', 'ograf', 'media'), { recursive: true });
  await fsp.copyFile(path.join(ROOT, 'files', 'ograf', 'graphics', 'ebu-ograf', 'headline', 'thumbnails', '1280x720.png'), path.join(hub.home, 'files', 'ograf', 'media', 'still.png'));
  await bus.kv.put('config.ext.gst', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'running', { timeout: 30_000, what: 'ext.gst running' });
  await until(async () => (await bus.kv.fetch('gst.status'))?.elements, { timeout: 30_000, what: 'gst.status' });
  await bus.kv.put('config.ext.playout', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.playout'))?.status === 'running', { timeout: 30_000, what: 'ext.playout running' });
  // Disable Media so this test writes the live record the media input follows (the same shape the Media panel writes).
  await bus.kv.put('config.ext.media', { enabled: false });
  await until(async () => (await bus.kv.fetch('ext.media'))?.status === 'disabled', { timeout: 10_000, what: 'ext.media disabled' });

  const liveKey = 'media.main.live';
  const inputKey = 'playout.input.playback';
  const graphKey = 'gst.producer.in=playback';
  await bus.kv.put('channel.media.main', { name: 'Playback', order: 0 });
  await bus.kv.put(liveKey, {
    file: '/files/ograf/media/still.png',
    title: 'Still',
    itemKind: 'image',
    blank: false,
    paused: false,
    position: 0,
    startedAt: bus.now(),
    start: 0,
    end: 0,
    loop: false,
    duration: 0,
  });
  await bus.kv.put(inputKey, { name: 'Playback', order: 0, kind: 'media', channel: 'main', always: true, audio: { gain: 0, delay: 0 } });
  await until(async () => { const s = await bus.kv.fetch(`${graphKey}.status`); return s?.state === 'playing' && !s.eos; }, { timeout: 30_000, what: 'the still input playing (imagefreeze)' });
  await until(async () => (await bus.kv.fetch(`${inputKey}.status`))?.state === 'live', { timeout: 10_000, what: 'the still input live' });

  const target = await until(
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    },
    { timeout: 15_000, what: 'CDP page target' },
  );
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/ext/playout/view.html?target=input/playback`);
  try {
    await until(() => page.eval(`document.readyState === 'complete'`), { timeout: 10_000, what: 'the page load' });
    const picture = await until(() => page.eval(`(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && v.readyState >= 2 ? { w: v.videoWidth, h: v.videoHeight } : null; })()`), {
      timeout: 20_000,
      what: 'the still picture at input/playback',
    });
    assert.ok(picture.w > 0 && picture.h > 0, `the still has a picture (${JSON.stringify(picture)})`);
    const stats = await page.eval(`(async () => {
      const report = [...(await window.whep.stats())];
      return report.filter((s) => s.type === 'inbound-rtp' && s.kind === 'video').map((s) => s.framesDecoded);
    })()`);
    assert.ok(stats[0] > 0, `the still frame is decoded (${JSON.stringify(stats)})`);
    assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join(' | ')}`);
  } catch (err) {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  }
});

test('WHEP: view.html?channel=main finds the channel named Main (its id is channel-1)', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'whep-channel-name-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=' + DEBUG_PORT,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--user-data-dir=' + profile,
    'about:blank',
  ]);
  chrome.stderr.on('data', () => {});
  let page = null;
  t.after(async () => {
    page?.close();
    chrome.kill('SIGKILL');
    bus.close();
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });

  await until(() => bus.status === 'online', { timeout: 20_000, what: 'bus online' });
  await bus.kv.put('config.ext.gst', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.gst'))?.status === 'running', { timeout: 30_000, what: 'ext.gst running' });
  await until(async () => (await bus.kv.fetch('gst.status'))?.elements, { timeout: 30_000, what: 'gst.status' });
  await bus.kv.put('config.ext.playout', { enabled: true });
  await until(async () => (await bus.kv.fetch('ext.playout'))?.status === 'running', { timeout: 30_000, what: 'ext.playout running' });

  // Reproduce a store where the channel is `channel-1` named "Main" and no channel key `main` exists: the
  // viewer's `?channel=main` must find it by its display name.
  const main = await bus.kv.fetch('channel.playout.main');
  assert.ok(main, 'the seeded channel exists');
  await bus.kv.put('channel.playout.channel-1', { ...main, name: 'Main', order: 1 });
  await bus.kv.delete('channel.playout.main');
  await until(async () => (await bus.kv.fetch('gst.channel.channel-1.status'))?.state === 'playing', { timeout: 30_000, what: 'channel-1 playing' });
  await until(async () => (await bus.kv.fetch('gst.channel.main')) === undefined, { timeout: 15_000, what: 'the old main channel gone' });

  const target = await until(
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    },
    { timeout: 15_000, what: 'CDP page target' },
  );
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/ext/playout/view.html?channel=main`);
  try {
    await until(() => page.eval(`document.readyState === 'complete'`), { timeout: 10_000, what: 'the page load' });
    await until(() => page.eval(`document.querySelector('video')?.currentTime > 0.5`), { timeout: 20_000, what: 'the first video frames' });
    const consumer = await bus.kv.fetch('gst.consumer.wr=main');
    assert.equal(consumer?.source, 'ch=channel-1', 'the viewer follows the channel named Main');
    assert.equal(await page.eval(`document.querySelector('video').videoWidth > 0`), true, 'the video has a picture');
    assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join(' | ')}`);
  } catch (err) {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-5000)}`;
    throw err;
  }
});
