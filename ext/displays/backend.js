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
 * On boot every item with `auto` checked is opened; the others wait for an explicit command.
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
 * Status is KV `displays.status` (`"persist": false`), commands are `command.displays.*`. The browser profile is
 * disposable and lives under data/displays/run-<id>/; nothing here is a source of truth.
 *
 * Modules (./server/): browsers.js (discovery, command lines, profiles) · screens.js (native display
 * detection) · cdp-runner.js, flags-runner.js, direct-runner.js (the three ways to open a window) ·
 * manager.js (the plan → windows, status) · util.js.
 */
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizePlan } from './plan.js';
import { CONFIG_KEY } from './server/util.js';
import { findBrowser } from './server/browsers.js';
import { osascript, safariRunning } from './server/direct-runner.js';
import { Manager } from './server/manager.js';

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

  const run = (fn) => manager.enqueue(fn).catch((err) => ctx.log(`command failed: ${err.message}`));
  const refreshPlan = async () => {
    const raw = await ctx.kv.get(CONFIG_KEY).catch(() => undefined);
    manager.applyPlan(raw ?? ctx.config ?? null);
  };

  // The commands are declared in the manifest ("commands"); each one queues its work and replies at once.
  const target = (arg) => (typeof arg === 'string' ? arg : arg?.id) || null;
  await ctx.commands.registerAll({
    start: () => {
      manager.recoveries.clear();
      run(async () => {
        await refreshPlan();
        await manager.startAll();
      });
    },
    stop: () => void run(() => manager.stopAll()),
    restart: () => {
      manager.recoveries.clear();
      run(async () => {
        await manager.stopAll({ silent: true });
        await manager.startAll();
      });
    },
    reload: () =>
      void run(async () => {
        const raw = await ctx.kv.get(CONFIG_KEY);
        manager.applyPlan(raw ?? ctx.config ?? null);
      }),
    detect: () => void run(() => manager.detectScreens()),
    open: (arg) => {
      const id = target(arg);
      if (!id) return void run(() => manager.startAll());
      run(async () => {
        let item = manager.itemById(id);
        if (!item || !item.url) {
          await refreshPlan();
          item = manager.itemById(id);
        }
        if (!item) {
          ctx.warn(`unknown window ${id}`);
          return;
        }
        manager.recoveries.clear();
        await manager.startItem(item);
      });
    },
    close: (arg) => {
      const id = target(arg);
      run(() => (id ? manager.stopItem(id) : manager.stopAll()));
    },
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
