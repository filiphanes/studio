/**
 * Browser client for the hub's file storage (import-mapped as `@studio/files`; `ctx.files` in panels).
 *
 *   const files = createFiles('my-extension', { bus });   // ctx.files is this, scoped to the panel's extension
 *   files.url('backgrounds/sunset.jpg')       → '/files/my-extension/backgrounds/sunset.jpg' (use in <img>, <video>, CSS)
 *   await files.list('backgrounds')           → [{ name, path, type:'file'|'dir', size, mtime, url }]
 *   await files.read('notes.txt')             → Uint8Array of the file's bytes
 *   await files.put('notes.txt', 'hello')     → { path, size, sha256, url }   (string, Blob/File, ArrayBuffer, or JSON-able object)
 *   await files.upload(fileInput.files[0], 'backgrounds')   → same, named after the File
 *   await files.remove('notes.txt')           (files or whole folders)
 *   await files.restore('notes.txt', trash)   a deleted one, back in its place: `trash` is in the reply of `remove`, for a day
 *   await files.rename('a/old.jpg', 'new.jpg') → { path, from, url }   a new name in the same folder (never moves it,
 *                                             never replaces an existing name)
 *   files.onChange(({ op, path, size }) => …) → unsubscribe; fires for writes from any client or backend
 *   files.in('shared')                        → the same API for another namespace ("shared" or another extension)
 *
 *   renamedUrl(value, ns, from, to)           → the address `value` has after a rename event, or null (see below)
 */
import { codeOfStatus, fail } from './codes.js';

const encodePath = (p = '') => String(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');

/**
 * What a stored file's address becomes when `from` was renamed to `to` in namespace `ns` (the paths of the
 * `event.<ns>.file` rename event): `value` names the file itself, or something inside a renamed folder. The address
 * may carry an origin, be encoded or not, and keep its query or hash. Null when `value` names neither.
 */
export function renamedUrl(value, ns, from, to) {
  if (typeof value !== 'string' || !from || !to) return null;
  const m = /^((?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]+)?(\/files\/[^?#]+)([?#].*)?$/i.exec(value.trim());
  if (!m) return null;
  let path;
  try {
    path = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  const old = `/files/${ns}/${from}`;
  if (path !== old && !path.startsWith(`${old}/`)) return null;
  return `${m[1] ?? ''}/files/${ns}/${encodePath(to + path.slice(old.length))}${m[3] ?? ''}`;
}

async function check(res) {
  if (res.ok) return res;
  let msg = `${res.status} ${res.statusText}`;
  try {
    msg = (await res.json()).error ?? msg;
  } catch {
    /* not JSON */
  }
  throw Object.assign(fail(codeOfStatus(res.status), msg), { status: res.status }); // the status too: 412 has no code
}

/**
 * `onEdit({ title, send })` is told of every rename and deletion, and how to take it back (public/undo.js `did`).
 */
export function createFiles(namespace, { bus = null, base = '', headers = {}, onEdit = null } = {}) {
  const url = (p = '') => `${base}/files/${namespace}/${encodePath(p)}`;
  // `headers` go with the changes (a backend's files token, sdk/node/files.js): never to another namespace (`in`).
  const change = async (method, p, body, more) => (await check(await fetch(url(p), { method, headers: { ...headers, ...(body && { 'content-type': 'application/json' }), ...more }, ...(body && { body: JSON.stringify(body) }) }))).json();
  const remove = (p, version) => change('DELETE', p, null, version && { 'if-match': version });
  const rename = (p, name) => change('PATCH', p, { name });
  const restore = (p, trash) => change('PATCH', p, { restore: trash });
  // Each names what takes it back, whose own reverse is the other one again.
  const nameOf = (p) => p.split('/').filter(Boolean).pop();
  const removed = (p, { trash }) => trash && { title: nameOf(p), send: async () => restored(p, await restore(p, trash)) };
  const restored = (p, { etag }) => ({ title: nameOf(p), send: async () => removed(p, await remove(p, etag)) });
  const renamed = ({ path, from }) => path !== from && { title: nameOf(path), send: async () => renamed(await rename(path, nameOf(from))) };
  const edited = (reply, action) => {
    if (action) onEdit?.(action);
    return reply;
  };
  const api = {
    namespace,
    url,
    async list(dir = '') {
      const res = await fetch(`${url(dir)}${dir ? '/' : ''}`, { cache: 'no-store' });
      return (await (await check(res)).json()).entries;
    },
    async read(p) {
      const res = await check(await fetch(url(p), { cache: 'no-store', headers }));
      return new Uint8Array(await res.arrayBuffer());
    },
    async put(p, body, { type } = {}) {
      const isRaw = typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
      const payload = isRaw ? body : JSON.stringify(body);
      const contentType = type || (body instanceof Blob && body.type) || (typeof body === 'string' ? 'text/plain; charset=utf-8' : isRaw ? 'application/octet-stream' : 'application/json');
      return (await check(await fetch(url(p), { method: 'PUT', body: payload, headers: { ...headers, 'content-type': contentType } }))).json();
    },
    upload: (file, dir = '') => api.put(dir ? `${dir.replace(/\/+$/, '')}/${file.name}` : file.name, file),
    remove: async (p) => {
      const reply = await remove(p);
      return edited(reply, removed(p, reply));
    },
    rename: async (p, name) => {
      const reply = await rename(p, name);
      return edited(reply, renamed(reply));
    },
    restore,
    /** fn({ op, path }) for every change in this namespace (the hub's event.<ns>.file event). */
    onChange: (fn) => (bus ? bus.subscribe(`event/${namespace}/file`, (e) => fn(e?.data ?? {})) : () => {}),
    in: (ns) => createFiles(ns, { bus, base, onEdit }),
  };
  return Object.freeze(api);
}
