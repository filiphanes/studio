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
import { cdp, freePort, until, wait } from './helpers/browser-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIBLE = path.join(ROOT, 'files', 'bible'); // this checkout's translations (not in git), read only
const BIN = path.resolve(process.env.HUB_BIN ?? path.join(ROOT, 'dist', 'studio-agent'));
const CHROME =
  process.env.CHROME_BIN ??
  (fs.existsSync('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    : fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : null);



async function startHub() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-tally-'));
  await fsp.mkdir(path.join(home, 'files', 'lyrics', 'songs', 'test'), { recursive: true });
  // Two songs with two sections each: one is on air while the other is loaded into the panel.
  await fsp.writeFile(path.join(home, 'files', 'lyrics', 'songs', 'test', 'one.txt'), 'Amazing grace\nhow sweet the sound\n\nTwas grace that taught\nmy heart to fear\n');
  await fsp.writeFile(path.join(home, 'files', 'lyrics', 'songs', 'test', 'two.txt'), 'Great is thy faithfulness\n\nMorning by morning\nnew mercies I see\n');
  if (fs.existsSync(BIBLE)) await fsp.symlink(BIBLE, path.join(home, 'files', 'bible'), 'junction');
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

/** A minimal CDP session over the built-in WebSocket client. */

const connect = (hub) => new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
const running = (bus, id) => until(async () => (await bus.kv.fetch(`ext/${id}/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: `${id} running` });

test(
  'tally: browsing away keeps the live song / passage clickable in the sub-header',
  { timeout: 120_000, skip: !CHROME ? 'no Chromium-based browser found (set CHROME_BIN)' : undefined },
  async (t) => {
    const hub = await startHub();
    const bus = connect(hub);
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const DEBUG_PORT = await freePort();
    const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + DEBUG_PORT, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--lang=en-US', '--accept-lang=en-US', '--user-data-dir=' + profile, 'about:blank']);
    chrome.stderr.on('data', () => {});
    t.after(async () => {
      chrome.kill('SIGKILL');
      bus.close();
      await wait(200);
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      await hub.stop();
    });
    await running(bus, 'lyrics');
    await running(bus, 'bible');
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
    const page = await cdp(target.webSocketDebuggerUrl).init();
    const base = `http://127.0.0.1:${hub.port}`;

    // ── Lyrics: Song A verse 2 is live, then Song B is loaded into the panel ──
    await bus.kv.put('lyrics/song', 'test/one.txt');
    await until(async () => (await bus.kv.fetch('lyrics/current'))?.path === 'test/one.txt', { what: 'Song A loaded' });
    await bus.kv.put('lyrics/index', 1);
    await until(async () => {
      const l = await bus.kv.fetch('lyrics/live');
      return l?.path === 'test/one.txt' && l.index === 1 && !!l.text;
    }, { what: 'Song A verse 2 live' });

    await page.navigate(`${base}/panel.html?panel=lyrics/operator`);
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'one'`), { what: 'Song A in the panel' });
    assert.equal(await page.eval(`!document.querySelector('.lyr-tally')?.hidden`), false, 'no redundant tally while the live song is loaded');

    // Browsing another song shows no red "on air elsewhere" tally: only a blanked output has one.
    await bus.kv.put('lyrics/song', 'test/two.txt');
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'two'`), { what: 'Song B loaded in the panel' });
    await wait(300);
    assert.equal(await page.eval(`document.querySelector('.lyr-tally')?.hidden`), true, 'no tally for a live song elsewhere');

    await bus.kv.put('lyrics/blank', true);
    await until(() => page.eval(`document.querySelector('.lyr-tally')?.classList.contains('blank') && !document.querySelector('.lyr-tally')?.hidden`), { what: 'the amber BLANK tally' });
    assert.equal(await page.eval(`document.querySelector('.lyr-tally').textContent`), 'BLANK');
    assert.match(await page.eval(`document.querySelector('.lyr-tally').title`), /blanked: one · verse 2/);

    // Space on the focused tally jumps back instead of firing the panel's NEXT shortcut.
    await page.eval(`document.querySelector('.lyr-tally').focus()`);
    await page.key(' ', 'Space', 32);
    await until(async () => (await bus.kv.fetch('lyrics/current'))?.path === 'test/one.txt', { what: 'Space on the tally to return' });
    assert.equal((await bus.kv.fetch('lyrics/live'))?.path, 'test/one.txt', 'Space did not take Song B live');
    await bus.kv.put('lyrics/song', 'test/two.txt');
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'two'`), { what: 'Song B loaded again' });

    // The amber tally returns to the blanked song and never unblanks it.
    await page.eval(`document.querySelector('.lyr-tally').click()`);
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'one'`), { what: 'the blanked song back in the panel' });
    assert.equal((await bus.kv.fetch('lyrics/live'))?.blank, true);
    assert.equal(await page.eval(`!document.querySelector('.lyr-tally')?.hidden && document.querySelector('.lyr-tally').classList.contains('blank')`), true);
    await until(() => page.eval(`document.activeElement?.classList.contains('lyr-panel')`), { what: 'focus returns to the verse list' });

    // Unblanked: the tally goes, also while another song is browsed.
    await bus.kv.put('lyrics/blank', false);
    await until(() => page.eval(`document.querySelector('.lyr-tally')?.hidden === true`), { what: 'the tally gone when unblanked' });
    await bus.kv.put('lyrics/song', 'test/two.txt');
    await until(() => page.eval(`document.querySelector('.lyr-title')?.textContent === 'two'`), { what: 'Song B browsed again' });
    await wait(300);
    assert.equal(await page.eval(`document.querySelector('.lyr-tally')?.hidden`), true, 'still no red tally');

    assert.deepEqual(page.errors(), []);

    // ── Bible: John 3:16 is live, then John 1 is browsed ──
    if (!fs.existsSync(BIBLE)) {
      console.log('(skipped the Bible tally: no translations in files/bible)');
      page.close();
      return;
    }
    await bus.kv.put('bible/translation', 'kjv');
    await bus.kv.put('bible/ref', 'Jn 3,16');
    await until(async () => (await bus.kv.fetch('bible/live'))?.ref === 'John 3:16', { what: 'John 3:16 live' });
    await page.navigate(`${base}/panel.html?panel=bible/operator`);
    await until(() => page.eval(`document.querySelector('.scr-v[data-n="16"].live') != null`), { what: 'the live verse highlighted' });
    await until(() => page.eval(`document.querySelector('.scr-tally')?.textContent === 'John 3:16'`), { what: 'the Bible tally' });
    assert.equal(await page.eval(`document.querySelector('.scr-tally').classList.contains('live')`), true);

    await page.eval(`[...document.querySelectorAll('.scr-chaps .scr-chip')].find((b) => b.textContent === '1').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 1'`), { what: 'John 1 browsed' });
    assert.equal(await page.eval(`document.querySelector('.scr-tally')?.textContent`), 'John 3:16');
    assert.equal(await page.eval(`document.querySelector('.scr-tally').classList.contains('live')`), true);

    await bus.kv.put('bible/blank', true);
    await until(() => page.eval(`document.querySelector('.scr-tally')?.classList.contains('blank')`), { what: 'the amber Bible tally' });
    assert.match(await page.eval(`document.querySelector('.scr-tally').title`), /blanked: John 3:16/);
    await page.eval(`document.querySelector('.scr-tally').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 3'`), { what: 'the tally back to John 3' });
    assert.equal((await bus.kv.fetch('bible/live'))?.ref, 'John 3:16');
    assert.equal((await bus.kv.fetch('bible/live'))?.blank, true);

    // Space on the focused tally also returns to the passage instead of advancing the live verse.
    await page.eval(`[...document.querySelectorAll('.scr-chaps .scr-chip')].find((b) => b.textContent === '1').click()`);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 1'`), { what: 'John 1 browsed again' });
    await page.eval(`document.querySelector('.scr-tally').focus()`);
    await page.key(' ', 'Space', 32);
    await until(() => page.eval(`document.querySelector('.scr-h')?.textContent === 'John 3'`), { what: 'Space on the Bible tally' });
    assert.equal((await bus.kv.fetch('bible/live'))?.ref, 'John 3:16', 'Space did not advance the live passage');
    assert.equal((await bus.kv.fetch('bible/live'))?.blank, true);

    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
