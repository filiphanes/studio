/** A scratch hub with only chat and the shell, and one headless browser: one station. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BusClient } from '../../../public/bus-client.js';
import { BIN, CHROME, ROOT, cdp, freePort, startHub, until, wait } from '../../../test/helpers/browser-harness.mjs';

const EXTS = ['chat', 'shell'];
const seed = Object.fromEntries(fs.readdirSync(path.join(ROOT, 'ext')).filter((id) => !EXTS.includes(id)).map((id) => [`config/ext/${id}`, { enabled: false }]));

export const skip = (!CHROME && 'no Chromium-based browser found (set CHROME_BIN)') || (!fs.existsSync(BIN) && 'dist/studio-agent not built (cargo dist)');

export async function openStation(t) {
  const hub = await startHub({ seed });
  const base = `http://127.0.0.1:${hub.port}`;
  const bus = new BusClient(null, { hub: base }).connect();
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'studio-chrome-'));
  const debugPort = await freePort();
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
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
  return { base, bus, page };
}
