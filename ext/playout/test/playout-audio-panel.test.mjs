/**
 * Browser-level test of the playout Audio panel (STROM ST05), driven over CDP with headless Chromium.
 * A scratch hub serves a seeded channel; a real bus client asserts that the panel writes the audio keys the
 * manifest declares and that the meter and loudness streams reach the readouts.
 *
 *   HUB_BIN=dist/studio-hub node --test ext/playout/test/playout-audio-panel.test.mjs
 *
 * The panel is independent of the backend's state machines: the test seeds the audio keys, then checks the
 * writes (master fader, processor enable/preset, layer volume, gate/comp/EQ fields) and publishes a meter frame
 * and loudness records on the bus.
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
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-audio-panel-'));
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
const gate = { enabled: false, mode: 'gate', openThreshold: -40, closeThreshold: -50, attack: 5, hold: 50, release: 150, reduction: 0, ratio: 1 };
const comp = { enabled: false, threshold: 0, ratio: 1, attack: 10, release: 100, makeupGain: 0, knee: 0 };
const eq = {
  enabled: false,
  bands: [
    { enabled: false, type: 'off', frequency: 100, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 500, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 2000, gain: 0, q: 1 },
    { enabled: false, type: 'off', frequency: 8000, gain: 0, q: 1 },
  ],
};

test(
  'playout audio panel: master, processor and layer stories write their keys; meters and loudness render',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.58,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'playout/audio' }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: 'playout/inspector' }], activePanel: 't2' },
    };
    const hub = await startHub({
      seed: {
        'config.ext.playout': { enabled: true },
        'layout.playout-audio': { id: 'playout-audio', name: 'Audio', order: 0, tree },
        'channel.playout.main': channel,
        'channel.playout.aux': { ...channel, name: 'Aux', order: 1 },
        'playout.main.master': 0,
        'playout.main.masterProcessor': { enabled: false, preset: 'ebu-r128', inputGain: 0 },
        'playout.aux.master': -3,
        'playout.aux.masterProcessor': { enabled: false, preset: 'streaming', inputGain: -2 },
        'playout.main.layer.10.label': 'Host',
        'playout.main.layer.10.volume': -6,
        'playout.main.layer.10.gate': gate,
        'playout.main.layer.10.comp': comp,
        'playout.main.layer.10.eq': eq,
        'playout.main.layer.20.label': 'Music',
        'playout.main.layer.20.volume': 0,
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
    await until(async () => (await bus.kv.fetch('ext.playout').catch(() => null))?.status === 'running', { timeout: 30_000, what: 'playout running' });
    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-audio`);

    // ── rows and header order ──
    await until(() => page.eval(`document.querySelectorAll('.ap-row').length === 2`), { timeout: 45_000, what: 'two layer strips' }).catch(async (err) => {
      t.diagnostic('panel debug: ' + (await page.eval(`JSON.stringify({ url: location.href, ap: document.querySelectorAll('.ap').length, rows: document.querySelectorAll('.ap-row').length, panes: document.querySelectorAll('.pane').length, text: document.body.innerText.slice(0, 600) })`)));
      throw err;
    });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.ap-row')].map((r) => r.dataset.layer)`), ['20', '10'], 'top z-order first');
    assert.equal(await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-label').textContent`), 'Host');
    assert.equal(await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-db').textContent`), '-6.0 dB');
    const header = await page.eval(`[...document.querySelectorAll('.pane-toolbar > *')].map((e) => e.tagName + ':' + (e.title || e.textContent.trim()))`);
    t.diagnostic(`header: ${header.join(' | ')}`);
    assert.ok(header.some((x) => x.startsWith('SELECT:')), 'channel picker first');
    assert.ok(header.some((x) => x === 'BUTTON:Processor'), 'processor toggle in the header');
    assert.ok(await page.eval(`document.querySelector('.ap-master [data-master-fader]').tabIndex >= 0`), 'the master fader is keyboard reachable');
    await page.shot('01-audio');

    // ── master fader writes playout.<c>.master ──
    await page.eval(`document.querySelector('.ap-master [data-master-fader]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout.main.master')) === 12, { what: 'the master fader write' });

    // ── processor enable (header) and preset (master strip) merge the record ──
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').click()`);
    await until(async () => (await bus.kv.fetch('playout.main.masterProcessor'))?.enabled === true, { what: 'the processor enable write' });
    await until(() => page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').classList.contains('active')`), { what: 'the processor toggle to show on' });
    await wait(250); // the KV echo into this station's cache before the next merge
    // The master strip selects the master; the Inspector edits the processor record.
    await page.eval(`document.querySelector('.ap-master').click()`);
    await until(() => page.eval(`!!document.querySelector('.px [data-inspector-record="playout.main.masterProcessor"] select[id$="-masterProcessor-root-preset"]')`), { what: 'the master processor form' });
    await page.eval(`(() => { const s = document.querySelector('.px [data-inspector-record="playout.main.masterProcessor"] select[id$="-masterProcessor-root-preset"]'); s.value = 'speech'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => {
      const rec = await bus.kv.fetch('playout.main.masterProcessor');
      return rec?.preset === 'speech' && rec.enabled === true && rec.inputGain === 0;
    }, { what: 'the preset write, merged into the record' });
    await page.eval(`(() => { const i = document.querySelector('.px [data-inspector-record="playout.main.masterProcessor"] input[id$="-masterProcessor-root-inputGain"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.masterProcessor'))?.inputGain === 3, { what: 'the input gain write' });

    // ── layer fader and the three strip forms in the Inspector ──
    await page.eval(`document.querySelector('.ap-row[data-layer="20"] [data-audio-volume]').dispatchEvent(new CustomEvent('input', { detail: { value: 1 }, bubbles: true, composed: true }))`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.20.volume')) === 12, { what: 'the layer fader write' });

    await page.eval(`document.querySelector('.ap-row[data-layer="10"] .ap-label').click()`);
    await until(() => page.eval(`document.querySelector('.ap-row[data-layer="10"]').classList.contains('sel')`), { what: 'the selected audio strip' });
    await until(() => page.eval(`document.querySelectorAll('.px [data-inspector-record$=".gate"]').length === 1`), { what: 'the three strip forms' });
    assert.deepEqual(
      await page.eval(`[...document.querySelectorAll('.px-sec h4')].slice(0, 3).map((e) => e.textContent)`),
      ['Gate', 'Compressor', 'Equalizer'],
    );
    await page.shot('02-audio-inspector');

    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-gate-root-openThreshold"]'); i.value = '-30'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.gate'))?.openThreshold === -30, { timeout: 5000, what: 'the gate form write' });
    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-comp-root-ratio"]'); i.value = '4'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('playout.main.layer.10.comp'))?.ratio === 4, { timeout: 5000, what: 'the compressor form write' });
    await page.eval(`(() => { const i = document.querySelector('.px input[id$="-eq-bands-0-gain"]'); i.value = '3'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => {
      const rec = await bus.kv.fetch('playout.main.layer.10.eq');
      return rec?.bands?.length === 4 && rec.bands[0].gain === 3;
    }, { timeout: 5000, what: 'the EQ form write, merged over four bands' });

    // ── meter frame: one four-byte element per layer in ascending order, then the master last ──
    const frame = new Uint8Array([255, 255, 255, 255, 128, 128, 128, 128, 200, 200, 200, 200]);
    bus.publish('playout.main.meter', frame);
    await wait(100);
    bus.publish('playout.main.meter', frame);
    await until(() => page.eval(`document.querySelector('.ap-row[data-layer="10"] [data-audio-meter]').value > 0.99`), { what: 'the layer meter at 0 dBFS' });
    assert.ok((await page.eval(`document.querySelector('.ap-row[data-layer="20"] [data-audio-meter]').value`)) > 0.45, 'the second layer slice');
    assert.ok((await page.eval(`document.querySelector('.ap-master [data-master-meter]').value`)) > 0.7, 'the master (last four bytes)');

    // ── loudness readout: compact, and silence reads -200 ──
    bus.publish('playout.main.loudness', {
      momentary: -23.1,
      shortTerm: -23,
      integrated: -23.2,
      range: 4.1,
      truePeak: -1.2,
      samplePeak: -1,
      rms: [-20.1, -20.2],
      correlation: 0.98,
      channels: 2,
      time: Date.now(),
    });
    await until(() => page.eval(`document.querySelector('[data-loud="momentary"]').textContent === '-23.1'`), { what: 'the momentary readout' });
    assert.equal(await page.eval(`document.querySelector('[data-loud="integrated"]').textContent`), '-23.2');
    assert.equal(await page.eval(`document.querySelector('[data-loud="truePeak"]').textContent`), '-1.2');
    assert.match(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-text')].map((e) => e.textContent).join(' ')`), /MOM -23\.1/);
    bus.publish('playout.main.loudness', {
      momentary: -200,
      shortTerm: -200,
      integrated: -200,
      range: 0,
      truePeak: -200,
      samplePeak: -200,
      rms: [-200, -200],
      correlation: 1,
      channels: 2,
      time: Date.now(),
    });
    await until(() => page.eval(`document.querySelector('[data-loud="momentary"]').textContent === '-200'`), { what: 'silence as -200' });
    assert.equal(await page.eval(`document.querySelector('[data-loud="truePeak"]').textContent`), '-200');

    // ── the channel picker follows another channel: its master, processor and (no) layers replace the old ones ──
    await page.eval(`(() => { const s = document.querySelector('.pane-toolbar select[title="Channel"]'); s.value = 'aux'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(() => page.eval(`document.querySelector('.ap-master-db').textContent === '-3.0 dB'`), { what: 'the aux master' });
    assert.equal(await page.eval(`document.querySelectorAll('.ap-row').length`), 0, 'the previous channel’s layers are gone');
    await page.eval(`document.querySelector('.ap-master').click()`);
    await until(() => page.eval(`document.querySelector('.px [data-inspector-record="playout.aux.masterProcessor"] select[id$="-masterProcessor-root-preset"]')?.value === 'streaming'`), { what: 'the aux processor preset in the Inspector' });
    assert.equal(await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Processor').classList.contains('active')`), false);
    assert.equal(await page.eval(`!document.querySelector('.ap-empty').hidden`), true, 'the empty hint shows');

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
