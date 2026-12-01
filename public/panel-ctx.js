/**
 * The panel contract, shared by the shell and the panel page (panel.html) — one implementation.
 *
 *   getPanelDef(id) / getPanels()     the panel catalog: extensionPanels() (public/extensions.js)
 *   onPanelsChange(fn)                fired when the catalog changes (remount, re-sync commands)
 *   loadPanelModule(def, { force })   import the panel's ES module (locales first, rev cache-busting)
 *   createExtendContext({ shell })    the ctx factory the layout engine runs panels with
 *   wireCommands()                    shortcut persistence + the declared commands of running backends
 *
 * Panels and commands come from the extensions' manifests and status records (public/extensions.js), never from
 * KV records of their own: what a disabled or crashed extension offered simply disappears. There is no built-in
 * panel: an empty pane is a tab with no panel, which the layout engine renders as its picker.
 */
import * as commands from '@studio/commands';
import { bus } from '@studio/bus';
import { createFiles } from '@studio/files';
import * as i18n from '@studio/i18n';
import * as presenter from '@studio/presenter';
import * as uiKit from '@studio/ui-kit';
import van from 'vanjs-core';
import { commandTitle, extensionCommands, extensionInfo, extensionPanel, extensionPanels, extensionsReady, onExtensionsChange } from './extensions.js';
import { stationId, stationName } from './station.js';
import { toast } from './toast.js';

const { t } = i18n;

// ───────────────────────── panel catalog ─────────────────────────

const listeners = new Set();

export const getPanelDef = (id) => extensionPanel(id);

export const getPanels = () =>
  [...extensionPanels()].sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.title.localeCompare(b.title));

export const onPanelsChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));

export { extensionsReady };
// Status-only updates (pid, restarts) leave the catalog alone.
onExtensionsChange((_id, change) => {
  if (!change.manifest && !change.state) return;
  for (const fn of [...listeners]) fn();
});

// ───────────────────────── loading panels ─────────────────────────

// Extension panels are plain ES modules on the same origin: import them by URL, cache-busted by the rev
// (which the hub bumps on every UI-file save). Shared modules resolve through the import map the hub
// injects into every page, so every panel gets the same instances.
export async function loadPanelModule(def, { force = false } = {}) {
  if (def.locales?.length) await i18n.loadCatalogs(def.extension, def.baseUrl, def.locales, { rev: def.rev });
  const url = new URL(def.moduleUrl, new URL(def.baseUrl, location.href)).href;
  const bust = force ? Date.now().toString(36) : def.rev ?? 0; // unchanged rev → the cached module
  return import(`${url}?rev=${bust}`);
}

/** Load the shell catalogs (both languages) before any `t()` call renders chrome. */
export const loadShellCatalogs = () => i18n.loadCatalogs('shell', '/', Object.keys(i18n.LANGUAGES));

/**
 * The boot both pages share: the offline banner, command wiring, the bus connection, the debounced
 * panel-catalog refresh and the language remount. `waitFor` lets the shell hold its first layout
 * until the extensions and the layout watch have delivered (with a 3 s safety timeout).
 */
export async function mountWorkspace({
  engine,
  workspace = document.getElementById('workspace'),
  waitFor = null,
  registryEnabled = () => true,
  onCatalogChange = null,
  onLocaleChange = null,
} = {}) {
  van.derive(() => (workspace.dataset.offlineText = t('bus.offlineBanner')));
  bus.on('status', (s) => document.body.classList.toggle('bus-offline', s !== 'online'));
  wireCommands();
  bus.connect();
  let registryTimer = null;
  onPanelsChange(() => {
    onCatalogChange?.();
    if (!registryEnabled()) return;
    clearTimeout(registryTimer);
    registryTimer = setTimeout(() => engine.refreshRegistry(), 60);
  });
  i18n.onLocaleChange(() => {
    onLocaleChange?.();
    engine.remountAll();
  });
  if (waitFor?.length) await Promise.race([Promise.all(waitFor), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (bus.status !== 'online') toast(t('bus.notReachable'), 'warn');
}

// ───────────────────────── panel ctx ─────────────────────────

/** Fill a mount ctx (built by the layout engine) with the panel services. `shell` is the page's own
 *  chrome API: { openExtensionManager(), openUrl(url) }. */
export function createExtendContext({ shell }) {
  return (ctx, def) => {
    const scope = bus.scope({ onError: (err) => ctx.reportError(err) });
    // A panel write is best-effort UI: toast a failure instead of leaving an unhandled rejection. `latest`
    // coalesces a fast control (a fader); an undefined value deletes the key.
    const write = (key, value, { latest = false, expect, message } = {}) => {
      const done = value === undefined ? scope.kv.delete(key) : latest ? scope.kv.set(key, value) : scope.kv.put(key, value, { expect });
      return done.catch((err) => toast(typeof message === 'function' ? message(err) : (message ?? err.message), 'error'));
    };
    // The owning backend's online state: `ext.<id>` says whether the hub has its process running. Panels render
    // their offline state from this instead of guessing from a failed request or watching the record themselves.
    const info = def.extension ? extensionInfo(def.extension) : null;
    const hasBackend = !!info?.hasBackend;
    let backendRecord = def.extension ? (bus.kv.get(`ext.${def.extension}`) ?? null) : null;
    const backendListeners = new Set();
    const backendOnline = () => !hasBackend || (bus.status === 'online' && backendRecord?.enabled !== false && backendRecord?.status === 'running');
    const backendChanged = () => {
      for (const fn of [...backendListeners]) fn(backendOnline(), backendRecord);
    };
    if (hasBackend) {
      scope.kv.watch(`ext.${def.extension}`, (_key, value) => {
        backendRecord = value ?? null;
        backendChanged();
      });
      scope.on('status', backendChanged);
    }
    const backend = {
      get online() {
        return backendOnline();
      },
      get status() {
        return backendRecord;
      },
      onChange(fn) {
        backendListeners.add(fn);
        // After the mount has finished: the callback may touch controls the panel defines below it.
        queueMicrotask(() => backendListeners.has(fn) && fn(backendOnline(), backendRecord));
        return () => backendListeners.delete(fn);
      },
    };
    ctx.addDisposer(() => backendListeners.clear());
    // A hidden tab's panel (mounted, not shown) is suspended: its bus subscriptions and KV watches
    // deliver nothing while it is away. On resume the watches replay what changed in the cache, and the
    // backend record (whose watch was also skipped) is read again, so the panel shows current state at once.
    ctx.onSuspend?.((on) => {
      scope.setSuspended(on);
      if (on) return;
      if (def.extension) backendRecord = bus.kv.get(`ext.${def.extension}`) ?? null;
      backendChanged();
    });
    Object.assign(ctx, {
      bus: scope,
      kv: { ...scope.kv, write },
      backend,
      ui: uiKit,
      van,
      t: (key, params) => t(key, params, def.extension ?? 'shell'),
      presenter,
      // File storage of the panel's extension (/files/<id>/…; built-in shell panels use "shared").
      files: createFiles(def.extension ?? 'shared', { bus: scope }),
      // The browser profile's identity, shared by its tabs (public/station.js): a per-station programmer.
      station: {
        get id() {
          return stationId();
        },
        get name() {
          return stationName();
        },
      },
      toast,
      shell,
    });
    // Commands: handlers are scoped to this panel (focus) and released on unmount. A panel-defined
    // command carries its extension, so its title comes from that extension's locale catalog.
    const panelMeta = (meta) => ({ extension: def.extension, ...meta });
    ctx.commands = {
      run: commands.run,
      keysFor: commands.keysFor,
      format: commands.format,
      titleFor: commands.titleFor,
      /** Listen for registry or keymap changes; released with the panel. */
      onChange: (fn) => {
        const off = commands.onChange(fn);
        ctx.addDisposer(off);
        return off;
      },
      define: (meta) => commands.define(panelMeta(meta)),
      /** The argument a panel-scoped backend command gets from this panel (its selected channel/source). */
      context: (fn) => commands.context(fn, { element: ctx.container }),
      handle: (id, fn) => {
        if (!commands.has(id)) commands.define(panelMeta({ id, title: id }));
        const report = (err) => ctx.reportError(err);
        const off = commands.handle(
          id,
          (e, combo, arg) => {
            try {
              fn(e, combo, arg)?.catch?.(report);
            } catch (err) {
              report(err);
            }
          },
          { element: ctx.container },
        );
        ctx.addDisposer(off);
        return off;
      },
    };
    ctx.addDisposer(() => scope.dispose());
  };
}

// ───────────────────────── commands wiring ─────────────────────────

/** How long an operator waits for a backend to confirm a command before it is reported as failed. */
const COMMAND_TIMEOUT = 4000;

const backendCommands = new Map(); // command id → { json, release }

/**
 * Define the declared commands of running backends and drop the others. Running one is a request on
 * `command.<ext>.<id>`, served by the extension backend: the reply confirms it, and a failure (no backend, a
 * timeout, the command's own error) is toasted, so an operator's GO never disappears silently. A panel handler
 * (context adapter) takes precedence when present.
 */
function syncCommands() {
  const next = new Map(extensionCommands().map((c) => [c.id, c]));
  for (const [id, cur] of backendCommands) {
    if (next.has(id)) continue;
    cur.release();
    backendCommands.delete(id);
    commands.undefine(id);
  }
  for (const [id, def] of next) {
    const json = JSON.stringify(def);
    if (backendCommands.get(id)?.json === json) continue;
    backendCommands.get(id)?.release();
    commands.define({ description: undefined, ...def });
    const release = commands.handle(
      id,
      (_e, _combo, arg) =>
        bus.request(`command.${id}`, arg ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => {
          toast(t('commands.failed', { command: commandTitle(id), error: err.message }), 'error');
        }),
      { extension: def.extension },
    );
    backendCommands.set(id, { json, release });
  }
}

/** Keyboard shortcuts and the backends' commands: one wiring for every page with panels. */
function wireCommands() {
  commands.install();
  // Key overrides: one KV key per command, `keymap.<command id>` = [combo] (absent: the command's default keys).
  const keymapKey = (id) => `keymap.${id}`;
  commands.setPersist((id, keys) =>
    (keys === null ? bus.kv.delete(keymapKey(id)) : bus.kv.put(keymapKey(id), keys)).catch((err) => toast(err.message, 'error')),
  );
  bus.kv.watch('keymap.>', (key, keys) => commands.setOverride(key.slice('keymap.'.length), keys));
  syncCommands();
  onExtensionsChange((_id, change) => (change.manifest || change.state) && syncCommands());
}
