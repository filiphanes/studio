/**
 * Key expression rules for JavaScript (the browser bus client, panels, Node backends). The Rust core has the same
 * rules in core/src/keyexpr.rs, checked against the same cases.
 *
 *   chunks are separated by "/"; in patterns "*" matches exactly one chunk and "**" zero or more chunks
 *   (Zenoh's semantics). `$`, `?` and `#` are never part of a key (Zenoh reserves them).
 *
 *   A chunk that starts with "@" is verbatim (Zenoh 1.x): only the same chunk matches it, and neither "*" nor
 *   "**" ever does. `lyrics/**` therefore never matches `lyrics/@search`, while `playout/*\/@meter` matches
 *   `playout/main/@meter`. This is how a key says it is not state (docs/MESH.md "Rule 2"): a storage, a watch or
 *   a wildcard subscription on an extension's keys never sees its services, commands or streams.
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

/** Whether a chunk is verbatim: it starts with "@", and only the same chunk matches it. */
export const isVerbatim = (chunk) => chunk.charCodeAt(0) === 64; // '@'

/** Whether a key or pattern has a verbatim chunk (`lyrics/@search`, `playout/main/@meter`). */
export const hasVerbatim = (s) => s.includes('@') && chunks(s).some(isVerbatim);

function matchChunks(p, pi, k, ki) {
  for (; pi < p.length; pi++, ki++) {
    const c = p[pi];
    if (c === '**') {
      // "**" spans any run of chunks up to the first verbatim one, never across it.
      for (let i = ki; i <= k.length; i++) {
        if (matchChunks(p, pi + 1, k, i)) return true;
        if (i < k.length && isVerbatim(k[i])) return false;
      }
      return false;
    }
    if (ki >= k.length) return false;
    if (c === '*' ? isVerbatim(k[ki]) : c !== k[ki]) return false;
  }
  return ki === k.length;
}

/** Whether a valid pattern matches a key. */
export function matchKey(pattern, key) {
  if (pattern === key) return true;
  if (pattern === '**') return !hasVerbatim(key);
  return matchChunks(chunks(pattern), 0, chunks(key), 0);
}

function meetChunks(a, i, b, j) {
  while (true) {
    const ai = i < a.length ? a[i] : undefined;
    const bj = j < b.length ? b[j] : undefined;
    // "**" may take the other side's next chunk unless that chunk is verbatim.
    if (ai === '**') return meetChunks(a, i + 1, b, j) || (bj !== undefined && !isVerbatim(bj) && meetChunks(a, i, b, j + 1));
    if (bj === '**') return meetChunks(a, i, b, j + 1) || (ai !== undefined && !isVerbatim(ai) && meetChunks(a, i + 1, b, j));
    if (ai === undefined || bj === undefined) return ai === bj;
    if (ai !== bj) {
      if (ai === '*') {
        if (isVerbatim(bj)) return false;
      } else if (bj === '*') {
        if (isVerbatim(ai)) return false;
      } else return false;
    }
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
  if (a === b) return true;
  if (a === '**') return !hasVerbatim(b);
  if (b === '**') return !hasVerbatim(a);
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

/** Chunks of letters, digits and - _ = . (core/src/keyexpr.rs is_key_chunk). */
const KV_KEY = /^[\w=.-]{1,255}(?:\/[\w=.-]{1,255})*$/;

/**
 * A key that a storage keeps: every chunk is in the KV alphabet. A stream or a service may use more (`osc/@in/…`); a
 * record under a key with another character would be there until the hub restarts, and be gone after it.
 */
export const isValidKvKey = (key) => isValidKey(key) && KV_KEY.test(key);

/**
 * The roots of the bus's own keys (docs/MESH.md "Rule 2"): requests, events, presence, the clock, discovery and
 * the hub's services. Nothing under them is stored; everything else outside a verbatim chunk is state.
 */
const BUS_ROOTS = new Set(['set', 'event', 'node', 'lead', 'run', 'clock', 'presence', 'svc', 'hub', 'command', 'kv']);

/**
 * What a key names: 'command' (an extension's command, `<ext>/@command/<id>`), 'bus' (a service, a stream or
 * any other key with a verbatim chunk, or a key under one of the bus's own roots) or 'kv' (state: stored by its
 * domain's storage, read with kv.watch and changed with kv.put).
 */
export const keyKind = (key) => (isCommandKey(key) ? 'command' : hasVerbatim(key) || BUS_ROOTS.has(chunks(key)[0]) ? 'bus' : 'kv');

/** Whether a key is state: a key kv.put, kv.watch and the storages accept. */
export const isStateKey = (key) => keyKind(key) === 'kv';

/**
 * The KV roots of documents (docs/MESH.md "Rule 1"): records with no owner process (layouts, key overrides,
 * configuration, timers, the palette, and the hub's own `ext/<id>` records). They are put directly and the latest
 * write wins; the consumer validates on read.
 */
const DOCUMENT_ROOTS = new Set(['layout', 'keymap', 'config', 'timer', 'palette', 'ext']);

/**
 * The core's state domains, each held by its own storage (core/src/router.rs CORE_DOMAINS); every extension's
 * id is a domain too. A reader of all state watches each domain (`<domain>/**`), never `**`.
 */
export const CORE_DOMAINS = ['layout', 'keymap', 'config', 'channel', 'playback', 'held', 'timer', 'palette', 'ext', 'catalog'];
/** The core domains whose keys an extension owns, the one of the second chunk (docs/MESH.md "Rule 1", "Held values"). */
const OWNED_ROOTS = new Set(['channel', 'playback', 'held']);

/**
 * The extension that owns a KV key, or null for a document: `<ext>` for `<ext>/…`, for its channels
 * `channel/<ext>/…`, the playbacks it started `playback/<ext>/…` and what is held of its keys `held/<ext>/…`. Only the owner writes the key; every other client changes it with a request on
 * `set/<key>` (setKey), which the owner validates, applies, writes and answers.
 */
export function ownerOf(key) {
  const c = chunks(key);
  if (OWNED_ROOTS.has(c[0])) return c.length > 2 ? c[1] : null;
  return DOCUMENT_ROOTS.has(c[0]) ? null : c[0];
}

/** The request key that changes an owned KV key (`lyrics/index` → `set/lyrics/index`). */
export const setKey = (key) => `set/${key}`;

/** The owned KV key a `set/…` request names, or null (`set/lyrics/index` → `lyrics/index`). */
export const keyOfSet = (key) => (key.startsWith('set/') ? key.slice(4) : null);

/**
 * The stream on which a field of a record follows another value: `<record's key>/@follow/<field>`. Its owner uses what
 * comes there in place of the stored value, which stays as it is, until the key is deleted (docs/extensions.md "Followed fields").
 */
export const followKey = (key, field) => `${key}/@follow/${field}`;

/** Whether a key is that of a followed field. */
export const isFollowKey = (key) => key.includes('/@follow/');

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
 * `lyrics.next`), and the backend answers on `<extension>/@command/<command>` (a verbatim chunk: no watch or
 * storage on the extension's keys ever reaches it).
 */
export function commandKey(id) {
  const s = String(id);
  const dot = s.indexOf('.');
  return dot < 0 ? `${s}/@command` : `${s.slice(0, dot)}/@command/${s.slice(dot + 1)}`;
}

/** Whether a key is a command's (`lyrics/@command/next`). */
export const isCommandKey = (key) => {
  const c = chunks(key);
  return c.length === 3 && c[1] === '@command';
};

/** The command id a command key names (`lyrics/@command/next` → `lyrics.next`), or null. */
export const commandIdOf = (key) => (isCommandKey(key) ? `${chunks(key)[0]}.${chunks(key)[2]}` : null);
