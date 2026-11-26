/**
 * The KV state pipeline shared by ctx.params and ctx.channels: one extension's manifest property schemas, the
 * last applied (good) value per key, this process's own writes recognized by revision, per-key serialized
 * writes and the CAS restore of a rejected value.
 *
 * Callers deliver changes one at a time in KV order. A rejected value (schema or a throwing listener) is put
 * back with `expect: <revision>` — or removed when the key never had a good value — silently, so its watch
 * delivery is consumed as an own echo and never applied again. Errors are `event.<id>.error`.
 */
import { coerce, matchSchema, schemaEntries } from '../../public/schema-registry.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createValues({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const last = new Map(); // key → last applied (good) value
  const echoes = new Map(); // key → [{ silent, revision, done }]: our own writes, recognized by revision when the watch delivers them
  const latest = new Map(); // key → highest revision delivered (a newer write must not be overwritten by a restore)
  const writes = new Map(); // key → the pending write chain (a restore must not interleave with a newer write)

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

  const commit = (key, value) => {
    if (value === undefined) last.delete(key);
    else last.set(key, value);
  };

  /** Put the previous value back after a rejected write, unless a newer write has already superseded it. */
  const restore = (key, previous, revision) => {
    commit(key, previous);
    if (hasNewerWrite(key, revision)) return Promise.resolve();
    // Compare-and-set against the rejected write: if a newer value landed meanwhile, it wins.
    return write(key, previous, true, false, revision).catch((err) => warn(`${key}: ${err.message}`));
  };

  const schema = (key) => matchSchema(entries, 'kv', key)?.schema;

  /**
   * Check a delivered write against the key's schema. A coercible value is corrected and written back silently
   * (that delivery is an own echo); a blocking violation is reported and the last good value restored, or the
   * key removed when it never had one. Returns `{ ok, value }`: `ok: false` means the caller must not apply it.
   */
  const check = async (key, value, revision) => {
    const s = schema(key);
    if (!s || value === undefined) return { ok: true, value };
    const checked = coerce(value, s);
    if (checked.errors.length) {
      const why = checked.errors.map((e) => `${e.path.join('.') || 'value'}: ${e.rule}`).join(', ');
      events?.error('error', `${key}: invalid value (${why})`, { code: 'invalid', address: key, data: { value } });
      await restore(key, last.has(key) ? last.get(key) : undefined, revision);
      return { ok: false, value };
    }
    if (!same(checked.value, value)) {
      await write(key, checked.value, true).catch((err) => warn(`${key}: ${err.message}`));
      return { ok: true, value: checked.value };
    }
    return { ok: true, value };
  };

  return {
    events,
    schema,
    /** Remember the highest revision delivered for a key, before it is applied. */
    see: (key, revision) => {
      if (revision != null) latest.set(key, revision);
    },
    get: (key) => last.get(key),
    has: (key) => last.has(key),
    /** The keys this pipeline currently holds values for (insertion order, like a replay), optionally under a prefix. */
    entries: (prefix = '') => [...last].filter(([key]) => key.startsWith(prefix)),
    commit,
    write,
    takeEcho,
    check,
    restore,
  };
}
