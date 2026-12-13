/**
 * Extensions in the browser and the one catalog of what they offer: the live `ext/<id>` status merged with
 * the hub-resolved manifest (`/ext/<id>/manifest.json`, fetched once per rev). Panels, outputs and commands
 * are derived, never copied into KV. A backend is online while its service token `svc/<id>/<zid>` is (declared
 * once it is activated; the token goes with its session); the status record is its history (restarts, lastError, rev).
 *
 *   extensionInfo(id) / extensionList() / extensionTitle(id) / extensionOnline(id)
 *   extensionPanels() / extensionPanel(id) / extensionOutputs() / extensionCommands() / commandTitle(id)
 *   onExtensionsChange(fn) / contributions(point) / extensionsReady
 *
 * The merged records and each function's fields: docs/extensions.md "The extension model".
 */
import { bus } from '@studio/bus';
import { catalogVersion, loadCatalogs, locale, localized, ownText } from '@studio/i18n';
import { isObj } from './util.js';

const statuses = new Map(); // id → ext.<id> KV value (dynamic state only)
const ready = new Map(); // service name → its live tokens (svc/<name>/<zid>); an extension's backend is svc/<id>/*
const manifests = new Map(); // id → { rev, data }
const loads = new Map(); // id → { rev, promise }
const listeners = new Set();

// The panel catalog is derived from statuses + manifests + the active locale + loaded catalogs; a render
// asks for it many times, so it is built once per input revision.
let catalogRev = 0; // bumped by every status or manifest change
let panelsList = null;
let panelsById = null;
let panelsCatalogRev = -1;
let panelsLocale = null;
let panelsCatalogVersion = -1;

const invalidatePanels = () => {
  catalogRev++;
  panelsList = null;
  panelsById = null;
};

const notify = (id, change = {}) => {
  for (const fn of [...listeners]) {
    try {
      fn(id, change);
    } catch (err) {
      console.error('[extensions] listener failed:', err);
    }
  }
};
export const onExtensionsChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));

const baseUrl = (id) => `/ext/${encodeURIComponent(id)}/`;
const hasBackend = (backend) => !(backend == null || backend === false || backend === '');
const list = (v) => (Array.isArray(v) ? v : []);

function loadManifest(id, rev) {
  const cached = manifests.get(id);
  if (cached && cached.rev === rev) return Promise.resolve(cached.data);
  const pending = loads.get(id);
  if (pending && pending.rev === rev) return pending.promise;
  const url = new URL(`/ext/${encodeURIComponent(id)}/manifest.json`, location.href);
  if (rev != null) url.searchParams.set('v', rev);
  const job = { rev, promise: null };
  job.promise = fetch(url, { cache: 'no-cache' })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then(
      (data) => {
        if (loads.get(id) === job) {
          manifests.set(id, { rev, data });
          loads.delete(id);
          invalidatePanels();
          notify(id, { manifest: true });
          // Titles of everything the extension declares are in its catalogs: load them with the manifest.
          if (list(data.locales).length) loadCatalogs(id, baseUrl(id), data.locales, { rev }).then(() => notify(id, { manifest: true }));
        }
        return data;
      },
      (err) => {
        // Not cached: retried shortly, or by the next status update.
        console.warn(`[extensions] ${id}: manifest not loaded (${err.message}); retrying`);
        if (loads.get(id) === job) loads.delete(id);
        setTimeout(() => {
          const status = statuses.get(id);
          if (status && status.rev === rev && manifests.get(id)?.rev !== rev) loadManifest(id, rev);
        }, 3000);
        return cached?.data ?? {};
      },
    );
  loads.set(id, job);
  return job.promise;
}

/** Whether the extension's backend is up: it holds its ready token. */
export const extensionOnline = (id) => (ready.get(id)?.size ?? 0) > 0;

/** The merged extension descriptor: KV status (dynamic) over the manifest (static), and `online`. */
export function extensionInfo(id) {
  const status = statuses.get(id);
  if (!status) return null;
  const man = manifests.get(id)?.data ?? {};
  return {
    ...man,
    ...status,
    id,
    name: man.name ?? id,
    description: man.description ?? '',
    version: man.version ?? '0.0.0',
    hasBackend: hasBackend(man.backend),
    online: extensionOnline(id),
    panels: list(man.panels),
    outputs: list(man.outputs),
    i18n: man.i18n ?? null,
    locales: list(man.locales),
    baseUrl: baseUrl(id),
  };
}

export function extensionList() {
  return [...statuses.keys()].map(extensionInfo).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}

const enabledList = () => extensionList().filter((ext) => ext.enabled !== false);

/** The extension's localized name. */
export const extensionTitle = (id) => (id ? (localized(extensionInfo(id), 'name') ?? id) : '');

/** Panels of enabled extensions (each a plain ES module, loaded by URL and cache-busted by rev). */
export function extensionPanels() {
  if (
    panelsList &&
    panelsCatalogRev === catalogRev &&
    panelsLocale === locale.val &&
    panelsCatalogVersion === catalogVersion.val
  )
    return panelsList;
  const out = [];
  for (const ext of enabledList()) {
    for (const p of ext.panels) {
      if (!isObj(p) || !p.id || !p.module) continue;
      out.push({
        id: `${ext.id}/${p.id}`,
        panel: p.id,
        extension: ext.id,
        group: extensionTitle(ext.id),
        // What the operator does with it (operate, browse, inspect, monitor, sequence, configure, system): the
        // picker groups by it, across extensions (`export const role` in the module, read by the hub).
        role: typeof p.role === 'string' ? p.role : null,
        icon: p.icon ?? null,
        title: ownText(`panels.${p.id}`, ext.id) ?? p.id,
        description: ownText(`panels.${p.id}.description`, ext.id) ?? '',
        moduleUrl: p.module,
        baseUrl: ext.baseUrl,
        locales: ext.locales,
        rev: ext.rev ?? null,
      });
    }
  }
  panelsList = out;
  panelsById = new Map(out.map((d) => [d.id, d]));
  panelsCatalogRev = catalogRev;
  panelsLocale = locale.val;
  panelsCatalogVersion = catalogVersion.val;
  return out;
}

/** One panel by its `<extension>/<panel>` id, from the same cached catalog. */
export const extensionPanel = (id) => (extensionPanels(), panelsById.get(id) ?? null);

/**
 * Where a panel id the catalog does not offer comes from, so a layout can say why it is missing and what fixes
 * it: its extension (installed or not, enabled or not), the panel's own title from that extension's catalog
 * (catalogs load with every manifest, disabled extensions included), and whether the extension still has it.
 */
export function panelOrigin(panelId) {
  const id = String(panelId ?? '');
  const slash = id.indexOf('/');
  if (slash <= 0) return null;
  const extension = id.slice(0, slash);
  const panel = id.slice(slash + 1);
  const ext = extensionInfo(extension);
  if (!ext) return { extension, panel, installed: false, enabled: false, hasPanel: false, title: panel, extensionTitle: extension };
  return {
    extension,
    panel,
    installed: true,
    enabled: ext.enabled !== false,
    hasPanel: ext.panels.some((p) => p?.id === panel),
    title: ownText(`panels.${panel}`, extension) ?? panel,
    extensionTitle: extensionTitle(extension),
  };
}

/** Turn an extension on or off: a parameter write the hub follows (config/ext/<id>; other fields are kept). */
export async function setExtensionEnabled(id, enabled) {
  const cur = await bus.kv.fetch(`config/ext/${id}`).catch(() => null);
  return bus.kv.put(`config/ext/${id}`, { ...(isObj(cur) ? cur : {}), enabled: !!enabled });
}

// Channel outputs follow channel/<ext>/* records: watched once something asks for outputs.
let channelWatch = null;
const watchChannels = () =>
  (channelWatch ??= bus.kv.watch('channel/**', (key) => {
    const ext = key.split('/')[1];
    if (statuses.has(ext)) notify(ext, { outputs: true });
  }));

const resolveUrl = (url, ext) => (/^(https?:)?\/\//.test(url) ? url : `${ext.baseUrl}${String(url ?? '').replace(/^\.?\//, '')}`);

/** Output pages (OBS/vMix browser sources) of enabled extensions; `"channel": true` outputs repeat per channel. */
export function extensionOutputs() {
  watchChannels();
  const out = [];
  for (const ext of enabledList()) {
    for (const o of ext.outputs) {
      if (!isObj(o) || !o.id || typeof o.url !== 'string' || !o.url) continue;
      const base = { extension: ext.id, group: extensionTitle(ext.id) };
      if (o.channel !== true) {
        out.push({ ...base, id: `${ext.id}/${o.id}`, title: ownText(`outputs.${o.id}`, ext.id) ?? o.id, url: resolveUrl(o.url, ext) });
        continue;
      }
      const prefix = `channel/${ext.id}/`;
      const channels = bus.kv.entries(`${prefix}*`).sort((a, b) => (Number(a.value?.order) || 0) - (Number(b.value?.order) || 0) || a.key.localeCompare(b.key));
      // The output's own title says which page it is ("Renderer (transparent)"); `title` stays the channel's name.
      const detail = ownText(`outputs.${o.id}`, ext.id) || undefined;
      for (const { key, value } of channels) {
        const channel = key.slice(prefix.length);
        out.push({
          ...base,
          id: `${ext.id}/${o.id}.${channel}`,
          channel,
          title: (typeof value?.name === 'string' && value.name) || channel,
          detail,
          url: resolveUrl(o.url.replaceAll('{channel}', encodeURIComponent(channel)), ext),
        });
      }
    }
  }
  return out;
}

/** The declared commands of every online backend (it serves them as requests on `<ext>/@command/<id>`). */
export function extensionCommands() {
  const out = [];
  for (const ext of enabledList()) {
    if (!ext.online || !isObj(ext.commands)) continue;
    for (const [id, def] of Object.entries(ext.commands)) {
      if (!isObj(def)) continue;
      out.push({
        id: `${ext.id}.${id}`,
        extension: ext.id,
        group: extensionTitle(ext.id),
        keys: list(def.keys).map((k) => String(k).toLowerCase()),
        scope: def.scope === 'panel' ? 'panel' : 'global',
      });
    }
  }
  return out;
}

/** A command's text in its extension's catalog: `commands.<id><suffix>` (id is `<ext>.<command>`), or null. */
export const commandText = (id, suffix = '') => {
  const dot = String(id).indexOf('.');
  return dot > 0 ? ownText(`commands.${id.slice(dot + 1)}${suffix}`, id.slice(0, dot)) : null;
};
export const commandTitle = (id) => commandText(id) ?? id;

/**
 * Everything enabled extensions contribute to one point (`"contributes": { "<point>": { "<id>": {…} } }` in their
 * manifests), as [{ …entry, extension, id }]. The extension that owns the point (`rundown.cue` is the Rundown's)
 * gives the entries their meaning; follow changes with onExtensionsChange.
 */
export function contributions(point) {
  const out = [];
  for (const ext of enabledList()) {
    const entries = ext.contributes?.[point];
    if (!isObj(entries)) continue;
    for (const [id, entry] of Object.entries(entries)) if (isObj(entry)) out.push({ ...entry, extension: ext.id, id });
  }
  return out;
}

const extWatch = bus.kv.watch('ext/*', (key, value) => {
  const id = key.slice('ext/'.length);
  const prev = statuses.get(id);
  if (value === undefined) {
    statuses.delete(id);
    manifests.delete(id);
    invalidatePanels();
    return notify(id, { manifest: true, state: true });
  }
  statuses.set(id, value);
  invalidatePanels();
  loadManifest(id, value.rev);
  notify(id, { state: !prev || prev.status !== value.status || prev.enabled !== value.enabled });
});

const readyWatch = bus.alive('svc/*/*', (key, alive) => {
  const id = key.split('/')[1];
  const tokens = ready.get(id) ?? new Set();
  const was = tokens.size > 0;
  if (alive) tokens.add(key);
  else tokens.delete(key);
  if (tokens.size) ready.set(id, tokens);
  else ready.delete(id);
  // Other services (the hub, browser pages) have no status record: nothing derives from them.
  if (was !== tokens.size > 0 && statuses.has(id)) {
    invalidatePanels();
    notify(id, { state: true });
  }
});

/** Extensions statuses and online states are known and their manifests are loaded (boot waits for this). */
export const extensionsReady = Promise.all([extWatch.ready, readyWatch.ready]).then(() => Promise.allSettled([...statuses].map(([id, s]) => loadManifest(id, s.rev))));
