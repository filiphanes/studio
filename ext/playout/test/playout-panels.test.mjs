/**
 * Browser-level test of the playout Layers and Switcher panels (T2C/T2D), driven over CDP with a headless
 * Chromium browser. A scratch hub serves a seeded layout; a real bus client asserts that the operator
 * controls write the keys the manifest declares.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-panels.test.mjs
 *
 * The backend is T20 (it checks and stores writes, no layer state machine yet), so this test drives the
 * panels' parameter writes; command-driven AUTO/CUT and the live tally flip need T24 and are covered by the
 * playout workflow test once it lands.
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
    errors: () => errors,
    async init() {
      await ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1720, height: 980, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
    async key(key) {
      const code = { Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38, Digit1: 49, Digit2: 50, Digit3: 51 }[key] ?? 0;
      const actual = key.startsWith('Digit') ? key.slice(5) : key;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: actual, code: key.startsWith('Digit') ? key : undefined, windowsVirtualKeyCode: code });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: actual, code: key.startsWith('Digit') ? key : undefined, windowsVirtualKeyCode: code });
    },
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    async shot(name) {
      if (!process.env.SHOTS) return;
      const res = await send('Page.captureScreenshot', { format: 'png' });
      await fsp.mkdir(path.resolve(process.env.SHOTS), { recursive: true });
      await fsp.writeFile(path.join(path.resolve(process.env.SHOTS), `${name}.png`), Buffer.from(res.data, 'base64'));
    },
    close: () => ws.close(),
  };
}

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-panels-'));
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

test(
  'playout panels: layers drive their keys, switcher drives preview/program, T-bar, keys and black',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.62,
      a: {
        type: 'split',
        id: 's2',
        direction: 'horizontal',
        ratio: 0.68,
        a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/layers' }], activePanel: 't1' },
        b: { type: 'pane', id: 'p3', tabs: [{ id: 't3', panel: 'playout/inspector' }], activePanel: 't3' },
      },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/switcher' }], activePanel: 't2' },
    };
    const now = Date.now();
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-panels': { id: 'playout-panels', name: 'Playout panels', order: 0, tree },
        'channel.playout.main': channel,
        'playout.input.cam1': { name: 'Camera 1', order: 0, kind: 'rtsp', uri: 'rtsp://example/one', audio: { gain: 0, delay: 0 } },
        'playout.input.cam2': { name: 'Camera 2', order: 1, kind: 'rtsp', uri: 'rtsp://example/two', audio: { gain: 0, delay: 0 } },
        'playout.main.layer.10.label': 'Opening',
        'playout.main.layer.10.producer': red,
        'playout.main.layer.10.next': green,
        'playout.main.layer.10.on': true,
        'playout.main.layer.10.blend': 'normal',
        'playout.main.layer.10.volume': 0,
        'playout.main.layer.10.live': { producer: red, next: green, visible: true, inputs: [], transition: null, fade: null, tweens: {} },
        'playout.main.layer.20.label': 'Clip',
        'playout.main.layer.20.producer': { type: 'media', file: 'ograf/media/clip.mp4' },
        'playout.main.layer.20.volume': -6,
        'playout.main.layer.20.paused': false,
        'playout.main.layer.20.position': 0,
        'playout.main.layer.20.live': {
          producer: { type: 'media', file: 'ograf/media/clip.mp4' },
          next: null,
          visible: true,
          inputs: [],
          transition: null,
          fade: null,
          tweens: {},
          file: 'ograf/media/clip.mp4',
          paused: false,
          position: 0,
          startedAt: now,
          start: 0,
          end: 0,
          loop: false,
          speed: 1,
          duration: 60,
        },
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
    // The panels, commands and schemas follow the extension's enabled state; the backend's own T24 wiring
    // may still be landing, so the command-driven checks below are skipped when it is not serving yet.
    await until(async () => (await bus.kv.fetch('ext.playout').catch(() => null))?.enabled === true, { timeout: 20_000, what: 'playout enabled' });
    const commandsReady = await until(
      () => bus.request('command.playout.clear', { channel: 'main', layer: 999999 }, { timeout: 800 }).then(() => true).catch(() => false),
      { timeout: 12_000, interval: 300, what: 'playout commands' },
    ).catch(() => false);
    t.diagnostic(commandsReady ? 'playout commands are served: AUTO, CUT and the T-bar are exercised' : 'playout commands are not served yet: command checks skipped');

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-panels`);

    // ── layers ──
    await until(() => page.eval(`document.querySelectorAll('.pl-row').length === 2`), { timeout: 20_000, what: 'two layer rows' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.pl-row')].map((r) => r.dataset.layer)`), ['20', '10'], 'top z-order first');
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="20"] .pl-prod').textContent.includes('clip.mp4')`), true);
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="10"] .pl-next').classList.contains('loaded')`), true, 'a loaded next is green');
    assert.equal(await page.eval(`document.querySelector('.pl-row[data-layer="10"]').classList.contains('air')`), true, 'a visible layer of a tally channel is red');
    await page.shot('01-layers');

    // On, blend and volume write their keys.
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-on]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.on')) === false, { what: 'the on toggle write' });
    await page.eval(`(() => { const s = document.querySelector('.pl-row[data-layer="10"] [data-blend]'); s.value = 'screen'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.blend')) === 'screen', { what: 'the blend write' });
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-volume]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.volume')) === 12, { what: 'the volume fader write' });

    // Clicking a layer selects it; the Inspector edits the manifest forms.
    await page.eval(`document.querySelector('.pl-row[data-layer="10"] .pl-label').click()`);
    await until(() => page.eval(`document.querySelector('.pl-row[data-layer="10"]').classList.contains('sel')`), { what: 'the selected layer row' });
    await until(() => page.eval(`document.querySelectorAll('.px-sec').length === 6`), { what: 'the layer forms in the Inspector' });
    assert.deepEqual(
      await page.eval(`[...document.querySelectorAll('.px-sec h4')].map((e) => e.textContent)`),
      ['Transform', 'Transition', 'Gate', 'Compressor', 'Equalizer'],
    );
    await page.shot('02-layers-inspector');
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-record="playout.main.layer.10.label"] input'); i.value = 'Overture'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.label')) === 'Overture', { timeout: 5000, what: 'the label write' });
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-record="playout.main.layer.10.transform"] input[id$="-transform-root-x"]'); i.value = '0.25'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.transform'))?.x === 0.25, { timeout: 5000, what: 'the transform form write' });

    // The media transport's mini play/pause writes the layer's `paused` key.
    await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-playpause]').click()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.20.paused')) === true, { what: 'the transport pause write' });
    await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-playpause]').click()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.20.paused')) === false, { what: 'the transport resume write' });

    // A media library drag onto a row writes `next`, converting the /files URL to a producer path.
    await page.eval(`(() => {
      const row = document.querySelector('.pl-row[data-layer="20"]');
      const dt = new DataTransfer();
      dt.setData('application/x-studio-cue', JSON.stringify({ item: 'media.media', value: '/files/ograf/media/other.mp4', title: 'Other' }));
      row.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      row.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.20.next');
      return v?.type === 'media' && v.file === 'ograf/media/other.mp4';
    }, { what: 'the media drop write' });
    // An output page dropped on a row becomes a `page` producer (the same cue-drag path).
    await page.eval(`(() => {
      const row = document.querySelector('.pl-row[data-layer="20"]');
      const dt = new DataTransfer();
      dt.setData('application/x-studio-cue', JSON.stringify({ item: 'shell.output', value: '/ext/ograf/renderer.html?renderer=main', title: 'Renderer' }));
      row.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.20.next');
      return v?.type === 'page' && v.url === '/ext/ograf/renderer.html?renderer=main';
    }, { what: 'the output-page drop write' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].some((b) => b.title === 'Add layer')`), true, 'the add-layer menu is in the header');

    // ── switcher ──
    await until(() => page.eval(`document.querySelectorAll('.sw-bus.program .sw-src').length === 2`), { timeout: 15_000, what: 'the input source buttons' });
    assert.equal(await page.eval(`document.querySelectorAll('.sw-src .sw-thumb').length`), 0, 'the switcher source buttons have no thumbnails');
    await page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam1"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.next');
      return v?.type === 'input' && v.input === 'cam1';
    }, { what: 'the preview write' });
    if (commandsReady) {
      // Let the backend's KV watch deliver `next` before the command (bus and KV travel different paths).
      await wait(300);
      // AUTO takes the preview; the program button turns red from the layer's live record.
      await page.eval(`document.querySelector('.sw-auto').click()`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'AUTO to take the preview' });
      await until(() => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam1"]').classList.contains('on-air')`), { what: 'the AUTO tally' });
    }
    await page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam2"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.producer');
      return v?.type === 'input' && v.input === 'cam2' && v.transition?.style === 'cut';
    }, { what: 'the program cut write' });
    if (commandsReady) {
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'the program cut to land' });
      await until(() => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam2"]').classList.contains('on-air')`), { what: 'the program tally' });
    }

    // Header transition controls write the bus transition with swap forced on.
    await page.eval(`(() => { const s = document.querySelector('.pane-toolbar select[title="Transition style"]'); s.value = 'dip'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => {
      const t = await bus.kv.fetch('playout.main.layer.10.transition');
      return t?.style === 'dip' && t.swap === true;
    }, { what: 'the transition style write' });
    await page.eval(`(() => { const i = document.querySelector('.pane-toolbar input[title="Duration (ms)"]'); i.value = '900'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.transition'))?.duration === 900, { timeout: 5000, what: 'the transition duration write' });

    // The T-bar writes mix latest-wins; dragged to 1 it completes a manual take.
    await page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam1"]').click()`);
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.next');
      return v?.type === 'input' && v.input === 'cam1';
    }, { what: 'the second preview write' });
    await wait(300); // the backend's KV watch before the mix writes
    await page.eval(`document.querySelector('.sw-tbar sc-fader').dispatchEvent(new CustomEvent('input', { detail: { value: 0.5 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.mix')) === 0.5, { what: 'the T-bar mix write' });
    await page.eval(`document.querySelector('.sw-tbar sc-fader').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.mix')) === 1, { what: 'the T-bar at 1' });
    if (commandsReady) {
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'the T-bar take to complete' });
      await until(() => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam1"]').classList.contains('on-air')`), { what: 'the T-bar program tally' });
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.next?.input === 'cam2', { what: 'swap to put the old program on preview' });
      await until(() => page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam2"]').classList.contains('is-next')`), { what: 'the preview tally' });

      // CUT takes the preview immediately, with the same swap rule.
      await wait(300);
      await page.eval(`document.querySelector('.sw-cut').click()`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'CUT to take the preview' });
      await until(() => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam2"]').classList.contains('on-air')`), { what: 'the CUT tally' });
      // The CUT still swaps: the picture it replaced is the new preview (the program click's own cut transition
      // must not travel with that picture and turn the next CUT into a consume).
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.next?.input === 'cam1', { what: 'the CUT stages the replaced picture' });
      await until(() => page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam1"]').classList.contains('is-next')`), { what: 'the preview tally after CUT' });

      // The same input in program and preview keeps both tallies.
      await page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam2"]').click()`);
      await until(async () => {
        const v = await bus.kv.fetch('playout.main.layer.10.next');
        return v?.type === 'input' && v.input === 'cam2';
      }, { what: 'the same-input preview write' });
      await until(() => page.eval(`document.querySelector('.sw-bus.program .sw-src[data-source="input:cam2"]').classList.contains('on-air') && document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam2"]').classList.contains('is-next')`), { what: 'both tallies for the same input' });
    }

    // Key and black layers toggle `on`; black creates its colour producer.
    await page.eval(`document.querySelector('.sw-keys [data-key-layer="20"]').shadowRoot.querySelector('button').click()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.20.on')) === false, { what: 'the key toggle' });
    await until(() => page.eval(`!document.querySelector('.sw-keys [data-key-layer="20"]').checked`), { what: 'the key toggle to show off' });
    await page.eval(`document.querySelector('.sw-keys [data-key-black]').shadowRoot.querySelector('button').click()`);
    await until(async () => {
      const p = await bus.kv.fetch('playout.main.layer.1000.producer');
      return p?.type === 'color' && p.color === '#000000' && (await bus.kv.fetch('playout.main.layer.1000.on')) === true;
    }, { what: 'the black layer write' });

    // Number keys 1–9 load preview with the panel-local command.
    await page.eval(`document.querySelector('.sw-bus.preview .sw-src[data-source="input:cam1"]').focus()`);
    await page.key('Digit2');
    await until(async () => {
      const v = await bus.kv.fetch('playout.main.layer.10.next');
      return v?.type === 'input' && v.input === 'cam2';
    }, { what: 'the number-key preview' });
    await page.shot('03-switcher');

    if (commandsReady) {
      // The row's play/stop actions run the same layer commands with their explicit layer.
      await wait(300); // the KV `next` write before the take
      await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-action="play"]').click()`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer?.input === 'cam2', { timeout: 5000, what: 'the row play action' });
      await page.eval(`document.querySelector('.pl-row[data-layer="10"] [data-layer-action="stop"]').click()`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.10.live'))?.producer === null, { timeout: 5000, what: 'the row stop action' });

      // Clear is destructive and held: a press alone does nothing, a 550 ms hold removes the layer.
      await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-layer-action="clear"]').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))`);
      await wait(900);
      await page.eval(`document.querySelector('.pl-row[data-layer="20"] [data-layer-action="clear"]')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }))`);
      await until(async () => (await bus.kv.fetch('playout.main.layer.20.producer')) === undefined, { timeout: 5000, what: 'the held clear' });
    }

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'playout channels: add one, edit its record in the Inspector, remove it with a hold',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.6,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/channels' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/inspector' }], activePanel: 't2' },
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-channels': { id: 'playout-channels', name: 'Playout channels', order: 0, tree },
        'channel.playout.main': channel,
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
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-channels`);

    // The seeded channel is the one row, with its format.
    await until(() => page.eval(`document.querySelectorAll('[data-channel-name]').length === 1`), { timeout: 20_000, what: 'the seeded channel row' });
    assert.equal(await page.eval(`document.querySelector('[data-channel-name]').textContent`), 'Program');
    assert.equal(await page.eval(`document.querySelector('[data-channel-width]').textContent`), '1920');
    assert.equal(await page.eval(`document.querySelector('[data-channel-height]').textContent`), '1080');
    assert.equal(await page.eval(`document.querySelector('[data-channel-frame-rate]').textContent`), '50');
    assert.equal(await page.eval(`document.querySelector('[data-channel-sample-rate]').textContent`), '48000');
    assert.equal(await page.eval(`document.querySelector('[data-channel-audio-channels]').textContent`), '2');

    // Add one at the first preset: a full schema-valid record, named from the catalog.
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Add channel').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.trim() === '1920 × 1080')`), { what: 'the add-channel menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.trim() === '1920 × 1080').click()`);
    const key = await until(async () => (await bus.kv.keys('channel.playout.>')).find((k) => k !== 'channel.playout.main'), { timeout: 10_000, what: 'the new channel record' });
    const record = await bus.kv.fetch(key);
    assert.equal(record.name, 'Channel 1');
    assert.equal(record.order, 1);
    assert.equal(record.width, 1920);
    assert.equal(record.height, 1080);
    assert.equal(record.frameRate, 50);
    assert.equal(record.sampleRate, 48000);
    assert.equal(record.audioChannels, 2);
    assert.equal(record.background, '#000000');
    assert.equal(record.tally, false);

    // The new channel is selected for the Inspector, whose form edits the whole record.
    await until(() => page.eval(`document.querySelectorAll('[data-channel-name]').length === 2`), { what: 'two channel rows' });
    await until(() => page.eval(`document.querySelector('.ch-tbl .sc-tbl-row.sel [data-channel-name]')?.textContent === 'Channel 1'`), { what: 'the selected channel row' });
    await until(() => page.eval(`!!document.querySelector('[data-inspector-record="${key}"] input[id$="-name"]')`), { timeout: 10_000, what: 'the channel form in the Inspector' });
    await page.eval(`(() => { const i = document.querySelector('[data-inspector-record="${key}"] input[id$="-name"]'); i.value = 'Stage'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(key))?.name === 'Stage', { timeout: 5000, what: 'the channel name write' });
    await until(() => page.eval(`[...document.querySelectorAll('[data-channel-name]')].some((e) => e.textContent === 'Stage')`), { what: 'the renamed row' });

    // Removal is destructive and held, like an input or a layer.
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.ch-tbl .sc-tbl-row')].find((r) => r.querySelector('[data-channel-name]')?.textContent === 'Stage');
      row.querySelector('.sc-row-actions button').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
    })()`);
    await wait(900);
    await page.eval(`(() => {
      const row = [...document.querySelectorAll('.ch-tbl .sc-tbl-row')].find((r) => r.querySelector('[data-channel-name]')?.textContent === 'Stage');
      row?.querySelector('.sc-row-actions button')?.dispatchEvent(new PointerEvent('pointerup', { button: 0, bubbles: true }));
    })()`);
    await until(async () => (await bus.kv.fetch(key)) === undefined, { timeout: 5000, what: 'the held channel remove' });
    await until(() => page.eval(`document.querySelectorAll('[data-channel-name]').length === 1`), { what: 'the remaining channel row' });
    assert.equal(await page.eval(`document.querySelector('[data-channel-name]').textContent`), 'Program');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);

test(
  'playout channels survive a refresh: the selected channel and the records are still there',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.55,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/layers' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/channels' }], activePanel: 't2' },
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-refresh': { id: 'playout-refresh', name: 'Playout refresh', order: 0, tree },
        'channel.playout.main': channel,
        'channel.playout.side': { ...channel, name: 'Side', order: 1, tally: false },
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
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-refresh`);

    // Both channels are in the Layers picker and the Channels table.
    await until(() => page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      return !!s && [...s.options].some((o) => o.textContent === 'Program');
    })()`), { timeout: 20_000, what: 'the Layers channel picker' });
    await until(() => page.eval(`[...document.querySelectorAll('[data-channel-name]')].some((e) => e.textContent === 'Side')`), { timeout: 20_000, what: 'the Side channel row' });

    // Select Side and refresh at once: the panel state is flushed on pagehide, not only after the debounce.
    await page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      s.value = 'side';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-refresh`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the refreshed page load' });
    await until(() => page.eval(`[...document.querySelectorAll('[data-channel-name]')].some((e) => e.textContent === 'Side')`), { timeout: 20_000, what: 'the Side channel row after refresh' });
    await until(() => page.eval(`(() => {
      const s = [...document.querySelectorAll('.pane-toolbar select')].find((el) => [...el.options].some((o) => o.textContent === 'Side'));
      return s?.value === 'side';
    })()`), { timeout: 20_000, what: 'Side still selected after refresh' });
    const saved = await until(async () => {
      const rec = await bus.kv.fetch('layout.playout-refresh');
      return rec?.tree?.a?.tabs?.[0]?.state?.channel === 'side' && rec;
    }, { timeout: 10_000, what: 'the layout tab state with channel side' });
    assert.equal(saved.tree.a.tabs[0].state.channel, 'side');
    assert.ok(await bus.kv.fetch('channel.playout.side'), 'the Side channel record survives');
    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
