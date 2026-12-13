/**
 * Browser test of the playout Multiview panel, over CDP with headless Chromium. A scratch
 * hub serves a seeded multiview channel and a layout with the panel; a real bus client asserts that a click on a
 * cell writes the target layer's `next`, that Build runs `playout/@command/grid`, and that overlay.html draws the
 * labels and the clock. No GStreamer engine is started: the WHEP preview stays black, which is the offline path
 * the panel must survive.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/playout/test/playout-multiview-panel.test.mjs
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
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-playout-multiview-'));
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
const multi = {
  name: 'Multiview',
  order: 1,
  width: 1920,
  height: 1080,
  frameRate: 50,
  sampleRate: 48000,
  audioChannels: 2,
  background: '#000000',
  tally: false,
};
const channelRecord = (id, rec) => ({ ...rec });
const topLeft = { x: 0, y: 0, width: 0.5, height: 0.5, opacity: 1 };
const topRight = { x: 0.5, y: 0, width: 0.5, height: 0.5, opacity: 1 };

test(
  'playout multiview panel: a cell click writes next, Build runs grid, overlay.html draws labels and the clock',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'pane',
      id: 'p1',
      tabs: [
        {
          id: 't1',
          panel: 'playout/multiview',
          // No saved channel: a fresh panel opens on the channel named for a multiview, not on Program.
          // No saved mode: a new panel starts on the input multiview; the channel view is explicit.
          state: { layout: '2x2', target: { channel: 'main', layer: 10 }, overlay: true },
        },
      ],
      activePanel: 't1',
    };
    const hub = await startHub({
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-multiview': { id: 'playout-multiview', name: 'Multiview', order: 0, tree },
        'channel/playout/main': channelRecord('main', channel),
        'channel/playout/mv': channelRecord('mv', multi),
        'playout/input/cam1': { name: 'Camera 1', order: 0, kind: 'rtsp', uri: 'rtsp://example/one', audio: { gain: 0, delay: 0 } },
        'playout/input/cam2': { name: 'Camera 2', order: 1, kind: 'rtsp', uri: 'rtsp://example/two', audio: { gain: 0, delay: 0 } },
        'playout/input/cam3': { name: 'Camera 3', order: 2, kind: 'rtsp', uri: 'rtsp://example/three', audio: { gain: 0, delay: 0 } },
        'playout/mv/layer/1/producer': { type: 'input', input: 'cam1' },
        'playout/mv/layer/1/label': 'Camera 1',
        'playout/mv/layer/1/transform': topLeft,
        'playout/mv/layer/2/producer': { type: 'input', input: 'cam2' },
        'playout/mv/layer/2/label': 'Camera 2',
        'playout/mv/layer/2/transform': topRight,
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
    const commandsReady = await until(
      () => bus.request('playout/@command/clear', { channel: 'main', layer: 999999 }, { timeout: 800 }).then(() => true).catch(() => false),
      { timeout: 12_000, interval: 300, what: 'playout commands' },
    ).catch(() => false);
    t.diagnostic(commandsReady ? 'playout commands are served: CUT is exercised' : 'playout commands are not served: the double-click check is skipped');

    const page0 = await until(async () => {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      return targets.find((x) => x.type === 'page');
    }, { what: 'CDP page target' });
    const page = await cdp(page0.webSocketDebuggerUrl).init();
    await page.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-multiview`);

    // A fresh panel opens on the input multiview: one card per input, not the channel's layers.
    await until(() => page.eval(`document.querySelectorAll('.mv-in[data-mv-input]').length === 3`), { timeout: 20_000, what: 'the three input cards' });
    assert.equal(await page.eval(`document.querySelector('.mv-stage').hidden`), true, 'the channel view is not the default');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-in .plv')].map((p) => p.dataset.target)`), ['input/cam1', 'input/cam2', 'input/cam3']);
    // The inputs sit in the layout's cells (2x2 here), not in a CSS auto-fit list.
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-in')].map((el) => [el.style.left, el.style.top, el.style.width, el.style.height])`), [
      ['0%', '0%', '50%', '50%'],
      ['50%', '0%', '50%', '50%'],
      ['0%', '50%', '50%', '50%'],
    ]);
    const gridAspect = await page.eval(`(() => { const r = document.querySelector('.mv-grid').getBoundingClientRect(); return [r.width, r.height]; })()`);
    assert.ok(gridAspect[0] > 0 && Math.abs(gridAspect[0] / gridAspect[1] - 16 / 9) < 0.02, `the input grid is 16:9 (${gridAspect})`);

    // The channel view has the layout editor and the grid hit regions.
    await page.eval(`(() => { const s = document.querySelector('[data-mv-mode]'); s.value = 'channel'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(() => page.eval(`document.querySelectorAll('.mv-cell[data-cell]').length === 4`), { timeout: 10_000, what: 'the four cell regions' });
    await until(() => page.eval(`document.querySelectorAll('button.mv-cell').length === 2`), { timeout: 10_000, what: 'the two producer cells' });
    assert.equal(await page.eval(`document.querySelectorAll('button.mv-cell').length`), 2, 'two cells have producers');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('button.mv-cell')].map((b) => b.getAttribute('aria-label'))`), ['Camera 1', 'Camera 2']);
    // The engine has no browser source here, so the panel draws the overlay grid itself.
    await until(() => page.eval(`document.querySelector('.mv-hit').classList.contains('labels')`), { what: 'the panel overlay grid' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-cell-label')].map((e) => e.textContent)`), ['Camera 1', 'Camera 2']);
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-cell[data-cell]')].map((b) => b.dataset.cell)`), ['1', '2', '3', '4']);
    await page.shot('01-multiview');

    // The regions sit on the video's letterboxed picture (the channel is 1920x1080), not on the whole pane.
    const geometry = await page.eval(`(() => {
      const stage = document.querySelector('.mv-stage').getBoundingClientRect();
      const hit = document.querySelector('.mv-hit').getBoundingClientRect();
      return { sw: stage.width, sh: stage.height, left: hit.left - stage.left, top: hit.top - stage.top, w: hit.width, h: hit.height };
    })()`);
    assert.ok(geometry.w > 0 && geometry.h > 0, 'the hit area has a size');
    assert.ok(Math.abs(geometry.w / geometry.h - 16 / 9) < 0.01, `the hit area is 16:9 (${geometry.w}x${geometry.h})`);
    assert.ok(geometry.left >= 0 && geometry.top >= 0 && geometry.left + geometry.w <= geometry.sw + 0.5, 'the hit area is inside the stage');

    // A click writes the cell's producer to the target layer's next.
    await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').click()`);
    await until(async () => {
      const value = await bus.kv.fetch('playout/main/layer/10/next');
      return value?.type === 'input' && value.input === 'cam1';
    }, { timeout: 5000, what: 'the first cell click write' });
    await page.eval(`document.querySelector('.mv-cell[data-cell="2"]').click()`);
    await until(async () => {
      const value = await bus.kv.fetch('playout/main/layer/10/next');
      return value?.type === 'input' && value.input === 'cam2';
    }, { timeout: 5000, what: 'the second cell click write' });

    // A double-click runs CUT for the target layer (the click before it stages the cell as next).
    if (commandsReady) {
      await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').click()`);
      await until(async () => {
        const value = await bus.kv.fetch('playout/main/layer/10/next');
        return value?.type === 'input' && value.input === 'cam1';
      }, { timeout: 5000, what: 'the cell click before the double-click' });
      await wait(300); // the backend's KV watch before the command
      await page.eval(`document.querySelector('.mv-cell[data-cell="1"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await until(async () => (await bus.kv.fetch('playout/main/layer/10/live'))?.producer?.input === 'cam1', { timeout: 5000, what: 'the double-click CUT' });
    }

    // With an engine browser source Build can add overlay.html; the panel grid gives way once that page layer exists.
    await bus.kv.write('gst/main/status', { browser: 'cef', elements: { x264enc: true, opusenc: true } });

    // The layout editor: pick 1+4 and Build; the grid command writes the transforms and the overlay page.
    await page.eval(`(() => { const s = document.querySelector('[data-mv-layout]'); s.value = '1+4'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.eval(`document.querySelector('[data-mv-build]').click()`);
    await until(async () => (await bus.kv.fetch('playout/mv/layer/17/producer'))?.type === 'page', { timeout: 8000, what: 'the overlay page layer' });
    assert.equal(await bus.kv.fetch('playout/mv/layer/17/producer').then((p) => p.url), '/n/playout/overlay.html?channel=mv');
    await until(() => page.eval(`!document.querySelector('.mv-hit').classList.contains('labels')`), { what: 'the panel overlay grid to give way to the engine overlay' });
    const main = await bus.kv.fetch('playout/mv/layer/1/transform');
    assert.ok(Math.abs(main.width - 2 / 3) < 1e-9, 'the main cell takes 2/3 of the frame');
    const small = await bus.kv.fetch('playout/mv/layer/2/transform');
    assert.ok(Math.abs(small.x - 2 / 3) < 1e-9 && Math.abs(small.height - 1 / 4) < 1e-9, 'the second cell is the first small cell');
    // The empty cell is filled from the unused input: Build is a multiview of every input that fits.
    assert.deepEqual(await bus.kv.fetch('playout/mv/layer/3/producer'), { type: 'input', input: 'cam3' });
    assert.equal(await bus.kv.fetch('playout/mv/layer/3/label'), 'Camera 3');
    await wait(300);
    await page.shot('02-multiview-built');

    // overlay.html draws the three cell labels over a transparent page and a hub clock.
    await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/overlay.html?channel=mv`);
    await until(() => page.eval(`document.querySelectorAll('#cells .box').length === 3`), { timeout: 10_000, what: 'the three overlay boxes' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('#cells .label')].map((e) => e.textContent)`), ['Camera 1', 'Camera 2', 'Camera 3']);
    if (commandsReady) {
      // The CUT above put cam1 on program of `main` (a tally channel): the overlay's first box is red, not green.
      assert.equal(await page.eval(`document.querySelector('#cells .box[data-layer="1"]').classList.contains('program')`), true, 'the program input has a red border');
      assert.equal(await page.eval(`document.querySelector('#cells .box[data-layer="2"]').classList.contains('program')`), false);
    }
    assert.match(await page.eval(`document.getElementById('clock').textContent`), /^\d\d:\d\d:\d\d$/);
    assert.equal(await page.eval(`getComputedStyle(document.body).backgroundColor`), 'rgba(0, 0, 0, 0)', 'the overlay page is transparent');
    await page.shot('03-overlay');

    // A layer above the grid would cover the multiview: Build still runs, and a toast names the layers
    // that sit above it (no dialog between the operator and the take).
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-multiview`);
    await until(() => page.eval(`!!document.querySelector('[data-mv-build]')`), { timeout: 10_000, what: 'the multiview panel again' });
    await bus.kv.put('playout/mv/layer/10/producer', { type: 'color', color: '#0000ff' });
    await bus.kv.put('playout/mv/layer/1/label', 'Sentinel');
    await wait(300); // the panel's layer watch before the click
    await page.eval(`document.querySelector('[data-mv-build]').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.toast')].some((t) => /Layers 10 sit above the grid/.test(t.textContent))`), { what: 'the covered-grid warning' });
    assert.equal(await page.eval(`!!document.querySelector('.sc-dialog')`), false, 'no dialog covers the panel');

    // ── the inputs view: one live WHEP target per input, not a channel's layers ──
    await page.eval(`(() => { const s = document.querySelector('[data-mv-mode]'); s.value = 'inputs'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(() => page.eval(`document.querySelectorAll('.mv-in[data-mv-input]').length === 3`), { timeout: 10_000, what: 'the three input cards' });
    assert.equal(await page.eval(`document.querySelector('.mv-stage').hidden`), true, 'the channel preview is hidden in the inputs view');
    assert.equal(await page.eval(`document.querySelector('[data-mv-channel]').style.display`), 'none', 'the channel picker is hidden in the inputs view');
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-in .plv')].map((p) => p.dataset.target)`), ['input/cam1', 'input/cam2', 'input/cam3']);
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-in-name')].map((e) => e.textContent)`), ['Camera 1', 'Camera 2', 'Camera 3']);
    // A click stages that input on the target layer; the card marks it as next.
    await page.eval(`document.querySelector('.mv-in[data-mv-input="cam2"]').click()`);
    await until(async () => (await bus.kv.fetch('playout/main/layer/10/next'))?.input === 'cam2', { what: 'the input card next write' });
    await until(() => page.eval(`document.querySelector('.mv-in[data-mv-input="cam2"]').classList.contains('pvw')`), { what: 'the staged input card' });
    assert.equal(await page.eval(`document.querySelector('.mv-in[data-mv-input="cam1"]').classList.contains('pgm')`), true, 'the target layer keeps cam1 on program');

    // A vertical source stays pillarboxed: the target layer can be fitted to its source aspect.
    const cam1 = await bus.kv.fetch('playout/input/cam1');
    await bus.kv.put('playout/input/cam1', { ...cam1, aspect: 9 / 16 });
    await bus.kv.put('playout/main/layer/10/producer', { type: 'input', input: 'cam1' });
    await wait(300);
    await page.eval(`document.querySelector('[data-mv-options]').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.includes('Fit target layer to source'))`), { what: 'the fit-source menu item' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.includes('Fit target layer to source')).click()`);
    await until(async () => {
      const t = await bus.kv.fetch('playout/main/layer/10/transform');
      return t && Math.abs(t.width - 0.31640625) < 1e-6 && Math.abs(t.height - 1) < 1e-6 && Math.abs(t.x - 0.341796875) < 1e-6 && t.y === 0;
    }, { timeout: 5000, what: 'the portrait fit transform' });

    // A layer reused after a grid build keeps its cell transform; the options menu restores full frame.
    await bus.kv.put('playout/main/layer/10/transform', { x: 0.1, y: 0.1, width: 0.2, height: 0.2, rotation: 12, opacity: 0.5 });
    await wait(500); // the menu trigger ignores a click right after its own menu was dismissed
    await page.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Multiview options').click()`);
    await until(() => page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].some((e) => e.textContent.includes('Reset target layer transform'))`), { what: 'the multiview options menu' });
    await page.eval(`[...document.querySelectorAll('.picker:not(.ac) .picker-item')].find((e) => e.textContent.includes('Reset target layer transform')).click()`);
    await until(async () => {
      const t = await bus.kv.fetch('playout/main/layer/10/transform');
      return t && t.x === 0 && t.y === 0 && t.width === 1 && t.height === 1 && t.opacity === 1 && t.rotation === undefined;
    }, { timeout: 5000, what: 'the full-frame target transform' });

    // Clear grid, last in the header and held, removes a grid built into a channel (its cells and its own overlay page).
    await page.eval(`document.querySelector('[data-mv-clear]').dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))`);
    await until(async () => (await bus.kv.fetch('playout/mv/layer/1/producer')) === undefined, { timeout: 8000, what: 'the cleared grid cell 1' });
    await until(async () => (await bus.kv.fetch('playout/mv/layer/17/producer')) === undefined, { timeout: 8000, what: 'the cleared grid overlay' });

    // Compose: the inputs become one real GStreamer channel (its own layers, overlay and WHEP page), not an HTML grid.
    // The existing dedicated `mv` channel is reused, so the outputs added to it see the composition.
    await page.eval(`document.querySelector('[data-mv-build]').click()`);
    const composed = await until(async () => {
      const rec = await bus.kv.fetch('channel/playout/mv');
      return rec ? rec : null;
    }, { timeout: 10_000, what: 'the dedicated multiview channel' });
    assert.equal(composed.name, 'Multiview');
    assert.equal(composed.tally, false);
    for (let i = 1; i <= 3; i += 1) {
      await until(async () => (await bus.kv.fetch(`playout/mv/layer/${i}/producer`))?.input === `cam${i}`, { what: `the composed input cell ${i}` });
    }
    assert.equal((await bus.kv.fetch('playout/mv/layer/17/producer'))?.url, '/n/playout/overlay.html?channel=mv');
    await until(() => page.eval(`document.querySelector('[data-mv-mode]').value === 'channel'`), { what: 'the composed view' });
    await until(() => page.eval(`document.querySelector('[data-mv-channel]').value === 'mv'`), { what: 'the composed channel selected' });
    await until(() => page.eval(`document.querySelector('.mv-stage').dataset.target === 'mv'`), { what: 'the composed WHEP target' });

    // The panel's view/channel live in the layout tab state; a refresh keeps them.
    await wait(700);
    const saved = await bus.kv.fetch('layout/playout-multiview');
    const tab = saved?.tree?.tabs?.[0];
    assert.equal(tab?.state?.channel, 'mv', 'the selected channel is saved in the layout');
    assert.equal(tab?.state?.mode, 'channel', 'the view is saved in the layout');
    await page.navigate(`http://127.0.0.1:${hub.port}/playout-multiview`);
    await until(() => page.eval(`document.querySelector('[data-mv-mode]')?.value === 'channel'`), { timeout: 10_000, what: 'the saved view after reload' });
    await until(() => page.eval(`document.querySelector('[data-mv-channel]')?.value === 'mv'`), { timeout: 10_000, what: 'the saved channel after reload' });

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
