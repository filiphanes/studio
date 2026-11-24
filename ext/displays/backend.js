/**
 * Displays backend: launches and supervises one browser window per configured output on the hub
 * machine, so a show comes up with every screen already filled — no clicks, no browser permissions.
 *
 * The plan is KV `config.displays.plan` (written by the built-in Displays panel):
 *
 *   { startDelayMs, items: [{ id, name, url, screen, mode, browser, runner, auto }] }
 *
 * `runner` is an advanced per-window override ('auto' default): Chromium windows get exact CDP
 * placement with a flags fallback when it fails; kiosk and non-Chromium windows cannot use CDP.
 * On boot every item with `auto` checked is opened; the others wait for an explicit action.
 *
 * The hub machine's real displays are read over CDP (`Emulation.getScreenInfos`) when a Chromium
 * browser is available, or from the OS when the configured output browser is Safari/Firefox, and
 * published in `displays.status.screens`. The panel never relies on the operator browser's Window
 * Management API (which privacy browsers can farble to zero-size placeholder records).
 *
 * CDP uses one Chrome/Edge/Chromium/Brave instance per chosen browser over --remote-debugging-pipe
 * and Browser.setWindowBounds to place and fullscreen each window exactly. Flags launches one browser
 * process per window with --app/--kiosk + --window-position.
 * Safari and Firefox use a direct runner: a normal browser window, placed/fullscreened by the OS
 * where the platform allows it (macOS AppleScript/System Events; otherwise best effort). The CDP
 * pipe is loopback-free: no debugging port is opened.
 *
 * Status is KV `displays.status` (ephemeral), actions are `displays.*`. The browser profile is
 * disposable and lives under data/displays/run-<id>/; nothing here is a source of truth.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  defaultScreen,
  exactScreen,
  itemSignature,
  normalizePlan,
  normalizeScreens,
  screenBounds,
  screenLabel,
} from '../../public/displays.js';

const execFileAsync = promisify(execFile);

const CONFIG_KEY = 'config.displays.plan';
const STATUS_KEY = 'displays.status';
const ACTION_PREFIX = 'actions.displays.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const exists = (file) => {
  try {
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const tail = (lines, n = 12) => lines.slice(-n).join('\n');
const fileId = (id) => String(id ?? '').replace(/[^a-z0-9_-]/gi, '-').slice(0, 40) || 'window';
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

const isBrave = (browser) =>
  !!browser && (browser.id === 'brave' || /brave/i.test(browser.name ?? '') || /brave/i.test(browser.path ?? ''));

/**
 * Brave shows its P3A ("completely private product analytics") infobar on every fresh profile, and
 * has no command-line switch for it. The displays runner deliberately uses a disposable profile per
 * window, so the bar would cover the output on every start. Acknowledge the notice in the profile's
 * `Local State` before the browser reads it — the same state as pressing OK once.
 */
export async function seedBraveProfile(profile, browser) {
  if (!isBrave(browser)) return false;
  const file = path.join(profile, 'Local State');
  try {
    await fsp.mkdir(profile, { recursive: true });
    let state = {};
    try {
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (isObject(parsed)) state = parsed;
    } catch {
      /* a new profile has no Local State yet */
    }
    const brave = isObject(state.brave) ? state.brave : (state.brave = {});
    const p3a = isObject(brave.p3a) ? brave.p3a : (brave.p3a = {});
    p3a.notice_acknowledged = true;
    await fsp.writeFile(file, JSON.stringify(state));
    return true;
  } catch {
    // A cosmetic infobar must never keep a show window from opening.
    return false;
  }
}

// ───────────────────────── browser discovery ─────────────────────────

const APP_PATHS = {
  darwin: {
    chrome: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      `${os.homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
    ],
    edge: [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      `${os.homedir()}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
    ],
    chromium: [
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      `${os.homedir()}/Applications/Chromium.app/Contents/MacOS/Chromium`,
    ],
    brave: [
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      `${os.homedir()}/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`,
    ],
    firefox: [
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      `${os.homedir()}/Applications/Firefox.app/Contents/MacOS/firefox`,
    ],
    safari: ['/Applications/Safari.app/Contents/MacOS/Safari'],
  },
  win32: {
    chrome: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    edge: [
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    chromium: [
      `${process.env['LOCALAPPDATA'] ?? ''}\\Chromium\\Application\\chrome.exe`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Chromium\\Application\\chrome.exe`,
    ],
    brave: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    ],
    firefox: [
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Mozilla Firefox\\firefox.exe`,
      `${process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Mozilla Firefox\\firefox.exe`,
      `${process.env['LOCALAPPDATA'] ?? ''}\\Mozilla Firefox\\firefox.exe`,
    ],
  },
  linux: {
    chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'],
    edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'],
    chromium: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/lib/chromium/chromium'],
    brave: ['/usr/bin/brave-browser', '/usr/bin/brave', '/snap/bin/brave', '/opt/brave.com/brave/brave'],
    firefox: ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/snap/bin/firefox', '/usr/lib/firefox/firefox'],
  },
};

const LINUX_NAMES = {
  chrome: ['google-chrome', 'google-chrome-stable'],
  edge: ['microsoft-edge', 'microsoft-edge-stable'],
  chromium: ['chromium', 'chromium-browser'],
  brave: ['brave-browser', 'brave'],
  firefox: ['firefox', 'firefox-esr'],
};

const BROWSER_NAMES = { chrome: 'Chrome', edge: 'Edge', chromium: 'Chromium', brave: 'Brave', firefox: 'Firefox', safari: 'Safari' };
const BROWSER_KINDS = { chrome: 'chromium', edge: 'chromium', chromium: 'chromium', brave: 'chromium', firefox: 'firefox', safari: 'safari' };

const kindOfBrowser = (id, path = '') => {
  if (BROWSER_KINDS[id]) return BROWSER_KINDS[id];
  if (/firefox/i.test(path)) return 'firefox';
  if (/safari/i.test(path)) return 'safari';
  return 'chromium';
};

function pathBins(names) {
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return names.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
}

/** Ordered candidates for this OS: [{ id, name, kind, path }]. */
export function browserCandidates(platform = process.platform) {
  if (platform === 'linux') {
    return Object.entries(LINUX_NAMES).flatMap(([id, names]) =>
      [...pathBins(names), ...(APP_PATHS.linux[id] ?? [])].map((file) => ({
        id,
        name: BROWSER_NAMES[id],
        kind: kindOfBrowser(id, file),
        path: file,
      })),
    );
  }
  const paths = APP_PATHS[platform] ?? {};
  return Object.entries(paths).flatMap(([id, files]) =>
    files.map((file) => ({ id, name: BROWSER_NAMES[id], kind: kindOfBrowser(id, file), path: file })),
  );
}

/** Resolve one window's browser choice against what is installed (with a safe fallback). */
export function findBrowser(planBrowser = 'auto', env = process.env, platform = process.platform) {
  const custom = env.STUDIO_BROWSER;
  if (custom) {
    const file = custom.trim();
    if (!file || !exists(file)) return { error: 'browser-missing', custom: true, path: file };
    return {
      browser: { id: 'custom', name: path.basename(file), kind: kindOfBrowser('', file), path: file },
      custom: true,
      available: [],
    };
  }
  const all = browserCandidates(platform);
  const available = all.filter((b) => exists(b.path));
  // Deduplicate by id, keeping the first installed path.
  const seen = new Set();
  const browsers = available.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)));
  if (!browsers.length) return { error: 'browser-missing', available: [] };
  const wanted = planBrowser && planBrowser !== 'auto' ? browsers.find((b) => b.id === planBrowser) : null;
  return {
    browser: wanted ?? browsers[0],
    fallback: !!planBrowser && planBrowser !== 'auto' && !wanted,
    available: browsers,
  };
}

// ───────────────────────── browser arguments ─────────────────────────

const APP_FLAGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-infobars',
  '--disable-search-engine-choice-screen',
  '--hide-crash-restore-bubble',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-features=Translate',
];

/** Flags for one window in the flags runner. Exported for tests. */
export function flagsArgs({ url, screen, mode, profile, id = 'window', platform = process.platform }) {
  const b = screenBounds(screen, mode);
  const args = [`--user-data-dir=${profile}`, ...APP_FLAGS];
  if (platform === 'darwin') args.push('--use-mock-keychain');
  if (platform === 'linux') {
    args.push('--password-store=basic');
    args.push(`--class=studio-display-${String(id).replace(/[^a-z0-9_-]/gi, '-')}`);
  }
  args.push(`--window-position=${Math.round(b.left)},${Math.round(b.top)}`);
  args.push(`--window-size=${Math.round(b.width)},${Math.round(b.height)}`);
  if (mode === 'kiosk') args.push('--kiosk', url);
  else {
    args.push(`--app=${url}`);
    if (mode === 'fullscreen') args.push('--start-fullscreen');
  }
  return args;
}

/** Flags for the CDP-controlled browser (one instance, windows created by CDP). Exported for tests. */
export function cdpArgs({ profile, platform = process.platform }) {
  const args = [
    '--remote-debugging-pipe',
    '--no-startup-window',
    `--user-data-dir=${profile}`,
    ...APP_FLAGS,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  if (platform === 'darwin') args.push('--use-mock-keychain');
  if (platform === 'linux') args.push('--password-store=basic');
  return args;
}

/** A fresh Firefox profile otherwise shows its welcome/import wizard over the output. */
export async function seedFirefoxProfile(profile) {
  try {
    await fsp.mkdir(profile, { recursive: true });
    const prefs = [
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    ].join('\n');
    await fsp.writeFile(path.join(profile, 'user.js'), `${prefs}\n`);
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────── native display detection ─────────────────────────
// Used when the configured output browser is Safari/Firefox and no Chromium browser is installed
// to report `Emulation.getScreenInfos`. The parsers are pure and exported for tests.

/** Parse the JSON emitted by the macOS JXA or Windows PowerShell probe. */
export function parseScreensJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? '').trim());
    const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    return list
      .filter((screen) => screen && Number(screen.width) > 0 && Number(screen.height) > 0)
      .map((screen) => ({
        label: String(screen.label ?? ''),
        left: Number(screen.left) || 0,
        top: Number(screen.top) || 0,
        width: Number(screen.width),
        height: Number(screen.height),
        availLeft: Number.isFinite(Number(screen.availLeft)) ? Number(screen.availLeft) : Number(screen.left) || 0,
        availTop: Number.isFinite(Number(screen.availTop)) ? Number(screen.availTop) : Number(screen.top) || 0,
        availWidth: Number(screen.availWidth) > 0 ? Number(screen.availWidth) : Number(screen.width),
        availHeight: Number(screen.availHeight) > 0 ? Number(screen.availHeight) : Number(screen.height),
        isPrimary: !!screen.isPrimary,
        isInternal: !!screen.isInternal,
        devicePixelRatio: Number(screen.devicePixelRatio) || 1,
      }));
  } catch {
    return [];
  }
}

/** Parse `xrandr --query` connected outputs into screen records. */
export function parseXrandr(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(line.trim());
    if (!m) continue;
    const [, label, primary, width, height, left, top] = m;
    out.push({
      label,
      left: Number(left),
      top: Number(top),
      width: Number(width),
      height: Number(height),
      availLeft: Number(left),
      availTop: Number(top),
      availWidth: Number(width),
      availHeight: Number(height),
      isPrimary: !!primary,
      isInternal: /^(eDP|LVDS|DSI)/i.test(label),
      devicePixelRatio: 1,
    });
  }
  return out;
}

const MAC_SCREENS_SCRIPT = `ObjC.import('AppKit')
ObjC.import('CoreGraphics')
const screens = $.NSScreen.screens
const primary = screens.objectAtIndex(0)
const primaryH = primary.frame.size.height
const out = []
for (let i = 0; i < screens.count; i++) {
  const s = screens.objectAtIndex(i)
  const f = s.frame
  const v = s.visibleFrame
  const id = s.deviceDescription.objectForKey('NSScreenNumber').js
  out.push({
    label: ObjC.unwrap(s.localizedName),
    left: f.origin.x,
    top: primaryH - (f.origin.y + f.size.height),
    width: f.size.width,
    height: f.size.height,
    availLeft: v.origin.x,
    availTop: primaryH - (v.origin.y + v.size.height),
    availWidth: v.size.width,
    availHeight: v.size.height,
    devicePixelRatio: s.backingScaleFactor,
    isPrimary: i === 0,
    isInternal: $.CGDisplayIsBuiltin(id) !== 0,
  })
}
JSON.stringify(out)`;

const WINDOWS_SCREENS_SCRIPT = `Add-Type -AssemblyName System.Windows.Forms
$screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  @{
    label = $_.DeviceName
    left = $_.Bounds.X
    top = $_.Bounds.Y
    width = $_.Bounds.Width
    height = $_.Bounds.Height
    availLeft = $_.WorkingArea.X
    availTop = $_.WorkingArea.Y
    availWidth = $_.WorkingArea.Width
    availHeight = $_.WorkingArea.Height
    isPrimary = $_.Primary
    isInternal = $false
  }
})
ConvertTo-Json -InputObject $screens -Compress -Depth 3`;

/** The hub machine's displays from the OS (no Chromium browser required). */
export async function nativeScreens(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', MAC_SCREENS_SCRIPT], { timeout: 6000 });
      return parseScreensJson(stdout);
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCREENS_SCRIPT],
        { timeout: 6000 },
      );
      return parseScreensJson(stdout);
    }
    if (platform === 'linux') {
      const { stdout } = await execFileAsync('xrandr', ['--query'], { timeout: 5000 });
      return parseXrandr(stdout);
    }
  } catch {
    /* no OS probe available: the panel keeps its saved display records */
  }
  return [];
}

// ───────────────────────── direct (Safari/Firefox) windows ─────────────────────────

const asAppleString = (value) => JSON.stringify(String(value));
const macWindowBounds = (screen, mode) => screenBounds(screen, mode);
const toAppleRect = (b) => `{${Math.round(b.left)}, ${Math.round(b.top)}, ${Math.round(b.left + b.width)}, ${Math.round(b.top + b.height)}}`;

async function osascript(lines, timeout = 8000) {
  const { stdout } = await execFileAsync('osascript', lines.flatMap((line) => ['-e', line]), { timeout });
  return String(stdout ?? '').trim();
}

async function safariRunning() {
  try {
    const { stdout } = await execFileAsync('pgrep', ['-x', 'Safari'], { timeout: 2000 });
    return !!String(stdout ?? '').trim();
  } catch {
    return false;
  }
}

/** Best-effort window placement/fullscreen on the platform's native window manager. */
class DirectRunner {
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

// ───────────────────────── CDP over a pipe ─────────────────────────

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

class CdpRunner {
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

// ───────────────────────── flags runner ─────────────────────────

class FlagsRunner {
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

// ───────────────────────── manager ─────────────────────────

/**
 * Placement for one window. 'auto' prefers exact CDP placement on Chromium; an operator can pin
 * 'cdp' or 'flags' in the plan schema. Kiosk and non-Chromium browsers have no CDP path.
 */
export function chooseRunner(item, browser) {
  if ((browser?.kind ?? 'chromium') !== 'chromium') return 'direct';
  if (item.mode === 'kiosk') return 'flags';
  return item.runner === 'flags' ? 'flags' : 'cdp';
}

/** The browser used only for display detection when the output browser is Safari/Firefox. */
const detectionBrowserOf = (browsers) =>
  browsers.browser?.kind === 'chromium'
    ? browsers.browser
    : ((browsers.available ?? []).find((b) => b.kind === 'chromium') ?? null);

class Manager {
  constructor(ctx, { runDir, browsers }) {
    this.ctx = ctx;
    this.runDir = runDir;
    this.browsers = browsers;
    this.plan = normalizePlan(null);
    this.states = new Map(); // id → { state, error?, runner?, startedAt?, pid?, windowId? }
    this.running = new Map(); // id → { item, signature, runner, runtime }
    this.starting = new Set();
    this.closing = new Set();
    this.work = Promise.resolve();
    this.configTimer = null;
    this.statusTimer = null;
    this.recoveries = new Map();
    this.autoFallback = new Map(); // id → itemSignature, after an auto CDP attempt failed
    this.stopped = false;
    this.screens = []; // the hub machine's displays, shown in the panel
    this.screensAt = 0;
    this.screenError = null;
    this.detectionBrowser = detectionBrowserOf(browsers);
    this.browserCache = new Map(); // browser choice → findBrowser result
    this.cdpRunners = new Map(); // browser path → its CDP browser/window manager
    this.status = {
      running: true,
      browsers: browsers.available ?? [],
      screens: [],
      screenError: null,
      items: {},
    };
    this.cdp = this.cdpFor(this.detectionBrowser);
    this.flags = new FlagsRunner({
      browser: null,
      runDir,
      log: (m) => this.log(m),
      onExit: (id, info) => this.windowExited(id, info),
    });
    this.direct = new DirectRunner({
      browser: null,
      runDir,
      log: (m) => this.log(m),
      onExit: (id, info) => this.windowExited(id, info),
    });
  }

  /** One CDP browser per chosen executable; a plan may mix Chromium variants. */
  cdpFor(browser) {
    if (!browser) return null;
    let runner = this.cdpRunners.get(browser.path);
    if (!runner) {
      runner = new CdpRunner({
        browser,
        runDir: this.runDir,
        log: (m) => this.log(m),
        onExit: (ids, stderr, cdp) => this.browserExited(ids, stderr, cdp),
        onClosed: (id) => this.windowClosed(id),
      });
      this.cdpRunners.set(browser.path, runner);
    }
    return runner;
  }

  /** Resolve a window's browser choice; cache the scan of installed executables. */
  resolveBrowser(item) {
    const id = item.browser || 'auto';
    let found = this.browserCache.get(id);
    if (!found) {
      found = findBrowser(id, this.ctx.env);
      this.browserCache.set(id, found);
    }
    return found;
  }

  log(message) {
    this.ctx.log(message);
  }

  enqueue(fn) {
    const run = this.work.then(fn, fn);
    this.work = run.catch(() => {});
    return run;
  }

  setState(id, state, extra = {}) {
    const prev = this.states.get(id) ?? {};
    this.states.set(id, { ...prev, ...extra, state });
    this.writeStatusSoon();
  }

  writeStatusSoon() {
    if (this.statusTimer || this.stopped) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.writeStatus();
    }, 80);
  }

  writeStatus() {
    if (this.stopped) return;
    const items = {};
    for (const [id, raw] of this.states) {
      const state = { ...raw };
      if (state.state !== 'running' && state.state !== 'starting') {
        delete state.pid;
        delete state.windowId;
      }
      const runtime = this.running.get(id)?.runtime;
      items[id] = {
        ...state,
        ...(runtime?.pid ? { pid: runtime.pid } : {}),
        ...(runtime?.windowId ? { windowId: runtime.windowId } : {}),
      };
    }
    this.status = {
      running: true,
      browsers: (this.browsers.available ?? []).map((x) => ({ id: x.id, name: x.name, kind: x.kind ?? 'chromium' })),
      browserError: this.browsers.error ?? null,
      screens: this.screens,
      screenError: this.screenError ?? null,
      items,
      updatedAt: Date.now(),
    };
    this.ctx.kv.put(STATUS_KEY, this.status);
  }

  hasCdpWindows() {
    return [...this.running.values()].some((runtime) => runtime.runner === 'cdp');
  }

  /**
   * Read the hub machine's displays through the CDP browser (`Emulation.getScreenInfos`) and publish
   * them in `displays.status`. The operator browser's Window Management API is not used: privacy
   * browsers and the panel's own screen can return farbled or zero-size records.
   */
  async detectScreens({ keepOpen = false } = {}) {
    if (this.stopped) return this.screens;
    if (!this.browsers.browser) {
      this.screensAt = Date.now();
      this.screenError = this.browsers.error ?? 'browser-missing';
      this.writeStatusSoon();
      return this.screens;
    }
    try {
      let infos;
      if (this.detectionBrowser) {
        infos = await this.cdpFor(this.detectionBrowser).getScreens();
      } else {
        infos = await nativeScreens();
      }
      this.screens = normalizeScreens(infos);
      this.screensAt = Date.now();
      this.screenError = null;
      this.log(
        this.screens.length
          ? `displays: ${this.screens.map((screen) => screenLabel(screen)).join(', ')}`
          : 'displays: none detected',
      );
    } catch (err) {
      this.screensAt = Date.now();
      this.screenError = err.message;
      this.log(`display detection failed: ${err.message}`);
    }
    this.writeStatusSoon();
    if (!keepOpen && !this.hasCdpWindows()) {
      await Promise.allSettled([...this.cdpRunners.values()].map((runner) => runner.stopBrowser()));
    }
    await this.writeRunFile();
    return this.screens;
  }

  /** Detect once and reuse the result for a burst of window starts. */
  async ensureScreens({ keepOpen = false, maxAge = 10_000 } = {}) {
    if (this.screensAt && Date.now() - this.screensAt < maxAge) return this.screens;
    return this.detectScreens({ keepOpen });
  }

  itemById(id) {
    return this.plan.items.find((i) => i.id === id) ?? null;
  }

  /** How this window is launched: Chromium gets CDP or flags, Safari/Firefox the direct runner. */
  runnerFor(item, browser) {
    if (this.autoFallback.get(item.id) === itemSignature(item)) return 'flags';
    return chooseRunner(item, browser);
  }

  /** The current record for an item's saved display, or a missing-display marker. */
  resolveScreen(saved) {
    if (!saved) return { screen: null, missing: false, repaired: false };
    if (!this.screens.length) return { screen: saved, missing: false, repaired: false };
    // Older plans can hold a zero-size placeholder returned by a privacy browser's Window
    // Management API. It never described a real display, so heal it to the best current one.
    const invalid = !Number.isFinite(Number(saved.width)) || Number(saved.width) <= 1 || Number(saved.height) <= 1;
    if (invalid) {
      const items = [...this.plan.items, ...[...this.running.values()].map((runtime) => runtime.item)];
      const screen = defaultScreen(this.screens, items);
      return { screen, missing: false, repaired: !!screen };
    }
    const found = exactScreen(saved, this.screens);
    return found ? { screen: found, missing: false, repaired: false } : { screen: saved, missing: true, repaired: false };
  }

  async startItem(item, { reason = 'start' } = {}) {
    if (this.stopped) return;
    if (!item.url) {
      this.setState(item.id, 'error', { error: 'url-missing', item: { name: item.name, url: item.url } });
      this.log(`${item.id} has no URL; pick an output in the Displays panel`);
      return;
    }
    const url = this.resolveUrl(item.url);
    if (!url) {
      this.setState(item.id, 'error', { error: 'url-invalid', item: { name: item.name, url: item.url } });
      this.log(`${item.id} has an unsupported URL: ${item.url}`);
      return;
    }
    const found = this.resolveBrowser(item);
    if (!found.browser) {
      this.setState(item.id, 'error', {
        error: found.error ?? 'browser-missing',
        browser: { id: item.browser || 'auto', fallback: !!found.fallback },
        item: { name: item.name, url: item.url },
      });
      this.log(`${item.id} cannot start: no supported browser found for ${item.browser || 'auto'}`);
      return;
    }
    const browser = found.browser;
    const browserInfo = {
      id: browser.id,
      name: browser.name,
      kind: browser.kind ?? 'chromium',
      fallback: !!found.fallback,
    };
    const runner = this.runnerFor(item, browser);
    const cdp = runner === 'cdp' ? this.cdpFor(browser) : null;
    if (item.screen) await this.ensureScreens({ keepOpen: runner === 'cdp' });
    if (this.stopped) return;
    const resolved = this.resolveScreen(item.screen);
    if (resolved.missing) {
      this.setState(item.id, 'error', {
        runner,
        browser: browserInfo,
        error: 'screen-missing',
        item: { name: item.name, url: item.url },
      });
      this.log(`${item.id}: display "${screenLabel(item.screen)}" is not connected`);
      return;
    }
    const placed = resolved.screen && resolved.screen !== item.screen ? { ...item, screen: resolved.screen } : item;
    if (resolved.repaired && placed.screen) {
      this.log(`${item.id}: ignored an invalid saved display; using ${screenLabel(placed.screen)}`);
    }
    const signatureBase = `${itemSignature(placed)}|${browser.path}`;
    const signature = `${runner}|${signatureBase}`;
    const existing = this.running.get(item.id);
    if (existing && existing.signature === signature) return;
    if (this.starting.has(item.id)) return;
    if (existing) await this.stopItem(item.id, { silent: true });
    this.starting.add(item.id);
    this.setState(item.id, 'starting', { runner, browser: browserInfo, item: { name: item.name, url: item.url }, startedAt: Date.now() });
    let usedRunner = runner;
    let usedCdp = cdp;
    try {
      let runtime;
      try {
        runtime =
          runner === 'cdp'
            ? await cdp.start(placed, url)
            : runner === 'flags'
              ? await this.flags.start(placed, url, browser)
              : await this.direct.start(placed, url, browser);
      } catch (err) {
        const canFallback =
          runner === 'cdp' && item.runner !== 'cdp' && (browser.kind ?? 'chromium') === 'chromium' && item.mode !== 'kiosk';
        if (!canFallback) throw err;
        // Auto placement could not position this window here. Remember it for this config and retry
        // once with flags, which is the best-effort path on awkward window managers.
        this.log(`${item.id}: CDP placement failed (${err.message}); retrying with flags`);
        if (cdp && !cdp.items.size) await cdp.stopBrowser().catch(() => {});
        this.autoFallback.set(item.id, itemSignature(item));
        usedRunner = 'flags';
        usedCdp = null;
        runtime = await this.flags.start(placed, url, browser);
      }
      if (this.stopped) {
        if (usedRunner === 'cdp') await usedCdp.stop(item.id);
        else if (usedRunner === 'flags') await this.flags.stop(item.id);
        else await this.direct.stop(item.id);
        return;
      }
      this.running.set(item.id, {
        item: placed,
        signature: `${usedRunner}|${signatureBase}`,
        runner: usedRunner,
        browser,
        cdp: usedCdp,
        runtime,
      });
      this.setState(item.id, 'running', {
        runner: usedRunner,
        browser: browserInfo,
        item: { name: item.name, url: item.url },
        startedAt: Date.now(),
        pid: runtime?.pid ?? undefined,
        windowId: runtime?.windowId ?? undefined,
        ...(usedRunner === 'direct' ? { placement: runtime?.placed === false ? 'manual' : 'exact' } : {}),
        error: undefined,
      });
      this.log(`started ${item.id} (${usedRunner}, ${browser.name}, ${screenLabel(placed.screen)})`);
      this.writeRunFile();
    } catch (err) {
      this.running.delete(item.id);
      this.setState(item.id, 'error', { runner: usedRunner, browser: browserInfo, error: err.message, item: { name: item.name, url: item.url } });
      this.log(`could not start ${item.id}: ${err.message}`);
      if (usedRunner === 'cdp' && usedCdp && !usedCdp.items.size) await usedCdp.stopBrowser().catch(() => {});
    } finally {
      this.starting.delete(item.id);
    }
  }

  async stopItem(id, { silent = false, forget = false } = {}) {
    const runtime = this.running.get(id);
    if (!runtime) {
      if (forget) this.states.delete(id);
      else if (!silent) this.setState(id, 'closed', { error: undefined });
      this.writeStatusSoon();
      return;
    }
    this.running.delete(id);
    this.closing.add(id);
    try {
      if (runtime.runner === 'flags') await this.flags.stop(id);
      else if (runtime.runner === 'direct') await this.direct.stop(id);
      else await runtime.cdp?.stop(id);
    } catch (err) {
      this.log(`stop ${id} failed: ${err.message}`);
    } finally {
      this.closing.delete(id);
      if (forget) this.states.delete(id);
      else this.setState(id, 'closed', { error: undefined });
      this.writeRunFile();
    }
  }

  async startAll({ onlyAuto = false } = {}) {
    for (const item of this.plan.items) {
      if (this.stopped) return;
      if (onlyAuto && item.auto === false) continue;
      await this.startItem(item);
      if (this.plan.startDelayMs) await sleep(this.plan.startDelayMs);
    }
  }

  async stopAll({ silent = false } = {}) {
    const ids = [...this.running.keys()];
    await Promise.allSettled(ids.map((id) => this.stopItem(id, { silent })));
    await this.flags.stopAll();
    await this.direct.stopAll();
    await Promise.allSettled([...this.cdpRunners.values()].map((runner) => runner.stopAll()));
  }

  resolveUrl(raw) {
    const base = this.ctx.env.STUDIO_HTTP_URL || `http://127.0.0.1:${this.ctx.env.PORT || 8080}`;
    try {
      const u = new URL(raw, base);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
    } catch {
      return null;
    }
  }

  applyPlan(raw, { boot = false } = {}) {
    const next = normalizePlan(raw);
    const prev = this.plan;
    const prevIds = new Set(prev.items.map((i) => i.id));
    const nextIds = new Set(next.items.map((i) => i.id));
    const changed = [];
    for (const item of next.items) {
      const old = prev.items.find((i) => i.id === item.id);
      if (old && itemSignature(old) !== itemSignature(item)) {
        changed.push(item.id);
        this.autoFallback.delete(item.id); // a changed config gets a fresh auto-placement attempt
      }
      if (old && old.name !== item.name) {
        const state = this.states.get(item.id);
        if (state) this.states.set(item.id, { ...state, item: { name: item.name, url: item.url } });
      }
    }
    this.plan = next;
    for (const id of prevIds) if (!nextIds.has(id)) {
      this.states.delete(id);
      this.autoFallback.delete(id);
      this.enqueue(() => {
        if (this.itemById(id)) return;
        return this.stopItem(id, { silent: true, forget: true });
      });
    }
    // A running window follows its config (including its browser and placement); a new item is
    // started only by an explicit action or by Auto on boot.
    for (const item of next.items) {
      if (!this.running.has(item.id) || !changed.includes(item.id)) continue;
      this.enqueue(async () => {
        const live = this.running.get(item.id);
        if (!live) return;
        await this.stopItem(item.id, { silent: true });
        const current = this.itemById(item.id);
        if (current) await this.startItem(current);
      });
    }
    if (boot) {
      this.enqueue(async () => {
        // Read the real displays before autostart so saved screens can be matched to what is
        // connected now. Keep the browser for the windows that follow.
        await this.ensureScreens({ keepOpen: true });
        if (this.stopped) return;
        await this.startAll({ onlyAuto: true });
        if (!this.hasCdpWindows()) await Promise.allSettled([...this.cdpRunners.values()].map((r) => r.stopBrowser()));
      });
    }
    this.writeStatusSoon();
    this.log(`plan: ${next.items.length} window(s), ${next.items.filter((i) => i.auto !== false).length} auto`);
  }

  browserExited(ids, stderr, cdp) {
    if (this.stopped) return;
    for (const id of ids) {
      const runtime = this.running.get(id);
      if (!runtime) continue;
      this.running.delete(id);
      this.setState(id, 'error', { error: 'browser-exited', runner: 'cdp', browser: runtime.browser && {
        id: runtime.browser.id,
        name: runtime.browser.name,
        kind: runtime.browser.kind ?? 'chromium',
      } });
    }
    if (!ids.length) return;
    this.log(`${cdp?.browser?.name ?? 'CDP browser'} exited; restarting ${ids.length} window(s)${stderr ? `: ${stderr}` : ''}`);
    this.scheduleRecovery(ids);
  }

  scheduleRecovery(ids) {
    const key = ids.join(',');
    const attempts = (this.recoveries.get(key) ?? 0) + 1;
    this.recoveries.set(key, attempts);
    if (attempts > 3) {
      this.log(`giving up on ${ids.join(', ')} after ${attempts - 1} restarts`);
      return;
    }
    setTimeout(() => {
      if (this.stopped) return;
      this.enqueue(async () => {
        for (const id of ids) {
          const item = this.itemById(id);
          if (item && this.running.has(id) === false) await this.startItem(item);
        }
      });
    }, Math.min(8000, 700 * 2 ** (attempts - 1)));
  }

  windowClosed(id) {
    if (this.stopped || this.closing.has(id)) return;
    if (!this.running.has(id)) return;
    this.running.delete(id);
    this.setState(id, 'closed', { error: undefined });
    this.log(`window ${id} was closed`);
    this.writeRunFile();
    // A window closed by the user does not mean the browser should die: another window may be
    // starting. Close a windowless CDP browser after a grace period, if nothing came back.
    setTimeout(() => {
      if (this.stopped || this.starting.size) return;
      if ([...this.running.values()].some((r) => r.runner === 'cdp')) return;
      this.enqueue(async () => {
        for (const [path, runner] of this.cdpRunners) {
          if (runner.items.size) continue;
          await runner.stopBrowser();
          this.cdpRunners.delete(path);
        }
      }).catch((err) => this.log(`closing the CDP browser failed: ${err.message}`));
    }, 1200);
  }

  windowExited(id, info) {
    if (this.stopped || this.closing.has(id)) return;
    if (!this.running.has(id)) return;
    const startedAt = this.states.get(id)?.startedAt ?? 0;
    const fast = startedAt > 0 && Date.now() - startedAt < 3000;
    this.running.delete(id);
    const crashed = !!(info?.error || (info?.code != null && info.code !== 0) || fast);
    this.setState(id, crashed ? 'error' : 'closed', {
      error: info?.error ?? (crashed ? `browser exited (${info?.code ?? info?.signal})` : undefined),
      runner: 'flags',
    });
    if (crashed) {
      this.log(`window ${id} exited unexpectedly: ${info?.error ?? info?.stderr ?? info?.code ?? info?.signal}`);
      this.scheduleRecovery([id]);
    }
    this.writeRunFile();
  }

  async cleanup() {
    this.stopped = true;
    clearTimeout(this.configTimer);
    clearTimeout(this.statusTimer);
    this.configTimer = this.statusTimer = null;
    await Promise.race([
      this.stopAll({ silent: true }),
      sleep(1400),
    ]).catch(() => {});
    await this.direct.stopAll().catch(() => {});
    await Promise.allSettled([...this.cdpRunners.values()].map((runner) => runner.stopAll()));
    await this.ctx.kv.delete(STATUS_KEY).catch(() => {});
    await fsp.rm(this.runDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(path.dirname(this.runDir), 'run.json'), { force: true }).catch(() => {});
  }

  async writeRunFile() {
    const pids = new Set();
    for (const runner of this.cdpRunners.values()) if (runner.child?.pid) pids.add(runner.child.pid);
    for (const pid of this.direct.pids()) pids.add(pid);
    for (const runtime of this.running.values()) if (runtime.runtime?.pid) pids.add(runtime.runtime.pid);
    const file = path.join(path.dirname(this.runDir), 'run.json');
    await fsp
      .writeFile(
        file,
        JSON.stringify({
          pid: process.pid,
          run: path.basename(this.runDir),
          pids: [...pids],
          safari: this.direct.safariWindows(),
          at: Date.now(),
        }),
      )
      .catch(() => {});
  }
}

// ───────────────────────── action handling ─────────────────────────

function actionId(subject) {
  return subject.slice(ACTION_PREFIX.length);
}

// ───────────────────────── activate ─────────────────────────

export async function activate(ctx) {
  const home = ctx.env.STUDIO_HOME || process.cwd();
  const dataRoot = ctx.env.STUDIO_DATA_DIR || path.join(home, 'data');
  const root = path.join(dataRoot, 'displays');
  const runId = `${Date.now().toString(36)}-${process.pid}`;
  const runDir = path.join(root, `run-${runId}`);

  // Kill browser processes a previous (hard-killed) backend left behind, on platforms where we can
  // verify their command line. Never kill a PID just because it is in a stale file.
  await cleanupStale(root, ctx.log);
  await fsp.mkdir(runDir, { recursive: true });

  const stored = await ctx.kv.get(CONFIG_KEY).catch(() => undefined);
  const initial = normalizePlan(stored ?? ctx.config ?? null);
  const browsers = findBrowser('auto', ctx.env);
  const manager = new Manager(ctx, { runDir, browsers });
  manager.plan = initial;
  if (!browsers.browser) {
    ctx.warn(
      `no supported browser found (${browsers.error ?? 'unknown'}); install Chrome, Edge, Chromium, Brave, Firefox or Safari, or set STUDIO_BROWSER`,
    );
  } else {
    ctx.log(`available browsers: ${browsers.available.map((b) => b.name).join(', ')}`);
  }

  const actionDefs = ['start', 'stop', 'restart', 'reload', 'open', 'close', 'detect'];
  for (const id of actionDefs) await ctx.actions.register({ id });

  const run = (fn) => manager.enqueue(fn).catch((err) => ctx.log(`action failed: ${err.message}`));
  const refreshPlan = async () => {
    const raw = await ctx.kv.get(CONFIG_KEY).catch(() => undefined);
    manager.applyPlan(raw ?? ctx.config ?? null);
  };

  const offActions = ctx.bus.subscribe('actions.displays.*', (data, subject) => {
    const id = actionId(subject);
    const arg = typeof data === 'string' ? data : data?.id;
    switch (id) {
      case 'start':
        manager.recoveries.clear();
        run(async () => {
          await refreshPlan();
          await manager.startAll();
        });
        break;
      case 'stop':
        run(() => manager.stopAll());
        break;
      case 'restart':
        manager.recoveries.clear();
        run(async () => {
          await manager.stopAll({ silent: true });
          await manager.startAll();
        });
        break;
      case 'reload':
        run(async () => {
          const raw = await ctx.kv.get(CONFIG_KEY);
          manager.applyPlan(raw ?? ctx.config ?? null);
        });
        break;
      case 'detect':
        run(() => manager.detectScreens());
        break;
      case 'open': {
        if (!arg) {
          run(() => manager.startAll());
          break;
        }
        run(async () => {
          let item = manager.itemById(arg);
          if (!item || !item.url) {
            await refreshPlan();
            item = manager.itemById(arg);
          }
          if (!item) {
            ctx.warn(`unknown window ${arg}`);
            return;
          }
          manager.recoveries.clear();
          await manager.startItem(item);
        });
        break;
      }
      case 'close':
        if (arg) run(() => manager.stopItem(arg));
        else run(() => manager.stopAll());
        break;
      default:
        break;
    }
  });

  const offConfig = ctx.kv.watch(CONFIG_KEY, (_key, value) => {
    clearTimeout(manager.configTimer);
    manager.configTimer = setTimeout(() => {
      manager.configTimer = null;
      manager.enqueue(() => manager.applyPlan(value ?? ctx.config ?? null)).catch((err) => ctx.log(`config apply failed: ${err.message}`));
    }, 250);
  });

  manager.writeStatus();
  manager.writeRunFile();
  manager.applyPlan(initial, { boot: true });

  return async () => {
    offConfig?.();
    offActions?.();
    clearTimeout(manager.configTimer);
    await manager.cleanup();
  };
}

// ───────────────────────── startup cleanup ─────────────────────────

async function cleanupStale(root, log) {
  const file = path.join(root, 'run.json');
  let prev = null;
  try {
    prev = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    /* no previous run */
  }
  if (prev) {
    for (const pid of Array.isArray(prev.pids) ? prev.pids : []) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        if (process.platform === 'win32') {
          const cmd = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
            { encoding: 'utf8', timeout: 4000 },
          ).trim();
          if (cmd.includes(path.join(root, 'run-'))) {
            execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 });
            log(`stopped stale browser pid ${pid}`);
          }
        } else {
          const cmd = execFileSync('ps', ['-p', String(pid), '-ww', '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).trim();
          if (cmd.includes(path.join(root, 'run-'))) {
            process.kill(pid, 'SIGTERM');
            log(`stopped stale browser pid ${pid}`);
          }
        }
      } catch {
        /* already gone, or no permission/tool: leave it */
      }
    }
    if (process.platform === 'darwin' && Array.isArray(prev.safari) && prev.safari.length) {
      const ids = prev.safari.map((entry) => Number(entry?.windowId)).filter(Boolean);
      if (ids.length && (await safariRunning())) {
        try {
          await osascript([
            'tell application "Safari"',
            ...ids.flatMap((id) => ['  try', `    close (first window whose id is ${id})`, '  end try']),
            'end tell',
          ]);
          log(`closed ${ids.length} stale Safari window(s)`);
        } catch {
          /* automation not granted */
        }
      }
    }
  }
  await fsp.rm(file, { force: true }).catch(() => {});
  const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
    const dir = path.join(root, entry.name);
    if (process.platform === 'win32') {
      // We cannot verify which process owns a profile on Windows; only remove clearly old ones.
      const stat = await fsp.stat(dir).catch(() => null);
      if (!stat || stat.mtimeMs > cutoff) continue;
    }
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
