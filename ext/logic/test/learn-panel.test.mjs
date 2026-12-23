/**
 * Learn in the Logic panel, in a browser against a scratch hub: a source taken from a real OSC message and, where there
 * are virtual ports, from a MIDI device; what the rule then does; and how it ends.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/logic/test/learn-panel.test.mjs        (SHOTS=<folder> keeps screenshots)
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
import { standIn } from '../../../test/helpers/owner.mjs';
import { noPorts, plugIn } from '../../midi/test/device.mjs';

const SKIP = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)');

test('logic: Learn takes a source from a device', { timeout: 90_000, skip: SKIP }, async (t) => {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const probe = dgram.createSocket('udp4');
  const port = await new Promise((resolve) => probe.bind(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  const midiPort = `Learn pad ${process.pid}`;
  const hub = await startHub({
    prefix: 'studio-learn-',
    env: { STUDIO_NAME: 'foh', STUDIO_DOMAINS: 'probe' },
    seed: {
      'config/ext/osc': { enabled: true },
      'config/ext/midi': { enabled: true },
      'config/agent/foh': { launch: ['osc', 'midi', 'logic'], config: { osc: { port, host: '127.0.0.1' } } },
      'config/midi/pad': { name: 'Pad', machine: 'foh', input: midiPort },
      'logic/rule/r': { name: 'Next', enabled: false, once: true, in: { value: '' }, then: [{ to: 'probe/@command/go', value: 'now' }] },
    },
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
  const page = await cdp(target.webSocketDebuggerUrl, { width: 900, height: 480 }).init();
  await page.addInitScript(`try { localStorage.setItem('studio.lang', 'en') } catch {}`);
  const osc = (address, ...args) => socket.send(encode(address, args), port, '127.0.0.1');
  const learnButton = () => page.eval(`(() => { const b = document.querySelector('.lg-learn'); return b && [b.textContent, b.getAttribute('aria-pressed')]; })()`);
  const press = () => page.eval(`(() => { const b = document.querySelector('.lg-learn'); b.focus(); b.click(); })()`);
  const row = () => page.eval(`(() => { const r = document.querySelector('.lg-source-line'); return [r.querySelector('[data-role="name"]').value, r.querySelector('[data-role="address"]').value, r.querySelector('.lg-live').textContent]; })()`);
  const rule = () => bus.kv.fetch('logic/rule/r');
  try {
    const calls = [];
    await until(async () => (await bus.kv.fetch('osc/foh/status'))?.state === 'listening', { timeout: 20_000, what: 'OSC listening' });
    await standIn(bus, 'probe').ready;
    await bus.serve('probe/@command/go', (arg) => void calls.push(arg)).ready;
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=logic/logic`);
    await until(() => page.eval(`!!document.querySelector('.lg-fn-toggle')`), { what: 'the rule' });
    await page.eval(`document.querySelector('.lg-fn-toggle').click()`);
    await until(async () => (await learnButton())?.[0] === 'Learn', { what: 'the button' });

    // A message before it is pressed changes nothing; one after it is the source, named after its address.
    osc('/early', ['i', 1]);
    await wait(500);
    assert.equal((await row())[1], '');
    await press();
    assert.deepEqual(await learnButton(), ['Press or move it…', 'true']);
    await page.shot('learn');
    await wait(200); // the subscription reaches the router
    osc('/command/chat/clear', ['f', 0]);
    osc('/1/push1', ['f', 1]);
    await until(async () => (await row())[1] === 'osc/@in/1/push1', { what: 'the address' });
    assert.deepEqual(await row(), ['push1', 'osc/@in/1/push1', '1']);
    assert.deepEqual(await learnButton(), ['Learn', 'false']);
    await until(async () => (await rule()).in.push1 === 'osc/@in/1/push1', { what: 'the rule saved' });
    await page.shot('learned');

    // The rule does what was learned.
    await page.eval(`document.querySelector('.lg-fn.open .lg-en').click()`);
    await until(async () => (await bus.request('logic/@status')).rules.r?.enabled, { what: 'the rule runs' });
    await wait(200);
    osc('/1/push1', ['f', 1]);
    await until(() => calls.length === 1, { what: 'the command' });

    // Esc, a second press and a folded rule end it: what comes then is not taken.
    for (const end of [`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`, `document.querySelector('.lg-learn').click()`]) {
      await press();
      assert.equal((await learnButton())[1], 'true');
      await page.eval(end);
      assert.equal((await learnButton())[1], 'false', end);
    }
    osc('/late', ['i', 1]);
    await wait(700);
    assert.equal((await row())[1], 'osc/@in/1/push1');
    assert.equal(await page.eval(`!!document.querySelector('.lg-fn.open')`), true, 'Esc ended only the learning');

    // The same source again, from a MIDI pad. Its name was not chosen by anybody, so it follows.
    if (!noPorts()) {
      const pad = await plugIn(t, midiPort);
      await until(async () => (await bus.kv.fetch('midi/foh/status')).devices.pad?.input === 'open', { what: 'the pad' });
      await press();
      await wait(200);
      pad.send([0x99, 36, 100], [0xa9, 36, 50], [0xa9, 36, 60], [0xa9, 36, 70]);
      await until(async () => (await row())[1] === 'midi/@in/pad/note/10/36', { what: "the pad's key" });
      await until(async () => Object.values((await rule()).in)[0] === 'midi/@in/pad/note/10/36', { what: 'the rule saved again' });
      const before = calls.length;
      await wait(300);
      pad.send([0x99, 36, 100]);
      await until(() => calls.length === before + 1, { what: 'the command from the pad' });
    }

    // It fits a narrow pane, and is gone with the extensions that offer it.
    await page.resize(420, 480);
    await press();
    assert.deepEqual(await page.eval(`[...document.querySelectorAll('.lg-line')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className)`), []);
    await page.shot('learn-narrow');
    await press();
    await page.eval(`document.activeElement.blur()`);
    await bus.kv.put('config/ext/osc', { enabled: false });
    await bus.kv.put('config/ext/midi', { enabled: false });
    await until(async () => (await learnButton()) === null, { what: 'no button without devices' });
    await bus.kv.put('config/ext/osc', { enabled: true });
    await until(async () => (await learnButton())?.[0] === 'Learn', { what: 'the button back' });
    assert.deepEqual(page.errors(), []);
  } catch (err) {
    await diagnose(page, { what: 'learn', log: hub.logs(), row: await row().catch(() => null), button: await learnButton().catch(() => null) });
    throw err;
  }
  page.close();
});
