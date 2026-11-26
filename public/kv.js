/**
 * The studio's KV: the hub's JetStream KV bucket through the official nats.js KV client, plus watches and the cache
 * they keep (so `get` is synchronous for watched keys).
 *
 *   kv.watch(pattern, (key, value, { operation, revision, updated, initial }) => …) → unwatch()  (unwatch.ready: Promise)
 *   kv.watch(pattern, fn, { active })   `active()` false: no delivery (the cache still updates); unwatch.refresh()
 *                                       then delivers what changed while it was inactive (a suspended panel)
 *   kv.put(key, value, { expect }) → { ok, revision }   kv.delete(key) → { ok, deleted }   kv.fetch(key) → value
 *   kv.keys(pattern) → [key]   the bucket's matching keys, read from the server
 *   kv.set(key, value) → { ok, revision }   latest-wins put for a parameter that changes fast (a fader drag):
 *                                           one write per key in flight, only the newest waiting value follows
 *   kv.get(key) / kv.entry(key) / kv.entries(pattern)   from the watch cache
 *
 * A watch is an ordered JetStream consumer, one per pattern per client, shared by every watcher of that pattern.
 * After a reconnect (or a hub restart: a new, empty bucket) it replays again and reports keys deleted meanwhile.
 */
import { Kvm } from './vendor/node_modules/@jsr/nats-io__kv/src/mod.js';
import { decodeJSON as decode, encodeJSON } from './payload.js';
import { isValidSubject, matchSubject } from './subject.js';

export class Kv {
  /** @param {{ whenOnline: () => Promise<void> }} opts  resolves once the bus is connected (writes wait for it) */
  constructor({ whenOnline }) {
    this.cache = new Map(); // key → { value, revision, updated }
    this._whenOnline = whenOnline;
    this._watches = new Map(); // pattern → watch
    this._js = null;
    this._bucketName = 'studio';
    this._bucket = null;
    this._sets = new Map(); // key → { value, dirty, promise }: latest-wins writes in flight
  }

  /** Connected: (re)start every watch on this JetStream context. */
  attach(js, bucketName) {
    this._js = js;
    this._bucketName = bucketName;
    this._bucket = null;
    for (const w of this._watches.values()) this._startWatch(w);
  }

  detach() {
    this._js = null;
    for (const w of this._watches.values()) this._stopConsumer(w);
  }

  get(key) {
    return this.cache.get(key)?.value;
  }

  entry(key) {
    return this.cache.get(key);
  }

  entries(pattern = '>') {
    return [...this.cache].filter(([k]) => matchSubject(pattern, k)).map(([key, e]) => ({ key, ...e }));
  }

  async _open() {
    await this._whenOnline();
    return (this._bucket ??= await new Kvm(this._js).open(this._bucketName));
  }

  /** expect: the revision the key must have now (0: must not exist). */
  async put(key, value, { expect } = {}) {
    if (value === undefined) throw new TypeError(`KV value for "${key}" must not be undefined`);
    const kv = await this._open();
    const data = encodeJSON(value);
    let revision;
    try {
      if (expect == null) revision = await kv.put(key, data);
      else if (expect === 0) revision = await kv.create(key, data);
      else revision = await kv.update(key, data, expect);
    } catch (err) {
      if (expect != null && /wrong last sequence|key exists/i.test(err.message)) throw new Error(`revision mismatch on "${key}" (expected ${expect})`);
      throw err;
    }
    return { ok: true, revision };
  }

  /** Latest-wins write: while a put of this key is in flight, newer values replace each other and only the last is written. */
  set(key, value) {
    const pending = this._sets.get(key);
    if (pending) {
      pending.value = value;
      pending.dirty = true;
      return pending.promise;
    }
    const st = { value, dirty: false };
    st.promise = (async () => {
      try {
        let res;
        do {
          st.dirty = false;
          res = await this.put(key, st.value);
        } while (st.dirty);
        return res;
      } finally {
        this._sets.delete(key);
      }
    })();
    this._sets.set(key, st);
    return st.promise;
  }

  async delete(key, { expect } = {}) {
    const kv = await this._open();
    const e = await kv.get(key);
    if (!e || e.operation !== 'PUT') return { ok: true, deleted: false };
    if (expect != null && e.revision !== expect) throw new Error(`revision mismatch on "${key}" (expected ${expect})`);
    await kv.delete(key);
    return { ok: true, deleted: true };
  }

  /** The bucket's current keys matching a pattern, read from the server (not the watch cache). */
  async keys(pattern = '>') {
    const out = [];
    for await (const key of await (await this._open()).keys(pattern)) out.push(key);
    return out;
  }

  async fetch(key) {
    const e = await (await this._open()).get(key);
    return e?.operation === 'PUT' ? decode(e.value) : undefined;
  }

  /**
   * Watch a pattern.
   *
   * `active` (optional) is a predicate: while it returns false the listener is not called, but the cache
   * still updates and the listener's `seen` map still says what it last showed. `off.refresh()` then
   * delivers current cache values (and deletions) for everything that changed meanwhile — how a
   * suspended panel catches up when its tab is shown again. Nothing else about the watch changes.
   */
  watch(pattern, fn, { active } = {}) {
    if (!isValidSubject(pattern, true)) throw new TypeError(`invalid watch pattern "${pattern}"`);
    let w = this._watches.get(pattern);
    if (!w) {
      // known: key → { revision, updated } this watch last reported, so a resync reports only what changed
      w = { pattern, listeners: new Set(), ready: false, everReady: false, gen: 0, msgs: null, seen: null, known: new Map() };
      this._watches.set(pattern, w);
      if (this._js) this._startWatch(w);
    }
    // seen: key → value this listener last got, so a replay reports only what changed (a replayed value
    // can be a take for a listener that acts on it, not only a redraw).
    const l = { fn, ready: false, resolveReady: null, active: active ?? null, seen: new Map() };
    const ready = new Promise((r) => (l.resolveReady = r));
    w.listeners.add(l);
    // Joining a watch already (partly) replayed: hand over what the cache holds for it.
    if (w.ready || w.seen?.size) {
      const keys = w.ready ? [...this.cache.keys()].filter((k) => matchSubject(pattern, k)) : [...w.seen];
      const wasReady = w.ready;
      queueMicrotask(() => {
        if (!w.listeners.has(l)) return;
        for (const key of keys) {
          const e = this.cache.get(key);
          if (e) this._notify(l, key, e.value, { operation: 'PUT', revision: e.revision, updated: e.updated, initial: true });
        }
        if (wasReady) {
          l.ready = true;
          l.resolveReady();
        }
      });
    }
    const off = () => {
      if (!w.listeners.delete(l)) return;
      l.resolveReady();
      if (!w.listeners.size) {
        this._stopConsumer(w);
        this._watches.delete(pattern);
      }
    };
    /** Catch a listener up after it was not called (`active` was false): current values, then deletes. */
    off.refresh = () => {
      if (!w.listeners.has(l)) return;
      const present = new Set();
      for (const [key, e] of this.cache) {
        if (!matchSubject(pattern, key)) continue;
        present.add(key);
        if (l.seen.has(key) && l.seen.get(key) === e.value) continue;
        this._notify(l, key, e.value, { operation: 'PUT', revision: e.revision, updated: e.updated, initial: true });
      }
      for (const key of [...l.seen.keys()]) {
        if (!present.has(key)) this._notify(l, key, undefined, { operation: 'DEL', initial: true });
      }
    };
    off.ready = ready;
    return off;
  }

  _notify(l, key, value, meta) {
    if (l.active && !l.active()) return;
    if (meta.operation === 'DEL') l.seen.delete(key);
    else l.seen.set(key, value);
    try {
      l.fn(key, value, meta);
    } catch (err) {
      console.error('[bus] KV watcher threw', err);
    }
  }

  _stopConsumer(w) {
    w.gen++;
    w.msgs?.stop();
    w.msgs = null;
  }

  /** (Re)start the watch's ordered consumer: the last value of every key, then live changes. */
  async _startWatch(w) {
    this._stopConsumer(w);
    const gen = w.gen;
    w.ready = false;
    w.seen = new Set();
    const prefix = `$KV.${this._bucketName}.`;
    try {
      const oc = await this._js.consumers.getPushConsumer(`KV_${this._bucketName}`, { filter_subjects: [prefix + w.pattern], deliver_policy: 'last_per_subject' });
      const count = (await oc.info(true)).num_pending;
      if (gen !== w.gen) return;
      if (!count) this._watchReady(w);
      let n = 0;
      const msgs = await oc.consume({
        callback: (m) => {
          if (gen !== w.gen) return;
          const initial = !w.ready;
          this._onEntry(w, m.subject.slice(prefix.length), m, initial);
          if (initial && ++n >= count) this._watchReady(w);
        },
      });
      if (gen !== w.gen) msgs.stop();
      else w.msgs = msgs;
    } catch (err) {
      if (gen !== w.gen) return;
      console.warn(`[bus] KV watch "${w.pattern}" failed: ${err.message}; retrying`);
      setTimeout(() => gen === w.gen && this._js && this._startWatch(w), 2000);
    }
  }

  /**
   * One entry of the watch. In a resync (a reconnect replays the last value of every key) a listener that was
   * already following gets only what changed while it was away, as a live write: replaying an unchanged value
   * would be a second take (a cue fired again, a verse taken again). Revisions restart with a new bucket after a
   * hub restart, so an entry is "unchanged" only when both its revision and its timestamp match.
   */
  _onEntry(w, key, m, initial) {
    const op = m.headers?.get('KV-Operation') || 'PUT';
    w.seen?.add(key);
    const known = w.known.get(key);
    if (op !== 'PUT') {
      this.cache.delete(key);
      // In a replay a delete marker only matters for a key this watch reported (deleted while we were away).
      if (!w.known.delete(key) && initial) return;
      for (const l of w.listeners) this._notify(l, key, undefined, { operation: 'DEL', revision: m.seq, initial: !l.ready });
      return;
    }
    const value = decode(m.data);
    const updated = Math.round(m.info.timestampNanos / 1e6);
    const unchanged = initial && known?.revision === m.seq && known.updated === updated;
    w.known.set(key, { revision: m.seq, updated });
    const cur = this.cache.get(key);
    if (!cur || cur.revision <= m.seq || cur.updated < updated) this.cache.set(key, { value, revision: m.seq, updated });
    for (const l of w.listeners) {
      if (unchanged && l.ready) continue;
      this._notify(l, key, value, { operation: 'PUT', revision: m.seq, updated, initial: !l.ready });
    }
  }

  _watchReady(w) {
    if (w.ready) return;
    // After a resync, keys of this pattern that vanished without a trace (a new bucket) are reported deleted.
    if (w.everReady) {
      for (const key of [...w.known.keys()]) {
        if (w.seen.has(key)) continue;
        w.known.delete(key);
        this.cache.delete(key);
        for (const l of w.listeners) this._notify(l, key, undefined, { operation: 'DEL', initial: !l.ready });
      }
    }
    w.ready = true;
    w.everReady = true;
    w.seen = null;
    for (const l of w.listeners) {
      l.ready = true;
      l.resolveReady();
    }
  }
}
