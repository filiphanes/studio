/**
 * Parameters (ctx.params): an extension's state as KV keys under its own id. Any client writes a key; the
 * owning backend applies it, and a write is a take (also a repeated value).
 *
 *   ctx.params.on(pattern, async (value, meta) => …) → off
 *       meta: { key, revision, initial, own, deleted, previous }
 *   ctx.params.set(key, value, { latest }) → revision     delete(key) · get(key) · start()
 *
 * Handlers run one at a time in KV order. A value is checked against the manifest property schema: a
 * coercible write is corrected, an invalid one is reverted with `event.<id>.error`; a read-only property
 * accepts only the owner. Keys without a handler are cached for `get`.
 * The state model and validation rules: README "Bus & KV" and "Writing an extension".
 */
import { isReadOnly } from '../../public/schema-registry.js';
import { matchSubject } from '../../public/subject.js';
import { createValues } from './values.js';

export function createParams({ id, kv, events, properties = {}, warn = console.warn }) {
  const state = createValues({ id, kv, events, properties, warn });
  const handlers = new Set(); // { pattern, fn }
  let queue = Promise.resolve();
  let started = null;
  let off = null;

  const handlersFor = (key) => [...handlers].filter((h) => matchSubject(h.pattern, key));

  async function apply(key, value, meta) {
    const hs = handlersFor(key);
    const echo = await state.takeEcho(key, meta.revision, value === undefined);
    if (echo?.silent) return;
    const previous = state.get(key);
    const schema = state.schema(key);
    // Read-only properties belong to their owner. The owner's own writes (params.set) and the startup replay
    // are accepted; a client's write is the owner's last value put back, with an event. A deletion falls
    // through: a channel being removed takes its output with it.
    if (value !== undefined && isReadOnly(schema) && !echo && !meta.initial) {
      events?.error('error', `${key} is read-only`, { code: 'read-only', address: key, data: { value } });
      await state.restore(key, previous, meta.revision);
      return;
    }
    // Every own key is cached (params.get), not only the ones a handler applies: records such as
    // rundown.list.<id> have no handler but their owners read them back.
    if (!hs.length) {
      state.commit(key, value);
      return;
    }
    if (value !== undefined) {
      const checked = await state.check(key, value, meta.revision);
      if (!checked.ok) return;
      value = checked.value;
    }
    state.commit(key, value);
    const full = { key, revision: meta.revision, initial: !!meta.initial, own: !!echo, deleted: value === undefined, previous };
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

  const api = {
    on(pattern, fn) {
      const h = { pattern, fn };
      handlers.add(h);
      return () => handlers.delete(h);
    },
    get: (key) => state.get(key),
    set: (key, value, opts) => state.write(key, value, false, opts?.latest === true),
    delete: (key) => state.write(key, undefined, false),
    start() {
      return (started ??= new Promise((resolve) => {
        off = kv.watch(`${id}.>`, (key, value, meta) => {
          state.see(key, meta.revision);
          queue = queue.then(() => apply(key, value, meta)).catch((err) => warn(`${key}: ${err.message}`));
        });
        Promise.resolve(off.ready).then(() => queue.then(resolve));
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
