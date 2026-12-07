// The Media panel makes playlists — rundowns of images and videos (files/rundown/<id>.rundown.json): a folder becomes
// one, and a file's menu adds to it; their cues are edited in the Rundown. Every change is checked in the rundown
// file on disk; the show's active rundown never changes.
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
import { parseRundown } from '../../../public/rundown-format.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-hub'));
const CHROME =
  process.env.CHROME_BIN ??
  ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => fs.existsSync(p)) ??
  null;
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

async function until(fn, { timeout = 10_000, interval = 50, what = 'condition' } = {}) {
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
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : last != null ? ` (last: ${JSON.stringify(last)})` : ''}`);
}

async function cdp(wsUrl) {
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const ws = new WebSocket(wsUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`CDP connect failed: ${wsUrl}`));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  return {
    errors,
    navigate: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(`page threw: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
      return res.result.value;
    },
    close: () => ws.close(),
  };
}

const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="${fill}"/></svg>`;

test('Media panel: a folder becomes a playlist (a rundown file), a file\'s menu adds to it, renames and deletes it', { timeout: 90_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-mdpl-'));
  const media = path.join(home, 'files', 'ograf', 'media');
  await fsp.mkdir(path.join(media, 'show'), { recursive: true });
  for (const [name, fill] of [['a', '#d00'], ['b', '#0a0'], ['c', '#00d'], ['d', '#888']]) await fsp.writeFile(path.join(media, 'show', `${name}.svg`), svg(fill));
  const tree = { type: 'pane', id: 'p1', tabs: [{ id: 't1', panel: 'media/media' }], activePanel: 't1' };
  await fsp.mkdir(path.join(home, 'data'), { recursive: true });
  await fsp.writeFile(path.join(home, 'data', 'state.json'), JSON.stringify({ savedAt: new Date().toISOString(), kv: { 'layout.media-test': { id: 'media-test', name: 'Media test', order: 9, tree } } }));

  const PORT = await freePort();
  let log = '';
  const hub = spawn(BIN, [], {
    env: { ...process.env, PORT: String(PORT), ZENOH_PORT: '0', ZENOH_WS_PORT: '0', ZENOH_REST_PORT: '0', ZENOH_SCOUTING: '0', STUDIO_MDNS: '0', STUDIO_ROOT: ROOT, STUDIO_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hub.stdout.on('data', (d) => (log += String(d)));
  hub.stderr.on('data', (d) => (log += String(d)));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const DEBUG_PORT = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank']);
  chrome.stderr.on('data', () => {});
  let bus = null;
  t.after(async () => {
    chrome.kill('SIGKILL');
    bus?.close();
    if (hub.exitCode == null) {
      hub.kill('SIGINT');
      await Promise.race([once(hub, 'exit'), wait(3000)]);
      if (hub.exitCode == null) hub.kill('SIGKILL');
    }
    await wait(200);
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(home, { recursive: true, force: true });
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok, { timeout: 15_000, what: `hub HTTP\n${log}` });
  bus = new BusClient(null, { hub: `http://127.0.0.1:${PORT}` }).connect();
  await until(() => bus.status === 'online', { what: 'bus' });
  await until(async () => (await bus.kv.fetch('ext/media').catch(() => null))?.status === 'running', { what: 'media backend' });
  await until(async () => (await bus.kv.fetch('ext/rundown').catch(() => null))?.status === 'running', { what: 'rundown backend' });
  await bus.kv.put('rundown/list/service', { id: 'service', name: 'Service', items: [] });
  await bus.kv.put('rundown/active', 'service');

  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page' });
  const page = await cdp(target.webSocketDebuggerUrl);
  await page.navigate(`http://127.0.0.1:${PORT}/`);
  await until(() => page.eval(`document.readyState === 'complete'`), { what: 'the first page load' });
  await page.eval(`localStorage.setItem('studio.lang', 'en')`);
  await page.navigate(`http://127.0.0.1:${PORT}/media-test`);

  const listFile = path.join(home, 'files', 'rundown', 'show.rundown.json');
  // The playlist on disk: each cue's file name, length and how it goes on.
  const onDisk = async () => {
    const rec = parseRundown(await fsp.readFile(listFile, 'utf8').catch(() => ''));
    return rec ? rec.items.map((c) => `${String(c.actions?.[0]?.value).split('/').pop()}:${c.duration}:${c.continue}`) : [];
  };
  // Open a card's context menu (as a right-click does) and pick an item by its label.
  const menu = (selector, label) =>
    until(
      () =>
        page.eval(`(() => {
          const open = [...document.querySelectorAll('.picker:popover-open .picker-item')];
          const hit = open.find((b) => b.textContent.trim() === ${JSON.stringify(label)});
          if (hit) return hit.click(), true;
          if (!open.length) {
            const el = ${selector};
            const r = el?.getBoundingClientRect();
            el?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 20 }));
          }
          return false;
        })()`),
      { what: `the menu item "${label}"` },
    );
  const cardNamed = (name, cls = 'md-card') => `[...document.querySelectorAll('.md-grid .${cls}')].find((c) => c.querySelector('.sc-card-title')?.textContent === ${JSON.stringify(name)})`;

  // The folder's menu makes a playlist of its files in name order — a rundown that loops, each cue going on at its
  // end (an image for 5 s). It heads the library's top level; there is no editor here (the Rundown edits cues).
  await until(() => page.eval(`!!${cardNamed('show', 'md-folder')}`), { what: 'the show folder' });
  await menu(cardNamed('show', 'md-folder'), 'Make a playlist');
  await until(async () => (await onDisk()).join() === 'a.svg:5:end,b.svg:5:end,c.svg:5:end,d.svg:5:end', { what: 'the rundown file' });
  const rec = await bus.kv.fetch('rundown/list/show');
  assert.equal(rec.name, 'show');
  assert.equal(rec.loop, true, 'a playlist loops');
  assert.match(rec.items[0].actions[0].address, /^media\/\w+\/file$/, 'a Media cue: GO plays it on the channel too');
  assert.equal(await bus.kv.fetch('rundown/active'), 'service', 'making a playlist does not change the show');
  await until(() => page.eval(`${cardNamed('show', 'md-playlist')}?.querySelector('.sc-card-sub').textContent === '4 items · loops'`), { what: 'the playlist card at the top level' });
  await page.eval(`${cardNamed('show', 'md-playlist')}.click()`);
  await wait(300);
  assert.equal(await page.eval(`!!document.querySelector('.md-pl-item, .md-pl-bar')`), false, 'no playlist editor in the Media panel');
  assert.deepEqual(
    await page.eval(`(() => { const c = ${cardNamed('show', 'md-playlist')}; const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 20 })); return [...document.querySelectorAll('.picker:popover-open .picker-item')].map((b) => b.textContent.trim()); })()`),
    ['Add to the Rundown', 'Delete the playlist'],
    'its menu: into the Rundown, or delete',
  );
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  // A file's menu adds to a playlist.
  await page.eval(`${cardNamed('show', 'md-folder')}.click()`);
  await until(() => page.eval(`!!${cardNamed('d.svg')}`), { what: 'the folder' });
  await menu(cardNamed('d.svg'), 'show');
  await until(async () => (await onDisk()).join() === 'a.svg:5:end,b.svg:5:end,c.svg:5:end,d.svg:5:end,d.svg:5:end', { what: 'Add to playlist' });
  assert.equal(await bus.kv.fetch('rundown/active'), 'service', 'adding to a playlist does not change the show');
  assert.equal(parseRundown(await fsp.readFile(listFile, 'utf8')).items[0].media.endsWith('/show/a.svg'), true, 'the file names each cue\'s media');

  // Rename edits the name, never the extension or the folder; Delete holds. Both stay inside the media folder.
  const exists = (rel) => fsp.access(path.join(media, rel)).then(() => true, () => false);
  await menu(cardNamed('d.svg'), 'Rename…');
  await until(() => page.eval(`document.querySelector('.sc-prompt:popover-open input')?.value === 'd'`), { what: 'the rename prompt with the name, no extension' });
  await page.eval(`(() => { const i = document.querySelector('.sc-prompt:popover-open input'); i.value = 'Dusk 2'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await until(async () => (await exists('show/Dusk 2.svg')) && !(await exists('show/d.svg')), { what: 'the file renamed on disk' });
  await until(() => page.eval(`!!${cardNamed('Dusk 2.svg')} && !${cardNamed('d.svg')}`), { what: 'the card follows the rename' });
  // The playlist's cues name the new file (the rundown backend follows every rename).
  await until(async () => (await onDisk()).join() === 'a.svg:5:end,b.svg:5:end,c.svg:5:end,Dusk%202.svg:5:end,Dusk%202.svg:5:end', { what: 'the playlist follows the rename' });
  assert.match((await bus.kv.fetch('rundown/list/show')).items[3].actions[0].value, /\/files\/ograf\/media\/show\/Dusk%202\.svg$/);
  await menu(cardNamed('c.svg'), 'Rename…');
  await until(() => page.eval(`!!document.querySelector('.sc-prompt:popover-open input')`), { what: 'the rename prompt' });
  await page.eval(`(() => { const i = document.querySelector('.sc-prompt:popover-open input'); i.value = '../../graphics/x'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await wait(300);
  assert.equal(await exists('show/c.svg'), true, 'a name with a separator renames nothing');
  assert.equal(await exists('../graphics/x.svg'), false, 'and writes nothing outside the folder');
  await page.eval(`(() => { const c = ${cardNamed('c.svg')}; const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 20 })); })()`);
  await until(() => page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].some((b) => b.textContent.trim() === 'Delete')`), { what: 'Delete in the file menu' });
  await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === 'Delete').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  await until(async () => !(await exists('show/c.svg')), { timeout: 5000, what: 'the file deleted after the hold' });
  await until(() => page.eval(`!${cardNamed('c.svg')}`), { what: 'the card gone' });
  assert.equal(await exists('show/a.svg'), true, 'only that file is deleted');

  // Deleting a playlist asks the Rundown (rundown.delete): the list and its file go, the card too.
  // (playlists head the top level: back out of the folder with the header's back button)
  await page.eval(`[...document.querySelectorAll('button')].find((b) => b.title === 'Back' && !b.hidden && b.offsetParent)?.click()`);
  await until(() => page.eval(`!!${cardNamed('show', 'md-playlist')}`), { what: 'the playlist card' });
  await page.eval(`(() => { const c = ${cardNamed('show', 'md-playlist')}; const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 20 })); })()`);
  await until(() => page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].some((b) => b.textContent.trim() === 'Delete the playlist')`), { what: 'the playlist menu' });
  await page.eval(`[...document.querySelectorAll('.picker:popover-open .picker-item')].find((b) => b.textContent.trim() === 'Delete the playlist').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  await until(async () => !fs.existsSync(listFile) && (await bus.kv.fetch('rundown/list/show')) === undefined, { what: 'the playlist deleted' });
  await until(() => page.eval(`!${cardNamed('show', 'md-playlist')}`), { what: 'its card gone' });
  assert.deepEqual(page.errors, [], 'no page errors');
  page.close();
});
