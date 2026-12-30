/** The window manager of one machine: follows its plan, picks a runner per window, publishes status and screens. */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { defaultScreen, exactScreen, itemSignature, normalizePlan, normalizeScreens, screenLabel } from '../plan.js';
import { sleep, statusKey } from './util.js';
import { findBrowser } from './browsers.js';
import { nativeScreens } from './screens.js';
import { DirectRunner } from './direct-runner.js';
import { CdpRunner } from './cdp-runner.js';
import { FlagsRunner } from './flags-runner.js';

/**
 * Placement for one window: Chromium gets exact CDP placement, kiosk command-line flags, and
 * Safari/Firefox the direct runner. A CDP placement that fails moves the window to flags through
 * the manager's `autoFallback`.
 */
export function chooseRunner(item, browser) {
  if ((browser?.kind ?? 'chromium') !== 'chromium') return 'direct';
  return item.mode === 'kiosk' ? 'flags' : 'cdp';
}

/** The browser used only for display detection when the output browser is Safari/Firefox. */
const detectionBrowserOf = (browsers) =>
  browsers.browser?.kind === 'chromium'
    ? browsers.browser
    : ((browsers.available ?? []).find((b) => b.kind === 'chromium') ?? null);

export class Manager {
  constructor(ctx, { runDir, browsers, machine }) {
    this.ctx = ctx;
    this.statusKey = statusKey(machine);
    this.runDir = runDir;
    this.browsers = browsers;
    this.plan = normalizePlan(null);
    this.states = new Map(); // id → { state, error?, runner?, startedAt?, pid?, windowId? }
    this.running = new Map(); // id → { item, signature, runner, launcher, runtime }
    this.starting = new Set();
    this.closing = new Set();
    this.work = Promise.resolve();
    this.configTimer = null;
    this.statusTimer = null;
    this.recoveries = new Map();
    this.autoFallback = new Map(); // id → itemSignature, after an auto CDP attempt failed
    this.stopped = false;
    this.screens = []; // this machine's displays, shown in the panel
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
    this.ctx.params.set(this.statusKey, this.status); // the owner writes its read-only status through params
  }

  hasCdpWindows() {
    return [...this.running.values()].some((runtime) => runtime.runner === 'cdp');
  }

  /**
   * Read this machine's displays through the CDP browser (`Emulation.getScreenInfos`) and publish
   * them in `browser-windows/<machine>/status`. The operator browser's Window Management API is not used: privacy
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

  /**
   * What is wrong with this machine's windows before a show (the Rundown's check): → [{ code, window, display? }]. A
   * window is wanted when it opens by itself (Auto) or is open now.
   */
  async problems() {
    const wanted = this.plan.items.filter((item) => item.auto || this.states.has(item.id));
    if (!wanted.length) return [];
    if (!this.browsers.browser) return [{ code: 'browser-missing' }];
    await this.ensureScreens();
    const out = this.screenError ? [{ code: 'displays-unknown', message: this.screenError }] : [];
    for (const item of wanted) {
      const window = item.name || item.id;
      if (this.resolveScreen(item.screen).missing) out.push({ code: 'display-missing', window, display: screenLabel(item.screen) });
      else if (item.auto && this.states.get(item.id)?.state !== 'running') out.push({ code: 'window-closed', window });
    }
    return out;
  }

  itemById(id) {
    return this.plan.items.find((i) => i.id === id) ?? null;
  }

  /** How this window is launched: Chromium gets CDP or flags, Safari/Firefox the direct runner. */
  runnerFor(item, browser) {
    if (this.autoFallback.get(item.id) === itemSignature(item)) return 'flags';
    return chooseRunner(item, browser);
  }

  /** The three runners, keyed by the name `runnerFor` returns. CDP is one browser per executable. */
  runnersFor(browser) {
    const cdp = (browser.kind ?? 'chromium') === 'chromium' ? this.cdpFor(browser) : null;
    return { cdp, flags: this.flags, direct: this.direct };
  }

  /** The current record for an item's saved display, or a missing-display marker. */
  resolveScreen(saved) {
    if (!saved) return { screen: null, missing: false, repaired: false };
    if (!this.screens.length) return { screen: saved, missing: false, repaired: false };
    // Older plans can hold a zero-size placeholder returned by a privacy browser's Window
    // Management API. It never described a real display, so heal it to the best current one.
    const width = Number(saved.width);
    const invalid = !Number.isFinite(width) || width <= 1 || Number(saved.height) <= 1;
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
      this.log(`${item.id} has no URL; pick an output in the Browser windows panel`);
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
    const runners = this.runnersFor(browser);
    let usedRunner = this.runnerFor(item, browser);
    if (item.screen) await this.ensureScreens({ keepOpen: usedRunner === 'cdp' });
    if (this.stopped) return;
    const resolved = this.resolveScreen(item.screen);
    if (resolved.missing) {
      this.setState(item.id, 'error', {
        runner: usedRunner,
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
    const signature = `${usedRunner}|${signatureBase}`;
    const existing = this.running.get(item.id);
    if (existing && existing.signature === signature) return;
    if (this.starting.has(item.id)) return;
    if (existing) await this.stopItem(item.id, { silent: true });
    this.starting.add(item.id);
    this.setState(item.id, 'starting', { runner: usedRunner, browser: browserInfo, item: { name: item.name, url: item.url }, startedAt: Date.now() });
    try {
      let runtime;
      try {
        runtime = await runners[usedRunner].start(placed, url, browser);
      } catch (err) {
        // Only an automatic CDP attempt falls back: flags is the best-effort path on awkward
        // window managers. Remember it for this config so the window does not retry CDP.
        if (usedRunner !== 'cdp') throw err;
        this.log(`${item.id}: CDP placement failed (${err.message}); retrying with flags`);
        if (!runners.cdp.items.size) await runners.cdp.stopBrowser().catch(() => {});
        this.autoFallback.set(item.id, itemSignature(item));
        usedRunner = 'flags';
        runtime = await runners.flags.start(placed, url, browser);
      }
      if (this.stopped) {
        await runners[usedRunner].stop(item.id);
        return;
      }
      this.running.set(item.id, {
        item: placed,
        signature: `${usedRunner}|${signatureBase}`,
        runner: usedRunner,
        launcher: runners[usedRunner],
        browser,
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
      if (usedRunner === 'cdp' && !runners.cdp.items.size) await runners.cdp.stopBrowser().catch(() => {});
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
      await runtime.launcher.stop(id);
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
    // started only by an explicit command or by Auto on boot.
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
    const runtime = this.running.get(id);
    if (!runtime) return;
    const startedAt = this.states.get(id)?.startedAt ?? 0;
    const fast = startedAt > 0 && Date.now() - startedAt < 3000;
    this.running.delete(id);
    const crashed = !!(info?.error || (info?.code != null && info.code !== 0) || fast);
    this.setState(id, crashed ? 'error' : 'closed', {
      error: info?.error ?? (crashed ? `browser exited (${info?.code ?? info?.signal})` : undefined),
      runner: runtime.runner,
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
    await this.ctx.params.delete(this.statusKey).catch(() => {});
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
