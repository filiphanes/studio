/**
 * The rundowns as a page sees them, and its own edits of them (no DOM: test/watch.test.mjs).
 *
 *   const keys = rundownKeys(kv)
 *   keys.watch(fn)                 every rundown as one record (below)
 *   keys.write(key, value, opts)   a kv.put, or for undefined a kv.delete; rejects as they do
 *   keys.hold(fn)                  what `fn` writes is one edit
 *
 * A panel makes an edit in its own records at once and writes it. Of two quick edits the first echoes back while the second is
 * on its way: a list made of the keys then would take the second back, and the operator's next step would start from that. So
 * nothing is reported while a write is on its way, and its answer counts as the key's value even when the echo comes later.
 */
import { newerRevision } from '@studio/revision';
import { same } from '@studio/util';
import { normalizeList } from './address.js';
import { assemble, cueOf, LIST, listOf } from './store.js';

export function rundownKeys(kv) {
  const watches = new Set();
  let held = 0;
  async function hold(fn) {
    held++;
    try {
      return await fn();
    } finally {
      if (!--held) for (const { report } of watches) report();
    }
  }
  const write = (key, value, opts) =>
    hold(async () => {
      const reply = await (value === undefined ? kv.delete(key, opts) : kv.put(key, value, opts));
      if (reply?.revision) for (const { onKey } of watches) onKey(key, reply.value ?? undefined, reply);
      return reply;
    });

  /**
   * Every rundown as one record, from its keys (store.js): `fn(lists)` with [{ id, name, …, items: [{ id, order, …cue }] }]
   * by name, whenever a list changes (one watch of `rundown/list/**`). A change that leaves a list as it was (an edit of this station echoing back,
   * already made to the record in place) is not reported, so the rows keep their nodes (focus, scroll). Returns off(),
   * with `ready` once both watches have replayed.
   */
  function watch(fn) {
    const fields = new Map(); // list id → its own fields
    const cues = new Map(); // list id → Map(cue id → value)
    const built = new Map(); // list id → the record last reported
    const revisions = new Map(); // key → the revision it has here
    const dirty = new Set();
    const byName = (a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id), undefined, { numeric: true });
    const report = () => {
      if (held) return; // hold() reports
      let changed = false;
      for (const id of dirty) {
        const next = fields.has(id) ? normalizeList(assemble(id, fields.get(id), cues.get(id) ?? [])) : null; // actions in the current shape
        const cur = built.get(id);
        if (next ? cur && same(cur, next) : !cur) continue;
        if (next) built.set(id, next);
        else built.delete(id);
        changed = true;
      }
      dirty.clear();
      if (changed) fn([...built.values()].sort(byName));
    };
    const onKey = (key, value, { revision } = {}) => {
      const list = listOf(key);
      const cue = list ? null : cueOf(key);
      const id = list ?? cue?.list;
      if (!id) return;
      if (revision) {
        if (newerRevision(revisions.get(key), revision)) return;
        revisions.set(key, revision);
      }
      if (list) value == null ? fields.delete(id) : fields.set(id, value);
      else {
        const map = cues.get(id) ?? cues.set(id, new Map()).get(id);
        if (value == null) map.delete(cue.cue);
        else map.set(cue.cue, value);
      }
      if (!dirty.size) queueMicrotask(report);
      dirty.add(id);
    };
    const entry = { onKey, report };
    watches.add(entry);
    const stop = kv.watch(`${LIST}**`, onKey); // the lists and their cues
    const off = () => {
      watches.delete(entry);
      stop();
    };
    off.ready = stop.ready.then(report);
    return off;
  }
  return { hold, write, watch };
}
