/**
 * WHEP end to end: a scratch hub with `gst` and `playout` enabled, headless
 * Chromium on `ext/playout/view.html?channel=main`, the channel's H.264 over WebRTC through
 * `/playout/whep`, DELETE closing the session, and the `wr` graph gone 10 s after the last viewer; also when the
 * viewer crashed and sent no DELETE.
 *
 *   node test/run.mjs ext/playout/test/playout-whep-browser.test.mjs
 *
 * Skips without a Chromium-based browser (`CHROME_BIN`), the hub binary (`HUB_BIN`, default
 * dist/studio-agent) or the engine binary (built by `make -C ext/gst/engine`).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '@studio/bus';
import { startHub as startHarnessHub, cdp, freePort, killBrowser, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { stillPng } from '../../../test/helpers/png.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const HUB = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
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
    ? `${HUB} not found (run cargo dist)`
    : !ENGINE || !fs.existsSync(ENGINE)
      ? `the gst engine binary is missing (${ENGINE ?? 'no build for this platform'}; run make -C ext/gst/engine)`
      : undefined;




/** A minimal CDP session: evaluate and console errors (the rundown test's harness, trimmed). */

async function startHub() {
  return startHarnessHub({ prefix: 'studio-whep-' });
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
    // Headless Chrome needs its GPU path for presented frames; --disable-gpu decodes but never presents.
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
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/gst running' });
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/playout running' });
  // The seeded `main` channel's graph: its mix is what `view.html?channel=main` streams.
  await until(
    async () => (await bus.kv.fetch('gst/main/channel/main/status'))?.state === 'playing',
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
  await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/view.html?channel=main`);

  try {
    await until(() => page.eval(`document.readyState === 'complete'`), { timeout: 10_000, what: 'the page load' });
    // The video plays: currentTime advances and frames are decoded.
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

    // The graph is removed 10 s after the last session closed.
    await until(async () => (await bus.kv.fetch('gst/main/consumer/wr=main')) === undefined, {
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
    const graphKeys = (await bus.kv.keys('gst/main/consumer/**').catch(() => [])).filter((key) => key.startsWith('gst/main/consumer/wr='));
    const graphStatus = await bus.kv.fetch('gst/main/consumer/wr=main/status').catch(() => null);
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
  await fsp.writeFile(path.join(hub.home, 'files', 'ograf', 'media', 'still.png'), stillPng());
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/gst running' });
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/playout running' });
  // Disable Media so this test writes the live record the media input follows (the same shape its backend writes).
  await bus.kv.put('config/ext/media', { enabled: false });
  await until(async () => (await bus.kv.fetch(`ext/media/${bus.server.name}`))?.status === 'disabled', { timeout: 10_000, what: 'ext/media disabled' });

  const liveKey = 'media/main/live';
  const inputKey = 'playout/input/playback';
  const graphKey = 'gst/main/producer/in=playback';
  await bus.kv.store('channel/media/main', { name: 'Playback', order: 0 });
  await bus.kv.store(liveKey, {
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
  await until(async () => { const s = await bus.kv.fetch(`${graphKey}/status`); return s?.state === 'playing' && !s.eos; }, { timeout: 30_000, what: 'the still input playing (imagefreeze)' });
  await until(async () => (await bus.kv.fetch(`${inputKey}/status`))?.state === 'live', { timeout: 10_000, what: 'the still input live' });

  const target = await until(
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    },
    { timeout: 15_000, what: 'CDP page target' },
  );
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/view.html?target=input/playback`);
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
  await bus.kv.put('config/ext/gst', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/gst/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/gst running' });
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: 'ext/playout running' });

  // Reproduce a store where the channel is `channel-1` named "Main" and no channel key `main` exists: the
  // viewer's `?channel=main` must find it by its display name.
  const main = await bus.kv.fetch('channel/playout/main');
  assert.ok(main, 'the seeded channel exists');
  await bus.kv.put('channel/playout/channel-1', { ...main, name: 'Main', order: 1 });
  await bus.kv.delete('channel/playout/main');
  await until(async () => (await bus.kv.fetch('gst/main/channel/channel-1/status'))?.state === 'playing', { timeout: 30_000, what: 'channel-1 playing' });
  await until(async () => (await bus.kv.fetch('gst/main/channel/main')) === undefined, { timeout: 15_000, what: 'the old main channel gone' });

  const target = await until(
    async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    },
    { timeout: 15_000, what: 'CDP page target' },
  );
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/view.html?channel=main`);
  try {
    await until(() => page.eval(`document.readyState === 'complete'`), { timeout: 10_000, what: 'the page load' });
    await until(() => page.eval(`document.querySelector('video')?.currentTime > 0.5`), { timeout: 20_000, what: 'the first video frames' });
    const consumer = await bus.kv.fetch('gst/main/consumer/wr=main');
    assert.equal(consumer?.source, 'ch=channel-1', 'the viewer follows the channel named Main');
    assert.equal(await page.eval(`document.querySelector('video').videoWidth > 0`), true, 'the video has a picture');
    assert.deepEqual(page.errors(), [], `no console errors: ${page.errors().join(' | ')}`);
  } catch (err) {
    err.message += `\n--- hub log (tail) ---\n${hub.logs().slice(-5000)}`;
    throw err;
  }
});

test('WHEP: the engine stops encoding for a browser that crashed, and for a viewer that never connected', { timeout: 180_000, skip: SKIP }, async (t) => {
  const hub = await startHub();
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}`, name: 'whep-crash-test' }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let page = null;
  t.after(async () => {
    page?.close();
    await killBrowser(chrome);
    bus.close();
    await fsp.rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    await hub.stop();
  });
  const running = (id) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 30_000, what: `ext/${id} running` });
  const graphs = async () => (await bus.kv.keys('gst/main/consumer/*')).filter((key) => key.includes('/wr=')).sort();
  const input = () => bus.kv.fetch('gst/main/producer/in=red');

  await until(() => bus.status === 'online', { timeout: 20_000, what: 'bus online' });
  await bus.kv.put('config/ext/gst', { enabled: true });
  await running('gst');
  await until(async () => (await bus.kv.fetch('gst/main/status'))?.elements, { timeout: 30_000, what: 'gst/main/status' });
  await bus.kv.put('config/ext/playout', { enabled: true });
  await running('playout');
  await until(async () => (await bus.kv.fetch('gst/main/channel/main/status'))?.state === 'playing', { timeout: 30_000, what: 'the channel graph playing' });
  await bus.kv.put('playout/input/red', { name: 'Red', order: 0, kind: 'color', color: '#ff0000', audio: { gain: 0, delay: 0 } });

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { timeout: 15_000, what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl).init();
  await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/view.html?target=input/red`);
  try {
    await until(() => page.eval(`document.querySelector('video')?.currentTime > 0.5`), { timeout: 20_000, what: 'the first video frames' });
    assert.ok(await input(), 'the watched input runs');

    // An offer with no address in it, from a peer that is gone: ICE alone would wait for it for ever.
    const offer = await page.eval(`(async () => {
      const pc = new RTCPeerConnection();
      pc.addTransceiver('video', { direction: 'recvonly' });
      const { sdp } = await pc.createOffer();
      pc.close();
      return sdp;
    })()`);
    assert.doesNotMatch(offer, /a=candidate/);
    const response = await fetch(`http://127.0.0.1:${hub.port}/playout/whep/main`, { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: offer });
    assert.equal(response.status, 201);
    assert.deepEqual(await graphs(), ['gst/main/consumer/wr=input_red', 'gst/main/consumer/wr=main']);

    chrome.kill('SIGKILL');
    // 30 s until the engine gives a silent viewer up, and the 10 s that a graph waits for a viewer to come back.
    await until(async () => !(await graphs()).length, { timeout: 70_000, interval: 500, what: 'the graphs of the lost viewers removed' });
    await until(async () => !(await input()), { timeout: 10_000, what: 'the input let go' });
  } catch (err) {
    err.message += `\n--- wr keys ---\n${(await graphs().catch(() => [])).join(', ')}\n--- hub log (tail) ---\n${hub.logs().slice(-6000)}`;
    throw err;
  }
});
