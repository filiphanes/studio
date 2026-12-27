/**
 * The owner's state, shared by ctx.params and ctx.channels: one extension's manifest property schemas and the
 * value and revision of every key it owns. Only this process writes those keys (docs/MESH.md "Rule 1"): its own
 * changes directly, every other client's through a `set/<key>` request that the pipelines answer.
 *
 *   check(key, value) → the value as it will be applied (coerced, clamped); throws `invalid` for an invalid one
 *   write(key, value | undefined, at?) → revision   the owner's write (undefined deletes), stamped by its session
 *                                                (at: the show-clock ms to stamp, when it is not "now")
 *   get / has / revision / entries / commit       what this process holds (the startup replay, then its writes)
 *   reconcile(patterns)                           compare what is held with the storage: the newer write stays
 */
import { coerce, errorsText, isReadOnly, matchSchema, schemaEntries } from '../../public/schema-registry.js';
import { CODES, fail } from '../../public/codes.js';
import { newerRevision } from '../../public/revision.js';

export { mergePatch } from '../../public/util.js';

// The manifest is static for a backend's life, so a key's resolved schema is frozen after its first use.
const RESOLVED_MAX = 10_000;
// Deletions remembered, so that a storage that missed one gets it with its own time.
const GONE_MAX = 10_000;

/** An Error with a code (public/codes.js): the error reply of a set request ({ message, code }). */
export const failure = fail;

/**
 * A handler's error as a set request's refusal: a handler that throws refuses the value, so its error keeps its
 * code when it is one of the bus's (codes.js), and is `invalid` otherwise, with the handler's message.
 */
export const refusal = (err) => (typeof err?.code === 'string' && Object.hasOwn(CODES, err.code) ? err : fail('invalid', err?.message ?? String(err)));

export function createValues({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const last = new Map(); // key → { value, revision }: the value applied (and written) last
  const gone = new Map(); // key → revision of its deletion, or of the value it had while the deletion is on its way
  const missed = new Map(); // key → how many reads in a row did not find it, though it had been put (reconcile)
  const resolved = new Map(); // key → { schema, readOnly }: matchSchema's answer, resolved once (it never changes)

  /** The schema and read-only flag for a key, resolved once (an exact key or the most specific pattern). */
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

  /** The value as it will be applied: coerced and clamped to the key's schema. An invalid one throws `invalid`. */
  const check = (key, value, it = info(key)) => {
    if (!it.schema || value === undefined) return value;
    const checked = coerce(value, it.schema);
    if (checked.errors.length) throw failure('invalid', `${key}: invalid value (${errorsText(checked.errors)})`);
    return checked.value;
  };

  const commit = (key, value, revision = null) => {
    if (value !== undefined) return void last.set(key, { value, revision });
    forgotten(key, last.get(key)?.revision);
    last.delete(key);
  };

  const forgotten = (key, revision) => {
    if (revision == null) return;
    gone.delete(key);
    gone.set(key, revision);
    if (gone.size > GONE_MAX) gone.delete(gone.keys().next().value);
  };

  /**
   * The owner's write: held, then stamped and stored by this process's session. Writes of one key are stored in
   * the order they are made (one session, one clock), so no write needs to wait for another.
   */
  const write = async (key, value, at) => {
    commit(key, value);
    const opts = at == null ? undefined : { at };
    const res = value === undefined ? await kv.remove(key, opts) : await kv.write(key, value, opts);
    const held = last.get(key);
    if (held && held.value === value && res?.revision) held.revision = res.revision;
    if (value === undefined) forgotten(key, res?.revision);
    return value === undefined ? null : (res?.revision ?? null);
  };

  return {
    events,
    warn,
    info,
    schema: (key) => info(key).schema,
    check,
    commit,
    write,
    get: (key) => last.get(key)?.value,
    has: (key) => last.has(key),
    revision: (key) => last.get(key)?.revision ?? null,
    /** The keys held, in write order, optionally under a prefix: [[key, value]]. */
    entries: (prefix = '') => [...last].filter(([key]) => key.startsWith(prefix)).map(([key, e]) => [key, e.value]),
    /**
     * Compares what this process holds with what the storage holds under `patterns`; of each key the newer write stays
     * (docs/MESH.md "Newest wins"). What the storage lacks or has older is put there with the time it was written, and
     * so are deletions; with `all`, everything is (another hub's storage may lack it).
     *   newer    the keys that somebody else wrote or deleted later than this process: nothing is put then, and the
     *            caller starts over from the storage
     *   missing  how many keys the storage did not have: ask again in a second. One that is still not there after it
     *            was put twice was deleted later elsewhere (a storage says nothing of a deletion). Once is not enough:
     *            the storage may have come up in between.
     */
    async reconcile(patterns, { all = false } = {}) {
      if (all) missed.clear();
      const stored = new Map();
      for (const pattern of patterns) for (const [key, e] of await kv.stamps(pattern)) stored.set(key, e);
      const isNewer = ([key, e]) => {
        if (e.own) return false;
        const held = last.get(key);
        if (held) return held.revision != null && newerRevision(e.revision, held.revision); // null: being written now
        return !gone.has(key) || newerRevision(e.revision, gone.get(key));
      };
      const newer = [...stored].filter(isNewer).map(([key]) => key);
      if (newer.length) return { newer, wrote: 0, removed: 0, missing: 0 };

      const put = [];
      for (const [key, { value, revision }] of last) {
        if (revision == null) continue;
        const there = stored.get(key);
        if (there) missed.delete(key);
        else if (stored.size) {
          const times = missed.get(key) ?? 0;
          if (times === 2) {
            newer.push(key);
            continue;
          }
          missed.set(key, times + 1);
        }
        if (all || !there || newerRevision(revision, there.revision)) put.push([key, value, revision]);
      }
      const drop = [...stored].filter(([key, e]) => !last.has(key) && gone.has(key) && newerRevision(gone.get(key), e.revision)).map(([key]) => key);
      const failed = (key) => (err) => warn(`${key}: ${err.message}`);
      await Promise.all([
        ...put.map(([key, value, revision]) => kv.write(key, value, { revision }).catch(failed(key))),
        ...drop.map((key) => kv.remove(key, { revision: gone.get(key) }).catch(failed(key))),
        // Deleted elsewhere: who follows the key has just seen it put again.
        ...newer.map((key) => kv.remove(key).catch(failed(key))),
      ]);
      return { newer, wrote: put.length, removed: drop.length, missing: missed.size };
    },
  };
}
