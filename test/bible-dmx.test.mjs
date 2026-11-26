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
// The Bible data of web-overlays, read only (the backend never writes it).
const BIBLE = path.resolve(process.env.BIBLE_ROOT ?? path.join(ROOT, '..', 'web-overlays'));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);
const SHOTS = null;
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

async function startHub({ seed } = {}) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run npm run test:ograf`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-bible-dmx-'));
  if (seed) {
    await fsp.mkdir(path.join(home, 'data'), { recursive: true });
    await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: seed }));
  }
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


/** A minimal CDP session over the built-in WebSocket client: evaluate(), navigate(), console errors. */
function cdp(wsUrl) {
  let seq = 0;
  const pending = new Map();
  const errors = []; // console.error calls and uncaught exceptions
  const warnings = []; // console.warn calls (a stuck KV watch retry loop would spam here)
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
      warnings.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 160));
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
    warnings: () => warnings,
    async init() {
      await this.ready;
      await send('Runtime.enable');
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: 1720, height: 980, deviceScaleFactor: 1, mobile: false });
      return this;
    },
    navigate: (url) => send('Page.navigate', { url }),
    /** Press a key in the page, as the operator would. */
    async key(name, code, vk) {
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    },
    /** eval(expr) → the JSON result of the expression (an awaitPromise expression is awaited). */
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    /** Save a PNG of the current page (only when SHOTS=<dir> is set). */
    async shot(name) {
      if (!SHOTS) return;
      const res = await send('Page.captureScreenshot', { format: 'png' });
      await fsp.mkdir(SHOTS, { recursive: true });
      await fsp.writeFile(path.join(SHOTS, `${name}.png`), Buffer.from(res.data, 'base64'));
    },
    close: () => ws.close(),
  };
}

const connect = (hub) => new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
const running = (bus, id) => until(async () => (await bus.kv.fetch(`ext.${id}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });

test('dmx: universes are channels, channels are parameters, the output is a byte stream', { timeout: 60_000 }, async (t) => {
  const hub = await startHub({ seed: { 'dmx.main.ch.1': 0.5, 'dmx.main.ch.2': 1, 'dmx.main.master': 0.5 } });
  const bus = connect(hub);
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await running(bus, 'dmx');
  assert.deepEqual(await bus.kv.fetch('channel.dmx.main'), { name: 'Main', universe: 0, channels: 8 });
  assert.equal(await bus.kv.fetch('dmx.main.ch.1'), 0.5);
  assert.equal(await bus.kv.fetch('dmx.main.ch.2'), 1);
  assert.equal(await bus.kv.fetch('dmx.main.master'), 0.5);

  let frame = null;
  bus.subscribe('dmx.main.output', (f) => (frame = f));
  await until(() => frame instanceof Uint8Array && frame.length === 8, { what: 'an output frame' });
  assert.equal(frame[0], 64); // 0.5 × 0.5 × 255
  assert.equal(frame[1], 128);

  // Writing a parameter changes the output; an out-of-range write is clamped and written back.
  await bus.kv.put('dmx.main.master', 1);
  await bus.kv.put('dmx.main.ch.3', 0.2);
  await until(() => frame[2] === 51 && frame[0] === 128, { what: 'channel 3 at 20 %' });
  await bus.kv.put('dmx.main.ch.4', 7);
  await until(async () => (await bus.kv.fetch('dmx.main.ch.4')) === 1, { what: 'the clamped level' });
  await bus.kv.put('dmx.main.ch.5', 'loud');
  await until(async () => (await bus.kv.fetch('dmx.main.ch.5')) === undefined, { what: 'the rejected level removed' });

  // Commands reply and write parameters; absolute state is a parameter write.
  await bus.kv.put('dmx.blackout', true);
  assert.equal(await bus.kv.fetch('dmx.blackout'), true);
  await until(() => frame.every((b) => b === 0), { what: 'blackout output' });
  await bus.request('command.dmx.full', { channel: 'main' });
  assert.equal(await bus.kv.fetch('dmx.blackout'), false);
  await until(() => frame.every((b) => b === 255), { what: 'all channels full' });
  await bus.request('command.dmx.clear');
  await until(() => frame.every((b) => b === 0), { what: 'all channels cleared' });
  // The blackout command is the relative change: it toggles the parameter.
  assert.equal(await bus.request('command.dmx.blackout'), null);
  assert.equal(await bus.kv.fetch('dmx.blackout'), true);
  await bus.kv.put('dmx.blackout', false);
  await assert.rejects(bus.request('command.dmx.full', { channel: 'nope' }), /unknown DMX universe/);

  // A second universe is a channel record; its parameters live under its id.
  await bus.kv.put('channel.dmx.stage', { name: 'Stage', universe: 1, channels: 4 });
  let stage = null;
  bus.subscribe('dmx.stage.output', (f) => (stage = f));
  await bus.kv.put('dmx.stage.ch.2', 1);
  await until(() => stage?.length === 4 && stage[1] === 255, { what: 'the stage universe output' });
});

test('bible: the reference and translations are parameters, next/prev/blank/clear are commands', { timeout: 60_000, skip: !fs.existsSync(path.join(BIBLE, 'static', 'bible')) && 'web-overlays Bible data not found' }, async (t) => {
  const hub = await startHub();
  const bus = connect(hub);
  const events = [];
  bus.subscribe('event.bible.>', (e) => events.push(e));
  t.after(async () => {
    bus.close();
    await hub.stop();
  });
  await running(bus, 'bible');
  const live = () => bus.kv.fetch('bible.live');

  await bus.kv.put('bible.translation', 'kjv');
  await bus.kv.put('bible.ref', 'Jn 3,16-17');
  await until(async () => (await live())?.ref === 'John 3:16-17', { what: 'John 3:16-17 live' });
  assert.equal((await live()).verses.length, 2);

  // NEXT moves the reference (an own write of bible.ref) and keeps the blank state.
  await bus.request('command.bible.blank', true);
  await until(async () => (await live())?.blank === true, { what: 'blanked' });
  await bus.request('command.bible.next');
  await until(async () => (await live())?.ref === 'John 3:18-19', { what: 'the next range' });
  assert.equal((await live()).blank, true);
  assert.equal(await bus.kv.fetch('bible.ref'), 'jn 3,18-19');

  // A client write is a take: it unblanks.
  await bus.kv.put('bible.ref', 'jn 1,1');
  await until(async () => (await live())?.ref === 'John 1:1' && (await live()).blank === false, { what: 'John 1:1 unblanked' });

  // A parallel translation re-shows the live passage; an unknown one is refused and reported.
  await bus.kv.put('bible.translation2', 'seb');
  await until(async () => (await live())?.verses2?.length === 1 && (await live()).t2 === 'seb', { what: 'the parallel translation' });
  await bus.kv.put('bible.translation', 'nope');
  await until(async () => (await bus.kv.fetch('bible.translation')) === 'kjv', { what: 'the translation restored' });
  await until(() => events.some((e) => e.level === 'error' && /unknown translation/.test(e.message ?? '')), { what: 'an error event' });
  await bus.kv.put('bible.ref', 'Nosuchbook 1,1');
  await until(() => events.some((e) => /no book matches/.test(e.message ?? '') && e.address === 'bible.ref'), { what: 'the unresolved reference reported' });

  // CLEAR writes an empty reference.
  await bus.request('command.bible.clear');
  await until(async () => (await live())?.ref === '' && (await live()).verses.length === 0, { what: 'output cleared' });
  assert.equal(await bus.kv.fetch('bible.ref'), '');
});

test('panels: the DMX faders and the Bible verses write parameters', { timeout: 90_000, skip: (!CHROME && 'no Chrome/Brave') || (!fs.existsSync(path.join(BIBLE, 'static', 'bible')) && 'web-overlays Bible data not found') }, async (t) => {
  const hub = await startHub();
  const bus = connect(hub);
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
  await running(bus, 'dmx');
  await running(bus, 'bible');
  let frame = null; // the main universe's computed output, as the backend publishes it
  bus.subscribe('dmx.main.output', (f) => (frame = f));
  await until(() => frame instanceof Uint8Array && frame.length === 8, { what: 'a main output frame' });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  const base = `http://127.0.0.1:${hub.port}`;

  // DMX: the faders follow the parameters, and moving one writes its key.
  await bus.kv.put('dmx.main.ch.2', 0.25);
  await page.navigate(`${base}/panel.html?panel=dmx/faders`);
  await until(() => page.eval(`document.querySelectorAll('.dmx-strip').length === 8`), { what: 'eight fader strips' });
  await until(() => page.eval(`Math.abs(document.querySelectorAll('.dmx-strip sc-fader')[1].value - 0.25) < 1e-6`), { what: 'fader 2 at 25 %' });
  await until(() => page.eval(`document.querySelectorAll('.dmx-out')[1].textContent === '064'`), { what: 'the output readout of channel 2' });
  await page.eval(`document.querySelector('.dmx-strip sc-fader').dispatchEvent(new CustomEvent('input', { detail: { value: 0.75 } }))`);
  await until(async () => (await bus.kv.fetch('dmx.main.ch.1')) === 0.75, { what: 'the fader written to dmx.main.ch.1' });
  await page.eval(`document.querySelector('.dmx-master sc-toggle[variant=red]').dispatchEvent(new CustomEvent('change', { detail: { checked: true } }))`);
  await until(async () => (await bus.kv.fetch('dmx.blackout')) === true, { what: 'blackout written' });
  await until(() => page.eval(`document.querySelector('.dmx').classList.contains('blackout')`), { what: 'the blackout look' });

  // FULL and CLEAR exist once, in the master column, and only fire after a deliberate press-and-hold.
  const masterButtons = await page.eval(`(() => {
    const btns = [...document.querySelectorAll('.dmx-master .dmx-btnrow sc-toggle')];
    const toolbar = document.querySelector('.pane-toolbar');
    return {
      labels: btns.map((b) => b.textContent.trim()),
      full: btns.filter((b) => b.dataset.dmx === 'full').length,
      clear: btns.filter((b) => b.dataset.dmx === 'clear').length,
      header: btns.filter((b) => toolbar.textContent.includes(b.textContent.trim())).length,
    };
  })()`);
  assert.equal(masterButtons.full, 1, 'one FULL in the master column');
  assert.equal(masterButtons.clear, 1, 'one CLEAR in the master column');
  assert.equal(new Set(masterButtons.labels).size, 2, 'the master column has no duplicate command button');
  assert.equal(masterButtons.header, 0, 'neither FULL nor CLEAR is duplicated in the pane header');

  const press = (which, ms) =>
    page.eval(`(async () => {
      const b = document.querySelector('[data-dmx="${which}"]');
      const fire = (type) => b.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, button: 0, pointerType: 'mouse' }));
      fire('pointerdown');
      await new Promise((r) => setTimeout(r, ${ms}));
      fire('pointerup');
    })()`);
  await bus.kv.put('dmx.blackout', false);
  await bus.kv.put('dmx.main.ch.1', 0.4);
  await until(() => frame[0] === 102, { what: 'channel 1 at 40 %' });
  await press('clear', 80);
  await wait(400);
  assert.equal(frame[0], 102, 'a quick click on CLEAR does not zero the rig');
  await press('clear', 700);
  await until(() => frame.every((b) => b === 0), { what: 'CLEAR after a press-and-hold' });
  await bus.kv.put('dmx.main.ch.1', 0.4);
  await until(() => frame[0] === 102 && frame[1] === 0, { what: 'channel 1 back at 40 %' });
  await press('full', 80);
  await wait(400);
  assert.equal(frame[0], 102, 'a quick click on FULL does not drive the rig to full');
  assert.equal(await bus.kv.fetch('dmx.main.ch.2'), 0);
  await press('full', 700);
  await until(() => frame.every((b) => b === 255), { what: 'FULL after a press-and-hold' });

  // The universe picker menu: add, configure and remove universes without the KV Browser.
  const dmxText = (key, params = {}) => page.eval(`import('/i18n.js').then((m) => m.t(${JSON.stringify(key)}, ${JSON.stringify(params)}, 'dmx'))`);
  const labels = {
    add: await dmxText('universe.add'),
    configure: await dmxText('universe.configure'),
    remove: await dmxText('universe.remove'),
    keepOne: await dmxText('universe.keepOne'),
  };
  const openUniverseMenu = async () => {
    await wait(450); // the picker ignores a reopen within 400 ms of its own close (its light-dismiss guard)
    const clicked = await page.eval(`(async () => {
      const { icon } = await import('/icons.js');
      const svg = icon('more').innerHTML;
      const b = [...document.querySelectorAll('.pane-toolbar .tb-btn')].find((x) => x.querySelector('svg')?.innerHTML === svg);
      b?.click();
      return !!b;
    })()`);
    assert.equal(clicked, true, 'the universe menu button exists');
    await until(() => page.eval(`document.querySelector('.picker:not(.ac)')?.matches(':popover-open') === true`), { what: 'the universe menu' });
  };
  const menuItems = () => page.eval(`[...document.querySelectorAll('.picker:not(.ac):popover-open .picker-item')].map((e) => e.textContent.trim())`);
  const pickMenuItem = async (label) => {
    const clicked = await page.eval(`(() => {
      const b = [...document.querySelectorAll('.picker:not(.ac):popover-open .picker-item')].find((e) => e.textContent.trim() === ${JSON.stringify(label)});
      b?.click();
      return !!b;
    })()`);
    assert.equal(clicked, true, `the “${label}” menu item exists`);
  };
  const dialogText = () => page.eval(`document.querySelector('dialog.sc-dialog[open] .sc-dialog-head h2')?.textContent ?? ''`);
  const dialogField = (field, value) =>
    page.eval(`(() => {
      const input = document.querySelector('dialog.sc-dialog[open] input[id$="-root-${field}"]');
      if (!input) return null;
      input.value = ${JSON.stringify(String(value))};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value;
    })()`);
  const dialogValue = (field) => page.eval(`document.querySelector('dialog.sc-dialog[open] input[id$="-root-${field}"]')?.value ?? null`);
  const submitDialog = () => page.eval(`document.querySelector('dialog.sc-dialog[open] .sc-dialog-actions button[type=submit]')?.click()`);

  await openUniverseMenu();
  const items = await menuItems();
  assert.ok(items.includes(labels.add), 'the menu adds a universe');
  assert.ok(items.includes(labels.configure), 'the menu configures the selected universe');
  assert.ok(items.includes(labels.remove), 'the menu removes the selected universe');
  await pickMenuItem(labels.add);
  await until(async () => (await dialogText()) === labels.add, { what: 'the add-universe dialog' });
  assert.equal(await dialogField('name', 'Stage'), 'Stage');
  assert.equal(await dialogField('universe', '3'), '3');
  await submitDialog();
  await until(async () => (await bus.kv.fetch('channel.dmx.stage'))?.universe === 3, { what: 'the stage universe record' });
  assert.deepEqual(await bus.kv.fetch('channel.dmx.stage'), { name: 'Stage', universe: 3, channels: 8 });
  await until(async () => (await page.eval(`document.querySelector('.pane-toolbar select.tb-select')?.value`)) === 'stage', { what: 'the new universe selected' });
  await until(() => page.eval(`document.querySelectorAll('.dmx-strip').length === 8`), { what: 'the new universe faders' });

  await openUniverseMenu();
  await pickMenuItem(labels.configure);
  await until(async () => (await dialogText()) === labels.configure, { what: 'the configure-universe dialog' });
  assert.equal(await dialogValue('name'), 'Stage');
  assert.equal(await dialogValue('universe'), '3');
  assert.equal(await dialogValue('channels'), '8');
  assert.equal(await dialogField('channels', '4'), '4');
  assert.equal(await dialogField('universe', '5'), '5');
  assert.equal(await dialogField('target', '127.0.0.1:6454'), '127.0.0.1:6454');
  await submitDialog();
  await until(async () => (await bus.kv.fetch('channel.dmx.stage'))?.channels === 4, { what: 'the configured channel count' });
  assert.deepEqual(await bus.kv.fetch('channel.dmx.stage'), { name: 'Stage', universe: 5, channels: 4, target: '127.0.0.1:6454' });
  await until(() => page.eval(`!document.querySelector('dialog.sc-dialog[open]')`), { what: 'the configure dialog closed' });
  await until(() => page.eval(`document.querySelectorAll('.dmx-strip').length === 4`), { what: 'the strips rebuilt for 4 channels' });
  await until(() => page.eval(`[...document.querySelectorAll('.dmx-master h4')].at(-1).textContent.includes('127.0.0.1:6454')`), { what: 'the Art-Net target in the node label' });

  await openUniverseMenu();
  await pickMenuItem(labels.remove);
  await until(async () => (await dialogText()) === labels.remove, { what: 'the remove-universe confirmation' });
  await submitDialog();
  await until(async () => (await bus.kv.fetch('channel.dmx.stage')) === undefined, { what: 'the stage universe removed' });
  await until(async () => (await page.eval(`document.querySelector('.pane-toolbar select.tb-select')?.value`)) === 'main', { what: 'the remaining universe selected' });
  await until(() => page.eval(`document.querySelectorAll('.dmx-strip').length === 8`), { what: 'the main universe faders' });
  // The last universe cannot be removed: the menu refuses with a localized warning, nothing is deleted.
  await openUniverseMenu();
  await pickMenuItem(labels.remove);
  await until(async () => (await page.eval(`document.querySelector('.toast .toast-msg')?.textContent ?? ''`)) === labels.keepOne, { what: 'the keep-one warning' });
  assert.equal(await page.eval(`document.querySelector('.toast .toast-msg')?.textContent`), labels.keepOne);
  assert.equal(await page.eval(`!!document.querySelector('dialog.sc-dialog[open]')`), false, 'no confirmation for the last universe');
  assert.ok(await bus.kv.fetch('channel.dmx.main'), 'the last universe is kept');

  // Bible: the panel follows the live passage; clicking a verse takes it (bible.ref).
  await bus.kv.put('bible.translation', 'kjv');
  await bus.kv.put('bible.ref', 'Jn 3,16');
  await until(async () => (await bus.kv.fetch('bible.live'))?.ref === 'John 3:16', { what: 'John 3:16 live' });
  await page.navigate(`${base}/panel.html?panel=bible/operator`);
  await until(() => page.eval(`!!document.querySelector('.scr-v[data-n="16"].live')`), { what: 'the live verse highlighted' });
  await page.eval(`document.querySelector('.scr-v[data-n="17"]').click()`);
  await until(async () => (await bus.kv.fetch('bible.ref')) === 'jn 3,17', { what: 'the clicked verse written to bible.ref' });
  await until(async () => (await bus.kv.fetch('bible.live'))?.ref === 'John 3:17', { what: 'John 3:17 live' });
  // The panel-scoped keys reach the backend commands: → next verse, ← previous verse.
  await page.eval(`document.querySelector('.scr-v[data-n="17"]').focus()`);
  await page.key('ArrowRight', 'ArrowRight', 39);
  await until(async () => (await bus.kv.fetch('bible.live'))?.ref === 'John 3:18', { what: 'ArrowRight to the next verse' });
  await page.key('ArrowLeft', 'ArrowLeft', 37);
  await until(async () => (await bus.kv.fetch('bible.live'))?.ref === 'John 3:17', { what: 'ArrowLeft to the previous verse' });

  // A translation changed elsewhere is visible here too: the panel reads the parameter, not a local copy.
  await bus.kv.put('bible.translation', 'seb');
  await until(() => page.eval(`document.querySelector('.scr-hdr select')?.value === 'seb'`), { what: 'the translation selector from KV' });

  // Media: a panel-scoped key reaches the backend with the panel's channel as the argument (ctx.commands.context).
  await running(bus, 'media');
  await bus.kv.put('media.program.file', '/files/ograf/media/clip.webm');
  await until(async () => (await bus.kv.fetch('media.program.live'))?.file === '/files/ograf/media/clip.webm', { what: 'the media clip on air' });
  await page.navigate(`${base}/panel.html?panel=media/media`);
  await until(() => page.eval(`!!document.querySelector('.md-play')`), { what: 'the media transport' });
  await page.eval(`document.querySelector('.md-play').focus()`);
  await page.key('k', 'KeyK', 75);
  await until(async () => (await bus.kv.fetch('media.program.live'))?.paused === true, { what: 'the media playPause command' });

  assert.deepEqual(page.errors(), []);
  page.close();
});

test('stages: the live record blanks and shows both outputs', { timeout: 90_000, skip: (!CHROME && 'no Chrome/Brave') || (!fs.existsSync(path.join(BIBLE, 'static', 'bible')) && 'web-overlays Bible data not found') }, async (t) => {
  const hub = await startHub({
    seed: {
      'lyrics.live': { index: 0, text: 'Amazing grace', name: 'Verse 1', count: 1, blank: false, visible: true },
      'bible.live': {
        t: 'kjv',
        book: 'John',
        chapter: 3,
        verse: 16,
        vcount: 1,
        ref: 'John 3:16',
        verses: [{ n: 16, text: 'For God so loved the world' }],
        text: 'For God so loved the world',
        blank: false,
        visible: true,
      },
    },
  });
  const bus = connect(hub);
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
  await running(bus, 'lyrics');
  await running(bus, 'bible');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  const base = `http://127.0.0.1:${hub.port}`;

  // The stage renders `visible` from the live record: blanking clears it, unblanking brings it back.
  await page.navigate(`${base}/ext/lyrics/output.html`);
  await until(() => page.eval(`document.querySelector('.lyr-stage-text')?.textContent === 'Amazing grace'`), { what: 'the lyrics text' });
  await bus.kv.put('lyrics.blank', true);
  await until(() => page.eval(`!document.querySelector('.lyr-stage-text')?.textContent`), { what: 'the blanked lyrics' });
  await bus.kv.put('lyrics.blank', false);
  await until(() => page.eval(`document.querySelector('.lyr-stage-text')?.textContent === 'Amazing grace'`), { what: 'the lyrics back on air' });

  await page.navigate(`${base}/ext/bible/output.html`);
  await until(() => page.eval(`document.querySelector('.scr-ref')?.textContent.includes('John 3:16')`), { what: 'the Bible reference' });
  await bus.kv.put('bible.blank', true);
  await until(() => page.eval(`!document.querySelector('.scr-ref')`), { what: 'the blanked Bible output' });
  await bus.kv.put('bible.blank', false);
  await until(() => page.eval(`document.querySelector('.scr-ref')?.textContent.includes('John 3:16')`), { what: 'the Bible back on air' });

  assert.deepEqual(page.errors(), []);
  page.close();
});
