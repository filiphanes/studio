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
import { coerce, isReadOnly, schemaEntries, matchSchema } from '../../public/schema-registry.js';
import { matchSubject } from '../../public/subject.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createParams({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const handlers = new Set(); // { pattern, fn }
  const last = new Map(); // key → last applied (good) value
  const echoes = new Map(); // key → [{ silent, revision, done }]: our own writes, recognized by revision when the watch delivers them
  const latest = new Map(); // key → highest revision delivered (a newer write must not be overwritten by a restore)
  const writes = new Map(); // key → the pending write chain (a restore must not interleave with a newer write)
  let queue = Promise.resolve();
  let started = null;
  let off = null;

  const handlersFor = (key) => [...handlers].filter((h) => matchSubject(h.pattern, key));

  const write = async (key, value, silent, coalesce = false, expect = null) => {
    const mark = { silent, revision: null, deleting: value === undefined };
    const list = echoes.get(key) ?? [];
    list.push(mark);
    echoes.set(key, list);
    // Latest-wins writes coalesce in kv.set and must not queue behind each other; ordinary writes (and a
    // restore) are serialized per key so a delete cannot land between a newer write's check and its execution.
    const previous = coalesce ? Promise.resolve() : (writes.get(key) ?? Promise.resolve());
    mark.done = previous
      .catch(() => {})
      .then(async () => {
        try {
          let res;
          if (value === undefined) res = expect != null ? await kv.delete(key, { expect }) : await kv.delete(key);
          else if (coalesce && typeof kv.set === 'function') res = await kv.set(key, value);
          else res = await kv.put(key, value, expect != null ? { expect } : undefined);
          mark.revision = res?.revision ?? null;
          return mark.revision;
        } catch (err) {
          drop(key, mark);
          // A restore with CAS loses to a newer write: that write is the truth, so this is not an error.
          if (expect != null) return null;
          throw err;
        }
      })
      .finally(() => {
        if (!coalesce && writes.get(key) === mark.done) writes.delete(key);
      });
    if (!coalesce) writes.set(key, mark.done);
    return mark.done;
  };

  const drop = (key, mark) => {
    const list = (echoes.get(key) ?? []).filter((m) => m !== mark);
    if (list.length) echoes.set(key, list);
    else echoes.delete(key);
  };

  /**
   * The echo of one of our writes, matched exactly by revision: a delivery can arrive before our put has been
   * acknowledged, so an unacknowledged write of this key is awaited first (handling is serialized anyway). A
   * client writing the same value meanwhile is therefore never mistaken for our own write.
   */
  const takeEcho = async (key, revision, deleted) => {
    for (const mark of [...(echoes.get(key) ?? [])]) {
      if (mark.deleting) {
        // A deletion reports no revision: the first pending deletion of this key is ours.
        if (deleted) {
          drop(key, mark);
          return mark;
        }
        continue;
      }
      if (deleted) continue;
      if (mark.revision == null) await mark.done.catch(() => {});
      if (mark.revision != null && mark.revision === revision) {
        drop(key, mark);
        return mark;
      }
      // Our write failed, or has a lower revision than this delivery and was never seen: forget it.
      if (mark.revision == null || (revision != null && mark.revision < revision)) drop(key, mark);
    }
    return null;
  };

  /**
   * Whether a write newer than the one being handled is already known: a later delivery (seen while this
   * handler ran) or one of our own writes still in flight. A restore must not overwrite it.
   */
  const hasNewerWrite = (key, revision) => {
    const seen = latest.get(key);
    if (seen != null && (revision == null || seen > revision)) return true;
    return (echoes.get(key) ?? []).some((m) => m.revision == null || revision == null || m.revision > revision);
  };

  /** Put the previous value back after a rejected write, unless a newer write has already superseded it. */
  const restore = (key, previous, revision) => {
    if (previous === undefined) last.delete(key);
    else last.set(key, previous);
    if (hasNewerWrite(key, revision)) return Promise.resolve();
    // Compare-and-set against the rejected write: if a newer value landed meanwhile, it wins.
    return write(key, previous, true, false, revision).catch((err) => warn(`${key}: ${err.message}`));
  };

  async function apply(key, value, meta) {
    const hs = handlersFor(key);
    const echo = await takeEcho(key, meta.revision, value === undefined);
    if (echo?.silent) return;
    const previous = last.get(key);
    const schema = matchSchema(entries, 'kv', key)?.schema;
    // Read-only properties belong to their owner. The owner's own writes (params.set) and the startup replay
    // are accepted; a client's write is the owner's last value put back, with an event. A deletion falls
    // through: a channel being removed takes its output with it.
    if (value !== undefined && isReadOnly(schema) && !echo && !meta.initial) {
      events?.error('error', `${key} is read-only`, { code: 'read-only', address: key, data: { value } });
      await restore(key, previous, meta.revision);
      return;
    }
    // Every own key is cached (params.get), not only the ones a handler applies: records such as
    // rundown.list.<id> have no handler but their owners read them back.
    if (!hs.length) {
      if (value === undefined) last.delete(key);
      else last.set(key, value);
      return;
    }
    if (value !== undefined) {
      if (schema) {
        const checked = coerce(value, schema);
        if (checked.errors.length) {
          const why = checked.errors.map((e) => `${e.path.join('.') || 'value'}: ${e.rule}`).join(', ');
          events?.error('error', `${key}: invalid value (${why})`, { code: 'invalid', address: key, data: { value } });
          // Restore the last good value (or remove a key that never had one).
          await restore(key, last.has(key) ? previous : undefined, meta.revision);
          return;
        }
        if (!same(checked.value, value)) {
          value = checked.value;
          await write(key, value, true).catch((err) => warn(`${key}: ${err.message}`));
        }
      }
    }
    if (value === undefined) last.delete(key);
    else last.set(key, value);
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
        if (!meta.initial) await restore(key, previous, meta.revision);
        return;
      }
    }
  }

  return {
    on(pattern, fn) {
      const h = { pattern, fn };
      handlers.add(h);
      return () => handlers.delete(h);
    },
    get: (key) => last.get(key),
    set: (key, value, opts) => write(key, value, false, opts?.latest === true),
    delete: (key) => write(key, undefined, false),
    start() {
      return (started ??= new Promise((resolve) => {
        off = kv.watch(`${id}.>`, (key, value, meta) => {
          if (meta.revision != null) latest.set(key, meta.revision);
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
}
