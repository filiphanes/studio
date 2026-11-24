/**
 * Runtime cue-item registration for extension backends: writes KV cues.<ext>.<id>.
 *
 *   const cues = createCues(info, kv)
 *   await cues.register({ id, title, i18n?, icon?, address, match?, value?, order? })
 *   await cues.unregister(id)
 *   await cues.dispose()   // remove everything this process registered
 *
 * A cue item is one row in the Rundown Cue panel's Add menu. The record carries its own title (and
 * optional i18n) plus the write it creates: `address` is a bus subject or `$KV.<bucket>.<key>`, and
 * `match` (default: the address) is the bus pattern the item represents in existing cues. The key is
 * the identity. The hub clears cues.<ext>.* when the extension is disabled, removed or restarted; a
 * backend registers its cue items again on activate().
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createCues(info, kv) {
  const registered = new Set();
  const key = (id) => `cues.${info.id}.${id}`;
  const record = (def) => {
    const out = {};
    if (typeof def.title === 'string' && def.title) out.title = def.title;
    if (def.i18n && typeof def.i18n === 'object') out.i18n = def.i18n;
    if (typeof def.icon === 'string' && def.icon) out.icon = def.icon;
    out.address = def.address.trim();
    if (typeof def.match === 'string' && def.match) out.match = def.match;
    if ('value' in def) out.value = def.value;
    if (def.order != null && Number.isFinite(Number(def.order))) out.order = Number(def.order);
    return out;
  };

  return {
    /** Register (or replace) one cue item; resolves to the record written to KV. */
    async register(def) {
      if (!def || !ID_RE.test(String(def.id ?? ''))) {
        throw new TypeError(`cue id must match ${ID_RE}`);
      }
      if (typeof def.address !== 'string' || !def.address.trim()) {
        throw new TypeError('cue address is required');
      }
      const rec = record(def);
      await kv.put(key(def.id), rec);
      registered.add(def.id);
      return rec;
    },
    /** Remove one cue item from KV. */
    async unregister(id) {
      registered.delete(id);
      await kv.delete(key(id));
    },
    /** Remove every cue item this process registered (called on shutdown). */
    async dispose() {
      const ids = [...registered];
      registered.clear();
      await Promise.allSettled(ids.map((id) => kv.delete(key(id))));
    },
    /** The ids this process registered. */
    list: () => [...registered],
  };
}
