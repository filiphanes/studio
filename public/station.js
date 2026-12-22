/**
 * Station identity: the browser profile a panel runs in, shared by every tab of one browser.
 *
 * `studio.station` is a random UUID (dashes kept) that survives reloads and is the same in two tabs, so a
 * per-station record (`<ext>.<thing>.<station>`) follows the operator rather than the tab.
 * `studio.name` is the operator name the shell's presence already uses. `studio.roles` is what the operator does here
 * (ROLES, any number of them: one person may run sound and lights); messages can be sent to a role. Storage access is wrapped: private
 * mode may throw, and then one id lives in this module for the page.
 */
const ID_KEY = 'studio.station';
const NAME_KEY = 'studio.name';
const ROLES_KEY = 'studio.roles';
/** The roles an operator can take, in the order they are listed; their titles are `role.<id>` in public/locales. */
export const ROLES = Object.freeze(['director', 'lyrics', 'sound', 'lights', 'camera', 'video', 'stage']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

let memoryId = null;

const storage = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

const read = (key) => {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

const write = (key, value) => {
  try {
    storage()?.setItem(key, value);
  } catch {
    /* private mode */
  }
};

const makeId = () => {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

/** The station id (`[A-Za-z0-9_-]{1,64}`): stable across reloads and shared by this browser's tabs. */
export function stationId() {
  const stored = read(ID_KEY);
  if (stored && ID_RE.test(stored)) return stored;
  if (memoryId) return memoryId;
  memoryId = makeId().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'station';
  write(ID_KEY, memoryId);
  return memoryId;
}

/** The operator name from `studio.name`, trimmed (empty when unset). */
export function stationName() {
  return String(read(NAME_KEY) ?? '').trim();
}

/** Known roles only, each once, in the order of ROLES. */
export const cleanRoles = (list) => ROLES.filter((role) => list.includes(role));

let memoryRoles = [];
const roleListeners = new Set();

/** The roles this station's operator has. */
export function stationRoles() {
  const stored = read(ROLES_KEY);
  return stored === null ? memoryRoles : cleanRoles(stored.split(','));
}

export function setStationRoles(list) {
  memoryRoles = cleanRoles(list);
  write(ROLES_KEY, memoryRoles.join(','));
  for (const fn of roleListeners) fn();
}

/** fn() when the roles change, here or in another tab of this browser. Returns the disposer. */
export function onStationRoles(fn) {
  const storage = (e) => e.key === ROLES_KEY && fn();
  roleListeners.add(fn);
  globalThis.addEventListener?.('storage', storage);
  return () => {
    roleListeners.delete(fn);
    globalThis.removeEventListener?.('storage', storage);
  };
}
