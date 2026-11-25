/**
 * Runtime cue-item registration for extension backends: writes KV cue.<ext>.<id>.
 *
 *   const cues = createCues(info, kv)
 *   await cues.register({ id, title, i18n?, icon?, address, value?, match?, order? })
 *   await cues.register({ id, title, …, effects: [{ address, value }, …], match? })   several effects at once
 *   await cues.unregister(id)
 *   await cues.dispose()   // remove everything this process registered
 *
 * A cue item is one row in the Rundown Cue panel's Add menu: the effect(s) it inserts into a cue. An effect is
 * an address and a value, in one grammar for every extension:
 *
 *   <key>                   set a parameter: a KV write (lyrics.index 3, media.main.file "clip.mp4") — the default
 *   $action.<ext>.<id>      run an operator action (a request; value is its argument): $action.lyrics.next
 *   $bus.<subject>          publish a message (for listeners outside the studio's state model)
 *
 * `match` (default: the first address) is the address pattern the item represents in existing cues, for their
 * icon and title. The key is the identity. The hub clears cue.<ext>.* when the extension is disabled, removed
 * or restarted; a backend registers its cue items again on activate().
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const effectOf = (e) => {
  if (!e || typeof e.address !== 'string' || !e.address.trim()) throw new TypeError('a cue effect needs an address');
  return 'value' in e ? { address: e.address.trim(), value: e.value } : { address: e.address.trim() };
};

export function createCues(info, kv) {
  const registered = new Set();
  const key = (id) => `cue.${info.id}.${id}`;
  const record = (def) => {
    const out = {};
    if (typeof def.title === 'string' && def.title) out.title = def.title;
    if (def.i18n && typeof def.i18n === 'object') out.i18n = def.i18n;
    if (typeof def.icon === 'string' && def.icon) out.icon = def.icon;
    if (Array.isArray(def.effects)) {
      out.effects = def.effects.map(effectOf);
      if (!out.effects.length) throw new TypeError('cue effects must not be empty');
      out.address = out.effects[0].address;
    } else Object.assign(out, effectOf(def));
    if (typeof def.match === 'string' && def.match) out.match = def.match;
    if (def.order != null && Number.isFinite(Number(def.order))) out.order = Number(def.order);
    return out;
  };

  return {
    /** Register (or replace) one cue item; resolves to the record written to KV. */
    async register(def) {
      if (!def || !ID_RE.test(String(def.id ?? ''))) {
        throw new TypeError(`cue id must match ${ID_RE}`);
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
