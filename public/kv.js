/**
 * The studio's KV: the state keys, stored by one Zenoh storage per domain (`<domain>/**`: each core domain and
 * each extension), plus watches and the cache they keep (so `get` is synchronous for watched keys). A key with a
 * verbatim `@` chunk or under a bus root (set/, event/, svc/…) is not state (keyexpr.js keyKind) and is refused.
 * A watch names one domain: `lyrics/**`, never `**`.
 *
 * The same names everywhere (this client, a panel's ctx.bus.kv and ctx.kv, a backend's ctx.kv): `fetch…` and `keys` ask the
 * storage and are promises, `get`, `entry` and `entries` read what the watches of the page hold (a backend has none of these:
 * its own values are in ctx.params), and a change is a `put` or a `delete`.
 *
 *   kv.watch(pattern, (key, value, { operation, revision, updated, initial }) => …) → unwatch()  (unwatch.ready: Promise)
 *   kv.watch(pattern, fn, { active })   `active()` false: no delivery (the cache still updates); unwatch.refresh()
 *                                       then delivers what changed while it was inactive (a suspended panel);
 *                                       unwatch.ready waits for the first such delivery
 *   kv.map(pattern, (id, value | undefined, meta) => …) → Map id → value, kept in step with the KV   .ready  .stop()
 *                                           `id` is what the wildcards stand for: `main` of `channel/media/*`, `a/b` of `channel/**`
 *   kv.put(key, value, { merge, create, settle, startAt }) → { ok, revision, value }   kv.delete(key, { startAt }) → { ok }
 *   kv.put(key, value, { latest: true })    for a parameter that changes fast (a fader drag): the latest wins, with one write
 *                                           per key in flight, and only the newest waiting value follows
 *   kv.edit(key, change) → { ok, revision, value }   part of a document: a merge patch, or a function from its value to the new one
 *   kv.fetch(key) → value   kv.fetchEntry(key) → { value, revision }   kv.keys(pattern) → [key]
 *   kv.fetchAll(pattern) → Map key → value   read from the hub (fetchAll: one query for every match)
 *   kv.fetchEntries(pattern) → Map key → { value, revision }
 *                                           a read that fails (`timeout`: the hub did not answer) rejects: undefined, or an
 *                                           empty Map, says that there is nothing
 *   kv.get(key) / kv.entry(key) / kv.entries(pattern)   from the watch cache; kv.watched(key): whether it follows that key now
 *   kv.store(key, value | undefined, { at }) → { ok, revision }   the owner's own write (below), undefined deletes;
 *                                           `at`: the show-clock ms to stamp instead of now
 *
 * One writer per key (docs/MESH.md "Rule 1"; keyexpr.js ownerOf):
 * - An owned key (`<ext>/…`, `channel/<ext>/…`) is written only by its owner. put and delete are a request
 *   on `set/<key>` (the value as payload, no payload for null; `?delete`; `?merge`: the payload's fields are merged
 *   into the current value, RFC 7386; `?create`: refused with `exists` when the key is there; `lead=<zid>` from a
 *   controller's leader; `startAt=<show ms>`: applied at that instant of the show clock, answered then;
 *   `settle=<ms>` where the owner offers it; any other parameter is refused, `unsupported`),
 *   which the owner validates, applies and writes before it answers { ok, value, revision }: the value as applied
 *   (merged, coerced, clamped). A refusal rejects with its code (codes.js: invalid, read-only, exists, …; offline when
 *   no owner is online, timeout). The owner itself (sdk/node/values.js) writes with `store`.
 * - A document (layout/, keymap/, config/, timer/, palette/, ext/) is put directly, whole, and the latest write wins. Nobody
 *   is there to do what `merge`, `create`, `settle` or `startAt` ask for, so a put or a delete with one is refused
 *   (`unsupported`). `edit` changes part of one: it reads the document, changes it and puts it.
 *
 * kv.observer is the undo history of a page (undo.js): it is given every put and delete, to look at what is there before it
 * is sent. A write with `undo: false` is no edit of the operator's; `along` names the other keys an owner
 * deletes with this one, when it is created too.
 *
 * A revision is the write's Zenoh timestamp (NTP64, with a per-client tie-breaker in the sub-millisecond
 * bits) as a decimal string; `updated` is the same timestamp in ms. A direct write stamps itself, so it knows its
 * revision without a reply: the timestamp comes from this writer's hybrid logical clock on the show clock (the
 * bus's estimate of the hub's), never older than this client's last write or the newest revision it has seen, so
 * a write made in response to a value is always newer than that value.
 *
 * A watch is a subscriber on the pattern plus a get from the storage, merged by timestamp: one per pattern per
 * client, shared by every watcher of that pattern. A get that fails is made again, and until one succeeds nothing is reported
 * and the watch is not ready. After a reconnect it reads the storage again and reports keys
 * deleted meanwhile. A key missing from a hub it has just met (a restarted one, or another machine's) is not a
 * deleted one: what is not saved (a status, a meter) is back once its owner has written it again. It keeps its value
 * for ABSENT_GRACE, and only then, if it is still missing, is reported deleted.
 */
import { ConsolidationMode, SampleKind, Timestamp, ZenohId } from './zenoh.js';
import { decode, decodeSample, encodeJSON, encodePayload, JSON_ENCODING } from './payload.js';
import { qos } from './qos.js';
import { fail } from './codes.js';
import { chunks, isStateKey, isValidKey, isValidKvKey, matchKey, ownerOf, setKey } from './keyexpr.js';
import { newerRevision } from './revision.js';
import { replyError } from './services.js';
import { isObj, mergePatch } from './util.js';

/** How long after meeting a hub a key it does not have keeps its value (every owner reconnects and rewrites sooner). */
const ABSENT_GRACE = 10_000;
/** A read has failed when nothing has come for this long (ms). In all it may take longer: a big domain over a slow link. */
const READ_SILENCE = 5000;
const READ_MAX = 60_000;
/** For this long a storage that is read may not have what this client has just written (ms). */
const ECHO = 1000;
/** The options that need an owner to carry them out. */
const OWNER_OPTIONS = ['merge', 'create', 'settle', 'startAt'];

const revisionOf = (ts) => (ts ? ts.getNtp64().toString() : '');
const NTP_FRAC = 2 ** 32;
/** Bits of the sub-millisecond fraction a client's tie-breaker uses (one ms is 2^32 NTP units). */
const TIE_MASK = (1n << 20n) - 1n;
/** ms since the Unix epoch → NTP64 (seconds in the upper 32 bits, the fraction in the lower). */
const ntp64Of = (ms) => {
  const s = Math.floor(ms / 1000);
  return (BigInt(s) << 32n) | BigInt(Math.floor(((ms - s * 1000) / 1000) * NTP_FRAC));
};
/** This client's timestamp source id: random, so no two clients' timestamps can be equal. */
function randomZid() {
  const id = new Uint8Array(16);
  crypto.getRandomValues(id);
  id[0] |= 1; // never all zeros (not a valid id)
  return new ZenohId(id);
}
const updatedOf = (ts) => (ts ? ts.getMsSinceUnixEpoch() : Date.now());

/**
 * A watch or read names a domain: its first chunk is a state root, never a wildcard. A get on `**` or `*\/…` would
 * reach every queryable it intersects (the owners' `set/…` requests among them), not only the storages.
 */
function checkPattern(pattern) {
  const root = chunks(pattern)[0];
  if (!isValidKey(pattern, true) || root.includes('*') || !isStateKey(pattern)) throw new TypeError(`invalid watch pattern "${pattern}"`);
}

/** Refuses a key that is no state or that the hub does not keep. A `delete` takes any state key: what should not be there can go. */
function checkKey(key, deletes = false) {
  const state = isValidKey(key) && isStateKey(key);
  if (!state || !(deletes || isValidKvKey(key))) throw fail('invalid', `invalid KV key "${key}"${state ? ': a chunk has only letters, digits and - _ = .' : ''}`);
}

/** Refuses the options that a change cannot have: a document has no owner to carry them out, and `latest` sends the value alone. */
function checkOptions(key, opts) {
  const document = ownerOf(key) == null;
  const option = (document || opts?.latest) && OWNER_OPTIONS.find((name) => opts?.[name] != null && opts[name] !== false);
  if (option) throw fail('unsupported', document ? `"${key}" is a document and takes no "${option}": kv.edit changes part of one` : `"${key}": "latest" takes no "${option}"`);
}

/** The values under `pattern` as a Map that follows the KV (`kv.map` above), over one `watch(pattern, fn)`. */
export function followMap(watch, pattern, onChange) {
  const parts = chunks(pattern);
  if (!parts.some((c) => c === '*' || c === '**')) throw new TypeError(`"${pattern}" is one key: a map takes a pattern`);
  const idOf = (key) => {
    const rest = [...chunks(key)]; // a copy: that list is shared
    const many = rest.length - parts.length + 1; // how many chunks its `**` stands for
    return parts.flatMap((c) => (c === '**' ? rest.splice(0, many) : c === '*' ? rest.splice(0, 1) : (rest.shift(), []))).join('/');
  };
  const map = new Map();
  const stop = watch(pattern, (key, value, meta) => {
    const id = idOf(key);
    if (value === undefined) map.delete(id);
    else map.set(id, value);
    onChange?.(id, value, meta);
  });
  return Object.assign(map, { ready: stop.ready, stop });
}

export class Kv {
  /**
   * @param {{ whenOnline: () => Promise<void>, request: (key, data, opts) => Promise<any>, clock?: () => number }} opts
   *   whenOnline resolves once the bus is connected (writes wait for it); request is the bus's request(); clock is
   *   the hub's wall clock in ms (the bus's estimate), which write timestamps follow
   */
  constructor({ whenOnline, request, clock = () => Date.now() }) {
    this._clock = clock;
    this._zid = randomZid();
    // A per-client tie-breaker in the sub-millisecond fraction: two clients stamping a write in the same
    // millisecond must not produce the same revision. The storage orders equal timestamps by arrival alone,
    // and a watch takes an equal revision for a repeat, so the second write would be missed.
    const zid = this._zid.toLeBytes();
    this._tie = ((BigInt(zid[0]) << 12n) | (BigInt(zid[1]) << 4n) | BigInt(zid[2] & 0x0f)) & TIE_MASK;
    this._hlc = 0n; // the newest timestamp issued or seen (NTP64)
    this.cache = new Map(); // key → { value, revision, updated }
    this._whenOnline = whenOnline;
    this._request = request;
    this._watches = new Map(); // pattern → watch
    // The zid of the leader token this client holds (docs/MESH.md "Controller leadership"): its set requests carry
    // `lead=<zid>`, which an output node checks against the current leader of the value's owner (fencing).
    this.lead = null;
    this._session = null;
    this._hub = null; // the hub process last attached to (its router's zid)
    this._latest = new Map(); // key → { value, dirty, promise }: latest-wins writes in flight
    this._edits = new Map(); // document → its last edit in flight, which the next one waits for
    this._documents = new Map(); // document → { data, encoding, revision, at }: this client's last write of it (no data: deleted)
    this._writes = new Set(); // every put and delete in flight (settled() waits for them)
    this.observer = null; // (key, value | undefined, opts, send) → send(), its promise
  }

  /** Whether a watch follows this key, so that the cache holds what it has now. A key nobody watches any more may be stale there. */
  watched(key) {
    for (const w of this._watches.values()) if (w.ready && matchKey(w.pattern, key)) return true;
    return false;
  }

  /** Connected: (re)start every watch on this session. `hub` names the hub process behind it. */
  attach(session, hub = this._hub) {
    this._session = session;
    this._hub = hub;
    for (const w of this._watches.values()) this._startWatch(w);
  }

  detach() {
    this._session = null;
    for (const w of this._watches.values()) this._stopWatch(w);
  }

  /** A state key is its own wire key: each domain's storage holds `<domain>/**` (docs/MESH.md "Rule 2"). */
  wire(key) {
    return key;
  }

  keyOf(wire) {
    return isStateKey(wire) ? wire : null;
  }

  get(key) {
    return this.cache.get(key)?.value;
  }

  entry(key) {
    return this.cache.get(key);
  }

  entries(pattern = '**') {
    return [...this.cache].filter(([k]) => matchKey(pattern, k)).map(([key, e]) => ({ key, ...e }));
  }

  async _online() {
    await this._whenOnline();
    return this._session;
  }

  /**
   * Resolves once every write started before the call is stored (or failed). A reply sent after it cannot
   * overtake the writes that produced it: a put waits for its timestamp first, so a request's reply would.
   */
  async settled() {
    await new Promise((resolve) => setTimeout(resolve, 0)); // writes queued by the caller's last microtasks start
    if (this._writes.size) await Promise.allSettled([...this._writes]);
  }

  _track(promise) {
    this._writes.add(promise);
    const done = () => this._writes.delete(promise);
    promise.then(done, done);
    return promise;
  }

  /** A new write timestamp: the show clock (or `at`) plus this client's tie-breaker, but always newer than every timestamp issued or seen. */
  _stamp(at = this._clock()) {
    let t = ntp64Of(at) + this._tie;
    if (t <= this._hlc) t = this._hlc + 1n;
    this._hlc = t;
    return new Timestamp(this._zid, t);
  }

  /** The timestamp of a write: a new one, or the one it had (`revision`), when a storage gets it again. */
  _timestamp({ at, revision } = {}) {
    if (revision == null) return this._stamp(at);
    this._observeRevision(revision);
    return new Timestamp(this._zid, BigInt(revision));
  }

  _observe(ts) {
    const t = ts?.getNtp64();
    if (t > this._hlc) this._hlc = t;
  }

  _observeRevision(revision) {
    try {
      const t = BigInt(revision);
      if (t > this._hlc) this._hlc = t;
    } catch {}
  }

  /**
   * Change a key: a set/<key> request to its owner, or a direct put of a document. Owned keys only (a document is refused with
   * one of them, not replaced): `merge` sends only the fields to change, `create` fails with `exists` when the key is there,
   * `settle` and `startAt`: see `_set`. `latest`: while a put of this key is in flight, newer values replace each other and only
   * the last is written; it goes with none of the others.
   */
  async put(key, value, opts) {
    if (value === undefined) throw new TypeError(`KV value for "${key}" must not be undefined`);
    checkKey(key);
    checkOptions(key, opts);
    if (opts?.latest) return this._putLatest(key, value);
    return this._observed(key, value, opts, () => this._track(ownerOf(key) == null ? this._write(key, value) : this._set(key, value, opts)));
  }

  /**
   * Change part of a document: `change` is a merge patch (RFC 7386: a null field goes), or a function that gets the value
   * (undefined when there is none) and returns the new one. The value is the hub's, not the one a watch has shown, and when it
   * cannot be read nothing is written. This client's edits of one document follow each other, each on what the last one wrote.
   * There is no compare-and-set: another client's in the same instant can still cross.
   */
  async edit(key, change, opts) {
    checkKey(key);
    if (ownerOf(key) != null) throw fail('unsupported', `"${key}" is no document: its owner merges (a put with "merge")`);
    if (typeof change !== 'function' && !isObj(change)) throw fail('invalid', `"${key}": an edit is an object or a function`);
    const turn = (this._edits.get(key) ?? Promise.resolve()).then(async () => {
      const now = await this._documentNow(key);
      const value = typeof change === 'function' ? await change(now) : mergePatch(now, change);
      return { ...(await this.put(key, value, opts)), value };
    });
    const done = turn.then(() => {}, () => {}).then(() => this._edits.get(key) === done && this._edits.delete(key));
    this._edits.set(key, done);
    return this._track(turn);
  }

  /** What a document has now: the storage's, or this client's own write while the storage does not have that yet. */
  async _documentNow(key) {
    const stored = await this.fetchEntry(key);
    const mine = this._documents.get(key);
    if (!mine || performance.now() - mine.at > ECHO || !newerRevision(mine.revision, stored?.revision)) return stored?.value;
    return mine.data && decode(mine.data, mine.encoding);
  }

  _observed(key, value, opts, send) {
    return this.observer && opts?.undo !== false ? this.observer(key, value, opts ?? {}, send) : send();
  }

  _putLatest(key, value) {
    const pending = this._latest.get(key);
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
        this._latest.delete(key);
      }
    })();
    this._latest.set(key, st);
    return st.promise;
  }

  /** Remove a key: a set/<key>?delete request to its owner, or a direct delete of a document. */
  async delete(key, opts) {
    checkKey(key, true);
    checkOptions(key, opts);
    return this._observed(key, undefined, opts, () => this._track(ownerOf(key) == null ? this._remove(key) : this._set(key, undefined, opts)));
  }

  /**
   * The owner's own write (and a document's), stamped by this writer; undefined deletes. Never for another node's key. With
   * `revision` it is a write made before, put again as it was: a storage that has a newer one keeps that.
   */
  store(key, value, opts) {
    return this._track(value === undefined ? this._remove(key, opts) : this._write(key, value, opts));
  }

  async _write(key, value, opts) {
    checkKey(key);
    const session = await this._online();
    const timestamp = this._timestamp(opts);
    const q = qos('state');
    // A value is JSON; raw bytes another client stored stay raw bytes when they are edited.
    const { data, encoding } = value instanceof Uint8Array ? encodePayload(value) : { data: encodeJSON(value), encoding: JSON_ENCODING };
    const undo = this._hold(key, value, timestamp);
    try {
      await session.put(this.wire(key), data, { encoding, timestamp, congestionControl: q.congestionControl, priority: q.priority });
    } catch (err) {
      undo();
      throw err;
    }
    return this._written(key, timestamp, { data, encoding });
  }

  _written(key, timestamp, sent) {
    const revision = revisionOf(timestamp);
    if (ownerOf(key) == null) this._documents.set(key, { ...sent, revision, at: performance.now() });
    return { ok: true, revision };
  }

  /**
   * A write of our own is in the cache from the moment it is sent. The echo of the write before it, still on its way, is older
   * then and reports this value: a panel that keeps its records by the watch would otherwise take back what was just typed, and
   * save the next field on top of that. Our own echo reports it as any other. Returns what takes it out again (it was not sent).
   */
  _hold(key, value, timestamp) {
    const before = this.cache.get(key);
    const revision = revisionOf(timestamp);
    if (!this.watched(key) || newerRevision(before?.revision, revision)) return () => {};
    const entry = { value: structuredClone(value), revision, updated: updatedOf(timestamp) };
    this.cache.set(key, entry);
    return () => {
      if (this.cache.get(key) !== entry) return;
      if (before) this.cache.set(key, before);
      else this.cache.delete(key);
    };
  }

  async _remove(key, opts) {
    checkKey(key, true);
    const session = await this._online();
    const q = qos('state');
    const timestamp = this._timestamp(opts);
    await session.delete(this.wire(key), { timestamp, congestionControl: q.congestionControl, priority: q.priority });
    return this._written(key, timestamp);
  }

  /**
   * The request to an owned key's owner: undefined deletes. Resolves with its reply { ok, value, revision }.
   * settle (ms; an owner that offers it, such as a gst engine for a spec): the reply waits until what the value
   * builds has started or failed, and adds { status, settled }. startAt (show ms, bus.now()): the owner applies it at
   * that instant, and the reply comes then.
   */
  async _set(key, value, { merge, create, settle, startAt } = {}) {
    await this._whenOnline(); // like a direct write: wait out a reconnect instead of failing "bus offline"
    const params = [];
    if (value === undefined) params.push('delete');
    if (merge) params.push('merge');
    if (create) params.push('create');
    if (this.lead) params.push(`lead=${this.lead}`);
    if (settle != null) params.push(`settle=${Math.max(0, Math.trunc(settle))}`);
    if (startAt != null) params.push(`startAt=${startAt}`);
    const wait = Math.trunc(settle ?? 0) + (startAt != null ? Math.max(0, startAt - this._clock()) : 0);
    const res = await this._request(setKey(key), value ?? null, { parameters: params.join(';'), ...(wait > 0 ? { timeout: wait + 5000 } : {}) });
    if (res?.revision) this._observeRevision(res.revision);
    return { ok: true, ...(res && typeof res === 'object' ? res : {}) };
  }

  /**
   * Every stored sample matching a pattern: [{ key, sample }]. Rejects unless all of the answer came, also when a part did: what
   * is left out looks like what is not there, and the caller may write that over it.
   */
  async _read(pattern) {
    checkPattern(pattern);
    const session = await this._online();
    const timedOut = () => fail('timeout', `reading "${pattern}" timed out`);
    const out = [];
    let timer;
    try {
      await new Promise((resolve, reject) => {
        let heard = performance.now();
        const listen = () => {
          const left = heard + READ_SILENCE - performance.now();
          if (left > 0) timer = setTimeout(listen, left);
          else reject(timedOut());
        };
        listen();
        session
          .get(this.wire(pattern), {
            consolidation: ConsolidationMode.NONE,
            timeout: READ_MAX,
            handler: [
              (reply) => {
                heard = performance.now();
                const r = reply.result();
                if (typeof r.keyexpr !== 'function') {
                  const err = replyError(r);
                  return reject(/^timeout$/i.test(err.message) ? timedOut() : err);
                }
                this._observe(r.timestamp());
                if (r.kind() !== SampleKind.PUT) return;
                const key = this.keyOf(r.keyexpr().toString());
                if (key != null) out.push({ key, sample: r });
              },
              resolve,
            ],
          })
          .catch(reject);
      });
    } finally {
      clearTimeout(timer);
    }
    return out;
  }

  /** The storage's current keys matching a pattern, read from the hub (not the watch cache). */
  async keys(pattern = '**') {
    return [...new Set((await this._read(pattern)).map((e) => e.key))];
  }

  /** Who wrote what the storage holds, and when: Map key → { revision, own } (own: by this client), the newest per key. */
  async stamps(pattern) {
    const me = this._zid.toString();
    const out = new Map();
    for (const { key, sample } of await this._read(pattern)) {
      const ts = sample.timestamp();
      const revision = revisionOf(ts);
      if (!out.has(key) || newerRevision(revision, out.get(key).revision)) out.set(key, { revision, own: ts?.getId().toString() === me });
    }
    return out;
  }

  async fetch(key) {
    return (await this.fetchEntry(key))?.value;
  }

  /**
   * Every stored value matching a pattern, read from the hub in one query: Map key → value, the newest per key.
   * The same query `keys` runs, so a reader of many keys pays one round-trip instead of one per key.
   */
  async fetchAll(pattern = '**') {
    return new Map([...(await this.fetchEntries(pattern))].map(([key, e]) => [key, e.value]));
  }

  /** The same with revisions: Map key → { value, revision }. */
  async fetchEntries(pattern = '**') {
    const best = new Map();
    for (const { key, sample } of await this._read(pattern)) {
      const cur = best.get(key);
      if (!cur || newerRevision(revisionOf(sample.timestamp()), revisionOf(cur.timestamp()))) best.set(key, sample);
    }
    const out = new Map();
    for (const [key, s] of best) out.set(key, { value: decode(s.payload().toBytes(), s.encoding()), revision: revisionOf(s.timestamp()) });
    return out;
  }

  /** The stored value with its revision, read from the hub: { value, revision }, or undefined. For a compare-and-set. */
  async fetchEntry(key) {
    let best = null;
    for (const e of await this._read(key)) if (e.key === key && (!best || newerRevision(revisionOf(e.sample.timestamp()), revisionOf(best.timestamp())))) best = e.sample;
    if (!best) return undefined;
    return { value: decode(best.payload().toBytes(), best.encoding()), revision: revisionOf(best.timestamp()) };
  }

  /**
   * Watch a pattern.
   *
   * `active` (optional) is a predicate: while it returns false the listener is not called, but the cache
   * still updates and the listener's `seen` map still says what it last showed. `off.refresh()` then
   * delivers current cache values (and deletions) for everything that changed meanwhile — how a
   * suspended panel catches up when its tab is shown again. `off.ready` means the listener has been given what there is, so for
   * one that has been inactive from the start it resolves after the first `refresh`: a panel behind another one must not
   * take "nothing yet" for "there is none" (and leave the channel it was saved with).
   */
  watch(pattern, fn, { active } = {}) {
    checkPattern(pattern);
    let w = this._watches.get(pattern);
    if (!w) {
      // known: key → revision this watch last reported, so a resync reports only what changed
      w = { pattern, listeners: new Set(), ready: false, everReady: false, hub: null, gen: 0, sub: null, known: new Map() };
      this._watches.set(pattern, w);
      if (this._session) this._startWatch(w);
    }
    // seen: key → value this listener last got, so a replay reports only what changed (a replayed value
    // can be a take for a listener that acts on it, not only a redraw).
    const l = { fn, ready: false, resolveReady: null, active: active ?? null, seen: new Map() };
    const ready = new Promise((r) => (l.resolveReady = r));
    w.listeners.add(l);
    // Joining a watch already replayed: hand over what the cache holds for it.
    if (w.ready) {
      const keys = [...this.cache.keys()].filter((k) => matchKey(pattern, k));
      queueMicrotask(() => {
        if (!w.listeners.has(l)) return;
        for (const key of keys) {
          const e = this.cache.get(key);
          if (e) this._notify(l, key, e.value, { operation: 'PUT', revision: e.revision, updated: e.updated, initial: true });
        }
        this._caughtUp(l);
      });
    }
    const off = () => {
      if (!w.listeners.delete(l)) return;
      l.resolveReady();
      if (!w.listeners.size) {
        this._stopWatch(w);
        this._watches.delete(pattern);
      }
    };
    /** Catch a listener up after it was not called (`active` was false): current values, then deletes. */
    off.refresh = () => {
      if (!w.listeners.has(l)) return;
      const present = new Set();
      for (const [key, e] of this.cache) {
        if (!matchKey(pattern, key)) continue;
        present.add(key);
        if (l.seen.has(key) && l.seen.get(key) === e.value) continue;
        this._notify(l, key, e.value, { operation: 'PUT', revision: e.revision, updated: e.updated, initial: true });
      }
      for (const key of [...l.seen.keys()]) {
        if (!present.has(key)) this._notify(l, key, undefined, { operation: 'DEL', initial: true });
      }
      if (w.ready) this._caughtUp(l);
    };
    off.ready = ready;
    return off;
  }

  map(pattern, onChange) {
    return followMap((p, fn) => this.watch(p, fn), pattern, onChange);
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

  /** The listener has been given everything there is, unless it is inactive: then its `refresh` does that. */
  _caughtUp(l) {
    if (l.active && !l.active()) return;
    l.ready = true;
    l.resolveReady();
  }

  _stopWatch(w) {
    w.gen++;
    clearTimeout(w.absentTimer);
    const sub = w.sub;
    w.sub = null;
    sub?.undeclare().catch(() => {});
  }

  /**
   * (Re)start a watch: subscribe first, then read the storage; live samples that arrive during the read are held
   * and applied after it, so nothing falls between the two and a stale stored value never wins over a newer write.
   */
  async _startWatch(w) {
    this._stopWatch(w);
    const gen = w.gen;
    const session = this._session;
    w.ready = false;
    const held = [];
    try {
      const sub = await session.declareSubscriber(this.wire(w.pattern), {
        handler: (sample) => {
          if (gen !== w.gen) return;
          if (!w.ready) held.push(sample);
          else this._onSample(w, sample, false);
        },
      });
      if (gen !== w.gen) return void sub.undeclare().catch(() => {});
      w.sub = sub;
      const stored = await this._read(w.pattern);
      if (gen !== w.gen) return;
      const present = new Set();
      for (const { key, sample } of stored) {
        present.add(key);
        this._onSample(w, sample, true, key);
      }
      for (const sample of held) {
        const key = this.keyOf(sample.keyexpr().toString());
        if (key != null && sample.kind() === SampleKind.PUT) present.add(key);
        this._onSample(w, sample, true, key);
      }
      this._watchReady(w, present);
    } catch (err) {
      if (gen !== w.gen) return;
      console.warn(`[bus] KV watch "${w.pattern}" failed: ${err?.message ?? err}; retrying`);
      setTimeout(() => gen === w.gen && this._session && this._startWatch(w), 2000);
    }
  }

  /**
   * One sample of the watch. In a resync (a reconnect reads the storage again) a listener that was already
   * following gets only what changed while it was away, as a live write: replaying an unchanged value would be a
   * second take (a cue fired again, a verse taken again).
   */
  _onSample(w, sample, initial, key = this.keyOf(sample.keyexpr().toString())) {
    if (key == null) return;
    const ts = sample.timestamp();
    this._observe(ts);
    const revision = revisionOf(ts);
    let cur = this.cache.get(key);
    // An older sample than the cache holds (another watch already saw the newer write): report the newer one.
    if (cur && newerRevision(cur.revision, revision)) return this._report(w, key, cur);
    if (sample.kind() === SampleKind.DELETE) {
      this.cache.delete(key);
      // In a resync a delete only matters for a key this watch reported (deleted while we were away).
      if (!w.known.delete(key) && initial) return;
      for (const l of w.listeners) this._notify(l, key, undefined, { operation: 'DEL', revision, initial: !l.ready });
      return;
    }
    if (!cur || cur.revision !== revision || !revision) {
      cur = { value: decodeSample(sample, key), revision, updated: updatedOf(ts) };
      this.cache.set(key, cur);
    }
    this._report(w, key, cur);
  }

  /**
   * Hand an entry to the watch's listeners. The same revision again (the storage read and the live subscription
   * both carry a write, or a resync reads it back) reaches only listeners that have not shown it.
   */
  _report(w, key, e) {
    const repeat = !!e.revision && w.known.get(key) === e.revision;
    w.known.set(key, e.revision);
    for (const l of w.listeners) {
      if (repeat && l.seen.get(key) === e.value) continue;
      this._notify(l, key, e.value, { operation: 'PUT', revision: e.revision, updated: e.updated, initial: !l.ready });
    }
  }

  _watchReady(w, present) {
    if (w.ready) return;
    // After a resync, keys of this pattern that vanished without a trace are reported deleted (a new hub's: later).
    const absent = w.everReady ? [...w.known].filter(([key]) => !present.has(key)) : [];
    if (absent.length && w.hub !== this._hub) w.absentTimer = setTimeout(() => this._dropAbsent(w, absent), ABSENT_GRACE);
    else this._gone(w, absent);
    w.ready = true;
    w.everReady = true;
    for (const l of w.listeners) this._caughtUp(l);
  }

  /** The grace is over: of the keys the new hub did not have, those it still does not have are gone. */
  async _dropAbsent(w, absent) {
    const gen = w.gen;
    try {
      const present = new Set((await this._read(w.pattern)).map(({ key }) => key));
      if (gen === w.gen) this._gone(w, absent.filter(([key]) => !present.has(key)));
    } catch {
      if (gen === w.gen) w.absentTimer = setTimeout(() => this._dropAbsent(w, absent), 2000);
    }
  }

  /**
   * Report keys deleted without a sample of it: `[key, the revision last reported]`, unless it was written since.
   * From here on, a key missing from this hub is a deleted one.
   */
  _gone(w, keys) {
    w.hub = this._hub;
    for (const [key, revision] of keys) {
      if (w.known.get(key) !== revision) continue;
      w.known.delete(key);
      this.cache.delete(key);
      for (const l of w.listeners) this._notify(l, key, undefined, { operation: 'DEL', initial: !l.ready });
    }
  }
}
