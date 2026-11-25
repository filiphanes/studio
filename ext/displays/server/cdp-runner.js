/** The CDP runner: one Chromium instance per browser over --remote-debugging-pipe, exact window placement. */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { screenBounds } from '../../../public/displays.js';
import { sleep, tail } from './util.js';
import { cdpArgs, seedBraveProfile } from './browsers.js';

class CdpTransport {
  constructor(child, log) {
    this.child = child;
    this.log = log;
    this.buffer = '';
    this.next = 1;
    this.pending = new Map();
    this.closed = false;
    this.onclose = null;
    this.onEvent = null;
    this.read = child.stdio[4];
    this.write = child.stdio[3];
    this.read.setEncoding('utf8');
    this.read.on('data', (chunk) => this.receive(chunk));
    this.read.on('close', () => this.close());
    this.read.on('error', () => this.close());
    this.write.on('error', () => this.close());
  }

  receive(chunk) {
    this.buffer += chunk;
    for (;;) {
      const at = this.buffer.indexOf('\0');
      if (at < 0) return;
      const raw = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (!raw) continue;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        this.log(`ignoring malformed CDP message: ${err.message}`);
        continue;
      }
      if (msg.id != null) {
        const pending = this.pending.get(msg.id);
        if (!pending) continue;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) pending.reject(new Error(msg.error.message || `CDP ${pending.method} failed`));
        else pending.resolve(msg.result ?? {});
      } else if (msg.method) {
        this.onEvent?.(msg.method, msg.params ?? {});
      }
    }
  }

  send(method, params = {}, timeout = 15_000) {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.write.write(`${JSON.stringify({ id, method, params })}\0`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP connection closed'));
    }
    this.pending.clear();
    this.onclose?.();
  }
}

export class CdpRunner {
  constructor({ browser, runDir, log, onExit, onClosed }) {
    this.browser = browser;
    this.runDir = runDir;
    this.log = log;
    this.onExit = onExit; // (ids[], stderr, runner) => void — the browser process died
    this.onClosed = onClosed; // (id) => void — a single target disappeared
    this.child = null;
    this.transport = null;
    this.profile = null;
    this.items = new Map(); // id → { targetId, windowId, url }
    this.targets = new Map(); // targetId → id
    this.stderr = [];
    this.stopping = false;
    this.exited = false;
    this.browserClosing = null;
    this.generation = 0;
  }

  emitExit(ids, stderr) {
    if (this.stopping || this.exited) return;
    this.exited = true;
    this.child = null;
    this.transport = null;
    this.items.clear();
    this.targets.clear();
    this.onExit?.(ids, stderr ?? tail(this.stderr), this);
  }

  async launch() {
    if (this.browserClosing) await this.browserClosing;
    if (this.child && this.transport && !this.transport.closed) return;
    if (this.child) await this.stopBrowser();
    const profile = path.join(this.runDir, `cdp-${Date.now().toString(36)}`);
    await fsp.mkdir(profile, { recursive: true });
    await seedBraveProfile(profile, this.browser);
    this.profile = profile;
    this.stopping = false;
    this.exited = false;
    this.stderr = [];
    const args = cdpArgs({ profile });
    this.log(`launching CDP browser: ${this.browser.path}`);
    const child = spawn(this.browser.path, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    const gen = ++this.generation;
    this.child = child;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) if (line.trim()) this.stderr.push(line);
      if (this.stderr.length > 40) this.stderr.splice(0, this.stderr.length - 40);
    });
    if (!child.stdio[3] || !child.stdio[4]) {
      child.kill('SIGKILL');
      this.child = null;
      this.profile = null;
      await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      throw new Error('browser did not expose the CDP pipe');
    }
    const transport = new CdpTransport(child, this.log);
    this.transport = transport;
    child.once('error', (err) => {
      if (gen !== this.generation) return;
      this.stderr.push(`spawn: ${err.message}`);
      transport.close();
    });
    transport.onEvent = (method, params) => {
      if (gen !== this.generation) return;
      if (method !== 'Target.targetDestroyed') return;
      const id = this.targets.get(params.targetId);
      if (!id) return;
      this.targets.delete(params.targetId);
      this.items.delete(id);
      if (!this.stopping) this.onClosed?.(id);
    };
    transport.onclose = () => {
      if (gen !== this.generation || this.stopping || this.exited) return;
      const ids = [...this.items.keys()];
      this.log(`CDP connection closed${this.stderr.length ? `: ${tail(this.stderr)}` : ''}`);
      this.emitExit(ids);
    };
    child.once('exit', (code, signal) => {
      transport.close();
      if (gen !== this.generation || this.stopping || this.exited) return;
      this.log(`CDP browser exited (${code ?? signal})${this.stderr.length ? `: ${tail(this.stderr)}` : ''}`);
      this.emitExit([...this.items.keys()]);
    });

    // The pipe exists before Chrome is ready; poll until the browser answers.
    const deadline = Date.now() + 20_000;
    let last;
    while (Date.now() < deadline) {
      if (child.exitCode != null || transport.closed) break;
      try {
        await transport.send('Browser.getVersion', {}, 800);
        await transport.send('Target.setDiscoverTargets', { discover: true });
        return;
      } catch (err) {
        last = err;
        await sleep(120);
      }
    }
    this.stopping = true;
    this.exited = true;
    child.kill('SIGKILL');
    this.child = null;
    this.transport = null;
    this.profile = null;
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    throw new Error(`browser did not start: ${last?.message ?? 'no response'}`);
  }

  /** The hub machine's real displays, straight from the browser process (headful CDP). */
  async getScreens() {
    await this.launch();
    if (!this.transport) throw new Error('browser not running');
    const { screenInfos } = await this.transport.send('Emulation.getScreenInfos', {});
    return Array.isArray(screenInfos) ? screenInfos : [];
  }

  async start(item, url) {
    await this.launch();
    if (!this.transport) throw new Error('browser not running');
    const bounds = screenBounds(item.screen, item.mode);
    const { targetId } = await this.transport.send('Target.createTarget', {
      url,
      newWindow: true,
      left: Math.round(bounds.left),
      top: Math.round(bounds.top),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      background: false,
    });
    let windowId = null;
    for (let i = 0; i < 10 && windowId == null; i++) {
      try {
        ({ windowId } = await this.transport.send('Browser.getWindowForTarget', { targetId }, 3000));
      } catch {
        await sleep(100);
      }
    }
    if (windowId == null) {
      await this.transport.send('Target.closeTarget', { targetId }).catch(() => {});
      throw new Error('browser did not create a window');
    }
    this.items.set(item.id, { targetId, windowId, url });
    this.targets.set(targetId, item.id);
    try {
      await this.transport.send('Browser.setWindowBounds', {
        windowId,
        bounds: {
          left: Math.round(bounds.left),
          top: Math.round(bounds.top),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
          windowState: 'normal',
        },
      });
      if (item.mode !== 'window') {
        await sleep(120);
        await this.transport.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'fullscreen' },
        });
      }
    } catch (err) {
      await this.closeTarget(item.id);
      throw err;
    }
    if (!this.items.has(item.id)) throw new Error('window closed during startup');
    return { targetId, windowId, pid: this.child?.pid };
  }

  async closeTarget(id) {
    const runtime = this.items.get(id);
    if (!runtime) return;
    this.items.delete(id);
    this.targets.delete(runtime.targetId);
    await this.transport?.send('Target.closeTarget', { targetId: runtime.targetId }, 3000).catch(() => {});
  }

  async stop(id) {
    await this.closeTarget(id);
    if (!this.items.size) await this.stopBrowser();
  }

  async stopBrowser() {
    if (this.browserClosing) return this.browserClosing;
    const child = this.child;
    const transport = this.transport;
    const profile = this.profile;
    if (!child && !transport) {
      if (profile) await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
      this.profile = null;
      return;
    }
    this.stopping = true;
    this.child = null;
    this.transport = null;
    this.profile = null;
    this.items.clear();
    this.targets.clear();
    this.browserClosing = (async () => {
      await transport?.send('Browser.close', {}, 500).catch(() => {});
      for (let i = 0; i < 10 && child && child.exitCode == null; i++) await sleep(80);
      if (child && child.exitCode == null) child.kill('SIGTERM');
      for (let i = 0; i < 5 && child && child.exitCode == null; i++) await sleep(80);
      if (child && child.exitCode == null) child.kill('SIGKILL');
      if (profile) await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
    })().finally(() => {
      this.browserClosing = null;
    });
    return this.browserClosing;
  }

  async stopAll() {
    await this.stopBrowser();
  }
}
