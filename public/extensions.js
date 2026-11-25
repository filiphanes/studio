/**
 * Extensions in the browser: the live status record from KV (`ext.<id>`) merged with the extension's
 * static manifest, fetched once per revision from `/ext/<id>/manifest.json`. The hub owns discovery and
 * reads the manifests; browsers cannot read the filesystem, so the static part is served over HTTP
 * instead of being copied into every KV status value.
 *
 *   extensionInfo(id)      merged { id, name, description, version, author, hasBackend, panels, outputs,
 *                                  http, i18n, locales, baseUrl, enabled, status, runtime, pid, … }
 *                          (locales comes from ext.<id>: the hub derives it from the locales/ folder)
 *   extensionList()        every known extension, sorted by name
 *   onExtensionsChange(fn) status or manifest changed (the shell re-renders, catalogs reload)
 *   contributions(point)   what enabled extensions declare for a contribution point in their manifest's
 *                          "contributes": { "<ext>.<point>": { "<id>": {…} } } → [{ …entry, extension, id }]
 *   extensionsReady        all initial manifests fetched
 */
import { bus } from '@studio/bus';

const statuses = new Map(); // id → ext.<id> KV value (dynamic state only)
const manifests = new Map(); // id → { rev, data }
const loads = new Map(); // id → { rev, promise }
const listeners = new Set();

const notify = (id) => {
  for (const fn of [...listeners]) {
    try {
      fn(id);
    } catch (err) {
      console.error('[extensions] listener failed:', err);
    }
  }
};
export const onExtensionsChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));

const baseUrl = (id) => `/ext/${encodeURIComponent(id)}/`;
const hasBackend = (backend) => !(backend == null || backend === false || backend === '');

function loadManifest(id, rev) {
  const cached = manifests.get(id);
  if (cached && cached.rev === rev) return Promise.resolve(cached.data);
  const pending = loads.get(id);
  if (pending && pending.rev === rev) return pending.promise;
  const url = new URL(`/ext/${encodeURIComponent(id)}/manifest.json`, location.href);
  if (rev != null) url.searchParams.set('v', rev);
  const job = { rev, promise: null };
  job.promise = fetch(url, { cache: 'no-cache' })
    .then((res) => (res.ok ? res.json() : {}))
    .catch(() => ({}))
    .then((data) => {
      if (loads.get(id) === job) {
        manifests.set(id, { rev, data });
        loads.delete(id);
        notify(id);
      }
      return data;
    });
  loads.set(id, job);
  return job.promise;
}

/** The merged extension descriptor: KV status (dynamic) over the manifest (static). */
export function extensionInfo(id) {
  const status = statuses.get(id);
  if (!status) return null;
  const man = manifests.get(id)?.data ?? {};
  const list = (items) => (Array.isArray(items) ? items : []).map((x) => (typeof x === 'string' ? { id: x } : { id: x?.id })).filter((x) => x.id);
  return {
    ...man,
    ...status,
    id,
    name: man.name ?? status.name ?? id,
    description: man.description ?? status.description ?? '',
    version: man.version ?? status.version ?? '0.0.0',
    author: man.author ?? status.author ?? '',
    hasBackend: 'backend' in man ? hasBackend(man.backend) : !!status.hasBackend,
    outputs: list(man.outputs ?? status.outputs),
    http: man.http ?? status.http ?? [],
    i18n: man.i18n ?? status.i18n ?? null,
    locales: status.locales ?? man.locales ?? [],
    baseUrl: status.baseUrl ?? baseUrl(id),
  };
}

/**
 * Everything enabled extensions contribute to one point (`"contributes": { "<point>": { "<id>": {…} } }` in their
 * manifests), as [{ …entry, extension, id }]. The extension that owns the point (`rundown.cue` is the Rundown's)
 * gives the entries their meaning; follow changes with onExtensionsChange.
 */
export function contributions(point) {
  const out = [];
  for (const ext of extensionList()) {
    if (ext.enabled === false) continue;
    const entries = ext.contributes?.[point];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const [id, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) out.push({ ...entry, extension: ext.id, id });
    }
  }
  return out;
}

export function extensionList() {
  return [...statuses.keys()].map(extensionInfo).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
}

const extWatch = bus.kv.watch('ext.>', (key, value) => {
  const id = key.slice('ext.'.length);
  if (value === undefined) {
    statuses.delete(id);
    manifests.delete(id);
  } else {
    statuses.set(id, value);
    loadManifest(id, value.rev);
  }
  notify(id);
});

/** Extensions statuses are known and their manifests are loaded (boot waits for this). */
export const extensionsReady = extWatch.ready.then(() => Promise.allSettled([...statuses].map(([id, s]) => loadManifest(id, s.rev))));
