/**
 * Layout presence for the shell.
 *
 * Each browser tab holds a Zenoh liveliness token while it is connected:
 *
 *   presence/<layout id>/<client id>/~<the operator's name, URI-encoded>/~<their roles, comma-separated>
 *
 * The router drops a token the moment its tab disconnects (closed, crashed, offline), so the list needs no
 * heartbeats and no cleanup; a rename, a role change or a layout switch replaces the token. Names live in localStorage; the
 * client id is per tab (sessionStorage).
 */
import { hubNow } from './util.js';
import { cleanRoles, onStationRoles, stationRoles } from './station.js';

const PREFIX = 'presence/';
const NAME_KEY = 'studio.name';
const CLIENT_KEY = 'studio.client';

const storageOf = (name) => {
  try {
    return window[name] ?? null;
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
  const uuid = crypto.randomUUID?.();
  return (uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`).replace(/[^a-z0-9-]/gi, '');
};

/** presence/<layout>/<client>/~<name>/~<roles> → { layout, id, name, roles }, or null for another shape. */
export function parsePresenceKey(key) {
  const parts = key.split('/');
  if (parts.length !== 5 || parts[0] !== 'presence' || !parts[3].startsWith('~') || !parts[4].startsWith('~')) return null;
  let name;
  try {
    name = decodeURIComponent(parts[3].slice(1));
  } catch {
    name = parts[3].slice(1);
  }
  return { layout: parts[1], id: parts[2], name, roles: cleanRoles(parts[4].slice(1).split(',')) };
}

// encodeURIComponent leaves `*` as it is, and a `*` inside a key chunk is not a valid Zenoh key ("Ann *").
const encodeName = (name) => encodeURIComponent(name).replace(/\*/g, '%2A');
export const presenceKey = (layout, client, name, roles = []) => `${PREFIX}${layout}/${client}/~${encodeName(name)}/~${roles.join(',')}`;

/**
 * Who does what in the whole show, on any layout: fn(Map role → names of the other operators who have it), now and
 * after every change. This tab is left out. Returns the disposer.
 */
export function followRoles(bus, fn) {
  const me = read(session, CLIENT_KEY);
  const online = new Map(); // token key → { name, roles }
  let queued = false;
  let stopped = false;
  const emit = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (stopped) return;
      const out = new Map();
      for (const { name, roles } of online.values()) for (const role of roles) out.set(role, [...(out.get(role) ?? []), name]);
      fn(out);
    });
  };
  const off = bus.alive(`${PREFIX}**`, (key, alive) => {
    const p = alive ? parsePresenceKey(key) : null;
    if (p && p.id !== me) online.set(key, p);
    else if (!online.delete(key)) return;
    emit();
  });
  emit();
  return () => {
    stopped = true;
    off();
  };
}

export function createPresence({ bus, layout = '', name = read(local, NAME_KEY) ?? '', onChange = () => {} } = {}) {
  let currentLayout = String(layout ?? '');
  let currentName = cleanName(name);
  let clientId = read(session, CLIENT_KEY);
  if (!clientId) {
    clientId = id();
    write(session, CLIENT_KEY, clientId);
  }

  const entries = new Map(); // token key → { key, id, layout, name, roles, updated }
  const now = () => hubNow(bus);
  let started = false;
  let queued = false;
  let token = null; // { key, undeclare }

  const emit = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      onChange();
    });
  };

  /** Hold the token for the current layout and name (an empty name is still a presence: "unnamed"). */
  const declare = () => {
    const key = started && currentLayout ? presenceKey(currentLayout, clientId, currentName, stationRoles()) : null;
    if (token?.key === key) return;
    token?.undeclare();
    token = null;
    if (!key) return;
    try {
      token = { key, undeclare: bus.token(key) };
    } catch (err) {
      // Presence is a convenience: a key it cannot hold (an odd layout id) must not take the shell down.
      console.warn(`[presence] ${err?.message ?? err}`);
    }
  };

  const storage = (event) => {
    if (event.key !== NAME_KEY) return;
    currentName = cleanName(event.newValue);
    declare();
    emit();
  };

  return {
    get name() {
      return currentName;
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
      declare();
      emit();
    },
    setLayout(layoutId) {
      const next = String(layoutId ?? '');
      if (!next || next === currentLayout) return;
      currentLayout = next;
      declare();
      emit();
    },
    start() {
      if (started) return;
      started = true;
      bus.alive(`${PREFIX}**`, (key, alive) => {
        if (!alive) {
          if (entries.delete(key)) emit();
          return;
        }
        const p = parsePresenceKey(key);
        if (!p || !p.layout || !p.id) return;
        entries.set(key, { key, id: p.id, layout: p.layout, name: p.name, roles: p.roles, updated: now() });
        emit();
      });
      declare();
      addEventListener('storage', storage);
      onStationRoles(() => (declare(), emit()));
      emit();
    },
  };
}
