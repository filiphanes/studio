/**
 * Key expression rules for JavaScript (the browser bus client, panels, Node backends). The Rust core has the same
 * rules in core/src/keyexpr.rs, checked against the same cases.
 *
 *   chunks are separated by "/"; in patterns "*" matches exactly one chunk and "**" zero or more chunks
 *   (Zenoh's semantics). `$`, `?` and `#` are never part of a key (Zenoh reserves them).
 */
const chunkCache = new Map();

export function chunks(s) {
  let t = chunkCache.get(s);
  if (!t) {
    if (chunkCache.size > 10_000) chunkCache.clear();
    t = s.split('/');
    chunkCache.set(s, t);
  }
  return t;
}

function matchChunks(p, pi, k, ki) {
  for (; pi < p.length; pi++, ki++) {
    const c = p[pi];
    if (c === '**') {
      if (pi === p.length - 1) return true;
      for (let i = ki; i <= k.length; i++) if (matchChunks(p, pi + 1, k, i)) return true;
      return false;
    }
    if (ki >= k.length || (c !== '*' && c !== k[ki])) return false;
  }
  return ki === k.length;
}

/** Whether a valid pattern matches a key. */
export function matchKey(pattern, key) {
  if (pattern === key || pattern === '**') return true;
  return matchChunks(chunks(pattern), 0, chunks(key), 0);
}

function meetChunks(a, i, b, j) {
  while (true) {
    const ai = i < a.length ? a[i] : undefined;
    const bj = j < b.length ? b[j] : undefined;
    if (ai === '**') return meetChunks(a, i + 1, b, j) || (bj !== undefined && meetChunks(a, i, b, j + 1));
    if (bj === '**') return meetChunks(a, i, b, j + 1) || (ai !== undefined && meetChunks(a, i + 1, b, j));
    if (ai === undefined || bj === undefined) return ai === bj;
    if (ai !== bj && ai !== '*' && bj !== '*') return false;
    i++;
    j++;
  }
}

/**
 * Whether two valid patterns have a key in common; both may hold wildcards ("a/*\/c" and "a/b/**" do). Zenoh routes
 * by intersection; the Node SDK's native client uses it to deliver its own puts, queries and tokens locally. JS
 * only: the core leaves routing to the router.
 */
export function intersects(a, b) {
  if (a === b || a === '**' || b === '**') return true;
  if (!a.includes('*') && !b.includes('*')) return false;
  return meetChunks(chunks(a), 0, chunks(b), 0);
}

/**
 * A valid key, or (with `wildcards`) pattern: non-empty chunks without whitespace or reserved characters, "*"
 * and "**" only as whole chunks, never "**\/**".
 */
export function isValidKey(s, wildcards = false) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 1024) return false;
  const parts = chunks(s);
  let prevDouble = false;
  for (const t of parts) {
    if (!t || /[\s$?#]/.test(t)) return false;
    if (t.includes('*')) {
      if (!wildcards || (t !== '*' && t !== '**') || (t === '**' && prevDouble)) return false;
    }
    prevDouble = t === '**';
  }
  return true;
}

/**
 * What a wire key names: 'kv' (stored state, the router's storage under kv/), 'command' (an extension's command,
 * a queryable under command/) or 'bus' (anything else: a publication or another queryable).
 */
export const keyKind = (key) => (key.startsWith('kv/') ? 'kv' : key.startsWith('command/') ? 'command' : 'bus');

/** The KV key of a wire key (`kv/lyrics/index` → `lyrics/index`), or null outside the KV subtree. */
export const kvKeyOf = (key) => (key.startsWith('kv/') ? key.slice(3) : null);

/** The wire key of a KV key (`lyrics/index` → `kv/lyrics/index`). */
export const kvWire = (key) => `kv/${key}`;

/**
 * The KV roots of documents (docs/MESH.md "Rule 1"): records with no owner process (layouts, key overrides,
 * configuration, timers, the palette, and the hub's own `ext/<id>` records). They are put directly and the latest
 * write wins; the consumer validates on read.
 */
const DOCUMENT_ROOTS = new Set(['layout', 'keymap', 'config', 'timer', 'palette', 'ext']);

/**
 * The extension that owns a KV key, or null for a document: `<ext>` for `<ext>/…` and for its channels
 * `channel/<ext>/…`. Only the owner writes the key; every other client changes it with a request on
 * `set/<key>` (setKey), which the owner validates, applies, writes and answers.
 */
export function ownerOf(key) {
  const c = chunks(key);
  if (c[0] === 'channel') return c.length > 2 ? c[1] : null;
  return DOCUMENT_ROOTS.has(c[0]) ? null : c[0];
}

/** The request key that changes an owned KV key (`lyrics/index` → `set/lyrics/index`). */
export const setKey = (key) => `set/${key}`;

/** The owned KV key a `set/…` request names, or null (`set/lyrics/index` → `lyrics/index`). */
export const keyOfSet = (key) => (key.startsWith('set/') ? key.slice(4) : null);

/**
 * A stable id from a display name: lower-case ASCII words joined by dashes, with `-2`, `-3`… when `taken`
 * already uses it. `max` bounds the length, `fallback` is used for an empty slug, and `numericPrefix` keeps a
 * purely numeric result from reading like a layer number (`2024` → `layer-2024`).
 */
export function idFrom(name, taken = [], { max = 64, fallback = 'id', numericPrefix = '' } = {}) {
  let base = String(name ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  if (!base) base = fallback;
  if (numericPrefix && /^\d+$/.test(base)) base = `${numericPrefix}-${base}`;
  const used = taken instanceof Set ? taken : new Set(taken ?? []);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const id = `${base.slice(0, max - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (!used.has(id)) return id;
  }
}

/**
 * The bus key a command is served on: command ids are `<extension>.<command>` (the registry's names, like
 * `lyrics.next`), and the backend answers on `command/<extension>/<command>`.
 */
export function commandKey(id) {
  const s = String(id);
  const dot = s.indexOf('.');
  return dot < 0 ? `command/${s}` : `command/${s.slice(0, dot)}/${s.slice(dot + 1)}`;
}
