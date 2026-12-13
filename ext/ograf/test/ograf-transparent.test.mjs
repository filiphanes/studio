/**
 * Browser-level test of the OGraf transparent renderer output (T03): `renderer.html?renderer=…&bg=transparent`
 * must add the class `transparent` to <html> before the first paint and compute a transparent root
 * background, while the default (black) and preview mode are unchanged. A real hub in a scratch home
 * serves the pages; headless Chromium (Brave counts: same engine, same protocol) measures the computed
 * styles and opens the Web panel's ★ menu to show the new output listed.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/ograf/test/ograf-transparent.test.mjs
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



/** A minimal CDP session over the built-in WebSocket client: evaluate(), navigate(), console errors. */

async function startHub({ seed }, attempt = 0) {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} not found; run cargo dist`);
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-ogkey-'));
  await writeState(home, seed);
  await fsp.mkdir(path.join(home, 'files', 'ograf', 'graphics'), { recursive: true });
  await fsp.mkdir(path.join(home, 'files', 'ograf', 'paper-shaders'), { recursive: true });
  await fsp.mkdir(path.join(home, 'lenverse', 'songs', 'test'), { recursive: true });
  await fsp.mkdir(path.join(home, 'bible'), { recursive: true });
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
    hub.kill('SIGINT'); // its backends would outlive a killed agent
    await Promise.race([once(hub, 'exit'), wait(10_000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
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
        await Promise.race([once(hub, 'exit'), wait(10_000)]);
        if (hub.exitCode == null) hub.kill('SIGKILL');
      }
      await fsp.rm(home, { recursive: true, force: true });
    },
  };
}

test(
  'OGraf transparent renderer output: ?bg=transparent before first paint, default black, ★ menu lists it',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    // A layout with just the shell's Web panel, for the ★ menu; the renderer channel comes from the
    // ograf backend seeding the manifest's config.renderers.
    const hub = await startHub({
      seed: {
        'layout/ogkey-test': {
          id: 'ogkey-test',
          name: 'OG key test',
          order: 9,
          tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'shell/web' }], activePanel: 't1' },
        },
      },
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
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
    await until(async () => (await bus.kv.fetch(`ext/ograf/${bus.server.name}`).catch(() => null))?.status === 'running', { what: 'ograf backend' });
    await until(async () => !!(await bus.kv.fetch('channel/ograf/main').catch(() => null)), { what: 'the seeded renderer channel' });

    // Attach CDP to the browser's page target.
    const page = await until(
      async () => {
        const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
        return targets.find((x) => x.type === 'page');
      },
      { what: 'CDP page target' },
    );
    const page1 = await cdp(page.webSocketDebuggerUrl).init();
    // Before-first-paint probe, installed at document creation: record when the `transparent` class
    // appears on <html>, and whether <body> existed yet (it must not — the class lands while <head>
    // is still parsing, so the first paint already has it).
    await page1.addInitScript(`
      window.__transparentAt = null;
      window.__classHadBody = null;
      new MutationObserver(() => {
        if (window.__transparentAt !== null) return;
        const html = document.documentElement;
        if (html && html.classList.contains('transparent')) {
          window.__transparentAt = performance.now();
          window.__classHadBody = !!document.body;
        }
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
    `);
    // Pin English (the shell otherwise follows the browser locale — this machine is Slovak).
    await page1.navigate(`http://127.0.0.1:${hub.port}/`);
    await until(() => page1.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
    await page1.eval(`localStorage.setItem('studio.lang', 'en')`);

    // ── 1. the transparent output: ?bg=transparent ─────────────────────────────────────────────
    await page1.navigate(`http://127.0.0.1:${hub.port}/n/ograf/renderer.html?renderer=main&bg=transparent`);
    await until(() => page1.eval(`document.readyState === 'complete' && document.documentElement.classList.contains('transparent')`), {
      what: 'the transparent renderer page',
    });
    assert.equal(await page1.eval(`document.documentElement.classList.contains('transparent')`), true, 'the class lands on <html>');
    assert.equal(
      await page1.eval(`getComputedStyle(document.documentElement).backgroundColor`),
      'rgba(0, 0, 0, 0)',
      'with ?bg=transparent the root background is transparent',
    );
    await wait(500); // let the page settle (bus connect, state rebuild) before judging console output
    const marks = await page1.eval(`({
      at: window.__transparentAt ?? null,
      hadBody: window.__classHadBody ?? null,
      paints: performance.getEntriesByType('paint').map((e) => ({ name: e.name, startTime: e.startTime })),
    })`);
    assert.notEqual(marks.at, null, 'the class was added by the page itself');
    assert.equal(marks.hadBody, false, 'the class landed while <head> was still parsing: before the first paint');
    const firstPaint = marks.paints.find((p) => p.name === 'first-paint');
    if (firstPaint) assert.ok(marks.at <= firstPaint.startTime, `class at ${marks.at} ms is not after first paint at ${firstPaint.startTime} ms`);
    t.diagnostic(`transparent class at ${marks.at} ms, paint timings: ${JSON.stringify(marks.paints)} (hadBody=${marks.hadBody})`);
    assert.deepEqual(page1.errors(), [], 'zero console errors on the transparent page');
    t.diagnostic(`with the flag: html backgroundColor = rgba(0, 0, 0, 0)`);

    // ── 2. the default stays black, preview mode is unchanged ──────────────────────────────────
    await page1.navigate(`http://127.0.0.1:${hub.port}/n/ograf/renderer.html?renderer=main`);
    await until(() => page1.eval(`document.readyState === 'complete'`), { what: 'the default renderer page' });
    assert.equal(await page1.eval(`document.documentElement.classList.contains('transparent')`), false, 'no class without the flag');
    assert.equal(
      await page1.eval(`getComputedStyle(document.documentElement).backgroundColor`),
      'rgb(0, 0, 0)',
      'without the flag the root background stays black',
    );
    t.diagnostic(`without the flag: html backgroundColor = rgb(0, 0, 0)`);
    await wait(500);
    assert.deepEqual(page1.errors(), [], 'zero console errors on the default page');

    await page1.navigate(`http://127.0.0.1:${hub.port}/n/ograf/renderer.html?renderer=main&preview=1`);
    await until(() => page1.eval(`document.readyState === 'complete'`), { what: 'the preview page' });
    assert.equal(await page1.eval(`document.documentElement.classList.contains('transparent')`), false, 'preview mode gets no transparent class');
    const preview = await page1.eval(`({
      html: getComputedStyle(document.documentElement).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
    })`);
    t.diagnostic(`preview mode (unchanged): html backgroundColor = ${preview.html}, body = ${preview.body}`);
    assert.equal(preview.html, 'rgb(0, 0, 0)', 'preview mode is untouched by the new rule');

    // ── 3. the resolved manifest and the locales carry the new output ──────────────────────────
    const man = (await bus.kv.fetch('catalog/ograf')).manifest;
    assert.deepEqual(
      man.outputs.find((o) => o.id === 'key'),
      { id: 'key', channel: true, url: 'renderer.html?renderer={channel}&bg=transparent' },
      'the resolved manifest declares the key output',
    );
    for (const [lang, title] of [
      ['en', 'Renderer (transparent)'],
      ['sk', 'Renderer (priehľadný)'],
    ]) {
      const cat = await (await fetch(`http://127.0.0.1:${hub.port}/n/ograf/locales/${lang}.json`)).json();
      assert.equal(cat['outputs.key'], title, `outputs.key in ${lang}`);
    }

    // ── 4. the Web panel's ★ menu lists the new output ─────────────────────────────────────────
    await page1.navigate(`http://127.0.0.1:${hub.port}/ogkey-test`);
    await until(() => page1.eval(`!!document.querySelector('.pane-toolbar .tb-btn[title="Output pages registered by extensions"]')`), {
      what: 'the Web panel header',
    });
    // The menu items are built from extensionOutputs(): wait for the catalog and the channel watch.
    await until(
      () => page1.eval(`import('@studio/extensions').then((m) => m.extensionOutputs().some((o) => o.url.includes('bg=transparent')))`),
      { what: 'the outputs catalog (manifest + ext/ograf + channel/ograf/main)' },
    );
    const catalog = await page1.eval(`import('@studio/extensions').then((m) => m.extensionOutputs().map((o) => ({ id: o.id, title: o.title, url: o.url })))`);
    t.diagnostic(`extensionOutputs(): ${JSON.stringify(catalog)}`);
    await page1.eval(`[...document.querySelectorAll('.pane-toolbar .tb-btn')].find((b) => b.title === 'Output pages registered by extensions').click()`);
    await until(() => page1.eval(`document.querySelectorAll('.picker .picker-item').length >= 2`), { what: 'the ★ menu items' });
    const items = await page1.eval(`[...document.querySelectorAll('.picker .picker-item')].map((b) => ({ label: b.textContent.trim(), url: b.title }))`);
    t.diagnostic(`★ menu items: ${JSON.stringify(items)}`);
    assert.ok(
      items.some((i) => i.url.includes('renderer.html?renderer=main&bg=transparent')),
      `the ★ menu lists the transparent output among ${JSON.stringify(items)}`,
    );
    assert.ok(items.some((i) => i.url.includes('renderer.html?renderer=main') && !i.url.includes('bg=')), 'the black output is still listed too');
    // Each channel output says which page it is after the channel's name in the menu.
    assert.ok(items.some((i) => i.label === 'Program · Renderer (transparent)'), `the transparent output names its page among ${JSON.stringify(items)}`);
    assert.ok(items.some((i) => i.label === 'Program · Renderer'), `the black output names its page among ${JSON.stringify(items)}`);
    await wait(300);
    assert.deepEqual(page1.errors(), [], 'zero console errors on the shell page');

    page1.close();
  },
);
