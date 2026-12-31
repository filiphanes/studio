/**
 * Parameters (ctx.params): an extension's state as KV keys: those under its own id, and its channel records
 * `channel/<id>/<channel>` (below). Only this backend writes them (docs/MESH.md "Rule 1"); every other client asks with a
 * request on `set/<key>`, which this module serves.
 *
 *   ctx.params.on(pattern, async (value, meta) => …, { check }) → off
 *       meta: { key, revision, updated, initial, own, deleted, previous }
 *       check(value, meta) throws when the value cannot work now (a file that is gone, an unknown channel) and
 *       changes nothing. It runs before the handlers, and alone for a request that only asks (`check`); not for a
 *       value replayed at start, which was accepted when it was written.
 *   ctx.params.set(key, value, { create }) → revision     delete(key) · get(key) · start()
 *   ctx.params.entries(prefix) → [[key, value]]           the keys held under a prefix, in write order
 *   ctx.params.lanes((key) => lane)                       keys that need not wait for each other (below)
 *   ctx.params.seedChannels({ <channel>: record })        the channels to begin with, when there are none at start()
 *
 * A set request is validated, applied and written before it is answered (codes: public/codes.js):
 *   1. its parameters are `delete`, `merge`, `create`, `check`, `lead` and `startAt` only (`unsupported`); the key must be one of ours
 *      (`invalid`) and not read-only (`read-only`); with `create` it must not exist (`exists`);
 *   2. with `merge` the payload (an object) is merged into the current value (RFC 7386);
 *   3. the manifest must declare the key, or it is refused (`invalid`; only a deletion passes), and the value is checked against
 *      that schema: coerced and clamped, or refused (`invalid`);
 *   4. the handlers run (a write is a take, also a repeated value); a throwing one refuses it with its error
 *      (its code when it is one of the bus's, else `invalid`);
 *   5. the value is written, stamped by this process, and the reply is { ok, value, revision }.
 * With `check` only 1 to 3 and the handlers' own checks run: nothing is applied or written, and the reply has the value
 * as it would be, with a null revision.
 * Nothing refused reaches the KV, so nothing has to be put back. Requests run one at a time, in arrival order. A backend whose
 * keys belong to several devices names a lane for each (`lanes((key) => key.split('/')[1])`, before start()): then only
 * the requests of one lane wait for each other, and a device that does not answer holds up no other. A handler that takes
 * longer than SLOW_MS is reported with the key and how many changes wait for it. A request whose turn comes after its
 * sender has stopped waiting is refused (`timeout`) and not applied: the sender was told that it failed long ago.
 * With `startAt=<show ms>` all of it happens at that instant instead of on arrival (schedule.js). The handlers get that
 * instant as `updated`, and the write is stamped with it (or just after this process's last write, when newer).
 *
 * The backend's own writes (params.set) are checked the same way and stored at once; their handlers then run in
 * turn with `own: true` (a handler may await params.set without waiting for itself). A throwing handler of an
 * own write is reported (`event/<id>/error`) and the previous value written back.
 * start() replays the stored keys (`initial: true`), the channels before everything else, and then serves the requests.
 * Keys without a handler are kept for `get` and written like any other. A stored key that the manifest does not declare
 * (another version of the extension wrote it) is neither applied nor deleted: start() reports how many there are.
 * The contract: docs/MESH.md "Rule 1".
 *
 * A property with `"hold"` can be held (docs/MESH.md "Held values"): while a playback has it, its value comes from there (holds.js),
 * through the handlers as a set request's does, and a set request is a hand on it. The playbacks this extension starts are its
 * own records too, `playback/<id>/<playback>`, which any client may release:
 *
 *   ctx.playbacks.start(id, { name?, band?, fadeIn?, fadeOut?, in?, then, startedAt? }) → revision   again: it starts anew
 *   ctx.playbacks.release(id, { at?, fadeOut? })      it fades out, and its record goes when it is over
 *   ctx.playbacks.get(id) · entries() → [[id, record]] · on(fn(id, record | undefined)) → off
 *
 * Channels are the named, operator-created units of an extension: media channels, OGraf renderers, playout programs. Each
 * is one record `channel/<id>/<channel>` ({ name?, order?, …its config }), a parameter like the others
 * (`ctx.params.on('channel/media/*', …)` brings one up or down, and refuses a change by throwing), with three differences:
 *   - its own parameters live under `<id>/<channel>/…`, and go with it: once the handlers of its deletion have run, every key
 *     there is deleted;
 *   - some ids are no channels: every literal second chunk of the manifest's `<id>/…` patterns names a collection of the
 *     extension (`input` in `playout/input/**`; reservedChannelIds), which the deletion of such a channel would take along.
 *     Those are refused (`invalid`), and one found in the storage is removed alone;
 *   - channel records have a lane of their own: one that is slow to come up holds up no parameter.
 */
import { fail } from '../../public/codes.js';
import { isValidKey, keyOfSet, matchKey } from '../../public/keyexpr.js';
import { endOf, HELD_PREFIX, holdOf, isPlayback, levelKey, playbackKey, playbackOf, playbackProperties } from '../../public/playback.js';
import { isId } from '../../public/util.js';
import { createHolds } from './holds.js';
import { createSchedule, parseStartAt } from './schedule.js';
import { createValues, mergePatch, refusal } from './values.js';

/**
 * The channel ids a manifest reserves (a `Set` of strings).
 *
 * - Every `properties` pattern `<id>/<seg>/…` whose second chunk `<seg>` is a literal (not `*` or `**`):
 *   `<seg>` names an extension-level collection (`playout/input/**`, `ograf/presets/*`), so a channel of
 *   that name would have its purge delete the collection.
 * - Every stream `events.<name>.key` pattern `<id>/<seg>/<field>` whose second chunk is a literal and
 *   whose third is a wildcard: the stream is per-`<seg>`, so a channel named `<seg>` would share the
 *   namespace. An extension-wide stream with two chunks (`playout/stats`) does not reserve a channel id.
 */
export function reservedChannelIds({ id, properties, events } = {}) {
  const out = new Set();
  const reserve = (key, isCollection = () => true) => {
    const segs = String(key).split('/');
    const seg = segs[1];
    if (id && segs[0] === id && seg && seg !== '*' && seg !== '**' && isCollection(segs)) out.add(seg);
  };
  for (const pattern of Object.keys(properties ?? {})) reserve(pattern);
  for (const event of Object.values(events ?? {})) if (typeof event?.key === 'string') reserve(event.key, (segs) => segs[2] === '*' || segs[2] === '**');
  return out;
}

/** What a set request may carry here: `lead` is a leader's zid, which only an engine checks (fencing). */
const SET_PARAMETERS = new Set(['delete', 'merge', 'create', 'check', 'lead', 'startAt']);

/** `delete`, `merge`, `create` and (when given) `check` and `startAt` from a set request's selector parameters (`;` or `&` separated); any other is refused. */
export function setOptions(parameters = '') {
  const out = { delete: false, merge: false, create: false };
  for (const part of String(parameters).split(/[;&]/)) {
    if (!part) continue;
    const [name, value] = part.split('=');
    if (!SET_PARAMETERS.has(name)) throw fail('unsupported', `a set request here takes no ${JSON.stringify(name)}`);
    if (name === 'startAt') out.startAt = parseStartAt(value);
    else if (name !== 'lead') out[name] = true;
  }
  if (out.delete && (out.merge || out.create)) throw fail('invalid', 'delete takes neither merge nor create');
  return out;
}

/**
 * One served set request: `apply(value, opts)` now, or at its `startAt`. `opts.at` is then that instant, the time the
 * change is stamped with. `opts.until` is when its sender stops waiting for the answer (performance.now() ms).
 */
export async function serveSet(schedule, wire, data, { parameters, timeout } = {}, apply) {
  const opts = setOptions(parameters);
  if (timeout != null) opts.until = performance.now() + timeout;
  if (opts.startAt != null && (await schedule.until(opts.startAt, wire))) opts.at = opts.startAt;
  return apply(opts.delete ? undefined : data, opts);
}

/** The value a set request applies: its payload, or with `merge` the payload merged into `current` (an object). */
export function requested(key, value, current, opts) {
  if (!opts?.merge) return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid', `${key}: merge takes an object`);
  return mergePatch(current, value);
}

/** A job that takes longer than this is reported while it runs: everything behind it waits (ms). */
const SLOW_MS = 2000;

/**
 * The job queue: functions run one at a time, in order, each settling its own promise. A
 * throwing job is reported to its caller only. A job never runs inside run() itself: the caller finishes its
 * synchronous work first (a listener registered right after queueing its replay is there when the replay runs).
 * `onSlow(name, waiting)`: the job `name` has been running for SLOW_MS, and so many more wait for it.
 */
export function createQueue(onSlow = () => {}) {
  const jobs = [];
  let head = 0;
  let running = null;
  const pump = () => {
    if (running) return;
    running = (async () => {
      await null;
      try {
        while (head < jobs.length) {
          const job = jobs[head++];
          const slow = setTimeout(() => onSlow(job.name, jobs.length - head), SLOW_MS);
          try {
            job.resolve(await job.fn());
          } catch (err) {
            job.reject(err);
          } finally {
            clearTimeout(slow);
          }
        }
      } finally {
        jobs.length = 0;
        head = 0;
        running = null;
      }
    })();
  };
  return {
    run: (name, fn) =>
      new Promise((resolve, reject) => {
        jobs.push({ name, fn, resolve, reject });
        pump();
      }),
    /** Resolves once every job queued so far has run. */
    idle: () => running ?? Promise.resolve(),
  };
}

/**
 * `prefix`: the keys this instance owns, `<id>/` by default; an extension run as one instance per agent
 * (manifest `"instances": "agent"`) owns `<id>/<agent>/` only, and serves and rewrites nothing outside it.
 * `channels`: whether its channel records (`channel/<id>/*`) are its own too (not for an instance per agent).
 */
const CHANNELS = Symbol('channels'); // the lane of the channel records
const PLAYBACKS = Symbol('playbacks'); // and of the playbacks started here
/** How long the record of a playback stays after it is over: the owners of its keys have looked at it by then. */
const LINGER_MS = 1000;

export function createParams({ id, kv, events, properties = {}, $defs, warn = console.warn, serve = null, now = () => Date.now(), prefix = `${id}/`, channels = true, schedule = createSchedule(now), follow = () => () => {} }) {
  const playbackPrefix = channels ? playbackKey(id, '') : null;
  const heldPrefix = Object.values(properties).some(holdOf) ? `${HELD_PREFIX}${prefix}` : null;
  const state = createValues({ id, kv, events, properties: channels ? { ...properties, ...playbackProperties(id) } : properties, $defs, warn });
  const handlers = new Set(); // { pattern, fn, check }
  const handlerCache = new Map(); // key → the handlers matching it (registrations are rare; cleared when they change)
  const queues = new Map(); // lane → its queue; one for all unless the backend says otherwise
  let laneOf = () => '';
  const onSlow = (key, waiting) => warn(`${key}: its handler has been running for ${SLOW_MS / 1000} s${waiting ? `, and ${waiting} more change(s) wait for it` : ''}`);
  /** Runs `fn` in the turn of a key: after what was asked for before it in the same lane. */
  const inTurn = (key, fn) => {
    const lane = channelOf(key) != null ? CHANNELS : isOwnPlayback(key) ? PLAYBACKS : laneOf(key);
    if (!queues.has(lane)) queues.set(lane, createQueue(onSlow));
    return queues.get(lane).run(key, fn);
  };
  /** The same for a request, unless its sender has stopped waiting by then. */
  const requestInTurn = (key, opts, fn) =>
    inTurn(key, () => {
      if (opts?.until < performance.now()) throw fail('timeout', `${key}: not applied, its turn came after the request had timed out`);
      return fn();
    });
  const idle = () => Promise.all([...queues.values()].map((queue) => queue.idle())).then(() => {});
  let started = null;
  const serving = new Map(); // pattern → off
  let seeds = {};
  const undeclared = []; // the stored keys that the manifest does not declare

  const channelPrefix = channels ? `channel/${id}/` : null;
  const isOwnPlayback = (key) => !!playbackPrefix && key.startsWith(playbackPrefix);
  const isOwnHeld = (key) => !!heldPrefix && key.startsWith(heldPrefix);
  const reserved = reservedChannelIds({ id, properties });
  /** The channel whose record a key is, or null for any other key. */
  const channelOf = (key) => (channelPrefix && key.startsWith(channelPrefix) ? key.slice(channelPrefix.length) : null);
  /** Refuses a key that is not this owner's, and a channel of an impossible name. */
  const owned = (key) => {
    const channel = channelOf(key);
    if (channel == null) {
      if (isValidKey(key) && (key.startsWith(prefix) || isOwnHeld(key) || (isOwnPlayback(key) && playbackOf(key)))) return;
      throw fail('invalid', `${key} is not a key of ${prefix.slice(0, -1)}`);
    }
    if (!isId(channel)) throw fail('invalid', `${key}: a channel id must be 1-64 letters, digits, "-" or "_", starting with a letter or digit`);
    if (reserved.has(channel)) throw fail('invalid', `${key} is a reserved channel id`);
  };
  /** A deleted channel's parameters go with it. */
  const purge = async (key) => {
    const under = `${id}/${channelOf(key)}/`;
    const keys = new Set([...state.entries(under).map(([k]) => k), ...(await kv.keys(`${under}**`).catch(() => []))]);
    await Promise.allSettled([...keys].map((k) => own(k, undefined)));
  };

  // The manifest never changes while the backend runs, so a key's handler list is resolved once (matching
  // handlers run in registration order, exactly as the full scan would).
  const handlersFor = (key) => {
    let hs = handlerCache.get(key);
    if (hs === undefined) {
      hs = [];
      for (const h of handlers) if (matchKey(h.pattern, key)) hs.push(h);
      if (handlerCache.size >= 10_000) handlerCache.clear();
      handlerCache.set(key, hs);
    }
    return hs;
  };

  const runChecks = async (hs, value, meta) => {
    for (const h of hs) await h.check?.(value, meta);
  };
  const runHandlers = async (hs, value, meta) => {
    if (!meta.initial) await runChecks(hs, value, meta);
    for (const h of hs) await h.fn(value, meta);
  };

  /** One set request: validate, apply, write, answer (see the header). */
  async function applySet(key, value, opts = {}) {
    owned(key);
    const it = state.info(key);
    if (it.readOnly) throw fail('read-only', `${key} is read-only`);
    if (opts.create && state.has(key)) throw fail('exists', `${key} exists`);
    value = state.check(key, requested(key, value, state.get(key), opts), it);
    if (opts.check) {
      await runChecks(handlersFor(key), value, metaOf(key, value, opts.at ?? now())).catch((err) => {
        throw refusal(err);
      });
      return { ok: true, value: value ?? null, revision: null };
    }
    if (value === undefined) holds?.wrote(key, value);
    else if (holds?.isHeld(key)) return holds.hand(key, value, () => give(key, value, opts.at));
    return give(key, value, opts.at);
  }

  const metaOf = (key, value, updated) => ({ key, revision: null, updated, initial: false, own: false, deleted: value === undefined, previous: state.get(key) });

  /** A checked value, for a set request or from what holds the key: applied, then written. */
  async function give(key, value, updated = now()) {
    const previous = state.get(key);
    const before = state.revision(key);
    const meta = metaOf(key, value, updated);
    // Held before the handlers run, so they read the value they apply (params.get); a refusal puts the last back.
    state.commit(key, value);
    try {
      await runHandlers(handlersFor(key), value, meta);
    } catch (err) {
      if (value === undefined ? !state.has(key) : state.get(key) === value) state.commit(key, previous, before);
      throw refusal(err);
    }
    // A handler that wrote the key itself (own) answered it: its write stands.
    if (value === undefined ? state.has(key) : state.get(key) !== value) return { ok: true, value: state.get(key) ?? null, revision: state.revision(key) };
    const revision = await state.write(key, value, updated); // stamped at its arrival: `updated` is a tween's origin
    if (value === undefined && channelOf(key) != null) await purge(key);
    return { ok: true, value: value ?? null, revision };
  }

  /** Every key of this owner. */
  const patterns = [`${prefix}**`, ...(channelPrefix ? [`${channelPrefix}*`, `${playbackPrefix}**`] : []), ...(heldPrefix ? [`${heldPrefix}**`] : [])];

  /** Answer the set requests for the keys of a pattern. */
  function serveSets(pattern) {
    if (!serve || serving.has(pattern)) return;
    serving.set(pattern, serve(`set/${pattern}`, (data, wire, asked) => serveSet(schedule, wire, data, asked, (value, opts) => api.request(keyOfSet(wire), value, opts))));
  }

  /** A set request on `held/<key>`, in the turn of the key itself. */
  async function changeHeld(key, value, opts) {
    const of = key.slice(HELD_PREFIX.length);
    if (opts?.check || opts?.create) throw fail('unsupported', `${key} takes neither check nor create`);
    const record = await requestInTurn(of, opts, () => holds.change(of, value, opts));
    return { ok: true, value: record ?? null, revision: state.revision(key) };
  }

  /** The handlers of an own write, in turn. Skipped when a newer write of the key landed before its turn. */
  async function applyOwn(key, value, previous, revision, updated) {
    if (value === undefined ? state.has(key) : state.get(key) !== value) return;
    const meta = { key, revision, updated, initial: false, own: true, deleted: value === undefined, previous };
    try {
      await runHandlers(handlersFor(key), value, meta);
    } catch (err) {
      warn(`${key}: ${err.message}`);
      events?.error('error', err, { address: key });
      // The output could not take the value: the last good one goes back, unless a newer write replaced it.
      if (value === undefined ? !state.has(key) : state.get(key) === value) await state.write(key, previous).catch((e) => warn(`${key}: ${e.message}`));
      return;
    }
    if (value === undefined && channelOf(key) != null) await purge(key);
  }

  /** The owner's write: checked, stored at once, its handlers queued. Resolves with the revision. */
  async function own(key, value, { create } = {}) {
    owned(key);
    if (create && state.has(key)) throw fail('exists', `${key} exists`);
    value = state.check(key, value);
    const previous = state.get(key);
    const updated = now();
    holds?.wrote(key, value);
    const revision = await state.write(key, value, updated);
    // Before start() the replay delivers it (initial), as it does every stored key.
    const closes = value === undefined && channelOf(key) != null;
    if (started && (closes || handlersFor(key).length)) inTurn(key, () => applyOwn(key, value, previous, revision, updated));
    else if (closes) await purge(key);
    return revision;
  }

  /** A key as start() finds it, to its handlers. One that fails is reported: the others still start. */
  async function deliver(key, value, { revision, updated, own }) {
    try {
      await runHandlers(handlersFor(key), value, { key, revision, updated, initial: true, own, deleted: false, previous: undefined });
    } catch (err) {
      warn(`${key}: ${err.message}`);
      events?.error('error', err, { address: key });
    }
  }

  /** The startup replay: every stored key under `under`, in storage order, as initial; a key this process already wrote keeps its value. */
  async function replay(under, pattern) {
    const stored = [];
    const off = kv.watch(under + pattern, (key, value, meta) => {
      if (meta.initial && value !== undefined) stored.push({ key, value, meta });
    });
    await off.ready;
    off();
    // Keys this process wrote during activate() that the read did not see yet are replayed too.
    const seen = new Set(stored.map((e) => e.key));
    for (const [key, value] of state.entries(under)) if (!seen.has(key)) stored.push({ key, value, meta: { revision: state.revision(key), updated: now() } });
    for (const { key, value: storedValue, meta } of stored) {
      if (!isOwnHeld(key) && !state.schema(key)) {
        // Of another version of the extension, or a mistake in the manifest: nothing reads it, and it is no reason to lose it.
        state.leave(key, meta.revision);
        undeclared.push(key);
        continue;
      }
      await inTurn(key, async () => {
        const mine = state.has(key);
        let value = mine ? state.get(key) : storedValue;
        try {
          owned(key);
          if (!isOwnHeld(key)) value = state.check(key, value);
        } catch (err) {
          // Stored by an older version of the extension, or by hand: reported and removed, never applied. An event names
          // what went wrong in the domain's word: a reserved id, else an invalid value.
          events?.error('error', err.message, { code: reserved.has(channelOf(key)) ? 'reserved' : 'invalid', address: key, data: { value } });
          await state.write(key, undefined).catch(() => {});
          return;
        }
        if (!mine) state.commit(key, value, meta.revision);
        await deliver(key, value, { revision: meta.revision, updated: meta.updated, own: mine });
      });
    }
  }

  /** The channels to begin with, when the extension has none yet. */
  async function seed() {
    if (state.entries(channelPrefix).length) return;
    for (const [channel, record] of Object.entries(seeds)) {
      const key = `${channelPrefix}${channel}`;
      try {
        owned(key);
        const value = state.check(key, record);
        const updated = now();
        const revision = await state.write(key, value, updated);
        await inTurn(key, () => deliver(key, value, { revision, updated, own: true }));
      } catch (err) {
        warn(`${key}: ${err.message}`);
      }
    }
  }

  const holds = heldPrefix
    ? createHolds({
        mine: (key) => typeof key === 'string' && key.startsWith(prefix),
        holdOf: (key) => holdOf(state.schema(key)),
        state,
        apply: async (key, value) => give(key, state.check(key, value)),
        run: inTurn,
        watch: (pattern, fn) => kv.watch(pattern, fn),
        follow,
        now,
        report(key, err) {
          warn(`${key}: ${err.message}`);
          events?.error('error', err, { address: key });
        },
      })
    : null;

  // ── the playbacks started here ──
  const ending = new Map(); // id → the timer that removes its record
  const onPlayback = new Set();
  const playbacks = {
    start(name, record) {
      if (started) serveSets(`${playbackPrefix}**`); // only an extension that starts some answers for them
      return own(playbackKey(id, name), { startedAt: Math.round(now()), ...record });
    },
    async release(name, { at = Math.round(now()), fadeOut } = {}) {
      const record = playbacks.get(name);
      if (!record || record.releasedAt != null) return;
      await own(playbackKey(id, name), { ...record, ...(fadeOut != null && { fadeOut }), releasedAt: at });
    },
    get: (name) => state.get(playbackKey(id, name)),
    entries: () => state.entries(playbackPrefix ?? '\0').filter(([, record]) => isPlayback(record)).map(([key, record]) => [key.slice(playbackPrefix.length), record]),
    on(fn) {
      onPlayback.add(fn);
      return () => onPlayback.delete(fn);
    },
  };
  /** The record of a playback that is over goes, and its level with it. */
  async function keepPlayback(key, record) {
    const name = key.slice(playbackPrefix.length);
    clearTimeout(ending.get(name));
    ending.delete(name);
    if (record === undefined) {
      if (state.has(levelKey(id, name))) await own(levelKey(id, name), undefined);
    } else if (record.releasedAt != null) {
      const wait = Math.min(2 ** 31 - 1, Math.max(0, endOf(record) + LINGER_MS - now()));
      ending.set(name, setTimeout(() => own(key, undefined).catch((err) => warn(`${key}: ${err.message}`)), wait));
    }
    for (const fn of onPlayback) fn(name, record);
  }

  const api = {
    on(pattern, fn, { check } = {}) {
      const h = { pattern, fn, check };
      handlers.add(h);
      handlerCache.clear();
      return () => {
        handlers.delete(h);
        handlerCache.clear();
      };
    },
    get: (key) => state.get(key),
    entries: (prefix) => state.entries(prefix),
    set: (key, value, opts) => own(key, value, opts),
    delete: (key, opts) => own(key, undefined, opts),
    /** A set request for `key` (undefined deletes), as the `set/<id>/**` queryable runs it. */
    request: (key, value, opts) => (isOwnHeld(key) ? changeHeld(key, value, opts) : opts?.check ? applySet(key, value, opts) : requestInTurn(key, opts, () => applySet(key, value, opts))), // a check changes nothing, so no take waits for it
    /** `fn(key)` names the lane of a key: requests of different lanes do not wait for each other. Before start(). */
    lanes(fn) {
      laneOf = fn;
    },
    /** The channels to begin with, `{ <channel>: record }`: start() writes them when the extension has none. Before start(). */
    seedChannels(records) {
      seeds = records ?? {};
    },
    playbacks,
    /** Resolves once every queued request and own write's handlers have run. */
    idle,
    /** A device reports this value; for an owner that writes its reports later than they come (holds.js). */
    heard: (key, value) => holds?.heard(key, value),
    /** The host's: what this process holds against what the storage holds (values.js, sdk/node/host.js). */
    reconcile: (opts) => state.reconcile(patterns, opts),
    start() {
      return (started ??= (async () => {
        if (heldPrefix) await replay(heldPrefix, '**');
        if (playbackPrefix) {
          api.on(`${playbackPrefix}*`, (record, { key }) => keepPlayback(key, record));
          await replay(playbackPrefix, '**');
        }
        if (channelPrefix) {
          await replay(channelPrefix, '*');
          await seed();
        }
        await replay(prefix, '**');
        if (undeclared.length) warn(`${undeclared.length} stored key(s) that the manifest does not declare are left as they are: ${undeclared.slice(0, 5).join(', ')}${undeclared.length > 5 ? ', …' : ''}`);
        await idle();
        await holds?.start();
        for (const pattern of patterns) if (!isOwnPlayback(pattern) || playbacks.entries().length) serveSets(pattern);
        await Promise.all([...serving.values()].map((off) => off?.ready));
      })());
    },
    stop() {
      for (const off of serving.values()) off?.();
      serving.clear();
      holds?.stop();
      for (const timer of ending.values()) clearTimeout(timer);
    },
  };
  return api;
}
