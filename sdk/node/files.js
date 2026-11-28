/**
 * ctx.files for Node extension backends: this extension's folder in the hub's file storage.
 *
 *   path(p)             where the file is on disk (read it directly, e.g. to scan a folder)
 *   url(p)              /files/<id>/<p>, for browsers and output pages
 *   put(p, body, opts)  write through the hub's /files API (string, ArrayBuffer or JSON-able object)
 *   remove(p)
 *   onChange(fn({ op, path }))   every change in this namespace (the event event.<id>.file)
 *
 * Writes and deletions go through the hub's /files API (public/files.js, the same client panels use), so the rules
 * live in one place, the hub: size limit, hidden names refused, and the event.<id>.file event.
 */
import path from 'node:path';
import { createFiles } from '../../public/files.js';

export function backendFiles(namespace, { root, hub, bus }) {
  const http = createFiles(namespace, { bus, base: hub });
  const dir = path.join(root, namespace);
  const segments = (rel = '') => {
    const segs = String(rel).replaceAll('\\', '/').split('/').filter((s) => s && s !== '.');
    if (segs.some((s) => s === '..' || s.startsWith('.'))) throw new Error('invalid path');
    return segs;
  };
  return Object.freeze({
    path: (rel) => path.join(dir, ...segments(rel)),
    url: (rel = '') => `/files/${namespace}/${segments(rel).map(encodeURIComponent).join('/')}`,
    put: (rel, body, opts) => http.put(rel, body, opts),
    remove: (rel) => http.remove(rel),
    onChange: (fn) => http.onChange(fn),
  });
}
