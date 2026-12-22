/**
 * What an operator relies on without reading: a held key runs a command once, the current pane's frame is seen, and
 * the system bar counts what is wrong. One station in headless Chromium.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BusClient } from '../public/bus-client.js';
import { CHROME, cdp, freePort, startHub, until, wait } from './helpers/browser-harness.mjs';

const pane = (id, panel) => ({ type: 'pane', id, tabs: [{ id: `${id}-t`, panel, state: {} }], activePanel: `${id}-t` });
const split = (id, direction, a, b) => ({ type: 'split', id, direction, ratio: 0.5, a, b });

test('a held key, the current pane and the problems of the show', { timeout: 60_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const cue = (n) => ({ order: n, title: `Cue ${n}`, actions: [] });
  const seed = {
    'layout/one': { id: 'one', name: 'One', order: 0, tree: split('s1', 'horizontal', pane('p1', 'rundown/rundown'), split('s2', 'vertical', pane('p2', 'shell/clock'), pane('p3', 'shell/channels'))) },
    'rundown/list/show': { name: 'Show' },
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`rundown/list/show/cues/c${n}`, cue(n)])),
    'rundown/active': 'show',
  };
  const hub = await startHub({ seed, env: { STUDIO_WATCH_MS: '0' } });
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-problems-chrome-'));
  const port = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
  let page;
  t.after(async () => {
    page?.close();
    bus.close();
    chrome.kill('SIGKILL');
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await hub.stop();
  });
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
  page = await cdp(target.webSocketDebuggerUrl, { width: 1200, height: 800 }).init();
  await page.addInitScript(`localStorage.setItem('studio.lang', 'en')`);
  await page.navigate(`http://127.0.0.1:${hub.port}/one`);
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(() => page.eval(`document.querySelectorAll('.rd-cue').length === 5 && !document.querySelector('.rd-go-hdr').disabled`), { what: 'the rundown' });
  const centre = (selector) => page.eval(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const move = ([x, y]) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const hold = async (key, code, windowsVirtualKeyCode, times = 8) => {
    const ev = { key, code, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) };
    for (let i = 0; i < times; i++) await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...ev, autoRepeat: i > 0 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
    await wait(300);
  };
  const at = async () => (await bus.kv.fetch('rundown/live'))?.cue;

  await t.test('a held key is one GO: the shortcut, the focused button, a row’s Enter', async () => {
    await page.click(...(await centre('.pane[data-pane="p1"] .rd-scroll')));
    await hold(' ', 'Space', 32);
    assert.equal(await at(), 'c1');
    await page.key('g');
    await until(async () => (await at()) === 'c2', { what: 'a second press' });
    await page.eval(`document.querySelector('.rd-go-hdr').focus()`);
    await hold('Enter', 'Enter', 13);
    assert.equal(await at(), 'c3');
  });

  await t.test('the frame of the current pane fills the gutter, unclipped', async () => {
    const frames = () => page.eval(`[...document.querySelectorAll('.pane')].filter((p) => getComputedStyle(p).outlineStyle === 'solid').map((p) => p.dataset.pane + ' ' + getComputedStyle(p).outlineWidth).join()`);
    assert.equal(await frames(), 'p1 3px');
    await page.click(...(await centre('.pane[data-pane="p3"]')));
    assert.equal(await frames(), 'p3 3px');
    // The pixels between the panes, on every side of p3.
    const shot = (await page.send('Page.captureScreenshot', { format: 'png' })).data;
    const sides = await page.eval(`(async () => {
      const img = await createImageBitmap(await (await fetch('data:image/png;base64,${shot}')).blob());
      const c = new OffscreenCanvas(img.width, img.height).getContext('2d');
      c.drawImage(img, 0, 0);
      const r = document.querySelector('.pane[data-pane="p3"]').getBoundingClientRect();
      return [[r.left - 1.5, r.top + r.height / 2], [r.right + 1.5, r.top + r.height / 2], [r.left + r.width / 2, r.top - 1.5], [r.left + r.width / 2, r.bottom + 1.5]].map(([x, y]) => [...c.getImageData(Math.floor(x), Math.floor(y), 1, 1).data].slice(0, 3));
    })()`);
    // --accent, give or take the screen's colour profile
    for (const [i, rgb] of sides.entries()) assert.ok([59, 130, 246].every((v, k) => Math.abs(v - rgb[k]) < 12), `${['left', 'right', 'top', 'bottom'][i]}: ${rgb}`);
  });

  const counter = () => page.eval(`(() => { const b = document.querySelector('.problems-btn'); return [b.getAttribute('aria-label'), b.classList.contains('error') ? 'error' : b.classList.contains('warn') ? 'warn' : ''].join('|'); })()`);
  const open = () => page.eval(`!!document.querySelector('.problems:popover-open')`);
  const report = (level, message) => bus.publish('event/media/error', { level, message, time: Math.round(bus.now()) });

  await t.test('problems are counted once each, and listed while the pointer is over them', async () => {
    assert.equal(await counter(), 'No problems|');
    report('warn', 'slow disk');
    await until(async () => (await counter()) === '1 problem|warn', { what: 'a warning' });
    for (let i = 0; i < 3; i++) report('error', 'cannot play a.mp4');
    await until(async () => (await counter()) === '2 problems|error', { what: 'an error' });
    await move(await centre('.problems-btn'));
    await until(open, { what: 'the list on hover' });
    await until(async () => /cannot play a\.mp4[^]*3×[^]*slow disk/.test(await page.eval(`document.querySelector('.problems').innerText`)), { what: 'errors first, a repeat counted' });
    const before = await at();
    await page.key('g');
    await until(async () => (await at()) !== before, { what: 'the shortcuts work while the list only follows the pointer' });
    await move([300, 500]);
    await until(async () => !(await open()), { what: 'the list gone with the pointer' });
  });

  await t.test('a press keeps the list; Escape closes it and nothing else; Clear empties it', async () => {
    const [x, y] = await centre('.problems-btn');
    await page.click(x, y);
    await move([300, 500]);
    await wait(500);
    assert.equal(await open(), true, 'it stays without the pointer');
    await page.key('Escape');
    assert.equal(await open(), false);
    await page.eval(`import('@studio/commands').then(({ run }) => run('shell.problems'))`);
    assert.equal(await open(), true, 'also a command');
    await page.eval(`document.querySelector('.problems-clear').click()`);
    assert.equal(await counter(), 'No problems|');
    await page.key('Escape');
  });

  await t.test('a backend that is down is a problem until it runs again', async () => {
    const key = `ext/media/${bus.server.name}`;
    const { pid } = await bus.kv.fetch(key);
    process.kill(pid, 'SIGKILL');
    await until(async () => /^1 problem\|/.test(await counter()), { interval: 20, what: 'the crash' });
    await until(async () => (await counter()) === 'No problems|', { timeout: 20_000, what: 'the recovery' });
  });
  assert.deepEqual(page.errors(), []);
});
