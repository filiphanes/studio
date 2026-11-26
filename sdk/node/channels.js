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
 * bringing a channel up and taking it down never interleave. The same pipeline as ctx.params checks a record
 * against the manifest's `channel.<id>.*` schema: a coercible one is corrected, an invalid one (or one whose
 * listener throws) is put back with `event.<id>.error` and a CAS restore, or removed when it never had a good
 * value. A deleted channel takes its parameters with it: once the listeners have run, every key under
 * `<ext>.<id>.` is deleted — unless a listener kept the channel by writing its record back (OGraf refuses to
 * remove a renderer that still has sources), and never when the deletion was rejected or restored.
 */
import { createValues } from './values.js';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createChannels({ id, kv, warn = console.warn, properties = {}, events, params }) {
  const prefix = `channel.${id}.`;
  // `params` is a createParams instance (or its values core): the helpers then share the manifest schema
  // entries, own-write echoes and CAS restores. A standalone caller passes `properties`/`events` instead.
  const state = params?.values ?? params ?? createValues({ id, kv, events, properties, warn });
  const report = events ?? state.events;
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
  const channels = () => state.entries(prefix);
  const call = async (fn, instanceId, value, meta) => {
    try {
      await fn(instanceId, value, meta);
      return true;
    } catch (err) {
      warn(`${prefix}${instanceId}: ${err.message}`);
      report?.error('error', err, { address: `${prefix}${instanceId}` });
      return false;
    }
  };
  /** A deleted channel's parameters go with it, unless a listener put the record back. */
  const purge = async (instanceId) => {
    if ((await kv.get(`${prefix}${instanceId}`)) !== undefined) return;
    const keys = await kv.keys(`${id}.${instanceId}.>`);
    await Promise.allSettled(keys.map((key) => kv.delete(key)));
  };
  async function apply(key, value, meta) {
    const instanceId = key.slice(prefix.length);
    const echo = await state.takeEcho(key, meta.revision, value === undefined);
    if (echo?.silent) return;
    const previous = state.get(key);
    if (value !== undefined) {
      const checked = await state.check(key, value, meta.revision);
      if (!checked.ok) return;
      value = checked.value;
    }
    state.commit(key, value);
    const full = { ...meta, key, initial: !!meta.initial, own: !!echo, deleted: value === undefined, previous };
    const to = [...listeners]; // the listeners as of this change (a later watch() replays the current channels itself)
    for (const fn of to) {
      if (!listeners.has(fn)) continue;
      if (await call(fn, instanceId, value, full)) continue;
      // A failed listener must not leave the channel at a record the backend could not take: put the previous
      // record back (or remove one that never had a valid value), silently. A deletion that was rejected is
      // not purged.
      if (!meta.initial) await state.restore(key, previous, meta.revision);
      return;
    }
    if (value === undefined && !meta.initial) await purge(instanceId);
  }
  const ready = () =>
    (started ??= new Promise((resolve) => {
      const off = kv.watch(`${prefix}*`, (key, value, meta) => {
        state.see(key, meta.revision);
        enqueue(() => apply(key, value, meta));
      });
      Promise.resolve(off.ready).then(() => queue.then(resolve));
    }));
  return {
    key: check,
    ready,
    watch(fn) {
      let replayed;
      if (started) {
        const snapshot = channels();
        replayed = enqueue(async () => {
          for (const [key, value] of snapshot) if (listeners.has(fn)) await call(fn, key.slice(prefix.length), value, { key, initial: true });
        });
      }
      listeners.add(fn);
      replayed ??= ready();
      const off = () => listeners.delete(fn);
      off.ready = replayed.then(() => {});
      return off;
    },
    get: (instanceId) => state.get(`${prefix}${instanceId}`),
    list: () => channels().map(([key, value]) => [key.slice(prefix.length), value]),
    // Owner writes go through the same pipeline as client writes, so their echoes are recognized by revision.
    put: (instanceId, config) => state.write(check(instanceId), config, false),
    delete: (instanceId) => state.write(check(instanceId), undefined, false),
    /**
     * First run: write the defaults when the extension has no channel yet (never overwrites). Returns the
     * channels known afterwards, `[[id, config]]`: the existing records, or the defaults it wrote. A caller
     * during activate() cannot rely on the watch having delivered the new records yet.
     */
    async seed(defaults) {
      await ready();
      // Read the bucket, not the applied cache: a record another client (or a previous seed) just wrote may
      // not have reached the watch queue yet.
      const existing = await kv.keys(`${prefix}*`);
      if (existing.length) {
        const known = await Promise.all(existing.map(async (key) => [key.slice(prefix.length), await kv.get(key)]));
        return known.filter(([, value]) => value !== undefined);
      }
      const seeded = [];
      for (const [instanceId, config] of Object.entries(defaults ?? {})) {
        try {
          await state.write(check(instanceId), config, false, false, 0);
          seeded.push([instanceId, config]);
        } catch {
          /* a channel created by another client meanwhile: the watch reports it */
        }
      }
      return seeded;
    },
  };
}
