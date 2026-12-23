/**
 * The MIDI panel in a browser against a scratch hub: a device plugged in is offered and listened to with one click, its
 * state, what it sends, and its cable pulled.
 *
 *   HUB_BIN=dist/studio-agent node --test ext/midi/test/midi-panel.test.mjs        (SHOTS=<folder> keeps screenshots)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, CHROME, cdp, diagnose, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { noPorts, plugIn } from './device.mjs';

const SKIP = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)') || noPorts();

test('midi panel: a device is found, listened to and missed', { timeout: 90_000, skip: SKIP }, async (t) => {
  const port = `Panel pad ${process.pid} MIDI 1`;
  const hub = await startHub({ prefix: 'studio-midipanel-', env: { STUDIO_NAME: 'foh' }, seed: { 'config/ext/midi': { enabled: true }, 'config/agent/foh': { launch: ['midi'] } } });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const debugPort = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    await hub.stop();
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  const page = await cdp(target.webSocketDebuggerUrl, { width: 520, height: 640 }).init();
  await page.addInitScript(`try { localStorage.setItem('studio.lang', 'en') } catch {}`);
  const text = () => page.eval('document.body.innerText');
  const says = (pattern, what) => until(async () => pattern.test(await text()), { what });
  const card = () => page.eval(`(() => { const c = document.querySelector('.midi-dev'); return c && { id: c.dataset.id, name: c.querySelector('.midi-name').value, input: c.querySelector('.midi-input').value, output: c.querySelector('.midi-output').value, machine: c.querySelector('.midi-machine').value, led: c.querySelector('sc-led').getAttribute('state'), state: c.querySelector('.midi-state').textContent }; })()`);
  try {
    await until(async () => (await bus.kv.fetch('midi/foh/status'))?.state === 'ready', { timeout: 20_000, what: 'MIDI running' });
    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=midi/midi`);
    await says(/No devices/, 'the panel');

    // Plugged in: offered, and one click later listened to, under the name its maker gave it.
    const pad = await plugIn(t, port);
    const use = `[...document.querySelectorAll('.midi-port')].find((r) => r.textContent.includes(${JSON.stringify(port)}))?.querySelector('button')`;
    await until(() => page.eval(`!!(${use})`), { what: 'the input offered' });
    await page.shot('midi-found');
    await page.eval(`(${use}).click()`);
    await until(async () => (await card())?.state === 'Connected', { what: 'it is listened to' });
    const { id, ...shown } = await card();
    assert.deepEqual(shown, { name: `Panel pad ${process.pid}`, input: port, output: port, machine: 'foh', led: 'ok', state: 'Connected' });
    assert.equal(id, `panel-pad-${process.pid}`);
    assert.deepEqual(await bus.kv.fetch(`config/midi/${id}`), { name: `Panel pad ${process.pid}`, machine: 'foh', input: port, output: port, timecode: false });
    assert.equal(await page.eval(`!!(${use})`), false, 'it is not offered twice');

    pad.send([0x90, 36, 100], [0xb0, 7, 127], [0xc0, 5]);
    const rows = () => page.eval(`[...document.querySelectorAll('.recv')].map((r) => [...r.querySelectorAll('span.mono')].map((s) => s.textContent))`);
    await until(async () => (await rows()).length === 4, { what: 'what it sent' });
    assert.deepEqual(await rows(), [[`${id}/program/1/5`, ''], [`${id}/program/1`, '5'], [`${id}/cc/1/7`, '127'], [`${id}/note/1/36`, '100']]);
    await page.shot('midi');

    // The lighting has one clock: the device that runs it takes it from the one that did.
    await bus.kv.put('config/midi/old', { name: 'Old', machine: 'foh', input: 'gone', timecode: true });
    const tick = (which) => `document.querySelector('.midi-dev[data-id="${which}"] .midi-tc input')`;
    await until(() => page.eval(`${tick('old')}?.checked === true`), { what: 'the device that runs the lighting' });
    await page.eval(`${tick(id)}.click()`);
    await until(async () => (await bus.kv.fetch(`config/midi/${id}`)).timecode === true && (await bus.kv.fetch('config/midi/old')).timecode === false, { what: 'one clock' });
    await bus.kv.delete('config/midi/old');
    await until(() => page.eval(`document.querySelectorAll('.midi-dev').length === 1`), { what: 'the other one gone' });

    // A name is being typed while the cable is pulled: the state changes, the text stays.
    await page.eval(`(() => { const n = document.querySelector('.midi-name'); n.focus(); n.select(); })()`);
    await page.send('Input.insertText', { text: 'Drum' });
    await bus.kv.put('config/midi/zz', { name: 'Zz', machine: 'foh', input: 'nothing' });
    await pad.unplug();
    await until(async () => (await card()).state === 'Not connected', { what: 'it is missed' });
    assert.equal((await card()).name, 'Drum');
    await page.eval(`document.activeElement.blur()`);
    await until(() => page.eval(`document.querySelectorAll('.midi-dev').length === 2`), { what: "another station's device, once the name is left" });
    await until(async () => (await bus.kv.fetch(`config/midi/${id}`)).name === 'Drum', { what: 'the name saved' });
    assert.equal((await card()).name, 'Drum');
    assert.equal((await card()).led, 'warn');
    assert.match(await text(), /· not connected/);
    await page.shot('midi-missing');
    assert.deepEqual(page.errors(), []);
  } catch (err) {
    await diagnose(page, { what: 'midi panel', log: hub.logs(), text: await text().catch(() => null) });
    throw err;
  }
  page.close();
});
