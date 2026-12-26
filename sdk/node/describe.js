/**
 * Self-description (docs/MESH.md "Self-description"): a node says what it is over Zenoh, so an agent that never
 * had its folder can list it, cache its UI and serve that UI to stations.
 *
 *   <id>/@info        { contract, id, version, hash, kind, caps, urls }
 *   <id>/@manifest    the resolved manifest: manifest.json plus `panels` (the panels/ scan, with the `export const
 *                     icon` and `role` literals), `locales` (the locales/ files) and `layouts` (the layouts/*.json ids)
 *   <id>/@ui/<path>   a file of the extension folder, as bytes (not hidden files, node_modules or the backend)
 *   node/<id>/<zid>   the liveliness token: the node is up
 *
 * `hash` fingerprints the folder (fingerprint() below; core/src/manifest.rs computes the same value for the folders
 * an agent has installed): a new hash is a new version, which agents fetch again and stations reload.
 *
 *   const self = describe(dir, manifest, { backendEntry })   self.info(), self.manifest(), self.file(path)
 *   serveDescription(bus, id, self)                          → { up(instance), stop() }
 *   bundle(dir, manifest)                                    the same, for an engine to embed (describe-bundle.mjs)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The node contract this SDK speaks (`info.contract`; docs/MESH.md "Node contract"). */
export const CONTRACT = 1;

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const LOCALE_RE = /^[a-z]{2,3}([_-][a-z0-9]{2,8})*$/i;
const ICON_RE = /^export\s+const\s+icon\s*=\s*['"]([A-Za-z0-9_-]+)['"]/m;
const ROLE_RE = /^export\s+const\s+role\s*=\s*['"]([a-z]+)['"]/m;
const ROLES = new Set(['operate', 'browse', 'inspect', 'monitor', 'sequence', 'configure', 'system']);
/** Top-level folders that are no part of what a station loads: left out of the fingerprint. */
export const NOT_UI = new Set(['engine', 'bin', 'test', 'third_party', 'target']);

const files = (dir) => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

/** Every panels/<id>.js is a panel; its icon and role are read from the source, as the hub does. */
function discoverPanels(dir) {
  const out = [];
  for (const name of files(path.join(dir, 'panels'))) {
    if (!name.endsWith('.js')) continue;
    const id = name.slice(0, -3);
    if (!ID_RE.test(id)) continue;
    const p = { id, module: `panels/${name}` };
    try {
      const head = fs.readFileSync(path.join(dir, 'panels', name)).subarray(0, 16 << 10).toString('utf8');
      const icon = ICON_RE.exec(head);
      if (icon) p.icon = icon[1];
      const role = ROLE_RE.exec(head);
      if (role && ROLES.has(role[1])) p.role = role[1];
    } catch {
      /* unreadable: no icon or role */
    }
    out.push(p);
  }
  return out;
}

/** The names of `<sub>/*.json` files that `valid` accepts, without the extension, sorted. */
const jsonNames = (dir, sub, valid) => [...new Set(files(path.join(dir, sub)).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter(valid))].sort();

/** The resolved manifest (mirrors `panels`, `locale_langs` and `layout_ids` in core/src/manifest.rs). */
export function resolveManifest(dir, manifest) {
  const order = [];
  const byId = new Map();
  const add = (p) => {
    const cur = byId.get(p.id);
    if (cur) Object.assign(cur, p);
    else (order.push(p.id), byId.set(p.id, { ...p }));
  };
  for (const p of discoverPanels(dir)) add(p);
  for (const p of Array.isArray(manifest.panels) ? manifest.panels : []) if (p && typeof p === 'object' && ID_RE.test(String(p.id ?? ''))) add(p);
  const panels = order.map((id) => byId.get(id)).filter((p) => typeof p.module === 'string' && p.module);
  const locales = jsonNames(dir, 'locales', (l) => LOCALE_RE.test(l));
  const layouts = jsonNames(dir, 'layouts', (id) => ID_RE.test(id));
  return { ...manifest, panels, locales, layouts };
}

/**
 * The folder's fingerprint: SHA-256 over `<path>\0<size>\0<mtime ms>\n` of every file, sorted by path, leaving out
 * hidden entries, node_modules and the top-level NOT_UI folders; its first 16 hex digits. core/src/manifest.rs
 * `fingerprint` is the same function.
 */
export function fingerprint(dir) {
  const lines = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || (!rel && NOT_UI.has(e.name))) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = fs.statSync(path.join(dir, p));
        lines.push(`${p}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
      }
    }
  };
  walk('');
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(lines.join('')).digest('hex').slice(0, 16);
}

/** A path inside the folder a station may load: no traversal, hidden segment, node_modules or the backend. */
function uiFile(dir, rel, backendEntry) {
  const parts = String(rel).split('/').filter(Boolean);
  if (!parts.length || parts.some((s) => s === '..' || s.startsWith('.') || s === 'node_modules')) return null;
  const clean = parts.join('/');
  if (clean === backendEntry) return null;
  const file = path.join(dir, ...parts);
  return file.startsWith(path.resolve(dir) + path.sep) ? file : null;
}

/**
 * What a station may load from the folder, for a node that carries its description inside itself (a Rust or C engine,
 * `describe-bundle.mjs`): every file the fingerprint covers except the backend entry, sorted by path.
 */
export function uiFiles(dir, { backendEntry = '' } = {}) {
  dir = path.resolve(dir);
  const entry = String(backendEntry).replace(/^\.\//, '');
  const out = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || (!rel && NOT_UI.has(e.name))) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && p !== entry) out.push(p);
    }
  };
  walk('');
  return out.sort();
}

/** A folder's whole description, as an engine embeds it: `{ info, manifest, files: [[path, bytes]] }`. */
export function bundle(dir, manifest, { id = manifest.id, backendEntry = '' } = {}) {
  const self = describe(dir, manifest, { id, backendEntry });
  return { info: self.info(), manifest: self.manifest(), files: uiFiles(dir, { backendEntry }).map((rel) => [rel, fs.readFileSync(path.join(dir, rel))]) };
}

export function describe(dir, manifest, { id, backendEntry = '' } = {}) {
  dir = path.resolve(dir);
  const entry = String(backendEntry).replace(/^\.\//, '');
  let hash = fingerprint(dir);
  let resolved = resolveManifest(dir, manifest);
  return {
    info: () => ({ contract: CONTRACT, id, version: manifest.version ?? '0.0.0', hash, kind: 'node', caps: ['ui'], urls: {} }),
    manifest: () => resolved,
    /** A UI file's bytes, or null. */
    file(rel) {
      const file = uiFile(dir, rel, entry);
      if (!file) return null;
      try {
        return fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
      } catch {
        return null;
      }
    },
    /** Reads the folder again (a development edit): true when the hash changed. */
    refresh() {
      const next = fingerprint(dir);
      if (next === hash) return false;
      hash = next;
      resolved = resolveManifest(dir, manifest);
      return true;
    },
  };
}

/**
 * Serves `<id>/@info`, `<id>/@manifest` and `<id>/@ui/**` at once; `up(instance)` then declares `node/<id>/<instance>`
 * (the node is ready; the token goes with the process).
 */
export function serveDescription(bus, id, self) {
  const notFound = (what) => Object.assign(new Error(`${what} not found`), { code: 'not-found' });
  const stops = [
    bus.serve(`${id}/@info`, () => self.info(), { reads: true }),
    bus.serve(`${id}/@manifest`, () => self.manifest(), { reads: true }),
    bus.serve(`${id}/@ui/**`, (_data, key) => {
      const rel = key.slice(`${id}/@ui/`.length);
      const bytes = self.file(rel);
      if (!bytes) throw notFound(rel);
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }),
  ];
  let release = null;
  return {
    up: (instance) => (release ??= bus.token(`node/${id}/${instance}`)),
    stop() {
      for (const stop of stops) stop();
      release?.();
    },
  };
}
