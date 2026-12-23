/**
 * The OSC panel in a browser against a scratch hub: the port, a device made and edited, a message received, and what it
 * says when no machine runs the extension.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/osc/test/osc-panel.test.mjs        (SHOTS=<folder> keeps screenshots)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { encode } from '../../../sdk/node/osc.js';
import { BIN, CHROME, cdp, diagnose, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const SKIP = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)');

test('osc panel: the port, the devices and what is received', { timeout: 90_000, skip: SKIP }, async (t) => {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const probe = dgram.createSocket('udp4');
  const port = await new Promise((resolve) => probe.bind(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));

  const hub = await startHub({
    prefix: 'studio-oscpanel-',
    env: { STUDIO_NAME: 'foh' },
    seed: { 'config/ext/osc': { enabled: true }, 'config/agent/foh': { launch: ['osc'], config: { osc: { port, host: '127.0.0.1' } } } },
  });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const debugPort = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    chrome.kill('SIGKILL');
    socket.close();
    bus.close();
    await hub.stop();
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl, { width: 520, height: 720 }).init();
  await page.addInitScript(`try { localStorage.setItem('studio.lang', 'en') } catch {}`);
  const text = () => page.eval('document.body.innerText');
  const edit = (selector, value) =>
    page.eval(`(() => {
      const f = document.querySelector(${JSON.stringify(selector)});
      f.value = ${JSON.stringify(value)};
      f.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  try {
    await until(async () => (await bus.kv.fetch('osc/foh/status'))?.state === 'listening', { timeout: 20_000, what: 'OSC listening' });
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=osc/osc`);
    await until(async () => (await text()).includes(`foh listens on UDP port ${port}`), { what: 'the port' });
    assert.match(await text(), /No devices/);
    assert.match(await text(), /Nothing yet/);

    // A device from the header, then its address, on the machine that runs OSC.
    await page.eval(`[...document.querySelectorAll('button')].find((b) => /Add device/.test(b.textContent + b.title + (b.ariaLabel ?? ''))).click()`);
    const id = await until(() => page.eval(`document.querySelector('.osc-dev')?.dataset.id`), { what: 'the card' });
    assert.equal(await page.eval(`document.activeElement.classList.contains('osc-name')`), true, 'its name is ready to be typed');
    await edit('.osc-name', 'iPad');
    await edit('.osc-hostname', '127.0.0.1');
    await edit('.osc-port', String(socket.address().port));
    const key = `config/osc/${id}`;
    await until(async () => (await bus.kv.fetch(key))?.port === socket.address().port, { what: 'the device saved' });
    assert.deepEqual(await bus.kv.fetch(key), { name: 'iPad', machine: 'foh', host: '127.0.0.1', port: socket.address().port, numbers: 'auto' });
    await edit('.osc-port', '70000');
    await wait(200);
    assert.equal((await bus.kv.fetch(key)).port, socket.address().port, 'no port, no change');
    const got = new Promise((resolve) => socket.once('message', resolve));
    await until(() => bus.request('osc/@command/send', { device: id, address: '/hello' }).then(() => true), { what: 'a message to it' });
    assert.ok((await got).equals(encode('/hello')));

    // Received: an address once, with its newest value, the last one on top.
    for (const [address, ...args] of [['/1/fader1', ['f', 0.25]], ['/cue/go'], ['/1/fader1', ['f', 0.825]], ['/xy', ['f', 0.5], ['s', 'a']]]) {
      socket.send(encode(address, args), port, '127.0.0.1');
      await wait(60);
    }
    const rows = () => page.eval(`[...document.querySelectorAll('.recv')].map((r) => [...r.querySelectorAll('span.mono')].map((s) => s.textContent))`);
    await until(async () => (await rows()).length === 3, { what: 'three addresses' });
    assert.deepEqual(await rows(), [['/xy', '0.5  a'], ['/1/fader1', '0.825'], ['/cue/go', '']]);
    await page.shot('osc');

    // Another station's edit does not take a name out of somebody's hands; both edits stay.
    await page.eval(`(() => { const n = document.querySelector('.osc-name'); n.focus(); n.select(); })()`);
    await page.send('Input.insertText', { text: 'Stage iPad' });
    await bus.kv.put(key, { ...(await bus.kv.fetch(key)), host: '127.0.0.2' });
    await wait(300);
    assert.equal(await page.eval(`document.querySelector('.osc-name').value`), 'Stage iPad');
    await page.eval(`document.activeElement.blur()`);
    await until(async () => (await bus.kv.fetch(key)).name === 'Stage iPad', { what: 'the name saved' });
    await until(() => page.eval(`document.querySelector('.osc-hostname').value === '127.0.0.2'`), { what: "the other station's address" });
    assert.equal((await bus.kv.fetch(key)).host, '127.0.0.2');

    // On, but on no machine's launch list (an extension that is off has no panel: the shell says so itself).
    await bus.kv.put('config/agent/foh', { launch: ['chat'] });
    await until(async () => /OSC runs on no machine/.test(await text()), { what: 'it says that nothing runs it' });
    assert.doesNotMatch(await text(), /listens on/);
    await page.shot('osc-none');
    assert.deepEqual(page.errors(), []);
  } catch (err) {
    await diagnose(page, { what: 'osc panel', log: hub.logs(), text: await text().catch(() => null) });
    throw err;
  }
  page.close();
});
