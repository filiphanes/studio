/**
 * Browser client for the hub's file storage (import-mapped as `@studio/files`; `ctx.files` in panels).
 *
 *   const files = createFiles('my-extension', { bus });   // ctx.files is this, scoped to the panel's extension
 *   files.url('backgrounds/sunset.jpg')       → '/files/my-extension/backgrounds/sunset.jpg' (use in <img>, <video>, CSS)
 *   await files.list('backgrounds')           → [{ name, path, type:'file'|'dir', size, mtime, url }]
 *   await files.put('notes.txt', 'hello')     → { path, size, sha256, url }   (string, Blob/File, ArrayBuffer, or JSON-able object)
 *   await files.upload(fileInput.files[0], 'backgrounds')   → same, named after the File
 *   await files.text('notes.txt') / files.json('cfg.json') / files.get('a.bin') (a Response)
 *   await files.remove('notes.txt')           (files or whole folders)
 *   files.onChange(({ op, path, size }) => …) → unsubscribe; fires for writes from any client or backend
 *   files.in('shared')                        → the same API for another namespace ("shared" or another extension)
 */
export const VERSION = '1.0.0';

const encodePath = (p = '') => String(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');

async function check(res) {
  if (res.ok) return res;
  let msg = `${res.status} ${res.statusText}`;
  try {
    msg = (await res.json()).error ?? msg;
  } catch {
    /* not JSON */
  }
  throw Object.assign(new Error(msg), { status: res.status });
}

export function createFiles(namespace, { bus = null, base = '' } = {}) {
  const url = (p = '') => `${base}/files/${namespace}/${encodePath(p)}`;
  const api = {
    namespace,
    url,
    async list(dir = '') {
      const res = await fetch(`${url(dir)}${dir ? '/' : ''}`, { cache: 'no-store' });
      return (await (await check(res)).json()).entries;
    },
    get: async (p, init) => check(await fetch(url(p), { cache: 'no-cache', ...init })),
    text: async (p) => (await api.get(p)).text(),
    json: async (p) => (await api.get(p)).json(),
    async put(p, body, { type } = {}) {
      const isRaw = typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
      const payload = isRaw ? body : JSON.stringify(body);
      const contentType = type || (body instanceof Blob && body.type) || (typeof body === 'string' ? 'text/plain; charset=utf-8' : isRaw ? 'application/octet-stream' : 'application/json');
      return (await check(await fetch(url(p), { method: 'PUT', body: payload, headers: { 'content-type': contentType } }))).json();
    },
    upload: (file, dir = '') => api.put(dir ? `${dir.replace(/\/+$/, '')}/${file.name}` : file.name, file),
    remove: async (p) => (await check(await fetch(url(p), { method: 'DELETE' }))).json(),
    /** fn({ op, path }) for every change in this namespace (the hub's event.<ns>.file event). */
    onChange: (fn) => (bus ? bus.subscribe(`event.${namespace}.file`, (e) => fn(e?.data ?? {})) : () => {}),
    in: (ns) => createFiles(ns, { bus, base }),
  };
  return Object.freeze(api);
}
