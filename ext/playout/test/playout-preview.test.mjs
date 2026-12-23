/**
 * Browser test: the Switcher panel's WHEP previews.
 *
 * A scratch hub serves a seeded layout; a real bus client asserts what the panel writes. The engine is not
 * needed (the WHEP video stays black): the previews are exercised by their targets, the panel's writes and
 * the session release when CSS hides them.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-preview.test.mjs
 *
 * The Layers panel deliberately has no preview: its rows are the whole panel, and the program picture comes
 * from the shell Web panel's registered `view` output (or the Switcher's own previews).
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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-preview-'));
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
  'playout previews: the switcher WHEP targets, its writes and the Layers panel without a preview',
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
    const red = { type: 'color', color: '#ff0000' };
    const green = { type: 'color', color: '#00ff00' };
    const cam1 = { type: 'input', input: 'cam1' };
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.62,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/layers' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/switcher' }], activePanel: 't2' },
    };
    const hub = await startHub({
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-preview': { id: 'playout-preview', name: 'Playout preview', order: 0, tree },
        'channel/playout/main': channel,
        'playout/input/cam1': { name: 'Camera 1', order: 0, kind: 'stream', uri: 'rtsp://example/one', audio: { gain: 0, delay: 0 } },
        'playout/input/cam2': { name: 'Camera 2', order: 1, kind: 'stream', uri: 'rtsp://example/two', audio: { gain: 0, delay: 0 } },
        'playout/main/layer/10/label': 'Opening',
        'playout/main/layer/10/producer': red,
        'playout/main/layer/10/next': cam1,
        'playout/main/layer/10/on': true,
        'playout/main/layer/10/live': { producer: red, next: cam1, visible: true, inputs: ['cam1'], transition: null, fade: null, tweens: {} },
        'playout/main/layer/20/label': 'PiP',
        'playout/main/layer/20/producer': green,
        'playout/main/layer/20/on': true,
        'playout/main/layer/20/live': { producer: green, next: null, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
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

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-preview`);

    // ── the Layers panel is rows only; the program picture belongs to a registered output ──
    await until(() => page.eval(`document.querySelectorAll('.pl-row[data-layer]').length === 2`), { timeout: 20_000, what: 'two layer rows' });
    assert.equal(
      await page.eval(`document.querySelector('.pl').querySelectorAll('.plv, .pl-stage, .pl-box, .pl-frame').length`),
      0,
      'the Layers panel has no preview surface',
    );
    assert.match(await page.eval(`document.querySelector('.pl-row[data-layer="10"]').textContent`), /Opening/, 'the row names the layer');

    // ── the switcher previews: program is the mix, preview is the bus layer's back side ──
    await until(() => page.eval(`document.querySelectorAll('.sw-previews .plv').length === 2`), { what: 'two switcher previews' });
    await until(() => page.eval(`document.querySelector('.sw-previews .plv').dataset.target === 'main'`), { what: 'the program preview target' });
    assert.equal(await page.eval(`document.querySelectorAll('.sw-previews .plv')[1].dataset.target`), 'main/10/next', 'the switcher preview is the bus layer back side');
    await page.shot('01-previews');

    // ── a preview-bus click stages the source on the bus layer ──
    await page.eval(`document.querySelector('.sw-srcs .sw-src[data-source="input:cam2"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout/main/layer/10/next');
      return v?.type === 'input' && v.input === 'cam2';
    }, { what: 'the switcher preview write' });

    // ── existing panel controls still write ──
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-on]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/on')) === false, { what: 'the on toggle' });

    // A pane too small for a preview hides it instead of crushing the controls (container queries).
    await page.resize(500, 600);
    await wait(300);
    assert.equal(await page.eval(`getComputedStyle(document.querySelector('.sw-previews')).display`), 'none');
    // A preview that CSS hid releases its WHEP session (the helper's ResizeObserver).
    await until(() => page.eval(`document.querySelectorAll('.sw-previews .plv')[0].dataset.previewState === 'stopped'`), {
      timeout: 3000,
      interval: 100,
      what: 'the hidden Program preview to release its session',
    });
    await until(() => page.eval(`document.querySelectorAll('.sw-previews .plv')[1].dataset.previewState === 'stopped'`), {
      timeout: 3000,
      interval: 100,
      what: 'the hidden Preview preview to release its session',
    });

    // The previews release their sessions; nothing may report a console error with the engine offline.
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
