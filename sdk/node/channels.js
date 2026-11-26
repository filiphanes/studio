/**
 * Channels (ctx.channels): the named, operator-created units of an extension — media channels, OGraf
 * renderers, DMX universes, display windows. Each is one KV record `channel.<ext>.<id>` ({ name?, order?, …its
 * config }), persisted by the hub. Any client adds, edits or removes a channel by writing or deleting that key;
 * the backend brings it up or down. The channel's parameters live under `<ext>.<id>.…` (media.main.file), so
 * every channel of every extension is addressed the same way.
 *
 *   ctx.channels.watch((id, config | undefined, meta) => …) → off   current channels first (meta.initial);
 *                                        off.ready resolves once this listener has seen them
 *   await ctx.channels.ready()           the current channels are known (and delivered to the listeners so far)
 *   ctx.channels.get(id) → config        ctx.channels.list() → [[id, config]]
 *   await ctx.channels.put(id, config)   await ctx.channels.delete(id)
 *   await ctx.channels.seed(defaults) → [[id, config]]   write { id: config } entries when the extension has
 *                                        no channel yet and return the channels known afterwards
 *
 * Listeners run one at a time in KV order (an async listener finishes before the next change is handled), so
 * bringing a channel up and taking it down never interleave. A deleted channel takes its parameters with it:
 * once the listeners have run, every key under `<ext>.<id>.` is deleted — unless a listener kept the channel by
 * writing its record back (OGraf refuses to remove a renderer that still has sources).
 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createChannels({ id, kv, warn = console.warn }) {
  const prefix = `channel.${id}.`;
  const current = new Map();
  const listeners = new Set();
  let queue = Promise.resolve();
  let started = null;
  const check = (instanceId) => {
    if (!ID_RE.test(String(instanceId ?? ''))) throw new TypeError(`instance id must match ${ID_RE}`);
    return `${prefix}${instanceId}`;
  };
  const enqueue = (job) => {
    const done = queue.then(job).catch((err) => warn(`channels: ${err.message}`));
    queue = done;
    return done;
  };
  const call = async (fn, instanceId, value, meta) => {
    try {
      await fn(instanceId, value, meta);
    } catch (err) {
      warn(`channel ${instanceId}: ${err.message}`);
    }
  };
  /** A deleted channel's parameters go with it, unless a listener put the record back. */
  const purge = async (instanceId) => {
    if ((await kv.get(`${prefix}${instanceId}`)) !== undefined) return;
    const keys = await kv.keys(`${id}.${instanceId}.>`);
    await Promise.allSettled(keys.map((key) => kv.delete(key)));
  };
  const ready = () =>
    (started ??= new Promise((resolve) => {
      const off = kv.watch(`${prefix}*`, (key, value, meta) => {
        const instanceId = key.slice(prefix.length);
        if (value === undefined) current.delete(instanceId);
        else current.set(instanceId, value);
        const to = [...listeners]; // the listeners as of this change (a later watch() replays `current` itself)
        enqueue(async () => {
          for (const fn of to) if (listeners.has(fn)) await call(fn, instanceId, value, meta);
          if (value === undefined && !meta.initial) await purge(instanceId);
        });
      });
      Promise.resolve(off.ready).then(() => queue.then(resolve));
    }));
  return {
    key: check,
    ready,
    watch(fn) {
      let replayed;
      if (started) {
        const snapshot = [...current];
        replayed = enqueue(async () => {
          for (const [instanceId, value] of snapshot) if (listeners.has(fn)) await call(fn, instanceId, value, { initial: true });
        });
      }
      listeners.add(fn);
      replayed ??= ready();
      const off = () => listeners.delete(fn);
      off.ready = replayed.then(() => {});
      return off;
    },
    get: (instanceId) => current.get(instanceId),
    list: () => [...current],
    put: (instanceId, config) => kv.put(check(instanceId), config),
    delete: (instanceId) => kv.delete(check(instanceId)),
    /**
     * First run: write the defaults when the extension has no channel yet (never overwrites). Returns the
     * channels known afterwards, `[[id, config]]`: the existing records, or the defaults it wrote. A caller
     * during activate() cannot rely on the watch having delivered the new records yet.
     */
    async seed(defaults) {
      await ready();
      if (current.size) return [...current];
      const seeded = [];
      for (const [instanceId, config] of Object.entries(defaults ?? {})) {
        try {
          await kv.put(check(instanceId), config, { expect: 0 });
          seeded.push([instanceId, config]);
        } catch {
          /* a channel created by another client meanwhile: the watch reports it */
        }
      }
      return seeded;
    },
  };
}
