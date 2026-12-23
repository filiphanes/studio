/**
 * Switcher AUTO tally test: two AUTO takes in a row leave the picture they replaced in preview, and the preview
 * source button keeps its green tally. The engine is not needed: the layer machine preloads, waits for the graph
 * or the proload timeout, and completes the take. A bus client asserts the live records; the page asserts the
 * `on-air` / `is-next` classes.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-auto-tally.test.mjs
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
import { cdp, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { writeState } from '../../../test/helpers/state.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);




async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-auto-'));
  await writeState(home, seed);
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: 'hub HTTP' });
  } catch (err) {
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test(
  'switcher AUTO: the second take keeps the replaced picture in preview',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const channel = { name: 'Program', order: 0, width: 1920, height: 1080, frameRate: 50, sampleRate: 48000, audioChannels: 2, background: '#000000', tally: true };
    const input = (id, name, order) => ({ name, order, kind: 'stream', uri: `srt://127.0.0.1:${9100 + order}`, audio: { gain: 0, delay: 0 } });
    const cam1 = { type: 'input', input: 'cam1' };
    const cam2 = { type: 'input', input: 'cam2' };
    const tree = {
      type: 'pane',
      id: 'p1',
      tabs: [{ id: 't1', panel: 'playout/switcher', state: { channel: 'main', bus: 10, keys: [20], black: 1000, showPreview: false } }],
      activePanel: 't1',
    };
    const hub = await startHub({
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-auto': { id: 'playout-auto', name: 'Playout auto', order: 0, tree },
        'channel/playout/main': channel,
        'playout/input/cam1': input('cam1', 'Camera 1', 0),
        'playout/input/cam2': input('cam2', 'Camera 2', 1),
        'playout/input/cam3': { name: 'OGraf', order: 2, kind: 'page', pageUrl: '/n/ograf/renderer.html?renderer=main', width: 1920, height: 1080, frameRate: 50, audio: { gain: 0, delay: 0 } },
        'playout/main/layer/10/label': 'Bus',
        'playout/main/layer/10/producer': cam1,
        'playout/main/layer/10/next': cam2,
        'playout/main/layer/10/on': true,
        'playout/main/layer/10/transition': { style: 'mix', duration: 150, easing: 'linear', swap: true },
        'playout/main/layer/10/live': { producer: cam1, next: cam2, visible: true, inputs: ['cam1'], transition: null, fade: null, tweens: {} },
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
    await until(async () => (await bus.kv.fetch(`ext/playout/${bus.server.name}`).catch(() => null))?.status === 'running', { timeout: 20_000, what: 'playout running' });
    await until(() => bus.request('playout/@command/clear', { channel: 'main', layer: 999999 }, { timeout: 800 }).then(() => true).catch(() => false), { timeout: 15_000, interval: 250, what: 'playout commands' });

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-auto`);
    await until(() => page.eval(`document.querySelectorAll('.sw-srcs .sw-src[data-source^="input:"]').length >= 3`), { timeout: 20_000, what: 'the source buttons' });

    const tally = (row, id) => page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:${id}"]')?.classList.contains('${row === 'program' ? 'on-air' : 'is-next'}') ?? false`);

    // First AUTO: cam2 comes to program, cam1 goes to preview.
    await page.eval(`document.querySelector('.sw-auto').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam2', { timeout: 8000, what: 'the first AUTO' });
    await until(() => tally('preview', 'cam1'), { what: 'the first preview tally (cam1)' });

    // Second AUTO with no new preview: cam1 comes back to program, cam2 goes to preview.
    await page.eval(`document.querySelector('.sw-auto').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam1', { timeout: 8000, what: 'the second AUTO' });
    await until(() => tally('preview', 'cam2'), { what: 'the second preview tally (cam2)' });

    // Load cam3 and AUTO again: cam3 to program, cam1 to preview.
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam3"]').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.next?.input === 'cam3' || (await bus.kv.fetch('playout/main/layer/10/next'))?.input === 'cam3', { what: 'cam3 in preview' });
    await page.eval(`document.querySelector('.sw-auto').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam3', { timeout: 8000, what: 'the third AUTO' });
    await until(() => tally('preview', 'cam1'), { what: 'the third preview tally (cam1)' });

    const live = await bus.kv.fetch('playout/main/layer/10/live');
    assert.equal(live.producer.input, 'cam3');
    assert.equal(live.next.input, 'cam1', 'the third AUTO stages the replaced picture');
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
    assert.equal(await tally('program', 'cam1'), false, 'cam1 is no longer program');
    assert.equal(await tally('program', 'cam3'), true, 'cam3 is program');

    // Two AUTO presses inside one transition: the second interrupts the first, and the picture the pair replaces
    // is still staged on preview (not consumed).
    await page.eval(`document.querySelector('.sw-auto').click()`);
    await wait(40);
    await page.eval(`document.querySelector('.sw-auto').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam1', { timeout: 8000, what: 'the interrupted AUTO pair' });
    await until(() => tally('preview', 'cam3'), { what: 'the preview tally after an interrupted pair (cam3)' });
    const afterPair = await bus.kv.fetch('playout/main/layer/10/live');
    assert.equal(afterPair.next.input, 'cam3', 'the interrupted pair stages the picture it replaced');
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
