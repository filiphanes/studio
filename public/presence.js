/**
 * Layout presence for the shell.
 *
 * Each browser tab writes a plain KV record while it is connected:
 *
 *   presence.<layout id>.<client id>   "<the operator's name>"
 *
 * The name is the value, not a JSON wrapper. The KV message timestamp (the `updated` field in a watch
 * callback) is the heartbeat, so late joiners can show exactly who is on a layout and stale tabs can be
 * cleaned up without another key. Names live in localStorage; the client id is per tab (sessionStorage).
 */
const PREFIX = 'presence.';
const NAME_KEY = 'studio.name';
const CLIENT_KEY = 'studio.client';
const HEARTBEAT_MS = 5_000;
const STALE_MS = 20_000;
const CLEANUP_MS = 5_000;

const storageOf = (name) => {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
};
const local = storageOf('localStorage');
const session = storageOf('sessionStorage');

const cleanName = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);

const read = (storage, key) => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const write = (storage, key, value) => {
  try {
    storage?.setItem(key, value);
  } catch {
    /* private mode */
  }
};

const id = () => {
  const uuid = globalThis.crypto?.randomUUID?.();
  return (uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`).replace(/[^a-z0-9-]/gi, '');
};

export function createPresence({ bus, layout = '', name = read(local, NAME_KEY) ?? '', onChange = () => {} } = {}) {
  let currentLayout = String(layout ?? '');
  let currentName = cleanName(name);
  let clientId = read(session, CLIENT_KEY);
  if (!clientId) {
    clientId = id();
    write(session, CLIENT_KEY, clientId);
  }

  const entries = new Map(); // key → { key, id, layout, name, updated }
  const keyFor = (layoutId) => `${PREFIX}${layoutId}.${clientId}`;
  const now = () => (typeof bus.now === 'function' ? bus.now() : Date.now());
  let offWatch = null;
  let offStatus = null;
  let heartbeat = 0;
  let cleanupTimer = 0;
  let started = false;
  let queued = false;

  const emit = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      onChange();
    });
  };

  const put = () => {
    if (!started || !currentLayout) return;
    // The value is the name itself; an empty name is still a presence record ("unnamed").
    bus.kv.put(keyFor(currentLayout), currentName).catch(() => {});
  };

  const remove = (layoutId) => {
    if (!layoutId) return;
    bus.kv.delete(keyFor(layoutId)).catch(() => {});
  };

  const cleanStale = () => {
    const at = now();
    let changed = false;
    for (const [key, entry] of entries) {
      if (entry.id === clientId || at - entry.updated <= STALE_MS) continue;
      entries.delete(key);
      bus.kv.delete(key).catch(() => {});
      changed = true;
    }
    if (changed) emit();
  };

  const visibility = () => {
    if (globalThis.document?.visibilityState === 'visible') put();
  };

  const leave = () => remove(currentLayout);
  const restore = () => put();
  const storage = (event) => {
    if (event.key !== NAME_KEY) return;
    currentName = cleanName(event.newValue);
    put();
    emit();
  };

  return {
    get clientId() {
      return clientId;
    },
    get name() {
      return currentName;
    },
    get layout() {
      return currentLayout;
    },
    /** Who is on this layout, with this tab first. */
    list() {
      return [...entries.values()]
        .filter((entry) => entry.layout === currentLayout)
        .sort((a, b) => (a.id === clientId ? -1 : b.id === clientId ? 1 : a.name.localeCompare(b.name) || a.id.localeCompare(b.id)))
        .map((entry) => ({ ...entry, mine: entry.id === clientId }));
    },
    setName(value) {
      currentName = cleanName(value);
      write(local, NAME_KEY, currentName);
      put();
      emit();
    },
    setLayout(layoutId) {
      const next = String(layoutId ?? '');
      if (!next || next === currentLayout) return;
      const previous = currentLayout;
      currentLayout = next;
      remove(previous);
      put();
      emit();
    },
    start() {
      if (started) return;
      started = true;
      offWatch = bus.kv.watch('presence.>', (key, value, meta) => {
        const previous = entries.get(key);
        if (value === undefined) {
          entries.delete(key);
          emit();
          return;
        }
        const cut = key.lastIndexOf('.');
        const layoutId = key.slice(PREFIX.length, cut);
        const client = key.slice(cut + 1);
        if (!layoutId || !client) return;
        const name = String(value ?? '');
        entries.set(key, { key, id: client, layout: layoutId, name, updated: Number(meta?.updated) || now() });
        // Heartbeats update `updated` in place; only a name, layout or membership change redraws the header.
        if (!previous || previous.name !== name || previous.layout !== layoutId) emit();
      });
      offStatus = bus.on?.('status', (status) => status === 'online' && put()) ?? null;
      // Once the replay is in, drop names left behind by a tab that crashed or was closed hard.
      offWatch.ready?.then(() => {
        if (!started) return;
        cleanStale();
        put();
      });
      put();
      heartbeat = setInterval(put, HEARTBEAT_MS);
      cleanupTimer = setInterval(cleanStale, CLEANUP_MS);
      globalThis.document?.addEventListener('visibilitychange', visibility);
      globalThis.addEventListener?.('pagehide', leave);
      globalThis.addEventListener?.('beforeunload', leave);
      globalThis.addEventListener?.('pageshow', restore);
      globalThis.addEventListener?.('storage', storage);
      emit();
    },
    stop() {
      if (!started) return;
      started = false;
      clearInterval(heartbeat);
      clearInterval(cleanupTimer);
      offWatch?.();
      offStatus?.();
      globalThis.document?.removeEventListener('visibilitychange', visibility);
      globalThis.removeEventListener?.('pagehide', leave);
      globalThis.removeEventListener?.('beforeunload', leave);
      globalThis.removeEventListener?.('pageshow', restore);
      globalThis.removeEventListener?.('storage', storage);
      remove(currentLayout);
      entries.clear();
      emit();
    },
  };
}
