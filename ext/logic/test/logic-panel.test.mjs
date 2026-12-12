/**
 * Browser-level test of the Logic panel (ext/logic/panels/logic.js) against a real scratch hub: row statuses from
 * logic/status, the inputs/outputs editor writing the rule record (autosave → the engine), an input default, the
 * duplicate-alias and bad-key marks, Test results and the old-format notice.
 *
 *   HUB_BIN=dist/studio-hub CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/logic/test/logic-panel.test.mjs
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
import { standIn } from '../../../test/helpers/owner.mjs';
import { writeState } from '../../../test/helpers/state.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;




test('logic panel: new rule format, I/O editor, old format, duplicate alias', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-logicpanel-'));
  const layoutId = 'logic-test';
  await writeState(home, {
    [`layout/${layoutId}`]: { id: layoutId, name: 'Logic test', order: 9, tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'logic/logic' }], activePanel: 't1' } },
    'logic/rule/good': { name: 'Good', enabled: true, in: { a: 'kv/t/a' }, out: { b: 'kv/t/b' }, code: 'out.b = inp.a * 2;' },
    'logic/rule/old': { name: 'Old', enabled: true, code: "return { 't/c': 1 };" },
    'logic/rule/bad': { name: 'Bad', enabled: true, in: {}, out: { x: 'kv/t/x' }, code: 'out.x = ;' },
  });
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const hubEnv = { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
  const hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    hub.kill('SIGINT');
    await Promise.race([once(hub, 'exit'), wait(3000)]);
    if (hub.exitCode == null) hub.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { what: `hub HTTP\n${log}` });
  bus.connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  await standIn(bus, 't').ready;
  await bus.kv.put('t/a', 3);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const page = await cdp(target.webSocketDebuggerUrl).init();
  t.after(() => page.close());
  await page.navigate(`http://127.0.0.1:${PORT}/${layoutId}`);
  await until(() => page.eval(`document.querySelectorAll('.lg-fn').length === 3`), { what: `three rules\n${log}`, timeout: 30_000 });

  const L = ['en', 'sk'].map((l) => JSON.parse(fs.readFileSync(path.join(ROOT, 'ext/logic/locales', l + '.json'), 'utf8')));
  const tr = (k) => L.map((l) => l[k]);
  const statusOf = (name) => page.eval(`[...document.querySelectorAll('.lg-fn')].find((r) => r.querySelector('.lg-fn-name, .lg-name-input')?.[r.querySelector('.lg-name-input') ? 'value' : 'textContent'] === ${JSON.stringify(name)})?.querySelector('.lg-fn-status')?.textContent`);
  await until(() => page.eval(`[...document.querySelectorAll('.lg-fn')].find((r) => r.querySelector('.lg-fn-name')?.textContent === 'Good')?.querySelector('.lg-fn-status')?.classList.contains('ok')`), { what: 'Good runs', timeout: 20_000 });
  await until(async () => tr('status.oldFormat').includes(await statusOf('Old')), { what: 'Old shows old format' });
  await until(async () => tr('status.error').includes(await statusOf('Bad')), { what: 'Bad shows an error' });
  await until(async () => (await bus.kv.fetch('t/b')) === 6, { what: 't/b = 6' });

  const open = (name) => page.eval(`[...document.querySelectorAll('.lg-fn-toggle')].find((b) => b.querySelector('.lg-fn-name')?.textContent === ${JSON.stringify(name)}).click()`);
  await open('Good');
  await until(() => page.eval(`document.querySelectorAll('.lg-io-side.in .lg-io-row').length === 1`), { what: 'the I/O editor' });
  const io = () => page.eval(`['in','out'].map((s) => [...document.querySelectorAll('.lg-io-side.' + s + ' .lg-io-row')].map((r) => [...r.querySelectorAll('input')].map((i) => i.value)))`);
  assert.deepEqual(await io(), [[['a', 'kv/t/a', '']], [['b', 'kv/t/b']]]);

  const setCode = (code) => page.eval(`(() => { const c = document.querySelector('.lg-code'); c.value = ${JSON.stringify(code)}; c.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await setCode('out.b = inp.a * 3;');
  await until(async () => (await bus.kv.fetch('t/b')) === 9, { what: 't/b = 9 after the edit' });

  // Add an input with a default: the key has no value, so the default is used.
  await page.eval(`document.querySelector('.lg-io-side.in .lg-io-title button').click()`);
  const setField = (side, idx, role, value) => page.eval(`(() => { const i = document.querySelectorAll('.lg-io-side.${side} .lg-io-row')[${idx}].querySelector('[data-role="${role}"]'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await setField('in', 1, 'alias', 'k');
  await setField('in', 1, 'key', 'kv/t/k');
  await setField('in', 1, 'def', '10');
  await page.eval(`document.activeElement?.blur()`);
  await setCode('out.b = inp.a + inp.k;');
  await until(async () => (await bus.kv.fetch('t/b')) === 13, { what: 't/b = 13 with the default' });
  const rec = await bus.kv.fetch('logic/rule/good');
  assert.deepEqual(rec.in, { a: 'kv/t/a', k: ['kv/t/k', 10] });

  // A duplicate alias is marked and not saved.
  await setField('in', 1, 'alias', 'a');
  assert.equal(await page.eval(`document.querySelectorAll('.lg-io-side.in input.bad').length`), 2, 'both duplicates are marked');
  await wait(1200);
  assert.deepEqual((await bus.kv.fetch('logic/rule/good')).in, { a: 'kv/t/a', k: ['kv/t/k', 10] }, 'the duplicate was not saved');
  const resText = await page.eval(`document.querySelector('.lg-result')?.textContent ?? ''`);
  assert.ok(tr('problem.duplicate').some((x) => resText.includes(x)), resText);
  await setField('in', 1, 'alias', 'k');
  await page.eval(`document.activeElement?.blur()`);

  // A bad key is marked.
  await setField('out', 0, 'key', 'bad key');
  assert.equal(await page.eval(`document.querySelectorAll('.lg-io-side.out input.bad').length`), 1);
  await setField('out', 0, 'key', 'kv/t/b');

  // Test lists the outputs.
  await page.eval(`[...document.querySelectorAll('.lg-fn.open .lg-act')].find((b) => ${JSON.stringify(tr('test'))}.includes(b.title)).click()`);
  await until(async () => /kv\/t\/b = 13/.test(await page.eval(`document.querySelector('.lg-result')?.textContent ?? ''`)), { what: 'the Test result' });

  // The old record: the notice in the editor.
  await open('Old');
  await until(() => page.eval(`!document.querySelector('.lg-fn.open .lg-legacy')?.hidden`), { what: 'the old-format notice' });

  assert.deepEqual(page.errors(), [], 'no page errors');
});
