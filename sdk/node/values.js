/**
 * The KV state pipeline shared by ctx.params and ctx.channels: one extension's manifest property schemas, the
 * last applied (good) value per key, this process's own writes recognized by revision, per-key serialized
 * writes and the CAS restore of a rejected value.
 *
 * Callers deliver changes one at a time in KV order. A rejected value (schema or a throwing listener) is put
 * back with `expect: <revision>` — or removed when the key never had a good value — silently, so its watch
 * delivery is consumed as an own echo and never applied again. Errors are `event/<id>/error`.
 */
import { coerce, errorsText, isReadOnly, matchSchema, schemaEntries } from '../../public/schema-registry.js';
import { newerRevision } from '../../public/revision.js';

/** Equality for coerce: primitives and identical references are compared directly, only objects serialize. */
const same = (a, b) => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
};

// The manifest is static for a backend's life, so a key's resolved schema is frozen after its first delivery.
const RESOLVED_MAX = 10_000;

export function createValues({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const last = new Map(); // key → last applied (good) value
  const echoes = new Map(); // key → [{ silent, revision, done }]: our own writes, recognized by revision when the watch delivers them
  const latest = new Map(); // key → highest revision delivered (a newer write must not be overwritten by a restore)
  const writes = new Map(); // key → the pending write chain (a restore must not interleave with a newer write)
  const resolved = new Map(); // key → { schema, readOnly }: matchSchema's answer, resolved once (it never changes)
  const outputs = new Map(); // read-only key → the last value this process wrote to it (undefined: deleted)

  /** The schema and read-only flag for a key, resolved once (an exact key or the most specific pattern, as before). */
  const info = (key) => {
    let it = resolved.get(key);
    if (it === undefined) {
      const schema = matchSchema(entries, 'kv', key)?.schema;
      it = { schema, readOnly: isReadOnly(schema) };
      if (resolved.size >= RESOLVED_MAX) resolved.clear();
      resolved.set(key, it);
    }
    return it;
  };

  const write = (key, value, silent, coalesce = false, expect = null) => {
    // A read-only record is the owner's output, and its echo must be exact. A coalesced latest-wins put can be
    // overwritten before it is acknowledged, leaving an intermediate revision no mark names; the watch would then
    // read the owner's own write as a client write to a read-only key. So read-only keys never coalesce.
    const latest = coalesce && !info(key).readOnly;
    if (info(key).readOnly) outputs.set(key, value);
    const mark = { silent, revision: null, deleting: value === undefined };
    const list = echoes.get(key);
    if (list) list.push(mark);
    else echoes.set(key, [mark]);
    const run = async () => {
      try {
        let res;
        if (value === undefined) res = expect != null ? await kv.delete(key, { expect }) : await kv.delete(key);
        else if (latest && typeof kv.set === 'function') res = await kv.set(key, value);
        else res = await kv.put(key, value, expect != null ? { expect } : undefined);
        mark.revision = res?.revision ?? null;
        return mark.revision;
      } catch (err) {
        drop(key, mark);
        // A restore with CAS loses to a newer write: that write is the truth, so this is not an error.
        if (expect != null) return null;
        throw err;
      } finally {
        if (!latest && writes.get(key) === mark.done) writes.delete(key);
      }
    };
    // Latest-wins writes coalesce in kv.set and must not queue behind each other; ordinary writes (and a
    // restore) are serialized per key so a delete cannot land between a newer write's check and its execution.
    // `mark.done` exists before the put starts, so the watch delivery of our own write can always await it.
    const previous = latest ? null : writes.get(key);
    mark.done = previous ? previous.then(run, run) : Promise.resolve().then(run);
    if (!latest) writes.set(key, mark.done);
    return mark.done;
  };

  const drop = (key, mark) => {
    const list = (echoes.get(key) ?? []).filter((m) => m !== mark);
    if (list.length) echoes.set(key, list);
    else echoes.delete(key);
  };

  /** Drop the echo at `i` of `list` in place (the acknowledged fast path: no copy of the list). */
  const remove = (key, list, i) => {
    list.splice(i, 1);
    if (!list.length && echoes.get(key) === list) echoes.delete(key);
  };

  /**
   * The echo of one of our writes, matched exactly by revision: a delivery can arrive before our put has been
   * acknowledged, so an unacknowledged write of this key is awaited first (handling is serialized anyway). A
   * client writing the same value meanwhile is therefore never mistaken for our own write.
   *
   * Returns the mark, null, or a promise of either in the rare case a put is still in flight; callers `await`
   * it only when it is a promise (the common case allocates nothing).
   */
  const takeEcho = (key, revision, deleted) => {
    const list = echoes.get(key);
    if (list === undefined) return null;
    let pending = false;
    for (const mark of list) {
      if (!mark.deleting && mark.revision == null) {
        pending = true;
        break;
      }
    }
    if (!pending) {
      // Every mark is acknowledged: scan and consume the list in place, no copy per delivery.
      for (let i = 0; i < list.length; i++) {
        const mark = list[i];
        if (mark.deleting) {
          // A deletion reports no revision: the first pending deletion of this key is ours.
          if (deleted) {
            remove(key, list, i);
            return mark;
          }
          continue;
        }
        if (deleted) continue;
        if (mark.revision === revision) {
          remove(key, list, i);
          return mark;
        }
        // Our write has a lower revision than this delivery and was never seen: forget it.
        if (revision != null && newerRevision(revision, mark.revision)) {
          remove(key, list, i);
          i--;
        }
      }
      return null;
    }
    return takeEchoSlow(key, revision, deleted);
  };

  const takeEchoSlow = async (key, revision, deleted) => {
    for (const mark of [...(echoes.get(key) ?? [])]) {
      if (mark.deleting) {
        if (deleted) {
          drop(key, mark);
          return mark;
        }
        continue;
      }
      if (deleted) continue;
      if (mark.revision == null) await mark.done?.catch(() => {});
      if (mark.revision != null && mark.revision === revision) {
        drop(key, mark);
        return mark;
      }
      if (mark.revision == null || (revision != null && newerRevision(revision, mark.revision))) drop(key, mark);
    }
    return null;
  };

  /**
   * Whether a write newer than the one being handled is already known: a later delivery (seen while this
   * handler ran) or one of our own writes still in flight. A restore must not overwrite it.
   */
  const hasNewerWrite = (key, revision) => {
    const seen = latest.get(key);
    if (seen != null && (revision == null || newerRevision(seen, revision))) return true;
    return (echoes.get(key) ?? []).some((m) => m.revision == null || revision == null || newerRevision(m.revision, revision));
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

  /** The key's schema (resolved once; see `info`). */
  const schema = (key) => info(key).schema;

  /**
   * Check a delivered write against the key's schema. A coercible value is corrected and written back silently
   * (that delivery is an own echo); a blocking violation is reported and the last good value restored, or the
   * key removed when it never had one. Returns `{ ok, value }`: `ok: false` means the caller must not apply it.
   * `it` is the key's `info`, when the caller already resolved it.
   */
  const check = async (key, value, revision, it) => {
    const s = (it ?? info(key)).schema;
    if (!s || value === undefined) return { ok: true, value };
    const checked = coerce(value, s);
    if (checked.errors.length) {
      const why = errorsText(checked.errors);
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
    /** The resolved `{ schema, readOnly }` for a key: one matchSchema scan per key, never per delivery. */
    info,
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
    /**
     * Writes every read-only output this process wrote again, as its own (echo-tracked) writes: a hub that restarted
     * holds only what was saved, and only the owner may write its outputs. Resolves with the number of keys.
     */
    rewriteOutputs: () =>
      Promise.all([...outputs].map(([key, value]) => write(key, value, true).catch((err) => warn(`${key}: ${err.message}`)))).then((r) => r.length),
    takeEcho,
    check,
    restore,
  };
}
