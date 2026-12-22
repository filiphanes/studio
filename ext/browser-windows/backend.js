/**
 * Browser windows backend: one instance runs on every agent (manifest "instances": "agent"), and each launches and
 * supervises the windows of its own machine: the `config/browser-windows/<id>` documents whose `machine` is its
 * agent (ctx.instance). Chromium uses CDP placement (flags fallback); Safari/Firefox use the direct runner.
 * Live state is `browser-windows/<machine>/status`; commands are `browser-windows/@command/*`, which every instance
 * hears: each acts on its own windows, and a window of another machine is not its business.
 * `browser-windows/<machine>/@check` answers the Rundown's show check for its machine: a window whose display is gone, a
 * display or machine that will go to sleep, a full disk.
 * Modules: ./server/{browsers,screens,cdp-runner,flags-runner,direct-runner,manager,machine}.js.
 * Placement, detection and status: ext/browser-windows/README.md.
 */
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { planFromWindows } from './plan.js';
import { findBrowser } from './server/browsers.js';
import { osascript, safariRunning } from './server/direct-runner.js';
import { machineProblems } from './server/machine.js';
import { Manager } from './server/manager.js';

export async function activate(ctx) {
  const home = ctx.env.STUDIO_HOME || process.cwd();
  const dataRoot = ctx.env.STUDIO_DATA_DIR || path.join(home, 'data');
  const root = path.join(dataRoot, 'browser-windows');
  const machine = ctx.instance;
  const WINDOWS = 'config/browser-windows/';
  const runId = `${Date.now().toString(36)}-${process.pid}`;
  const runDir = path.join(root, `run-${runId}`);

  // Kill browser processes a previous (hard-killed) backend left behind, on platforms where we can
  // verify their command line. Never kill a PID just because it is in a stale file.
  await cleanupStale(root, ctx.log);
  await fsp.mkdir(runDir, { recursive: true });

  // Every window document of the show; this machine follows the ones that name it.
  const windows = new Map();
  let onWindows = () => {};
  const offWindows = ctx.kv.watch(`${WINDOWS}*`, (key, value) => {
    const id = key.slice(WINDOWS.length);
    const was = windows.get(id);
    if (value === undefined) windows.delete(id);
    else windows.set(id, value);
    if (was?.machine === machine || value?.machine === machine) onWindows();
  });
  await offWindows.ready;
  const currentPlan = () => planFromWindows([...windows], ctx.config?.startDelayMs, machine);
  const initial = currentPlan();
  const browsers = findBrowser('auto', ctx.env);
  const manager = new Manager(ctx, { runDir, browsers, machine });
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

  // The commands are declared in the manifest ("commands"); each one queues its work and replies at once. Every
  // machine's instance hears each one: a window of another machine is left to that machine.
  const target = (arg) => (typeof arg === 'string' ? arg : arg?.id) || null;
  const elsewhere = (id) => windows.has(id) && windows.get(id)?.machine !== machine;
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
      if (elsewhere(id)) return;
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
      if (id && elsewhere(id)) return;
      run(() => (id ? manager.stopItem(id) : manager.stopAll()));
    },
  });

  // Window edits arrive per document; a burst (typing a URL) is applied once it settles, so a window restarts
  // once per edit, not once per keystroke. A window moved to another machine closes here; like a new window, it
  // opens there on a command (or with Auto when that agent starts).
  onWindows = () => {
    clearTimeout(manager.configTimer);
    manager.configTimer = setTimeout(() => {
      manager.configTimer = null;
      manager.enqueue(() => manager.applyPlan(currentPlan())).catch((err) => ctx.log(`config apply failed: ${err.message}`));
    }, 250);
  };

  const problem = (err) => [{ code: 'failed', message: err.message }];
  ctx.bus.serve(`browser-windows/${machine}/@check`, async () => {
    const found = await Promise.all([manager.enqueue(() => manager.problems()).catch(problem), machineProblems([dataRoot, path.dirname(ctx.files.path(''))]).catch(problem)]);
    return found.flat().map((p) => ({ ...p, machine }));
  });

  manager.writeStatus();
  manager.writeRunFile();
  manager.applyPlan(initial, { boot: true });

  return async () => {
    offWindows();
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
