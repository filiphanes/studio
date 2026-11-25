/**
 * Browser-level test of the Rundown panels, driven over CDP with headless Chromium (Brave counts: same
 * engine, same protocol). A real hub in a scratch home serves a seeded layout that mounts both panels;
 * a real bus client asserts what the DOM shows and what the GO button did to KV.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test test/rundown-panels.test.mjs
 *
 * SHOTS=<dir> also saves PNG screenshots of every state the test drives through (plus a best-effort
 * OGraf Inspector shot on the standard /graphics layout — the schema-form extraction's visual parity),
 * for checking with a vision model or by eye.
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
import { BusClient } from '../public/bus-client.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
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

async function startHub({ seed }, attempt = 0) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-panels-'));
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: seed }));
  await fsp.mkdir(path.join(home, 'files', 'ograf'), { recursive: true });
  await fsp.mkdir(path.join(home, 'lenverse', 'songs', 'test'), { recursive: true });
  await fsp.writeFile(path.join(home, 'lenverse', 'songs', 'test', 'one.txt'), 'Amazing grace\nhow sweet the sound');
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
    // a free-port probe is a TOCTOU: something else may take the port before the hub binds it — just retry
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

test(
  'rundown panels: mount, select in the list → edit in the Cue panel, GO drives the engine',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    // The layout mounts both panels; the rundown itself is seeded through persistence like a real show.
    const tree = (a, b) => ({
      type: 'split',
      id: 's1',
      direction: 'horizontal',
      ratio: 0.55,
      a: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: a }], activePanel: 't1' },
      b: { type: 'pane', id: 'p2', tabs: [{ id: 't2', panel: b }], activePanel: 't2' },
    });
    const hub = await startHub({
      seed: {
        'layout.rundown-test': { id: 'rundown-test', name: 'Rundown test', order: 9, tree: tree('rundown/rundown', 'rundown/cue') },
        'rundown.list.show': {
          id: 'show',
          name: 'Show',
          items: [
            { id: 'cue-a', title: 'Opening graphic', actions: [{ address: '$bus.probe.browser', value: 'a' }] },
            {
              id: 'cue-b',
              title: 'First song',
              actions: [
                { address: 'lyrics.song', value: 'songs/test/one.txt' },
                { address: 'lyrics.index', value: 0 },
              ],
              continue: 'manual',
            },
            {
              id: 'cue-g',
              title: 'Breaking news',
              actions: [
                { address: 'ograf.main.breaking-news.graphic', value: 'breaking-news' },
                { address: 'ograf.main.breaking-news.data.label', value: 'ALERT' },
                { address: 'ograf.main.breaking-news.data.headline', value: 'Studio Hub takeover' },
                { address: 'ograf.main.breaking-news.data.loop', value: false },
                { address: 'ograf.main.breaking-news.data.accent', value: '#d0021b' },
                { address: 'ograf.main.breaking-news.data.placement', value: 'bottom' },
                { address: 'ograf.main.breaking-news.playing', value: true },
              ],
            },
            { id: 'cue-l', title: 'Stage look', actions: [{ address: 'dmx.main.ch.3', value: 0.8 }] },
            { id: 'cue-n', title: 'Sound check', actions: [] },
            {
              id: 'cue-d',
              title: 'Spare verse',
              enabled: false,
              actions: [
                { address: 'lyrics.song', value: 'songs/test/two.txt' },
                { address: 'lyrics.index', value: 0 },
              ],
            },
          ],
        },
        'rundown.active': 'show',
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const request = (subject, data, opts) => bus.request(subject, data, opts);
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, [
      '--headless=new',
      '--remote-debugging-port=' + DEBUG_PORT,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--user-data-dir=' + profile,
      'about:blank',
    ]);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });

    await until(() => bus.status === 'online', { what: 'bus' });
    await until(async () => (await bus.kv.fetch('ext.rundown').catch(() => null))?.status === 'running', { what: 'rundown engine' });

    // Attach CDP to the browser's page target.
    const page = await until(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        return targets.find((x) => x.type === 'page');
      },
      { what: 'CDP page target' },
    );
    const page1 = await cdp(page.webSocketDebuggerUrl).init();
    // Pin English (the shell otherwise follows the browser locale — this machine is Slovak).
    await page1.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page1.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page1.eval(`localStorage.setItem('studio.lang', 'en')`);
    await page1.navigate(`http://127.0.0.1:${hub.port}/rundown-test`);

    // Both panels mount: the list shows the seeded cues, the Cue panel waits for a selection.
    await until(() => page1.eval(`document.querySelectorAll('.rd-rows > .rd-cue').length === 6`), { what: 'the cue rows to render' });
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-rows .rd-cue .rd-t')].map((e) => e.textContent)`),
      ['Opening graphic', 'First song', 'Breaking news', 'Stage look', 'Sound check', 'Spare verse'],
    );
    assert.equal(await page1.eval(`document.querySelector('.rd-go-next').textContent`), 'Next: Opening graphic');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue.off').length`), 1, 'the disabled cue is dimmed');
    // The Cue panel's "select a cue" hint — with diagnostics on failure: the flake this catches
    // (seen twice under full-suite load) must name what the page actually showed.
    try {
      await until(
        () => page1.eval(`[...document.querySelectorAll('.rd-hint')].some((e) => e.textContent.includes('Select a cue'))`),
        { timeout: 30_000, what: 'the Cue panel hint' },
      );
    } catch (err) {
      const diag = await page1
        .eval(
          `JSON.stringify({
            hints: [...document.querySelectorAll('.rd-hint')].map((e) => e.textContent.trim().slice(0, 80)),
            rtErrors: [...document.querySelectorAll('.panel-rt-error .rt-msg')].map((e) => e.textContent.trim()),
            rows: document.querySelectorAll('.rd-rows > .rd-cue').length,
          })`,
        )
        .catch((e) => `eval failed: ${e.message}`);
      throw new Error(`${err.message}\npage: ${diag}\nconsole errors: ${JSON.stringify(page1.errors()).slice(0, 2000)}\nwarnings: ${JSON.stringify(page1.warnings().slice(0, 20))}`);
    }
    await page1.shot('01-rundown-mounted');

    // Cue items are contributions in the extensions' manifests ("contributes": { "rundown.cue": … }); the editors
    // below depend on them (a contributed parameter shows just its form), so wait until the page has them.
    const cueItems = `(async () => (await import('@studio/extensions')).contributions('rundown.cue').map((e) => e.extension + '.' + e.id))()`;
    await until(async () => {
      const ids = await page1.eval(cueItems);
      return ['lyrics.song', 'bible.verse', 'ograf.graphic', 'dmx.light'].every((id) => ids?.includes(id));
    }, { what: 'contributed cue items' });

    // Clicking a row selects it: the Cue panel renders the structured editor for its flat actions.
    await page1.eval(`document.querySelector('.rd-rows .rd-cue').click()`);
    await until(() => page1.eval(`document.querySelectorAll('.rd-action').length`), { what: 'the action block to render' });
    assert.equal(await page1.eval(`document.querySelector('.rd-action-subj').textContent`), '$bus.probe.browser');
    assert.equal(await page1.eval(`[...document.querySelectorAll('.rd-action-b input')].every((i) => i.type === 'text')`), true, 'an address action edits its address and value as text');
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b input.sf-in')?.value`), '$bus.probe.browser', 'the raw editor has one Address field');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-action-b [type=radio]').length`), 0, 'no Bus/KV mode radios: the address decides what the action does');
    await page1.shot('01b-address-cue');

    // The second cue is a song: two parameter writes, each edited with the form the lyrics manifest declares.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[1].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-subj')?.textContent === 'lyrics.song'`), { what: 'the song cue editor' });
    assert.deepEqual(await page1.eval(`[...document.querySelectorAll('.rd-action-subj')].map((e) => e.textContent)`), ['lyrics.song', 'lyrics.index']);
    assert.equal(await page1.eval(`document.querySelector('.rd-action-b input.sf-in')?.value`), 'songs/test/one.txt', 'the schema form renders the song path');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-action')[1].querySelector('input[type=number]')?.value`), '0', 'the verse is a number field');
    assert.deepEqual(
      await page1.eval(`[...document.querySelectorAll('.rd-action-b .sf-label b')].map((e) => e.textContent.trim())`),
      ['Song', 'Verse'],
    );
    // A lyric-line search must survive the shared autocomplete: async sources are already filtered by
    // the backend, so it must not re-rank them by title/path (the query is in the lyric snippet).
    await until(async () => {
      try {
        const r = await request('lyrics.search', { q: 'grace' }, { timeout: 500 });
        return r?.results?.some((x) => x.path === 'test/one.txt');
      } catch {
        return false;
      }
    }, { what: 'the lyrics search index' });
    await page1.eval(`(() => { const i = document.querySelector('.rd-action-b input.sf-in'); i.focus(); i.value = 'grace'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(() => page1.eval(`[...document.querySelectorAll('.picker.ac .picker-item')].some((e) => e.textContent.includes('one'))`), { what: 'the lyric-line search result' });
    // An edit is debounced and merged into the cue record by the shared form.
    await page1.eval(`(() => { const i = document.querySelector('.rd-action-b input.sf-in'); i.focus(); i.value = 'songs/test/two.txt'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('rundown.list.show'))?.items?.[1]?.actions?.[0]?.value === 'songs/test/two.txt', { what: 'the cue value write' });
    await page1.eval(`document.activeElement?.blur()`);
    await page1.shot('02-song-cue');

    // The third cue is a graphic: the graphic action, then one action per data field, each edited with the
    // graphic manifest's field schema (selects, colors, checkboxes).
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[2].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-subj')?.textContent === 'ograf.main.breaking-news.graphic'`), { what: 'the graphic cue editor' });
    await until(() => page1.eval(`document.querySelectorAll('.rd-action-b .sf-in').length >= 4 && document.querySelectorAll('.rd-action-b input[type=color]').length >= 1`), {
      timeout: 20_000,
      what: 'the schema form fields for the graphic',
    });
    assert.equal(await page1.eval(`[...document.querySelectorAll('.rd-action-b select')].length >= 1`), true, 'dropdowns render as selects');
    assert.equal(
      await page1.eval(`[...document.querySelectorAll('.rd-action-b .sf-in')].some((i) => i.value === 'Studio Hub takeover')`),
      true,
      'the seeded data reached the fields',
    );
    // Layout invariant, checked numerically (a vision review twice read the tiny boolean checkbox as
    // "centered"): every control in the form starts at the same left indent.
    const align = await page1.eval(
      `(() => {
        const scope = document.querySelector('.rd-action')?.parentElement;
        const box = scope?.querySelector('input[type=checkbox]');
        const text = [...(scope?.querySelectorAll('input') ?? [])].find((i) => i.value === 'ALERT');
        return { box: box ? Math.round(box.getBoundingClientRect().left) : null,
                 text: text ? Math.round(text.getBoundingClientRect().left) : null,
                 inputs: scope ? [...scope.querySelectorAll('input')].map((i) => i.type) : [] };
      })()`,
    );
    assert.ok(align?.box != null && align?.text != null, `the boolean checkbox and the Label field both render (inputs: ${JSON.stringify(align?.inputs)})`);
    assert.ok(Math.abs(align.box - align.text) <= 2, `form controls share the left indent (checkbox=${align.box}px, text=${align.text}px)`);
    await page1.shot('03-graphic-cue');

    // A graphic data field goes through the same debounced merge: edit the label and let the queue write
    // it into that field's action.
    await page1.eval(`(() => { const i = [...document.querySelectorAll('.rd-action-b input')].find((x) => x.value === 'ALERT'); i.focus(); i.value = 'BREAKING'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch('rundown.list.show'))?.items?.[2]?.actions?.find((action) => action.address === 'ograf.main.breaking-news.data.label')?.value === 'BREAKING', {
      what: 'the graphic data write',
    });
    await page1.eval(`document.activeElement?.blur()`);

    // The fourth cue is a light: channel and level, the channel being part of the address.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].click()`);
    await until(() => page1.eval(`document.querySelector('.rd-action-subj')?.textContent === 'dmx.main.ch.3'`), { what: 'the light cue editor' });
    assert.deepEqual(await page1.eval(`[...document.querySelectorAll('.rd-action-b input[type=number]')].map((i) => i.value)`), ['3', '0.8']);

    // The empty cue lists the registered cue items in menu order, with the generic Address item last.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[4].click()`);
    await until(() => page1.eval(`document.querySelectorAll('.rd-add-opt').length >= 5`), { what: 'cue items in the empty state' });
    // Other extensions may register more items; these keep their relative order and Address stays last.
    const addOpts = await page1.eval(`[...document.querySelectorAll('.rd-add-opt')].map((e) => e.lastChild.textContent)`);
    const known = ['Song', 'Verse', 'Graphic', 'Light'];
    assert.deepEqual(addOpts.filter((x) => known.includes(x)), known, `cue items in menu order (got ${JSON.stringify(addOpts)})`);
    assert.equal(addOpts.at(-1), 'Address');
    await page1.shot('03b-empty-cue');

    // Contributions follow the extension: disabling it takes its item out of the Add menu, enabling brings it back.
    const menuHas = (title) => page1.eval(`[...document.querySelectorAll('.rd-add-opt')].some((e) => e.lastChild.textContent === ${JSON.stringify(title)})`);
    await bus.request('hub.ext.toggle', { id: 'dmx', enabled: false });
    await until(async () => !(await menuHas('Light')), { what: 'the Light item gone with its extension' });
    await bus.request('hub.ext.toggle', { id: 'dmx', enabled: true });
    await until(() => menuHas('Light'), { what: 'the Light item back' });

    // GO through the UI drives the engine: the playhead lands on the first cue, and the row shows on air.
    await page1.eval(`document.querySelector('.rd-go').click()`);
    await until(async () => (await bus.kv.fetch('rundown.live'))?.cue === 'cue-a', { what: 'GO to fire the first cue' });
    await until(() => page1.eval(`document.querySelector('.rd-rows .rd-cue.onair') != null`), { what: 'the on-air bar on the fired row' });
    assert.equal(await page1.eval(`document.querySelector('.rd-go-next').textContent`), 'Next: First song');
    assert.equal(await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue.up').length`), 1, 'the next cue is marked up');
    await page1.shot('04-go-onair');

    // A row's ▶ fires that cue now: the panel writes the parameter rundown.cue and the engine takes it.
    await page1.eval(`document.querySelectorAll('.rd-rows .rd-cue')[3].querySelector('.rd-act').click()`);
    await until(async () => (await bus.kv.fetch('rundown.live'))?.cue === 'cue-l', { what: 'the row fire to take the cue' });
    assert.equal(await bus.kv.fetch('rundown.cue'), 'cue-l');

    // Zero console errors: hot panels must not throw.
    assert.deepEqual(page1.errors(), []);

    // Best-effort, screenshots only: the OGraf Inspector on the standard /graphics layout — the
    // schema-form extraction must look exactly as it did when the editors lived in the inspector.
    if (SHOTS) {
      try {
        await page1.navigate(`http://127.0.0.1:${hub.port}/graphics`);
        await until(() => page1.eval(`document.querySelectorAll('.og-card').length >= 1`), { timeout: 20_000, what: 'the graphics browser cards' });
        await page1.eval(`document.querySelector('.og-card').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
        await until(() => page1.eval(`document.querySelectorAll('.og-row').length >= 1`), { timeout: 20_000, what: 'the loaded layer row' });
        await page1.eval(`document.querySelector('.og-row').click()`);
        await until(() => page1.eval(`document.querySelectorAll('.og-sec .og-in').length >= 4`), { timeout: 20_000, what: 'the inspector form' });
        await page1.shot('05-ograf-inspector');
      } catch (err) {
        console.log(`(skipped the OGraf inspector shot: ${err.message})`);
      }
    }
    page1.close();
  },
);
