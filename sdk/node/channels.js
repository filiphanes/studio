/**
 * Channels (ctx.channels): the named, operator-created units of an extension — media channels, OGraf
 * renderers, DMX universes. Each is one KV record `channel.<ext>.<id>` ({ name?, order?, …its config }),
 * persisted by the hub. Any client adds, edits or removes a channel by writing or deleting that key; the
 * backend brings it up or down. The channel's parameters live under `<ext>.<id>.…` (media.main.file), so
 * every channel of every extension is addressed the same way.
 *
 *   ctx.channels.watch((id, config | undefined, meta) => …) → off     current channels first (meta.initial)
 *   await ctx.channels.ready()           the current channels are known
 *   ctx.channels.get(id) → config        ctx.channels.list() → [[id, config]]
 *   await ctx.channels.put(id, config)   await ctx.channels.delete(id)
 *   await ctx.channels.seed(defaults)    write { id: config } entries when the extension has no channel yet
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createChannels({ id, kv, warn = console.warn }) {
  const prefix = `channel.${id}.`;
  const current = new Map();
  const listeners = new Set();
  let started = null;
  const check = (instanceId) => {
    if (!ID_RE.test(String(instanceId ?? ''))) throw new TypeError(`instance id must match ${ID_RE}`);
    return `${prefix}${instanceId}`;
  };
  const ready = () =>
    (started ??= new Promise((resolve) => {
      const off = kv.watch(`${prefix}*`, (key, value, meta) => {
        const instanceId = key.slice(prefix.length);
        if (value === undefined) current.delete(instanceId);
        else current.set(instanceId, value);
        for (const fn of listeners) {
          try {
            fn(instanceId, value, meta)?.catch?.((err) => warn(`instance ${instanceId}: ${err.message}`));
          } catch (err) {
            warn(`instance ${instanceId}: ${err.message}`);
          }
        }
      });
      Promise.resolve(off.ready).then(resolve);
    }));
  return {
    key: check,
    ready,
    watch(fn) {
      listeners.add(fn);
      if (started) for (const [instanceId, value] of current) queueMicrotask(() => listeners.has(fn) && fn(instanceId, value, { initial: true }));
      ready();
      return () => listeners.delete(fn);
    },
    get: (instanceId) => current.get(instanceId),
    list: () => [...current],
    put: (instanceId, config) => kv.put(check(instanceId), config),
    delete: (instanceId) => kv.delete(check(instanceId)),
    /** First run: write the defaults when the extension has no channel yet (never overwrites). */
    async seed(defaults) {
      await ready();
      if (current.size) return false;
      for (const [instanceId, config] of Object.entries(defaults ?? {})) await kv.put(check(instanceId), config, { expect: 0 }).catch(() => {});
      return true;
    },
  };
}
