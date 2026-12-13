/**
 * The owner's state, shared by ctx.params and ctx.channels: one extension's manifest property schemas and the
 * value and revision of every key it owns. Only this process writes those keys (docs/MESH.md "Rule 1"): its own
 * changes directly, every other client's through a `set/<key>` request that the pipelines answer.
 *
 *   check(key, value) → the value as it will be applied (coerced, clamped); throws `invalid` for an invalid one
 *   write(key, value | undefined, at?) → revision   the owner's write (undefined deletes), stamped by its session
 *                                                (at: the show-clock ms to stamp, when it is not "now")
 *   get / has / revision / entries / commit       what this process holds (the startup replay, then its writes)
 *   rewriteAll()                                  put everything held back into a storage that restarted
 */
import { coerce, errorsText, isReadOnly, matchSchema, schemaEntries } from '../../public/schema-registry.js';
import { CODES, fail } from '../../public/codes.js';

// The manifest is static for a backend's life, so a key's resolved schema is frozen after its first use.
const RESOLVED_MAX = 10_000;

/** An Error with a code (public/codes.js): the error reply of a set request ({ message, code }). */
export const failure = fail;

/**
 * A handler's error as a set request's refusal: a handler that throws refuses the value, so its error keeps its
 * code when it is one of the bus's (codes.js), and is `invalid` otherwise, with the handler's message.
 */
export const refusal = (err) => (typeof err?.code === 'string' && Object.hasOwn(CODES, err.code) ? err : fail('invalid', err?.message ?? String(err)));

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `patch` merged into `target` (JSON Merge Patch, RFC 7386): an object's fields merge into the target's, a null
 * field removes one, and anything else replaces the target. What a `?merge` set request applies.
 */
export function mergePatch(target, patch) {
  if (!isObject(patch)) return patch;
  const out = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

export function createValues({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const last = new Map(); // key → { value, revision }: the value applied (and written) last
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
    if (value === undefined) last.delete(key);
    else last.set(key, { value, revision });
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
    return res?.revision ?? null;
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
     * A storage that restarted holds only what was saved to disk: write every key this process holds again, and
     * remove the stored keys under `patterns` it no longer holds. Resolves with the number of keys written.
     */
    async rewriteAll(patterns = []) {
      const held = [...last];
      await Promise.all(held.map(([key, e]) => write(key, e.value).catch((err) => warn(`${key}: ${err.message}`))));
      for (const pattern of patterns) {
        const stored = await kv.keys(pattern).catch(() => []);
        await Promise.all(stored.filter((key) => !last.has(key)).map((key) => kv.remove(key).catch(() => {})));
      }
      return held.length;
    },
  };
}
