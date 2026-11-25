/** The direct runner: Safari and Firefox windows, placed by the OS where it allows (macOS AppleScript). */
import { execFileSync, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { screenBounds } from '../../../public/displays.js';
import { execFileAsync, fileId, sleep, tail } from './util.js';
import { seedFirefoxProfile } from './browsers.js';

const asAppleString = (value) => JSON.stringify(String(value));
const macWindowBounds = (screen, mode) => screenBounds(screen, mode);
const toAppleRect = (b) => `{${Math.round(b.left)}, ${Math.round(b.top)}, ${Math.round(b.left + b.width)}, ${Math.round(b.top + b.height)}}`;

export async function osascript(lines, timeout = 8000) {
  const { stdout } = await execFileAsync('osascript', lines.flatMap((line) => ['-e', line]), { timeout });
  return String(stdout ?? '').trim();
}

export async function safariRunning() {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-x', 'Safari'], { timeout: 2000 });
    return !!String(stdout ?? '').trim();
  } catch {
    return false;
  }
}

/** Best-effort window placement/fullscreen on the platform's native window manager. */
export class DirectRunner {
  constructor({ browser, runDir, log, onExit }) {
    this.browser = browser;
    this.runDir = runDir;
    this.log = log;
    this.onExit = onExit; // (id, info) => void
    this.items = new Map(); // id → { child?, profile, windowId?, stderr, stopping, finished, safari? }
    this.poll = null;
  }

  async start(item, url, browser = this.browser) {
    if (browser?.kind === 'safari') return this.startSafari(item, url, browser);
    if (browser?.kind === 'firefox') return this.startFirefox(item, url, browser);
    throw new Error(`unsupported browser ${browser?.name ?? 'unknown'}`);
  }

  async startFirefox(item, url, browser = this.browser) {
    const profile = path.join(this.runDir, `firefox-${fileId(item.id)}-${Date.now().toString(36)}`);
    await fsp.mkdir(profile, { recursive: true });
    await seedFirefoxProfile(profile);
    const args = [`-profile`, profile, `-no-remote`, `-new-window`, url];
    this.log(`launching Firefox ${item.mode} ${item.id}: ${browser.path}`);
    const child = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const runtime = { child, profile, stderr: [], stopping: false, finished: false, placed: false };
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
    runtime.placed = await this.placeNative(runtime, item, child.pid);
    if (runtime.finished) throw new Error('browser exited during startup');
    return { pid: child.pid, profile, placed: runtime.placed };
  }

  async startSafari(item, url, browser = this.browser) {
    if (process.platform !== 'darwin') throw new Error('Safari is available only on macOS');
    const profile = path.join(this.runDir, `safari-${fileId(item.id)}-${Date.now().toString(36)}`);
    await fsp.mkdir(profile, { recursive: true });
    const b = macWindowBounds(item.screen, item.mode);
    const lines = [
      'tell application "Safari"',
      '  activate',
      `  make new document with properties {URL:${asAppleString(url)}}`,
      '  delay 0.35',
      `  set bounds of front window to ${toAppleRect(b)}`,
      '  return id of front window',
      'end tell',
    ];
    let windowId = null;
    try {
      const out = await osascript(lines);
      windowId = Number(out) || null;
    } catch (err) {
      throw new Error(`Safari could not open the window: ${err.message}`);
    }
    const runtime = { profile, windowId, stderr: [], stopping: false, finished: false, safari: true, placed: true };
    this.items.set(item.id, runtime);
    if (item.mode !== 'window') runtime.placed = await this.fullscreenNative(runtime.windowId);
    this.startSafariWatch();
    this.log(`launched Safari ${item.mode} ${item.id}${runtime.placed ? '' : ' (manual placement)'}`);
    return { pid: null, profile, windowId, placed: runtime.placed };
  }

  /** Place a normal window on its display and optionally fullscreen it. */
  async placeNative(runtime, item, pid) {
    const b = macWindowBounds(item.screen, item.mode);
    if (process.platform === 'darwin') {
      try {
        await osascript([
          'tell application "System Events"',
          '  set frontmost of (first application process whose unix id is ' + Number(pid) + ') to true',
          '  tell (first application process whose unix id is ' + Number(pid) + ')',
          '    repeat 25 times',
          '      try',
          `        set position of front window to {${Math.round(b.left)}, ${Math.round(b.top)}}`,
          `        set size of front window to {${Math.round(b.width)}, ${Math.round(b.height)}}`,
          '        return "ok"',
          '      on error',
          '        delay 0.2',
          '      end try',
          '    end repeat',
          '  end tell',
          'end tell',
        ]);
        if (item.mode === 'window') return true;
        return await this.fullscreenNative();
      } catch (err) {
        this.log(`Firefox placement failed (Automation/Accessibility?): ${err.message}`);
        return false;
      }
    }
    if (process.platform === 'win32') {
      return this.placeWindows(pid, b, item.mode);
    }
    if (process.platform === 'linux') {
      return this.placeLinux(pid, b, item.mode);
    }
    return false;
  }

  async fullscreenNative(windowId = null) {
    if (process.platform !== 'darwin') return false;
    try {
      const target = windowId
        ? ['tell application "Safari" to activate', 'tell application "System Events" to keystroke "f" using {control down, command down}']
        : ['tell application "System Events" to keystroke "f" using {control down, command down}'];
      await osascript(target);
      return true;
    } catch (err) {
      this.log(`fullscreen failed (Accessibility?): ${err.message}`);
      return false;
    }
  }

  placeWindows(pid, b, mode) {
    const script = `Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
Add-Type -AssemblyName System.Windows.Forms
$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne 0) {
  [Win]::SetWindowPos($p.MainWindowHandle, [IntPtr]::Zero, ${Math.round(b.left)}, ${Math.round(b.top)}, ${Math.round(b.width)}, ${Math.round(b.height)}, 0x0040) | Out-Null
  if ('${mode}' -ne 'window') {
    [Win]::ShowWindow($p.MainWindowHandle, 3) | Out-Null
    [Win]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
    Start-Sleep -Milliseconds 300
    [System.Windows.Forms.SendKeys]::SendWait('{F11}')
  }
  'ok'
}`;
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000 });
      return true;
    } catch (err) {
      this.log(`Firefox placement failed: ${err.message}`);
      return false;
    }
  }

  placeLinux(pid, b, mode) {
    try {
      execFileSync('xdotool', ['search', '--pid', String(pid), 'windowmove', String(Math.round(b.left)), String(Math.round(b.top)), 'windowsize', String(Math.round(b.width)), String(Math.round(b.height))], { timeout: 5000 });
      if (mode !== 'window') execFileSync('xdotool', ['search', '--pid', String(pid), 'key', 'F11'], { timeout: 5000 });
      return true;
    } catch (err) {
      this.log(`Firefox placement failed (xdotool?): ${err.message}`);
      return false;
    }
  }

  startSafariWatch() {
    if (this.poll || ![...this.items.values()].some((r) => r.safari)) return;
    this.poll = setInterval(async () => {
      if (![...this.items.values()].some((r) => r.safari)) {
        clearInterval(this.poll);
        this.poll = null;
        return;
      }
      if (!(await safariRunning())) {
        for (const [id, runtime] of this.items) {
          if (!runtime.safari) continue;
          this.items.delete(id);
          if (!runtime.stopping) this.onExit?.(id, { code: 0, windowClosed: true });
        }
        clearInterval(this.poll);
        this.poll = null;
        return;
      }
      let ids;
      try {
        const out = await osascript(['tell application "Safari" to get id of every window'], 4000);
        ids = new Set(out.split(',').map((x) => Number(x.trim())).filter(Boolean));
      } catch {
        return; // automation unavailable: leave the items to manual close
      }
      for (const [id, runtime] of this.items) {
        if (!runtime.safari || !runtime.windowId || ids.has(runtime.windowId)) continue;
        this.items.delete(id);
        if (!runtime.stopping) this.onExit?.(id, { code: 0, windowClosed: true });
      }
    }, 4000);
    this.poll.unref?.();
  }

  pids() {
    return [...this.items.values()].map((r) => r.child?.pid).filter(Boolean);
  }

  safariWindows() {
    return [...this.items]
      .filter(([, runtime]) => runtime.safari && runtime.windowId)
      .map(([id, runtime]) => ({ id, windowId: runtime.windowId }));
  }

  async stop(id) {
    const runtime = this.items.get(id);
    if (!runtime) return;
    runtime.stopping = true;
    this.items.delete(id);
    if (runtime.safari) {
      try {
        if (runtime.windowId && (await safariRunning())) {
          await osascript(['tell application "Safari"', `  close (first window whose id is ${Number(runtime.windowId)})`, 'end tell']);
        }
      } catch {
        /* already closed or automation unavailable */
      }
      await fsp.rm(runtime.profile, { recursive: true, force: true }).catch(() => {});
      if (![...this.items.values()].some((r) => r.safari) && this.poll) {
        clearInterval(this.poll);
        this.poll = null;
      }
      return;
    }
    const child = runtime.child;
    if (child && child.exitCode == null) child.kill('SIGTERM');
    for (let i = 0; i < 8 && child && child.exitCode == null; i++) await sleep(80);
    if (child && child.exitCode == null) child.kill('SIGKILL');
    await fsp.rm(runtime.profile, { recursive: true, force: true }).catch(() => {});
  }

  async stopAll() {
    await Promise.allSettled([...this.items.keys()].map((id) => this.stop(id)));
  }
}
