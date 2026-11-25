/**
 * Parameters (ctx.params): an extension's state as KV keys under its own id. Any client changes a parameter by
 * writing its key — a panel, a rundown cue, a control-surface bridge, `nats kv put` — and the owning backend
 * applies it. A write is a take: every write is delivered, also one that repeats the current value, so writing
 * `lyrics.index` 3 again takes verse 3 of the song loaded meanwhile.
 *
 *   ctx.params.on(pattern, async (value, meta) => …) → off
 *       pattern  a key or a NATS pattern under the extension's id ('lyrics.index', 'media.*.file')
 *       meta     { key, revision, initial, own, deleted, previous }
 *                initial: replayed when the backend started (restore, do not act: the output already shows it)
 *                own: this backend wrote it with params.set (an action moving a parameter)
 *   ctx.params.set(key, value) → revision      a write handlers receive (own: true); an action that moves a
 *                                              parameter just sets it and lets the parameter's handler act
 *   ctx.params.get(key) → value                the last applied value (after start)
 *   ctx.params.delete(key)
 *   await ctx.params.start()                   replay current values, then follow writes (the host calls it after
 *                                              activate(); call it earlier to have the values during activate)
 *
 * Handlers run one at a time in KV order, so an async handler (loading a song) finishes before the next write
 * (the verse to take) is handled. A write is checked against the manifest's property schema for its key
 * (public/schema-registry.js coerce): a coercible value is corrected (the corrected value is written back), and
 * an invalid one is rejected — the last good value is restored and `event.<id>.error` names the key — so a
 * handler only ever sees valid values. Keys without a handler (outputs such as `lyrics.live`) are not touched.
 */
import { coerce, schemaEntries, matchSchema } from '../../public/schema-registry.js';
import { matchSubject } from '../../public/subject.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createParams({ id, kv, events, properties = {}, warn = console.warn }) {
  const entries = schemaEntries([{ id, properties }]);
  const handlers = new Set(); // { pattern, fn }
  const last = new Map(); // key → last applied (good) value
  const echoes = new Map(); // key → [{ silent, revision, done }]: our own writes, recognized by revision when the watch delivers them
  let queue = Promise.resolve();
  let started = null;
  let off = null;

  const handlersFor = (key) => [...handlers].filter((h) => matchSubject(h.pattern, key));

  const write = async (key, value, silent) => {
    const mark = { silent, revision: null, deleting: value === undefined };
    const list = echoes.get(key) ?? [];
    list.push(mark);
    echoes.set(key, list);
    mark.done = (async () => {
      try {
        const res = value === undefined ? await kv.delete(key) : await kv.put(key, value);
        mark.revision = res?.revision ?? null;
        return mark.revision;
      } catch (err) {
        drop(key, mark);
        throw err;
      }
    })();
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

  async function apply(key, value, meta) {
    const hs = handlersFor(key);
    if (!hs.length) return;
    const echo = await takeEcho(key, meta.revision, value === undefined);
    if (echo?.silent) return;
    const previous = last.get(key);
    if (value !== undefined) {
      const schema = matchSchema(entries, 'kv', key)?.schema;
      if (schema) {
        const checked = coerce(value, schema);
        if (checked.errors.length) {
          const why = checked.errors.map((e) => `${e.path.join('.') || 'value'}: ${e.rule}`).join(', ');
          events?.error('error', `${key}: invalid value (${why})`, { code: 'invalid', address: key, data: { value } });
          // Restore the last good value (or remove a key that never had one).
          await write(key, last.has(key) ? previous : undefined, true).catch((err) => warn(`${key}: ${err.message}`));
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
    set: (key, value) => write(key, value, false),
    delete: (key) => write(key, undefined, false),
    start() {
      return (started ??= new Promise((resolve) => {
        off = kv.watch(`${id}.>`, (key, value, meta) => {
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
