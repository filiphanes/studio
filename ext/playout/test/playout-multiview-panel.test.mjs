/**
 * Browser test of the playout Multiview panel, over CDP with headless Chromium. A scratch hub serves three inputs and a
 * layout with the panel; a real bus client asserts that choosing Multiview makes the channel, that both views follow
 * the inputs with nothing to press, that a click writes the target layer's `next`, and that overlay.html draws the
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
const camera = (n) => ({ name: `Camera ${n}`, order: n - 1, kind: 'stream', uri: `rtsp://example/${n}`, audio: { gain: 0, delay: 0 } });

test(
  'playout multiview panel: both views follow the inputs, a click writes next, overlay.html draws labels and the clock',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const tree = {
      type: 'pane',
      id: 'p1',
      tabs: [
        {
          id: 't1',
          panel: 'playout/multiview',
          state: { target: { channel: 'main', layer: 10 } },
        },
      ],
      activePanel: 't1',
    };
    const hub = await startHub({
      seed: {
        'config/ext/playout': { enabled: true },
        'layout/playout-multiview': { id: 'playout-multiview', name: 'Multiview', order: 0, tree },
        'channel/playout/main': channel,
        'playout/input/cam1': camera(1),
        'playout/input/cam2': camera(2),
        'playout/input/cam3': camera(3),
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
    const choose = (attr, value) => page.eval(`(() => { const s = document.querySelector('[${attr}]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    const options = (attr) => page.eval(`[...document.querySelector('[${attr}]').options].map((o) => o.textContent)`);
    const cards = () => page.eval(`[...document.querySelectorAll('.mv-in:not([hidden])')].map((el) => el.dataset.mvInput)`);
    const cells = () => page.eval(`[...document.querySelectorAll('.mv-cell:enabled')].map((b) => b.getAttribute('aria-label'))`);
    const same = (read, want, what) => until(async () => JSON.stringify(await read()) === JSON.stringify(want), { timeout: 10_000, what });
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

    assert.deepEqual(await options('data-mv-view'), ['Inputs', 'Multiview'], 'the multiview is offered before there is one');
    assert.equal((await options('data-mv-layout'))[0], 'Auto (2x2)');
    assert.equal(await page.eval(`!!document.querySelector('[data-mv-build], [data-mv-clear]')`), false, 'nothing to build or clear by hand');

    // Two more inputs: the grid grows by itself.
    await bus.kv.put('playout/input/cam4', camera(4));
    await bus.kv.put('playout/input/cam5', camera(5));
    await same(cards, ['cam1', 'cam2', 'cam3', 'cam4', 'cam5'], 'the added inputs');
    await until(async () => (await options('data-mv-layout'))[0] === 'Auto (3x3)', { what: 'the larger grid' });
    // A layout that is too small says so; Auto shows them all again.
    await choose('data-mv-layout', '2x2');
    await until(() => page.eval(`/1 inputs do not fit/.test(document.querySelector('.mv-note:not([hidden])')?.textContent ?? '')`), { what: 'the note about the input that does not fit' });
    await choose('data-mv-layout', 'auto');
    await until(() => page.eval(`document.querySelector('.mv-note').hidden`), { what: 'the note to go' });
    await bus.kv.delete('playout/input/cam4');
    await bus.kv.delete('playout/input/cam5');
    await same(cards, ['cam1', 'cam2', 'cam3'], 'the removed inputs');

    // Choosing Multiview makes the channel: its own, never the program.
    await choose('data-mv-view', 'new');
    await until(() => page.eval(`document.querySelector('[data-mv-view]').value === 'channel/multiview'`), { timeout: 10_000, what: 'the multiview view' });
    const composed = await bus.kv.fetch('channel/playout/multiview');
    assert.deepEqual([composed.name, composed.tally, composed.multiview, composed.overlay], ['Multiview', false, 'auto', true]);
    await until(() => page.eval(`document.querySelector('.mv-stage').dataset.target === 'multiview'`), { what: 'the WHEP target' });
    await until(() => page.eval(`document.querySelectorAll('.mv-cell[data-cell]').length === 4`), { timeout: 10_000, what: 'the four cell regions' });
    await same(cells, ['Camera 1', 'Camera 2', 'Camera 3'], 'the input cells');
    assert.deepEqual(await page.eval(`[...document.querySelector('[data-mv-target-channel]').options].map((o) => o.value)`), ['main'], 'a click cannot be sent to the multiview itself');
    assert.equal(await bus.kv.fetch('playout/main/layer/1/producer').catch(() => undefined) ?? null, null, 'the program is untouched');
    // The engine has no browser source here, so the panel draws the names itself.
    await until(() => page.eval(`document.querySelector('.mv-hit').classList.contains('labels')`), { what: 'the names drawn by the panel' });
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.mv-cell:enabled .mv-cell-label')].map((e) => e.textContent)`), ['Camera 1', 'Camera 2', 'Camera 3']);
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

    // A click keeps the region that was clicked, so a double-click lands on one element.
    assert.equal(await page.eval(`(async () => {
      const cell = document.querySelector('.mv-cell[data-cell="2"]');
      cell.focus();
      cell.click();
      await new Promise((r) => setTimeout(r, 500));
      return cell.isConnected && document.activeElement === cell;
    })()`), true, 'the clicked region stays');

    // The engine gets a browser source: the overlay page joins the picture by itself, and the panel's names give way.
    await bus.kv.write('gst/main/status', { browser: 'cef', elements: { x264enc: true, opusenc: true } });
    await until(async () => (await bus.kv.fetch('playout/multiview/layer/17/producer'))?.url === '/n/playout/overlay.html?channel=multiview', { timeout: 8000, what: 'the overlay page layer' });
    await until(() => page.eval(`!document.querySelector('.mv-hit').classList.contains('labels')`), { what: 'the panel names to give way to the engine overlay' });

    // The layout belongs to the channel: chosen here, it is the same for every station and output.
    await choose('data-mv-layout', '1+4');
    await until(async () => Math.abs((await bus.kv.fetch('playout/multiview/layer/1/transform')).width - 2 / 3) < 1e-9, { what: 'the large first cell' });
    assert.equal((await bus.kv.fetch('channel/playout/multiview')).multiview, '1+4');
    await until(() => page.eval(`document.querySelectorAll('.mv-cell').length === 5`), { what: 'the five regions' });

    // The picture follows a new name and a new input, with nothing to press.
    await bus.kv.put('playout/input/cam2', { ...camera(2), name: 'Stage left' });
    await bus.kv.put('playout/input/cam4', camera(4));
    await same(cells, ['Camera 1', 'Stage left', 'Camera 3', 'Camera 4'], 'the changed inputs');
    await bus.kv.delete('playout/input/cam4');
    await bus.kv.put('playout/input/cam2', camera(2));
    await same(cells, ['Camera 1', 'Camera 2', 'Camera 3'], 'the inputs as they were');
    await wait(300);
    await page.shot('02-multiview-followed');

    // overlay.html draws the three cell labels over a transparent page and a hub clock.
    await page.navigate(`http://127.0.0.1:${hub.port}/n/playout/overlay.html?channel=multiview`);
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

    await page.navigate(`http://127.0.0.1:${hub.port}/playout-multiview`);
    await until(() => page.eval(`document.querySelector('[data-mv-view]')?.value === 'channel/multiview'`), { timeout: 10_000, what: 'the saved view' });

    // ── the inputs view: one live WHEP target per input, not a channel's layers ──
    await choose('data-mv-view', 'inputs');
    await until(() => page.eval(`document.querySelectorAll('.mv-in[data-mv-input]').length === 3`), { timeout: 10_000, what: 'the three input cards' });
    assert.equal(await page.eval(`document.querySelector('.mv-stage').hidden`), true, 'the channel preview is hidden in the inputs view');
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

    // The view is saved with the layout. A multiview removed elsewhere leaves the panel on the inputs.
    await choose('data-mv-view', 'channel/multiview');
    await wait(700);
    const tab = (await bus.kv.fetch('layout/playout-multiview'))?.tree?.tabs?.[0];
    assert.deepEqual([tab?.state?.mode, tab?.state?.channel], ['channel', 'multiview'], 'the view is saved in the layout');
    await bus.kv.delete('channel/playout/multiview');
    await until(() => page.eval(`document.querySelector('[data-mv-view]').value === 'inputs'`), { timeout: 10_000, what: 'the inputs view' });
    assert.deepEqual(await options('data-mv-view'), ['Inputs', 'Multiview']);

    assert.deepEqual(page.errors(), [], `console errors: ${JSON.stringify(page.errors())}`);
  },
);
