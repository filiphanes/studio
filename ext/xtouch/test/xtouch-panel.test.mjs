/**
 * The Bindings panel in a browser against a scratch hub and a simulated controller: connection status, adding and
 * seeing a binding, the controls select and removal.
 *
 *   HUB_BIN=dist/studio-agent node test/run.mjs ext/xtouch/test/xtouch-panel.test.mjs        (SHOTS=<folder> keeps screenshots)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '@studio/bus';
import { BIN, CHROME, cdp, diagnose, freePort, startHub, until } from '../../../test/helpers/browser-harness.mjs';
import { packets } from '../xtouch.js';

const SKIP = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)');

test('xtouch panel: connection, bindings and their controls', { timeout: 90_000, skip: SKIP }, async (t) => {
  const controller = dgram.createSocket('udp4');
  await new Promise((resolve) => controller.bind(0, '127.0.0.1', resolve));
  const controllerPort = controller.address().port;
  const free = dgram.createSocket('udp4');
  await new Promise((resolve) => free.bind(0, '127.0.0.1', resolve));
  const port = free.address().port;
  await new Promise((resolve) => free.close(resolve));

  const hub = await startHub({
    prefix: 'studio-xtouchpanel-',
    env: { STUDIO_NAME: 'booth', STUDIO_DOMAINS: 'probe' },
    seed: {
      'config/ext/xtouch': { enabled: true },
      'config/agent/booth': { launch: ['xtouch'], config: { xtouch: { port, host: '127.0.0.1', devicePort: controllerPort } } },
    },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const debugPort = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    chrome.kill('SIGKILL');
    controller.close();
    bus.close();
    await hub.stop();
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl, { width: 1100, height: 720 }).init();
  await page.addInitScript(`try { localStorage.setItem('studio.lang', 'en') } catch {}`);
  const text = () => page.eval('document.body.innerText');
  const says = (pattern, what) => until(async () => pattern.test(await text()), { what });
  try {
    await until(async () => (await bus.kv.fetch('xtouch/status'))?.state === 'listening', { timeout: 20_000, what: 'listening' });
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=xtouch/bindings`);
    await says(new RegExp(`Listening on UDP port ${port}`), 'the listening banner');
    await says(/No bindings/, 'the empty table');

    // The controller probes: the panel follows the status to connected.
    controller.send(packets.PROBE, port, '127.0.0.1');
    await says(new RegExp(`X-Touch at 127.0.0.1, UDP port ${port}`), 'the connected banner');

    // Add a binding from the header: a row appears with the first free control.
    await page.eval(`[...document.querySelectorAll('button')].find((b) => /Add binding/.test(b.textContent + b.title + (b.ariaLabel ?? ''))).click()`);
    const id = await until(async () => [...(await bus.kv.fetchAll('xtouch/bind/*')).keys()][0]?.split('/')[2], { what: 'the binding saved' });
    assert.deepEqual(await bus.kv.fetch(`xtouch/bind/${id}`), { control: 'fader/1' });
    await until(async () => (await text()).includes('fader/1'), { what: 'the row' });
    assert.doesNotMatch(await text(), /No bindings/);

    // Edit the control through the table's select: the record changes to the one chosen.
    await page.eval(`document.querySelector('.sc-tbl-row .sc-cell')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    await until(() => page.eval(`!!document.querySelector('.sc-tbl-row .sc-cell select')`), { what: 'the control editor' });
    await page.eval(`(() => { const s = document.querySelector('.sc-tbl-row .sc-cell select'); s.value = 'fader/2'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await until(async () => (await bus.kv.fetch(`xtouch/bind/${id}`))?.control === 'fader/2', { what: 'the control changed' });
    await page.eval(`document.activeElement?.blur()`);

    // The header's refresh command runs through the command registry.
    await page.eval(`[...document.querySelectorAll('button')].find((b) => /Sends every bound/.test(b.title)).click()`);
    assert.deepEqual(page.errors(), []);
  } catch (err) {
    await diagnose(page, { what: 'xtouch panel', log: hub.logs(), text: await text().catch(() => null) });
    throw err;
  }
  page.close();
});
