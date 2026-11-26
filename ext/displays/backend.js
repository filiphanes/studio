/**
 * Displays backend: launches and supervises one browser window per `channel.displays.<id>` record on the
 * hub machine. Chromium uses CDP placement (flags fallback); Safari/Firefox use the direct runner.
 * Live state is `displays.status`; commands are `command.displays.*`.
 * Modules: ./server/{browsers,screens,cdp-runner,flags-runner,direct-runner,manager}.js.
 * Placement, detection and status: README "Displays (multi-screen output windows)".
 */
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { planFromChannels } from './plan.js';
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

  await ctx.channels.ready();
  const currentPlan = () => planFromChannels(ctx.channels.list(), ctx.config?.startDelayMs);
  const initial = currentPlan();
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
  const refreshPlan = () => manager.applyPlan(currentPlan());

  // The commands are declared in the manifest ("commands"); each one queues its work and replies at once.
  const target = (arg) => (typeof arg === 'string' ? arg : arg?.id) || null;
  await ctx.commands.registerAll({
    start: () => {
      manager.recoveries.clear();
      run(async () => {
        refreshPlan();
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
    reload: () => void run(async () => refreshPlan()),
    detect: () => void run(() => manager.detectScreens()),
    open: (arg) => {
      const id = target(arg);
      if (!id) return void run(() => manager.startAll());
      run(async () => {
        let item = manager.itemById(id);
        if (!item || !item.url) {
          refreshPlan();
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

  // Window edits arrive per record; a burst (typing a URL) is applied once it settles, so a window restarts
  // once per edit, not once per keystroke.
  const offConfig = ctx.channels.watch((_id, _rec, meta) => {
    if (meta?.initial) return;
    clearTimeout(manager.configTimer);
    manager.configTimer = setTimeout(() => {
      manager.configTimer = null;
      manager.enqueue(() => manager.applyPlan(currentPlan())).catch((err) => ctx.log(`config apply failed: ${err.message}`));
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
