/**
 * Browser-level test of the Logic panel (ext/logic/panels/logic.js, ext/logic/builder.js) against a real scratch hub:
 * a rule built from nothing with the visual editor, its live preview, what the backend then does with it, a rule that
 * is not finished, and a record from when rules were JavaScript.
 *
 *   HUB_BIN=dist/studio-agent CHROME_BIN="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
 *     node --test ext/logic/test/logic-panel.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BusClient } from '../../../public/bus-client.js';
import { cdp, exited, freePort, until, wait } from '../../../test/helpers/browser-harness.mjs';
import { standIn } from '../../../test/helpers/owner.mjs';
import { writeState } from '../../../test/helpers/state.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
/** The panel moves the focus on by itself only where there is a mouse, and a CI runner has none. */
const MOUSE = '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2';
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;




test('logic panel: a rule is built from sources, conditions and targets, and shows what it gives', { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-logicpanel-'));
  const layoutId = 'logic-test';
  await writeState(home, {
    [`layout/${layoutId}`]: { id: layoutId, name: 'Logic test', order: 9, tree: { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'logic/logic' }], activePanel: 't1' } },
    'logic/rule/good': { name: 'Good', enabled: true, in: { a: 't/a' }, then: [{ to: 't/b', formula: 'a * 2' }] },
    'logic/rule/old': { name: 'Old', enabled: true, in: { a: 't/a' }, out: { c: 't/c' }, code: 'out.c = inp.a;' },
    'logic/rule/bad': { name: 'Bad', enabled: true, in: {}, then: [{ to: 't/x', formula: '1 + ' }] },
  });
  const PORT = await freePort();
  const WS_PORT = await freePort();
  const hubEnv = { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: String(WS_PORT), ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_DOMAINS: 't,probe', STUDIO_ROOT: ROOT, STUDIO_HOME: home, STUDIO_WATCH_MS: '0' };
  const hub = spawn(BIN, [], { env: hubEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  hub.stdout.on('data', (d) => (log += d));
  hub.stderr.on('data', (d) => (log += d));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', MOUSE, `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` });
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus.close();
    hub.kill('SIGINT');
    await exited(hub);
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

  // ── helpers over the open rule ──
  const js = (fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);
  const click = (selector, at = 0) => js((sel, i) => { const e = [...document.querySelectorAll(sel)].at(i); e.focus(); e.click(); }, selector, at);
  const type = (selector, value, at = 0) =>
    js((sel, v, i) => {
      const e = [...document.querySelectorAll(sel)].at(i);
      e.value = v;
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
    }, selector, value, at);
  const texts = (selector) => js((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent), selector);
  const count = (selector) => js((sel) => document.querySelectorAll(sel).length, selector);
  const open = (name) => js((n) => [...document.querySelectorAll('.lg-fn-toggle')].find((b) => b.querySelector('.lg-fn-name')?.textContent === n).click(), name);
  const line = () => js(() => document.querySelector('.lg-result:not([hidden])')?.textContent ?? '');
  const results = () => texts('.lg-target [data-role="result"]');
  const mode = (label) => js((ls) => [...document.querySelectorAll('.lg-mode .sf-seg-btn')].find((b) => ls.includes(b.textContent)).click(), tr(label));

  // An open rule shows the value of each source and of each target, live.
  await open('Good');
  await until(async () => (await results())[0] === '6', { what: 'the preview of 3 * 2' });
  await bus.kv.put('t/a', 4);
  await until(async () => (await results())[0] === '8' && (await texts('.lg-source-line .lg-live'))[0] === '4', { what: 'the preview follows' });
  await type('.lg-target .lg-formula', 'round(a * 3)');
  await until(async () => (await bus.kv.fetch('t/b')) === 12, { what: 't/b = 12 after the edit' });

  // An enabled rule with a mistake is not saved: the running version stays.
  await type('.lg-target .lg-formula', 'a * missing');
  await until(async () => /missing/.test(await line()), { what: 'the mistake is named' });
  assert.equal(await count('.lg-target .lg-formula.bad'), 1);
  await wait(900);
  assert.equal((await bus.kv.fetch('logic/rule/good')).then[0].formula, 'round(a * 3)');
  await type('.lg-target .lg-formula', 'a * 3');

  // Build one from nothing.
  await bus.kv.put('t/live', { on: false, title: 'Amazing Grace' });
  await bus.kv.put('t/level', 0.5);
  await js((ls) => [...document.querySelectorAll('button')].find((b) => ls.includes(b.title)).click(), tr('add'));
  await until(async () => (await count('.lg-builder')) === 1 && (await count('.lg-source-line')) === 0, { what: 'the empty builder' });
  await click('.lg-in .lg-section-title button');
  assert.equal(await js(() => document.activeElement?.dataset.role), 'address', 'the new source waits for its address');
  await type('.lg-source-line [data-role="address"]', 't/live#on');
  await until(async () => (await js(() => document.querySelector('.lg-source-line [data-role="name"]')?.value)) === 'on', { what: 'the source is named after its address' });
  // From the keyboard: the typed address is taken on Tab, and the focus goes on instead of getting lost.
  await click('.lg-in .lg-section-title button');
  await page.send('Input.insertText', { text: 't/level' });
  for (const kind of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type: kind, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await until(async () => (await js(() => [...document.querySelectorAll('.lg-source-line [data-role="name"]')].at(-1)?.value)) === 'level', { what: 'the second source' });
  await until(async () => (await js(() => document.activeElement?.dataset.role)) === 'fallback', { what: 'the focus on the next field' });
  // With the mouse: the button pressed right after typing still gets its click.
  const press = async (selector) => page.click(...(await js((sel) => { const b = [...document.querySelectorAll(sel)].at(-1).getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; }, selector)));
  await press('.lg-then .lg-section-title button');
  await until(async () => (await js(() => document.activeElement?.closest('.lg-target') && document.activeElement.dataset.role)) === 'address', { what: 'the new target waits for its address' });
  await page.send('Input.insertText', { text: 't/dim' });
  await press('.lg-then .lg-section-title button');
  await until(async () => (await count('.lg-target')) === 2 && (await js(() => document.querySelector('.lg-target [data-role="address"]').value)) === 't/dim', { what: 'the address is kept and the second target added' });
  await press('.lg-target:last-of-type .lg-line:first-child .lg-act');
  await until(async () => (await count('.lg-target')) === 1, { what: 'the second target removed' });
  await type('.lg-target [data-role="source"]', 'level');
  await type('.lg-target [data-role="conversion"]', 'scale');
  assert.equal(await count('.lg-scale .lg-num'), 5);
  await type('.lg-scale .lg-num', '255', 3);
  await type('.lg-scale .lg-num', '0', 4);
  await until(async () => (await results())[0] === '128', { what: 'the scaled preview' });

  // A condition: the menu, a source, a comparison, a value.
  await click('.lg-when .lg-section-title button', -1);
  await js((ls) => [...document.querySelectorAll('.picker-item, [role="menuitem"]')].find((b) => ls.some((l) => b.textContent.includes(l))).click(), tr('conditions.compare'));
  await until(async () => (await count('.lg-condition')) === 1, { what: 'the condition' });
  await type('.lg-condition [data-role="compare"] input', 'true');
  await until(async () => (await count('.lg-check.no')) === 1 && (await count('.lg-live.held')) === 1, { what: 'the condition does not hold' });
  await page.shot?.('logic-builder');

  const id = await js(() => document.querySelector('.lg-fn.open .lg-fn-body').id.replace('lg-body-', ''));
  const saved = () => bus.kv.fetch(`logic/rule/${id}`);
  await until(async () => (await saved())?.when?.all?.[0]?.to === true, { what: 'the rule is saved while disabled' });
  const { name: _, ...built } = await saved();
  assert.deepEqual(built, {
    enabled: false,
    in: { on: 't/live#on', level: 't/level' },
    then: [{ to: 't/dim', from: 'level', scale: { in: [0, 1], out: [0, 255], digits: 0 } }],
    when: { all: [{ value: 'on', is: '=', to: true }] },
  });

  // Enabled, it does what the preview said.
  await click('.lg-fn.open .lg-en');
  await until(async () => (await saved()).enabled === true, { what: 'enabled' });
  await bus.kv.put('t/live', { on: true, title: 'Amazing Grace' });
  await until(async () => (await bus.kv.fetch('t/dim')) === 128, { what: 't/dim = 128' });
  await until(async () => (await count('.lg-check.yes')) === 1 && (await count('.lg-live.held')) === 0, { what: 'the condition holds' });

  // Renaming a source renames it wherever it is used.
  await type('.lg-target [data-role="conversion"]', 'formula');
  await type('.lg-target .lg-formula', 'level * 10');
  await type('.lg-source-line [data-role="name"]', 'fader', 1);
  assert.equal(await js(() => document.querySelector('.lg-target .lg-formula').value), 'fader * 10');
  await until(async () => (await bus.kv.fetch('t/dim')) === 5, { what: 't/dim = 5' });

  // A command turns the rule into one that acts once, with the command's own form.
  await click('.lg-then .lg-section-title button');
  await js(() => { const e = [...document.querySelectorAll('.lg-target [data-role="address"]')].at(-1); e.focus(); e.value = 'recorder'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await until(async () => (await texts('.picker.ac .ac-main')).some((x) => x.includes('recorder/@command/')), { what: 'commands are suggested' });
  await page.shot?.('logic-suggest');
  await type('.lg-target [data-role="address"]', 'chat/@command/send', -1);
  await until(async () => (await count('.lg-value-form .sf-form')) === 1, { what: "the command's own form" });
  await js(() => { const e = document.querySelector('.lg-value-form textarea, .lg-value-form input:not([type="checkbox"])'); e.value = 'Two minutes'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await until(async () => (await saved()).then[1].value?.text === 'Two minutes', { what: 'its argument is saved' });
  await page.shot?.('logic-form');
  await page.resize(420, 980);
  assert.deepEqual(await js(() => [...document.querySelectorAll('.lg-line')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className)), [], 'every line fits a narrow pane');
  await page.shot?.('logic-narrow');
  await page.resize(1720, 980);
  await type('.lg-target [data-role="address"]', 't/@command/go', -1);
  await until(async () => (await saved()).then[1]?.to === 't/@command/go', { what: 'the other command' });
  assert.equal((await saved()).once, true);
  assert.deepEqual((await saved()).then[1], { to: 't/@command/go', value: null });
  await page.shot?.('logic-once');
  await mode('mode.follow');
  await until(async () => { const text = await line(); return tr('problem.command').some((x) => text.includes(x)); }, { what: 'a command cannot be followed' });
  await mode('mode.once');

  // Run rehearses it now.
  const calls = [];
  await bus.serve('t/@command/go', async (arg) => (calls.push(arg), { ok: true })).ready;
  await until(async () => !(await line()), { what: 'complete again' });
  await click('.lg-fn.open .lg-run');
  await until(() => calls.length === 1, { what: 'Run ran the command' });

  // An unfinished rule cannot be enabled by accident; an old one shows its code.
  await open('Old');
  await until(async () => /out\.c = inp\.a/.test((await texts('.lg-old-code'))[0] ?? ''), { what: 'the old code' });
  await click('.lg-legacy button');
  await until(async () => (await count('.lg-builder')) === 1 && !(await bus.kv.fetch('logic/rule/old')).code, { what: 'built again from nothing' });
  await click('.lg-fn.open .lg-en');
  await wait(700);
  assert.equal((await bus.kv.fetch('logic/rule/old')).enabled, false);

  // The open rule is part of the layout: it is still open when the page loads again, whichever rule arrives first.
  await until(async () => JSON.stringify(await bus.kv.fetch(`layout/${layoutId}`)).includes('"open":"old"'), { what: 'the open rule in the layout' });
  await page.reload();
  await until(async () => (await count('.lg-fn')) === 4, { what: 'the rules after a reload', timeout: 30_000 });
  await wait(300);
  assert.equal(await js(() => document.querySelector('.lg-fn.open .lg-fn-body')?.id), 'lg-body-old');
  assert.equal(await count('.lg-builder'), 1);

  assert.deepEqual(page.errors(), [], 'no page errors');
});
