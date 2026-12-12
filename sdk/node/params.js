/**
 * Parameters (ctx.params): an extension's state as KV keys under its own id. Any client writes a key; the
 * owning backend applies it, and a write is a take (also a repeated value).
 *
 *   ctx.params.on(pattern, async (value, meta) => …) → off
 *       meta: { key, revision, initial, own, deleted, previous }
 *   ctx.params.set(key, value, { latest }) → revision     delete(key) · get(key) · start()
 *
 * Handlers run one at a time in KV order. A value is checked against the manifest property schema: a
 * coercible write is corrected, an invalid one is reverted with `event/<id>/error`; a read-only property
 * accepts only the owner. Keys without a handler are cached for `get`.
 * The state model and validation rules: docs/extensions.md "Bus & KV" and "The extension model".
 */
import { matchKey } from '../../public/keyexpr.js';
import { createValues } from './values.js';

export function createParams({ id, kv, events, properties = {}, warn = console.warn }) {
  const state = createValues({ id, kv, events, properties, warn });
  const handlers = new Set(); // { pattern, fn }
  const handlerCache = new Map(); // key → the handlers matching it (registrations are rare; cleared when they change)
  const jobs = []; // deliveries in KV order, drained one at a time
  let head = 0;
  let running = null;
  let started = null;
  let off = null;

  // The manifest never changes while the backend runs, so a key's handler list is resolved once (matching
  // handlers run in registration order, exactly as the full scan would).
  const handlersFor = (key) => {
    let hs = handlerCache.get(key);
    if (hs === undefined) {
      hs = [];
      for (const h of handlers) if (matchKey(h.pattern, key)) hs.push(h);
      if (handlerCache.size >= 10_000) handlerCache.clear();
      handlerCache.set(key, hs);
    }
    return hs;
  };

  async function apply(key, value, meta) {
    const hs = handlersFor(key);
    let echo = state.takeEcho(key, meta.revision, value === undefined);
    if (echo && typeof echo.then === 'function') echo = await echo;
    if (echo?.silent) return;
    const previous = state.get(key);
    const info = state.info(key);
    // Read-only properties belong to their owner. The owner's own writes (params.set) and the startup replay
    // are accepted; a client's write is the owner's last value put back, with an event. A deletion falls
    // through: a channel being removed takes its output with it.
    if (value !== undefined && info.readOnly && !echo && !meta.initial) {
      events?.error('error', `${key} is read-only`, { code: 'read-only', address: key, data: { value } });
      await state.restore(key, previous, meta.revision);
      return;
    }
    // Every own key is cached (params.get), not only the ones a handler applies: records such as
    // rundown/list/<id> have no handler but their owners read them back.
    if (!hs.length) {
      state.commit(key, value);
      return;
    }
    if (value !== undefined) {
      const checked = await state.check(key, value, meta.revision, info);
      if (!checked.ok) return;
      value = checked.value;
    }
    state.commit(key, value);
    // `updated` is the KV write time (hub ms): the origin of a tween (GSTREAMER.md §2.3), so an owner does not
    // have to stamp arrivals and a replayed key keeps the time it was written.
    const full = { key, revision: meta.revision, updated: meta.updated, initial: !!meta.initial, own: !!echo, deleted: value === undefined, previous };
    for (const h of hs) {
      try {
        await h.fn(value, full);
      } catch (err) {
        warn(`${key}: ${err.message}`);
        events?.error('error', err, { address: key });
        // A failed handler must not leave the parameter at a value the output could not take: put the last
        // good value back, silently, so the watch does not apply it again. A newer write already in flight
        // wins over the restore.
        if (!meta.initial) await state.restore(key, previous, meta.revision);
        return;
      }
    }
  }

  /** Resolves once every delivery queued so far has been applied. */
  const idle = () => running ?? Promise.resolve();

  /**
   * Drain the queued deliveries one at a time, in order: one loop for a burst instead of a promise chain link
   * per write. A handler still finishes before the next delivery, and a failing one is reported and skipped
   * exactly as before (`apply` restores the last good value itself).
   */
  const pump = () => {
    if (running) return;
    running = (async () => {
      try {
        while (head < jobs.length) {
          const job = jobs[head++];
          try {
            await apply(job.key, job.value, job.meta);
          } catch (err) {
            warn(`${job.key}: ${err.message}`);
          }
        }
      } finally {
        jobs.length = 0;
        head = 0;
        running = null;
      }
    })().catch(() => {});
  };

  const api = {
    on(pattern, fn) {
      const h = { pattern, fn };
      handlers.add(h);
      handlerCache.clear();
      return () => {
        handlers.delete(h);
        handlerCache.clear();
      };
    },
    get: (key) => state.get(key),
    set: (key, value, opts) => state.write(key, value, false, opts?.latest === true),
    delete: (key) => state.write(key, undefined, false),
    /** The host's: write the read-only outputs set here again, into a hub that restarted (sdk/node/host.js). */
    rewriteOutputs: () => state.rewriteOutputs(),
    start() {
      return (started ??= new Promise((resolve) => {
        off = kv.watch(`${id}/**`, (key, value, meta) => {
          state.see(key, meta.revision);
          jobs.push({ key, value, meta });
          pump();
        });
        Promise.resolve(off.ready).then(() => idle().then(resolve));
      }));
    },
    stop() {
      off?.();
      off = null;
    },
  };
  // The shared validation/echo/restore core, so ctx.channels (same manifest, same KV) reuses it.
  Object.defineProperty(api, 'values', { value: state });
  return api;
}
