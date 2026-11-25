/** The flags runner: one browser process per window with --app/--kiosk and --window-position. */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileId, sleep, tail } from './util.js';
import { flagsArgs, seedBraveProfile } from './browsers.js';

export class FlagsRunner {
  constructor({ browser, runDir, log, onExit }) {
    this.browser = browser;
    this.runDir = runDir;
    this.log = log;
    this.onExit = onExit; // (id, info) => void
    this.items = new Map(); // id → { child, profile, stderr, stopping }
  }

  async start(item, url, browser = this.browser) {
    const profile = path.join(this.runDir, `flags-${fileId(item.id)}-${Date.now().toString(36)}`);
    await fsp.mkdir(profile, { recursive: true });
    await seedBraveProfile(profile, browser);
    const args = flagsArgs({ url, screen: item.screen, mode: item.mode, profile, id: item.id });
    this.log(`launching ${item.mode} ${item.id}: ${browser.path}`);
    const child = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const runtime = { child, profile, stderr: [], stopping: false, finished: false };
    this.items.set(item.id, runtime);
    const finish = (info) => {
      if (runtime.stopping || runtime.finished) return;
      runtime.finished = true;
      this.items.delete(item.id);
      fsp.rm(runtime.profile, { recursive: true, force: true }).catch(() => {});
      this.onExit?.(item.id, info);
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) if (line.trim()) runtime.stderr.push(line);
      if (runtime.stderr.length > 40) runtime.stderr.splice(0, runtime.stderr.length - 40);
    });
    child.once('error', (err) => finish({ error: err.message, code: null }));
    child.once('exit', (code, signal) => finish({ code, signal, stderr: tail(runtime.stderr) }));
    if (runtime.finished) throw new Error('browser exited during startup');
    return { pid: child.pid, profile };
  }

  async stop(id) {
    const runtime = this.items.get(id);
    if (!runtime) return;
    runtime.stopping = true;
    this.items.delete(id);
    const child = runtime.child;
    child.kill('SIGTERM');
    for (let i = 0; i < 8 && child.exitCode == null; i++) await sleep(80);
    if (child.exitCode == null) child.kill('SIGKILL');
    await fsp.rm(runtime.profile, { recursive: true, force: true }).catch(() => {});
  }

  async stopAll() {
    await Promise.allSettled([...this.items.keys()].map((id) => this.stop(id)));
  }
}
