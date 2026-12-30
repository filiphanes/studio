/**
 * ctx.files for Node extension backends: this extension's folder in the hub's file storage.
 *
 *   path(p)             where the file is on disk (read it directly, e.g. to scan a folder)
 *   url(p)              /files/<id>/<p>, for browsers and output pages
 *   read(p)             the file's bytes, through the hub's /files API
 *   put(p, body, opts)  write through the hub's /files API (string, ArrayBuffer or JSON-able object)
 *   remove(p)           to the trash; the reply's `trash` is the id for
 *   restore(p, trash)   putting it back, for a day
 *   rename(p, name)     a new name in the same folder (the hub refuses a move or an existing name)
 *   list(dir)           [{ name, path, type, size, mtime, url }] of a folder, from every agent of the show
 *   onChange(fn({ op, path }))   every change in this namespace (the event event/<id>/file)
 *   in(ns)              the same for another namespace, with what the hub lets every client do there
 *
 * Writes and deletions go through the hub's /files API (public/files.js, the same client panels use), so the rules
 * live in one place, the hub: size limit, hidden names refused, and the event/<id>/file event. The backend sends
 * its files token (STUDIO_FILES_TOKEN), so it may rename and delete outside the folders its manifest opens to
 * every client (`files.managed`).
 */
import path from 'node:path';
import { createFiles } from '../../public/files.js';
import { pathOf } from '../../public/util.js';

export function backendFiles(namespace, { root, hub, bus, token = process.env.STUDIO_FILES_TOKEN }) {
  const http = createFiles(namespace, { bus, base: hub ?? '', headers: token ? { 'x-studio-files-token': token } : {} });
  const dir = path.join(root, namespace);
  const segments = (rel = '') => {
    const segs = String(rel).replaceAll('\\', '/').split('/').filter((s) => s && s !== '.');
    if (segs.some((s) => s === '..' || s.startsWith('.'))) throw new Error('invalid path');
    return segs;
  };
  return Object.freeze({
    path: (rel) => path.join(dir, ...segments(rel)),
    url: (rel = '') => `/files/${namespace}/${segments(rel).map(encodeURIComponent).join('/')}`,
    read: (rel) => http.read(rel),
    put: (rel, body, opts) => http.put(rel, body, opts),
    remove: (rel) => http.remove(rel),
    restore: (rel, trash) => http.restore(rel, trash),
    rename: (rel, name) => http.rename(rel, name),
    list: (rel) => http.list(rel),
    onChange: (fn) => http.onChange(fn),
    in: (ns) => backendFiles(ns, { root, hub, bus, token: null }),
  });
}

/**
 * A `/files/<ns>/…` URL (or a plain path) as a relative path under the files root: decoded, query and hash
 * dropped. Not validated; `null` when the URL's encoding is broken.
 */
export function filesUrlPath(file) {
  const s = String(file ?? '').trim();
  if (!s.startsWith('/files/')) return s;
  try {
    return decodeURIComponent(pathOf(s.slice('/files/'.length)));
  } catch {
    return null;
  }
}

/**
 * `filesUrlPath` validated as a path under the files root: non-empty, relative, no empty/`.`/`..` segment and
 * no Windows drive. Null when it is not one.
 */
export function filesRelative(file) {
  const rel = filesUrlPath(file);
  if (!rel) return null;
  const parts = rel.split(/[\\/]/);
  if (rel.startsWith('/') || /^[a-z]:/i.test(rel) || parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return rel;
}

/** The absolute path of `rel` under `root`; throws when it would escape the folder. */
export function resolveWithin(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, String(rel ?? ''));
  if (!abs.startsWith(base + path.sep)) throw new Error(`path ${JSON.stringify(rel)} is outside ${JSON.stringify(root)}`);
  return abs;
}

