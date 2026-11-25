/**
 * The panel contract, shared by the shell and the panel page (panel.html) — one implementation.
 *
 *   getPanelDef(id) / getPanels()     the panel catalog: built-in panels + KV panel.* records
 *   onRegistryChange(fn)              fired when the catalog changes (remount, re-sync commands)
 *   loadPanelModule(def, { force })   import the panel's ES module (locales first, rev cache-busting)
 *   createExtendContext({ shell })    the ctx factory the layout engine runs panels with
 *   wireCommands()                     shortcut persistence + backend-registered command records
 *
 * Command records are only { keys?, scope? } under `command.<ext>.<id>`; the title and description are
 * locale keys in the extension catalog and the backend executes `command.<ext>.<id>` itself.
 *
 * Panel/output records are { module, icon? } / { url }; titles and descriptions are the locale keys
 * panel.<ext>.<id> / output.<ext>.<id> (the shell reads them from the extension catalog).
 * Registry records resolve their extension name,
 * translations, locales and revision from `ext.<id>` at read time, so this module keeps the KV cache
 * warm for both prefixes. `registry` is the raw record map (the shell exposes it as studio.registry).
 */
import * as commands from '@studio/commands';
import { bus } from '@studio/bus';
import { createFiles } from '@studio/files';
import * as i18n from '@studio/i18n';
import * as presenter from '@studio/presenter';
import { commandDef, panelDef } from '@studio/registry';
import * as uiKit from '@studio/ui-kit';
import van from 'vanjs-core';
import { builtinPanels } from './builtin-panels.js';
import { extensionInfo, extensionsReady, onExtensionsChange } from './extensions.js';
import { toast } from './toast.js';

const { t, localized } = i18n;

// ───────────────────────── panel catalog ─────────────────────────

const builtins = new Map(builtinPanels.map((p) => [p.id, { ...p, builtin: true }]));
export const registry = new Map(); // panel id → raw KV record (panel.<ext>.<panel>)
const regKeys = new Map(); // KV key → panel id
const listeners = new Set();

const extOf = (id) => (id ? extensionInfo(id) : null);
const panelDefinition = (record, id) => panelDef(record, id, extOf(id.split('/')[0]));
const commandDefinition = (record, id) => {
  const dot = id.indexOf('.');
  return commandDef(record, id, extOf(dot > 0 ? id.slice(0, dot) : ''));
};

// Titles and descriptions are locale keys in the extension catalog, not values in KV.
const catalogText = (key, ns) => {
  if (!ns) return null;
  const v = t(key, null, ns);
  return v === key ? null : v;
};
const panelText = (d, suffix = '') =>
  d.extension && d.panel ? catalogText(`panel.${d.extension}.${d.panel}${suffix}`, d.extension) : null;

export const localizeDef = (d) =>
  d && {
    ...d,
    title: d.titleKey ? t(d.titleKey) : panelText(d) ?? localized(d, 'title') ?? d.title ?? d.id,
    description: d.titleKey ? t(`${d.titleKey}.desc`) : panelText(d, '.description') ?? localized(d, 'description') ?? '',
    group: d.builtin ? t('group.shell') : localized(d, 'extensionName'),
  };

export const getPanelDef = (id) => {
  const record = registry.get(id);
  return localizeDef(builtins.get(id) ?? (record ? panelDefinition(record, id) : null));
};

export const getPanels = () => [
  ...[...builtins.values()].map(localizeDef),
  ...[...registry].map(([id, r]) => localizeDef(panelDefinition(r, id))).sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '') || a.title.localeCompare(b.title)),
];

export const onRegistryChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));
const notify = () => {
  for (const fn of [...listeners]) fn();
};
// Declared before any watch callback can run (extensions.js may notify during replay).
const backendHandlers = new Map(); // command id → handler release
const commandRecords = new Map(); // command id → KV record

// ext.<id> carries the name, translations, locales and revision every registry def resolves against:
// watching it keeps the cache warm and re-resolves defs (and command records) when it changes.
const catalogRev = new Map();
function ensureCatalogs(extId) {
  if (!extId) return;
  const ext = extensionInfo(extId);
  if (!ext?.locales?.length || !ext.baseUrl || catalogRev.get(extId) === ext.rev) return;
  catalogRev.set(extId, ext.rev);
  i18n.loadCatalogs(extId, ext.baseUrl, ext.locales, { rev: ext.rev }).then(() => {
    for (const [id, record] of commandRecords) if (id.startsWith(`${extId}.`)) defineCommandRecord(record, id);
    notify();
  });
}

export { extensionsReady };
onExtensionsChange((extId) => {
  if (extId) {
    ensureCatalogs(extId);
    for (const [id, record] of commandRecords) if (id.startsWith(`${extId}.`)) defineCommandRecord(record, id);
  }
  notify();
});

export const registryReady = bus.kv
  .watch('panel.>', (key, record) => {
    const prevId = regKeys.get(key);
    if (prevId) registry.delete(prevId);
    if (record === undefined) regKeys.delete(key);
    else {
      const [extId, panelId] = key.slice('panel.'.length).split('.');
      const id = extId && panelId ? `${extId}/${panelId}` : '';
      if (id) {
        registry.set(id, record);
        regKeys.set(key, id);
        ensureCatalogs(extId);
      }
    }
    notify();
  })
  .ready;

// ───────────────────────── loading panels ─────────────────────────

// Extension panels are plain ES modules on the same origin: import them by URL, cache-busted by the rev
// (which the hub bumps on every UI-file save). Shared modules resolve through the import map the hub
// injects into every page, so every panel gets the same instances.
export async function loadPanelModule(def, { force = false } = {}) {
  if (def.module) return def.module; // built-in panels carry their module object
  if (def.locales?.length) await i18n.loadCatalogs(def.extension, def.baseUrl, def.locales, { rev: def.rev });
  const url = new URL(def.moduleUrl, new URL(def.baseUrl, location.href)).href;
  const bust = force ? Date.now().toString(36) : def.rev ?? 0; // unchanged rev → the cached module
  return import(`${url}?rev=${bust}`);
}

// ───────────────────────── panel ctx ─────────────────────────

/** Fill a mount ctx (built by the layout engine) with the panel services. `shell` is the page's own
 *  chrome API: { openExtensionManager(), openUrl(url), mode }. */
export function createExtendContext({ shell }) {
  return (ctx, def) => {
    const scope = bus.scope({ onError: (err) => ctx.reportError(err) });
    Object.assign(ctx, {
      bus: scope,
      kv: scope.kv,
      ui: uiKit,
      van,
      i18n: i18n.scoped(def.extension ?? 'shell'),
      t: (key, params) => t(key, params, def.extension ?? 'shell'),
      presenter,
      extension: def.extension ? extensionInfo(def.extension) : null,
      // File storage of the panel's extension (/files/<id>/…; built-in shell panels use "shared").
      files: createFiles(def.extension ?? 'shared', { bus: scope }),
      toast,
      shell,
    });
    // Commands: handlers are scoped to this panel (focus) and released on unmount. A panel-defined
    // command carries its extension, so its title comes from that extension's locale catalog.
    const extRecord = def.extension ? extensionInfo(def.extension) : null;
    const panelMeta = (meta) => ({ extension: def.extension, group: extRecord?.name ?? def.extension, i18n: extRecord?.i18n, ...meta });
    ctx.commands = {
      ...commands,
      define: (meta) => commands.define(panelMeta(meta)),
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

const commandTitle = (meta, id) => {
  const title = meta.extension ? i18n.t(`command.${id}`, null, meta.extension) : null;
  return title && title !== `command.${id}` ? title : (meta.title ?? id);
};

// Records are { keys?, scope? }; the title/description are locale keys in ext.<id>'s catalogs.
// Executing the command is a request on command.<ext>.<id> (the same string as the KV key), served by the
// extension backend: the reply confirms it, and a failure (no backend, a timeout, the command's own error)
// is toasted, so an operator's GO never disappears silently. A panel handler (context adapter) takes
// precedence when present.
function defineCommandRecord(record, id) {
  if (!id) return;
  backendHandlers.get(id)?.();
  backendHandlers.delete(id);
  const meta = commandDefinition(record, id);
  commands.define({ description: undefined, ...meta });
  const handler = (_e, _combo, arg) =>
    bus.request(`command.${id}`, arg ?? null, { timeout: COMMAND_TIMEOUT }).catch((err) => {
      toast(i18n.t('commands.failed', { command: commandTitle(meta, id), error: err.message }), 'error');
    });
  backendHandlers.set(id, commands.handle(id, handler));
  ensureCatalogs(meta.extension);
}

/** Keyboard shortcuts and backend-registered command records: one wiring for every page with panels. */
export function wireCommands() {
  commands.install();
  // Key overrides: one KV key per command, `keymap.<command id>` = [combo] (absent: the command's default keys).
  const keymapKey = (id) => `keymap.${id}`;
  commands.setPersist((id, keys) =>
    (keys === null ? bus.kv.delete(keymapKey(id)) : bus.kv.put(keymapKey(id), keys)).catch((err) => toast(err.message, 'error')),
  );
  bus.kv.watch('keymap.>', (key, keys) => commands.setOverride(key.slice('keymap.'.length), keys));
  bus.kv.watch('command.>', (key, record) => {
    const id = key.slice('command.'.length); // command.<ext>.<id> → "<ext>.<id>"
    if (record === undefined) {
      commandRecords.delete(id);
      backendHandlers.get(id)?.();
      backendHandlers.delete(id);
      return commands.undefine(id);
    }
    commandRecords.set(id, record);
    defineCommandRecord(record, id);
  });
}
