import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, CHROME, ROOT, cdp, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

test(
  'chat panel: shows the shared history and sends from the composer',
  { timeout: 90_000, skip: (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)') },
  async (t) => {
    const hub = await startHub({
      setup: async (home) => {
        await fsp.mkdir(path.join(home, 'ext'), { recursive: true });
        await fsp.cp(path.join(ROOT, 'ext', 'chat'), path.join(home, 'ext', 'chat'), { recursive: true });
        await fsp.symlink(path.join(ROOT, 'public'), path.join(home, 'public'), 'junction'); // what a backend imports
      },
      env: (home) => ({ STUDIO_EXT_DIR: path.join(home, 'ext') }),
    });
    const bus = new BusClient(null, { hub: `http://127.0.0.1:${hub.port}` }).connect();
    const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
    const debugPort = await freePort();
    const chrome = spawn(CHROME, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      `--user-data-dir=${profile}`,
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

    await until(async () => (await bus.kv.fetch(`ext/chat/${bus.server.name}`))?.status === 'running', { timeout: 20_000, what: 'chat running' });
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((x) => x.type === 'page'), { what: 'CDP page target' });
    const page = await cdp(target.webSocketDebuggerUrl).init();

    await page.navigate(`http://127.0.0.1:${hub.port}/panel.html?panel=chat/chat`);
    await until(() => page.eval(`!!document.querySelector('.chat-input')`), { what: 'the chat panel' });

    // Another station's message reaches the panel through the shared KV watch.
    await bus.request('chat/@command/send', { text: 'from elsewhere', author: 'Ada', station: 'other' });
    await until(() => page.eval(`[...document.querySelectorAll('.chat-text')].some((n) => n.textContent === 'from elsewhere')`), { what: 'the shared message' });

    // The composer sends, and the watch echo renders it.
    await page.eval(
      `(() => {
        const i = document.querySelector('.chat-input');
        i.value = 'from the panel';
        i.dispatchEvent(new Event('input', { bubbles: true }));
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`,
    );
    await until(() => page.eval(`[...document.querySelectorAll('.chat-text')].some((n) => n.textContent === 'from the panel')`), { what: 'the panel message' });
    assert.deepEqual(page.errors(), []);
    page.close();
  },
);
