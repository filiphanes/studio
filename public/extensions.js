/**
 * Extensions in the browser and the one catalog of what they offer: the catalog domain (`catalog/<id>`: each
 * admitted node's resolved manifest and the `hash` of its UI, core/src/catalog.rs) merged with the live
 * `ext/<id>/<agent>` status each agent writes for its instance of the extension (extensionStatus merges those of the
 * live agents: public/agent-records.js). Panels, outputs and commands are derived, never copied into KV.
 * A node's UI loads through the agents' gateway (`/n/<id>/…`), cache-busted by its hash. A backend is online while
 * its service token `svc/<id>/<zid>` is (declared once it is activated; the token goes with its session); the
 * status record is its history (restarts, lastError). A node that is no extension of any agent has no status
 * record: it is `remote` while its token is up and `offline` otherwise. A discovered node that is not admitted yet
 * is only listed by pendingNodes(): nothing of it loads.
 *
 *   extensionInfo(id) / extensionStatus(id) / extensionList() / extensionTitle(id) / extensionOnline(id) / stationAgent()
 *   extensionPanels() / extensionPanel(id) / extensionOutputs() / extensionCommands() / commandTitle(id)
 *   onExtensionsChange(fn) / contributions(point) / extensionsReady
 *   pendingNodes() → [{ id, info }]   admitNode(id) / forgetNode(id)
 *
 * The merged records and each function's fields: docs/extensions.md "The extension model".
 */
import { bus } from '@studio/bus';
import { catalogVersion, loadCatalogs, locale, localized, ownText } from '@studio/i18n';
import { isObj } from './util.js';
import { AGENT_TOKENS, agentZid, isLive } from './agent-records.js';

const statuses = new Map(); // id → Map(agent → ext/<id>/<agent> KV value: that agent's launch status)
const agents = new Set(); // the live agents' zids (svc/studio-agent/<zid>): only their records count
const ready = new Map(); // service name → its live tokens (svc/<name>/<zid>); an extension's backend is svc/<id>/*
const records = new Map(); // id → catalog/<id> (admitted)
const pending = new Map(); // id → catalog/<id> (not admitted)
const listeners = new Set();

// The panel catalog is derived from records + statuses + the active locale + loaded catalogs; a render
// asks for it many times, so it is built once per input revision.
let catalogRev = 0; // bumped by every status or record change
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

const baseUrl = (id) => `/n/${encodeURIComponent(id)}/`;
const hasBackend = (backend) => !(backend == null || backend === false || backend === '');
const list = (v) => (Array.isArray(v) ? v : []);

/** The name of the agent this station is connected to (its `--name`): its records are `ext/<id>/<name>`, its launch
 * list `config/agent/<name>`. */
export const stationAgent = () => bus.server?.name ?? null;

/** Whether the extension's backend is up: it holds its ready token. */
export const extensionOnline = (id) => (ready.get(id)?.size ?? 0) > 0;

// Which agent's record speaks for an extension when this station's own agent runs no instance of it: the most
// alive one. `remote` (a remote site) and `elsewhere` (not on that agent's launch list, config/agent/<name>) say
// nothing about the extension.
const STATUS_RANK = { running: 0, restarting: 1, starting: 2, crashed: 3, stopped: 4, disabled: 5, incompatible: 5, remote: 6, elsewhere: 6 };
const RUNS_NONE = new Set(['remote', 'elsewhere']);
const rankOf = (rec) => STATUS_RANK[rec?.status] ?? 7;

/**
 * The extension's status record: that of the agent this station is connected to (whose actions the settings panel
 * calls) when that agent runs an instance, else the most alive one of the show's agents (running before starting,
 * crashed, stopped). `agents` holds
 * every agent's record by agent name. Undefined when no agent writes one (a node that is no extension of any agent).
 */
export function extensionStatus(id) {
  const live = [...(statuses.get(id) ?? [])].filter(([, rec]) => isLive(rec, agents));
  if (!live.length) return undefined;
  const own = live.find(([agent]) => agent === bus.server?.name)?.[1];
  const pick = own && !RUNS_NONE.has(own.status) ? own : live.map(([, rec]) => rec).reduce((a, b) => (rankOf(b) < rankOf(a) ? b : a));
  return { ...pick, agents: Object.fromEntries(live) };
}

/** The merged extension descriptor: the agent's status (dynamic) over the catalog manifest (static), and `online`. */
export function extensionInfo(id) {
  const rec = records.get(id);
  if (!rec) return null;
  const man = isObj(rec.manifest) ? rec.manifest : {};
  const online = extensionOnline(id);
  const status = extensionStatus(id) ?? { enabled: true, status: online ? 'remote' : 'offline' };
  return {
    ...man,
    ...status,
    id,
    name: man.name ?? id,
    description: man.description ?? '',
    version: rec.version ?? man.version ?? '0.0.0',
    hash: rec.hash ?? null,
    rev: rec.hash ?? null, // what panels and catalogs are cache-busted by
    agent: rec.agent ?? null,
    hasBackend: hasBackend(man.backend) || !statuses.has(id),
    online,
    panels: list(man.panels),
    outputs: list(man.outputs),
    i18n: man.i18n ?? null,
    locales: list(man.locales),
    layouts: list(man.layouts),
    baseUrl: baseUrl(id),
  };
}

export function extensionList() {
  return [...records.keys()].map(extensionInfo).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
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
        // panel's hint in the picker, which groups panels by extension (`export const role` in the module, read by the hub).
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
    if (records.has(ext)) notify(ext, { outputs: true });
  }));

const resolveUrl = (url, ext) => (/^(https?:)?\/\//.test(url) ? url : `${ext.baseUrl}${String(url ?? '').replace(/^\.?\//, '')}`);

/** Output pages (OBS/vMix browser sources) of enabled extensions; `"channel": true` outputs repeat per channel. */
export function extensionOutputs() {
  watchChannels();
  const out = [];
  for (const ext of enabledList()) {
    for (const o of ext.outputs) {
      if (!isObj(o) || !o.id || typeof o.url !== 'string' || !o.url) continue;
      const base = { extension: ext.id, group: extensionTitle(ext.id), icon: o.icon || 'external' };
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

/** Discovered nodes not admitted yet: [{ id, info }] (the Extensions panel offers to admit them). */
export const pendingNodes = () => [...pending.values()].map((r) => ({ id: r.id, info: isObj(r.info) ? r.info : {} })).sort((a, b) => a.id.localeCompare(b.id));
/** Admits a discovered node (an agent fetches its manifest into the catalog) or forgets one. */
export const admitNode = (id) => bus.request('hub/ext/admit', { id }, { timeout: 15_000 });
export const forgetNode = (id) => bus.request('hub/ext/forget', { id }, { timeout: 10_000 });

const catalogWatch = bus.kv.watch('catalog/*', (key, value) => {
  const id = key.slice('catalog/'.length);
  const prev = records.get(id);
  records.delete(id);
  pending.delete(id);
  if (isObj(value) && value.admitted === true) records.set(id, value);
  else if (isObj(value)) pending.set(id, { ...value, id });
  invalidatePanels();
  const rec = records.get(id);
  // Titles of everything the extension declares are in its catalogs: load them with the manifest.
  const locales = list(rec?.manifest?.locales);
  if (rec && locales.length && prev?.hash !== rec.hash) loadCatalogs(id, baseUrl(id), locales, { rev: rec.hash ?? null }).then(() => notify(id, { manifest: true, catalogs: true }));
  notify(id, { manifest: true, state: !prev !== !rec });
});

const extWatch = bus.kv.watch('ext/*/*', (key, value) => {
  const [, id, agent] = key.split('/');
  const prev = extensionStatus(id);
  const byAgent = statuses.get(id) ?? new Map();
  if (value === undefined) byAgent.delete(agent);
  else byAgent.set(agent, value);
  if (byAgent.size) statuses.set(id, byAgent);
  else statuses.delete(id);
  const next = extensionStatus(id);
  invalidatePanels();
  notify(id, { state: !prev || !next || prev.status !== next.status || prev.enabled !== next.enabled, status: true });
});

const readyWatch = bus.alive('svc/*/*', (key, alive) => {
  const id = key.split('/')[1];
  // An agent came or went: the records it wrote start or stop counting.
  if (key.startsWith(AGENT_TOKENS.slice(0, -1)) && alive !== agents.has(agentZid(key))) {
    const before = new Map([...statuses.keys()].map((ext) => [ext, extensionStatus(ext)]));
    if (alive) agents.add(agentZid(key));
    else agents.delete(agentZid(key));
    invalidatePanels();
    for (const [ext, prev] of before) {
      const next = extensionStatus(ext);
      notify(ext, { state: !prev !== !next || prev?.status !== next?.status || prev?.enabled !== next?.enabled, status: true });
    }
  }
  const tokens = ready.get(id) ?? new Set();
  const was = tokens.size > 0;
  if (alive) tokens.add(key);
  else tokens.delete(key);
  if (tokens.size) ready.set(id, tokens);
  else ready.delete(id);
  // Other services (the hub, browser pages) are in no catalog record: nothing derives from them.
  if (was !== tokens.size > 0 && records.has(id)) {
    invalidatePanels();
    notify(id, { state: true });
  }
});

/** The catalog, the statuses and the online states are known (boot waits for this). */
export const extensionsReady = Promise.all([catalogWatch.ready, extWatch.ready, readyWatch.ready]).then(() =>
  Promise.allSettled([...records.values()].filter((r) => list(r.manifest?.locales).length).map((r) => loadCatalogs(r.id ?? '', baseUrl(r.id ?? ''), r.manifest.locales, { rev: r.hash ?? null }))),
);
