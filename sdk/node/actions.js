/**
 * Runtime action registration for extension backends: writes KV actions.<ext>.<id>.
 *
 *   const actions = createActions(info, kv)
 *   await actions.register({ id, keys, scope })   // the key is the action: { keys?, scope? }
 *   await actions.unregister(id)
 *   await actions.dispose()   // unregister everything this process registered
 *
 * The value is only the browser metadata that is not static: the default shortcut keys and, for
 * panel-scoped actions, the scope. Titles and descriptions are locale keys `actions.<ext>.<id>`
 * and `actions.<ext>.<id>.description` in the extension's locales/<lang>.json, so KV does not grow
 * with the number of languages.
 *
 * Execution is the backend's: subscribe to `actions.<ext>.<id>` (the same string as the KV key) and
 * do the work there. The shell publishes that subject when the action runs and no panel handles it.
 * The hub clears actions.<ext>.* when the extension is disabled, removed or restarted; a backend
 * registers its actions again on activate().
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createActions(info, kv) {
  const registered = new Set();
  const key = (id) => `actions.${info.id}.${id}`;
  const record = (def) => {
    const out = {};
    const keys = Array.isArray(def.keys) ? def.keys.map((k) => String(k).toLowerCase()).filter(Boolean) : [];
    if (keys.length) out.keys = keys;
    if (def.scope === 'panel') out.scope = 'panel';
    return out;
  };

  return {
    /** Register (or replace) one action; resolves to the record written to KV. */
    async register(def) {
      if (!def || !ID_RE.test(String(def.id ?? ''))) {
        throw new TypeError(`action id must match ${ID_RE}`);
      }
      const rec = record(def);
      await kv.put(key(def.id), rec);
      registered.add(def.id);
      return rec;
    },
    /** Remove one action from KV. */
    async unregister(id) {
      registered.delete(id);
      await kv.delete(key(id));
    },
    /** Remove every action this process registered (called on shutdown). */
    async dispose() {
      const ids = [...registered];
      registered.clear();
      await Promise.allSettled(ids.map((id) => kv.delete(key(id))));
    },
    /** The ids this process registered. */
    list: () => [...registered],
  };
}
