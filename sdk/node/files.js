/**
 * ctx.files for Node extension backends: this extension's folder in the hub's file storage.
 *
 *   dir, path(p)        where the files are on disk (read them directly, e.g. to scan a folder)
 *   url(p)              /files/<id>/<p>, for browsers and output pages
 *   list(dir), read(p, encoding?), write(p, data), remove(p)
 *   onChange(fn({ op, path }))   every change in this namespace (the event event.<id>.file)
 *
 * Writes, listings and deletions go through the hub's /files API (public/files.js, the same client panels use), so
 * the rules live in one place, the hub: atomic writes, size limit, hidden names refused, and the
 * event.<id>.file event. Reads go straight to disk (`read`), since a backend is on the hub machine; `data` is a
 * string, Buffer/typed array, a JSON-able object, or a readable stream.
 */
import fsp from 'node:fs/promises';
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
    namespace,
    dir,
    path: (rel) => path.join(dir, ...segments(rel)),
    url: (rel = '') => `/files/${namespace}/${segments(rel).map(encodeURIComponent).join('/')}`,
    list: (d = '') => http.list(d),
    async read(rel, encoding) {
      try {
        return await fsp.readFile(path.join(dir, ...segments(rel)), encoding || null);
      } catch (err) {
        if (err.code === 'ENOENT') throw Object.assign(new Error('not found'), { status: 404 });
        throw err;
      }
    },
    async write(rel, data) {
      if (data && typeof data[Symbol.asyncIterator] === 'function' && !ArrayBuffer.isView(data)) {
        const chunks = [];
        for await (const c of data) chunks.push(Buffer.from(c));
        data = Buffer.concat(chunks);
      }
      return http.put(rel, data);
    },
    remove: (rel) => http.remove(rel),
    onChange: (fn) => http.onChange(fn),
  });
}
