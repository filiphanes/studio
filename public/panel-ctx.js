/**
 * The panel contract, shared by the shell and the panel page (panel.html) — one implementation.
 *
 *   getPanelDef(id) / getPanels()     the panel catalog: extensionPanels() (public/extensions.js)
 *   onPanelsChange(fn)                fired when the catalog changes (remount, re-sync commands)
 *   loadPanelModule(def, { force })   import the panel's ES module (locales first, rev cache-busting)
 *   createExtendContext({ shell, layoutScope })  the ctx factory the layout engine runs panels with; `layoutScope()` names
 *                                     the layout whose selection the panels share (public/selection.js)
 *   wireCommands()                    shortcut persistence + the declared commands of online backends
 *   undo, undoTitle(back)             what was edited on this page (public/undo.js), and what undo or redo would act on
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
import { commandText, commandTitle, contributions, extensionCommands, extensionInfo, extensionOnline, extensionStatus, extensionPanel, extensionPanels, extensionsReady, onExtensionsChange, panelOrigin, setExtensionEnabled } from './extensions.js';
import { DEFAULT_PALETTE, setPaletteStore } from './color-picker.js';
import { arrangeBack, sameArrangement } from './layout-engine.js';
import { schemaFor, schemaList, schemaT } from './schemas.js';
import { scopedSelection, selectionFor } from './selection.js';
import { stationId, stationName } from './station.js';
import { toast } from './toast.js';
import { commandKey, matchKey } from './keyexpr.js';
import { createUndo } from './undo.js';

const { t } = i18n;

// "Add to the rundown" with no Rundown panel in this page (ui-kit addCue): the extension that declares
// `"contributes": { "shell.cueTarget": { "<id>": { "request": "<key>" } } }` builds and appends the cue on its
// backend (the Rundown: `rundown/@add`) and answers { title, rundown, key }. A failure is a toast, not a lost click.
const cueTarget = () => contributions('shell.cueTarget').find((e) => typeof e.request === 'string' && e.request) ?? null;
uiKit.setCueService({
  available: () => !!cueTarget(),
  async add(payload) {
    const target = cueTarget();
    if (!target) return null;
    try {
      const added = await bus.request(target.request, payload);
      if (added?.key) undo.created(added.key).catch(() => {});
      return added;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    }
  },
});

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
 * until the extensions and the layout watch have delivered (with a 3 s safety timeout). `keys: false` leaves every command key
 * unbound.
 */
export async function mountWorkspace({
  engine,
  workspace = document.getElementById('workspace'),
  waitFor = null,
  registryEnabled = () => true,
  keys = true,
  onCatalogChange = null,
  onLocaleChange = null,
} = {}) {
  van.derive(() => (workspace.dataset.offlineText = t('bus.offlineBanner')));
  bus.on('status', (s) => document.body.classList.toggle('bus-offline', s !== 'online'));
  wireCommands({ keys });
  wireUndo();
  uiKit.endPressOnContextMenu();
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
  if (!waitFor?.length) return; // it has only begun to connect; the banner says so if that fails
  await Promise.race([Promise.all(waitFor), new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (bus.status !== 'online') toast(t('bus.notReachable'), 'warn');
}

/**
 * What the layout engine shows for a panel the catalog does not offer (its "missing" card and header): the
 * panel's own name instead of its id, why it is missing, and the action that fixes it. Enabling an extension
 * is not a layout edit, so it stays available while the layout is locked. `openExtensionManager` is the page's
 * own (the shell reveals the Extensions panel; the panel page shows it).
 */
export function describeMissing({ openExtensionManager }) {
  return (panelId) => {
    const o = panelOrigin(panelId);
    if (!o) return null;
    const ext = o.extensionTitle;
    const manage = { label: t('engine.openExtensions'), onClick: openExtensionManager };
    if (!o.installed) return { title: o.title, message: t('engine.missingExt', { panel: o.title, ext: o.extension }), actions: [manage] };
    if (!o.enabled) {
      const enable = {
        label: t('engine.enableExt', { ext }),
        primary: true,
        onClick: () =>
          setExtensionEnabled(o.extension, true).then(
            () => toast(t('engine.enabling', { ext }), 'ok', 2500),
            (err) => toast(err.message, 'error'),
          ),
      };
      return { title: o.title, message: t('engine.extDisabled', { panel: o.title, ext }), actions: [enable, manage] };
    }
    if (!o.hasPanel) return { title: o.title, message: t('engine.panelGone', { panel: o.title, ext }), actions: [manage] };
    return { title: o.title, message: t('engine.extLoading', { panel: o.title, ext }), actions: [] };
  };
}

// ───────────────────────── panel ctx ─────────────────────────

/** Fill a mount ctx (built by the layout engine) with the panel services. `shell` is the page's own
 *  chrome API: { openExtensionManager(), openUrl(url), layoutId?() }; `layoutScope()` is the id of the layout being mounted,
 *  whose selection the panel shares (`ctx.selection`). */
/**
 * The studio's shared color palette (KV `palette/colors`, an array of hex strings) for every color picker on
 * this page (public/color-picker.js). Installed once, on the first panel context.
 */
let paletteInstalled = false;
function installPalette() {
  if (paletteInstalled) return;
  paletteInstalled = true;
  const listeners = new Set();
  let colors = null;
  bus.kv.watch('palette/colors', (_key, value) => {
    colors = Array.isArray(value) ? value.filter((c) => typeof c === 'string') : null;
    for (const fn of listeners) fn();
  });
  setPaletteStore({
    get: () => colors ?? [...DEFAULT_PALETTE],
    set: (list) => bus.kv.put('palette/colors', list).catch((err) => toast(err.message, 'error')),
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  });
}

export function createExtendContext({ shell, layoutScope }) {
  installPalette();
  const extend = (ctx, def) => {
    const scope = bus.scope({ onError: (err) => ctx.reportError(err) });
    // A panel write is best-effort UI: a failure is toasted instead of left as an unhandled rejection, and the
    // promise resolves with the owner's reply, or null when it failed (`.then((ok) => ok && …)`). `latest`
    // coalesces a fast control (a fader); `merge` sends only the fields to change (an owned key); an undefined
    // value deletes the key. `along` names the others that its owner deletes with it, for the undo (public/undo.js).
    const write = (key, value, { latest = false, merge, create, along, message } = {}) => {
      const done = value === undefined ? scope.kv.delete(key, { along }) : scope.kv.put(key, value, { latest, merge, create, along });
      return done.then(
        (reply) => reply,
        (err) => (toast(typeof message === 'function' ? message(err) : (message ?? err.message), 'error'), null),
      );
    };
    // The owning backend's online state: its service token (svc/<id>/<zid>, extensionOnline); `status` is the
    // agents' record (`ext/<id>/<agent>` merged by extensionStatus: restarts, lastError, `agents`). Panels render
    // their offline state from this instead of guessing from a failed request or watching either themselves.
    const info = extensionInfo(def.extension);
    const hasBackend = !!info?.hasBackend;
    let backendRecord = extensionStatus(def.extension) ?? null;
    const backendListeners = new Set();
    let suspended = false; // a hidden tab's panel hears of a changed record when it is shown again
    const backendOnline = () => !hasBackend || (bus.status === 'online' && extensionOnline(def.extension));
    const backendChanged = () => {
      for (const fn of [...backendListeners]) fn(backendOnline(), backendRecord);
    };
    if (hasBackend) {
      scope.on('status', backendChanged);
      let was = backendOnline();
      const offOnline = onExtensionsChange((id, change) => {
        if (id !== def.extension) return;
        const record = change?.status === true;
        if (record) backendRecord = extensionStatus(def.extension) ?? null;
        if (!record && backendOnline() === was) return;
        was = backendOnline();
        if (record && suspended) return;
        backendChanged();
      });
      ctx.addDisposer(offOnline);
    }
    const backend = {
      get online() {
        return backendOnline();
      },
      get status() {
        return backendRecord;
      },
      /** The machines where an instance of the extension runs (their agents' names), sorted. */
      get machines() {
        return Object.entries(backendRecord?.agents ?? {}).filter(([, rec]) => rec?.status === 'running').map(([agent]) => agent).sort();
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
    ctx.onSuspend((on) => {
      scope.setSuspended(on);
      suspended = on;
      if (on) return;
      backendRecord = extensionStatus(def.extension) ?? null;
      backendChanged();
    });
    const { request } = scope;
    scope.request = (...args) => {
      const reply = request(...args);
      waiting.add(reply);
      return reply.then(asked).finally(() => waiting.delete(reply));
    };
    Object.assign(ctx, {
      bus: scope,
      kv: { ...scope.kv, write },
      backend,
      ui: uiKit,
      van,
      t: (key, params) => t(key, params, def.extension),
      presenter,
      // File storage of the panel's extension (/files/<id>/…).
      files: createFiles(def.extension, { bus: scope, onEdit: undo.did }),
      // The browser profile's identity, shared by its tabs (public/station.js): per-station state that follows the operator.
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
      // The layout's selection (public/selection.js): listeners are released with the panel.
      selection: scopedSelection(selectionFor(layoutScope()), (fn) => ctx.addDisposer(fn)),
      /** fn(id, change) for every change of an extension (public/extensions.js); released with the panel. */
      onExtensionsChange: (fn) => {
        const off = onExtensionsChange(fn);
        ctx.addDisposer(off);
        return off;
      },
      mountView: (el, entry, arg) => mountView(ctx, el, entry, arg),
      openView: (el, mount) => openView(ctx, el, def.extension, mount),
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
      /**
       * Run a backend command and get its reply (`run` only reports whether a handler took it). Goes straight to
       * the backend that serves `<ext>/@command/<id>`, past any panel handler, so a panel that overrides a key
       * for one element (a tally's Space) can still fall through to the command itself. `startAt` (hub ms, the
       * shared clock: ctx.bus.now()) schedules it: the backend runs it at that instant and replies then.
       */
      request: (id, arg, { timeout = COMMAND_TIMEOUT, startAt } = {}) =>
        Number.isFinite(startAt)
          ? ctx.bus.request(commandKey(id), arg ?? null, { timeout: timeout + Math.max(0, startAt - ctx.bus.now()), parameters: `startAt=${Math.round(startAt)}` })
          : ctx.bus.request(commandKey(id), arg ?? null, { timeout }),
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

  /**
   * A ctx of `extension` inside a host panel's: its own scoped bus/kv, listeners and disposers, the host's layout selection and
   * suspension, and the host's pane header. `release()` ends all of it, with every header item it added.
   */
  function nestedCtx(host, el, extension, { instanceId = host.instanceId, state = host.state } = {}) {
    const disposers = new Set();
    const suspending = new Set();
    const added = [];
    const track = (r) => {
      const node = r instanceof Element ? r : r?.el;
      if (node instanceof Element) added.push(node);
      return r;
    };
    const header = Object.fromEntries(Object.entries(host.header).map(([k, fn]) => [k, typeof fn === 'function' ? (...args) => track(fn(...args)) : fn]));
    const view = {
      instanceId,
      container: el,
      header,
      get suspended() {
        return host.suspended;
      },
      onSuspend: (fn) => {
        const off = host.onSuspend(fn);
        suspending.add(fn);
        disposers.add(off);
        return off;
      },
      state,
      reportError: (err) => host.reportError(err),
      listPanels: host.listPanels,
      addDisposer: (fn) => disposers.add(fn),
      dispose: () => {
        for (const d of [...disposers]) {
          try {
            d();
          } catch (err) {
            console.error(err);
          }
        }
        disposers.clear();
      },
    };
    extend(view, { extension });
    if (host.suspended) for (const fn of suspending) fn(true); // made while the host is hidden: nothing is delivered to it either
    return {
      view,
      release() {
        view.dispose();
        for (const node of added.splice(0)) node.remove();
        el.replaceChildren();
      },
    };
  }

  /**
   * A part of the panel itself that comes and goes as a whole, such as everything a panel shows of one channel: `mount(el, ctx)` gets
   * a ctx of its own, and what it watches, holds, registers and adds to the header ends with `dispose()`. So the view of another
   * channel starts from nothing, and no control of the last one can still write.
   */
  function openView(host, el, extension, mount) {
    const { view, release } = nestedCtx(host, el, extension);
    const ret = mount(el, view);
    if (typeof ret === 'function') view.addDisposer(ret);
    return { dispose: release };
  }

  /**
   * Mount a module another extension contributes (an Inspector editor, a Library source) inside a host panel,
   * as a nested view of its own extension: it gets that extension's ctx (`nestedCtx`: catalog, files, backend state too) and a
   * namespaced slice of the host's view state. `entry` is `{ extension, module }` (module relative to the extension folder); the
   * module exports `mount(el, ctx, arg)` like a panel.
   * Returns `{ ready, dispose() }`; `ready` resolves to the module's namespace (or rejects with the load error).
   */
  function mountView(host, el, { extension, module }, arg) {
    const info = extensionInfo(extension);
    const ns = `view:${extension}`;
    const state = {
      get: () => structuredClone(host.state.get()[ns] ?? {}),
      set: (patch) => host.state.set({ [ns]: { ...(host.state.get()[ns] ?? {}), ...patch } }),
    };
    const { view, release } = nestedCtx(host, el, extension, { instanceId: `${host.instanceId}-${extension}`, state });
    let disposed = false;
    const ready = (async () => {
      if (!info) throw new Error(`unknown extension ${extension}`);
      if (info.locales?.length) await i18n.loadCatalogs(extension, info.baseUrl, info.locales, { rev: info.rev });
      const url = new URL(module, new URL(info.baseUrl, location.href)).href;
      const mod = await import(`${url}?rev=${info.rev ?? 0}`);
      if (disposed) return mod;
      const ret = mod.mount?.(el, view, arg);
      if (typeof ret === 'function') view.addDisposer(ret);
      return mod;
    })();
    return {
      ready,
      dispose() {
        if (disposed) return;
        disposed = true;
        release();
      },
    };
  }

  return extend;
}

// ───────────────────────── undo wiring ─────────────────────────

const PLAIN = {};
const LAYOUT = {
  // A panel's channel and the active tab are saved with the layout, but they are how it is looked at, not an edit of it.
  fields: { tree: { same: sameArrangement, back: arrangeBack }, updated: null },
  stamp: (layout) => ({ ...layout, updated: Date.now() }),
};
/** The records of the shell itself: [pattern, how it is compared, title]. Those of the extensions say `"undo": true` in their manifests. */
const DOCUMENTS = [
  ['layout/*', LAYOUT, 'undo.layout'],
  ['keymap/*', PLAIN, 'undo.keys'],
  ['palette/*', PLAIN, 'undo.palette'],
];
const documentOf = (key) => DOCUMENTS.find(([pattern]) => matchKey(pattern, key));
const isKept = (schema) => schema.readOnly !== true && schema.persist !== false;

let gestures = 0;
let held = false;

export const undo = createUndo({
  kv: bus.kv,
  about: (key) => documentOf(key)?.[1] ?? (schemaFor(key)?.schema.undo === true ? PLAIN : null),
  /** `<key>/…`, and what a channel holds under `<ext>/<id>/…`, where the manifest declares anything there. */
  parts(key) {
    const [root, ext, id] = key.split('/');
    const bases = [key, ...(root === 'channel' && id ? [`${ext}/${id}`] : [])];
    const below = (base) => {
      const n = base.split('/').length;
      return schemaList().some((e) => e.kind === 'kv' && isKept(e.schema) && e.pattern.split('/').length > n && matchKey(e.pattern.split('/').slice(0, n).join('/'), base));
    };
    return bases.filter(below).map((base) => `${base}/**`);
  },
  restorable: (key) => isKept(schemaFor(key)?.schema ?? { readOnly: true }),
  users: (key) => usersOf(key),
  gesture: () => ({ id: gestures, held }),
});

/** The module of a `shell.inUse` contribution. One that does not load refuses the undo: nobody knows who uses the record. */
const usersModule = ({ extension, module }) => {
  const info = extensionInfo(extension);
  const url = new URL(module, new URL(info.baseUrl, location.href)).href;
  return import(`${url}?rev=${info.rev ?? 0}`).catch((err) => {
    throw Object.assign(new Error(`${extension}: ${err.message}`), { code: 'failed' });
  });
};

/** The records that name this one, as the extensions that hold them know. */
const usersOf = async (key) => (await Promise.all(contributions('shell.inUse').map(async (e) => (await usersModule(e)).usedBy(key, bus.kv)))).flat();

/** The requests of the page's panels that have no reply yet. */
const waiting = new Set();
/**
 * A reply that says how to take back what the request did: `undo: { request, data, title, unused? }`. The reply to that request says
 * in the same way how to do it again. `unused`: the key of a record that was made; it stays when another record names it.
 */
const actionOf = (reply) => {
  const { request, data, title, unused } = reply?.undo ?? {};
  if (typeof request !== 'string') return null;
  const send = async () => {
    if (typeof unused === 'string' && (await usersOf(unused)).length) throw Object.assign(new Error(`${unused} is in use`), { code: 'busy' });
    return actionOf(await bus.request(request, data));
  };
  return { title: title || request, send };
};
function asked(reply) {
  const action = actionOf(reply);
  if (action) undo.did(action);
  return reply;
}
/** Leaves the field that has the focus. What it saves by a request counts as done before the undo, once it is answered. */
async function leaveField() {
  const before = new Set(waiting);
  document.activeElement.blur();
  await new Promise((r) => setTimeout(r));
  const saves = [...waiting].filter((p) => !before.has(p));
  if (saves.length) await Promise.race([Promise.allSettled(saves), new Promise((r) => setTimeout(r, 2000))]);
}

/** What an edited record is called: "Cue Walk-in", "Fixture 12 Front", "Layout Director". An id is told only when it is a number. */
function titleOf({ key, value, title }) {
  if (title) return title;
  const id = key.split('/').pop();
  const doc = documentOf(key);
  if (key.startsWith('keymap/')) return `${t(doc[2])}: ${commandText(id) ?? id}`;
  const e = doc ? null : schemaFor(key);
  const type = doc ? t(doc[2]) : e?.schema.titleKey ? schemaT(e.extId)(e.schema.titleKey) : (e?.schema.title ?? key);
  const name = value && typeof value === 'object' ? (i18n.localized(value, 'name') ?? value.title) : null;
  return [type, /^\d+(\.\d+)?$/.test(id) ? id : null, typeof name === 'string' ? name.trim() : null].filter(Boolean).join(' ');
}

/** A step in words: its record nearest the root (the list, not one of its cues), and how many more there are. */
function stepTitle(changes) {
  const depth = (c) => c.key.split('/').length;
  const [first] = [...changes].sort((a, b) => depth(a) - depth(b));
  return changes.length > 1 ? t('undo.more', { what: titleOf(first), n: changes.length - 1 }) : titleOf(first);
}

/** What undo (`back`) or redo would act on now, in words; null when there is nothing. */
export const undoTitle = (back) => {
  const changes = undo.next(back);
  return changes && stepTitle(changes);
};

function wireUndo() {
  bus.kv.observer = undo.observe;
  // One gesture is one step (public/undo.js). A click is one of its own: the press before it leaves a field, which may save it.
  let wheeled = 0;
  const on = (type, fn) => window.addEventListener(type, fn, { capture: true, passive: true });
  on('pointerdown', () => (gestures++, (held = true)));
  for (const type of ['pointerup', 'pointercancel']) on(type, () => (held = false));
  on('click', () => gestures++);
  on('keydown', (e) => !e.repeat && gestures++);
  on('wheel', () => {
    if (performance.now() - wheeled > 1000) gestures++;
    wheeled = performance.now();
  });

  let close = null;
  const say = (text, kind = 'info', ms = 3000) => {
    close?.(); // the last one only: a key pressed five times leaves one message
    close = toast(text, kind, ms);
  };
  const run = (back) => async (e) => {
    if (bus.status !== 'online') return; // the page says so already
    // A field that has the focus shows what is typed in it, not what the undo writes.
    if (e && commands.isTextField(document.activeElement)) await leaveField();
    const res = await (back ? undo.undo() : undo.redo());
    if (!res) return;
    const what = stepTitle(res.changes);
    if (res.error) say(t('undo.failed', { what, error: res.error.message }), 'error');
    else if (res.clash) say(t('undo.clash', { what }), 'warn', 6000);
    else say(t(back ? 'undo.undone' : 'undo.redone', { what }));
  };
  const keys = (...list) => (commands.isMac ? ['meta', 'ctrl'] : ['ctrl', 'meta']).flatMap((mod) => list.map((key) => `${mod}+${key}`));
  commands.define({ id: 'shell.undo', title: 'Undo', titleKey: 'common.undo', group: 'Shell', keys: keys('z'), scope: 'global', yields: true });
  commands.define({ id: 'shell.redo', title: 'Redo', titleKey: 'common.redo', group: 'Shell', keys: keys('shift+z', 'y'), scope: 'global', yields: true });
  commands.handle('shell.undo', run(true));
  commands.handle('shell.redo', run(false));
}

// ───────────────────────── commands wiring ─────────────────────────

/** How long an operator waits for a backend to confirm a command before it is reported as failed. */
const COMMAND_TIMEOUT = 4000;

const backendCommands = new Map(); // command id → { json, release }

/**
 * Define the declared commands of online backends and drop the others. Running one is a request on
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
        bus.request(commandKey(id), arg ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => {
          toast(t('commands.failed', { command: commandTitle(id), error: err.message }), 'error');
        }),
      { extension: def.extension },
    );
    backendCommands.set(id, { json, release });
  }
}

/** Keyboard shortcuts and the backends' commands: one wiring for every page with panels. */
function wireCommands({ keys }) {
  if (keys) commands.install();
  // Key overrides: one KV key per command, `keymap/<command id>` = [combo] (absent: the command's default keys).
  const keymapKey = (id) => `keymap/${id}`;
  commands.setPersist((id, keys) =>
    (keys === null ? bus.kv.delete(keymapKey(id)) : bus.kv.put(keymapKey(id), keys)).catch((err) => toast(err.message, 'error')),
  );
  bus.kv.watch('keymap/*', (key, keys) => commands.setOverride(key.slice('keymap/'.length), keys));
  syncCommands();
  onExtensionsChange((_id, change) => (change.manifest || change.state) && syncCommands());
}
