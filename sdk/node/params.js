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
 *   3. the value is checked against the manifest property schema: coerced and clamped, or refused (`invalid`);
 *   4. the handlers run (a write is a take, also a repeated value); a throwing one refuses it with its error
 *      (its code when it is one of the bus's, else `invalid`);
 *   5. the value is written, stamped by this process, and the reply is { ok, value, revision }.
 * With `check` only 1 to 3 and the handlers' own checks run: nothing is applied or written, and the reply has the value
 * as it would be, with a null revision.
 * Nothing refused reaches the KV, so nothing has to be put back. Requests run one at a time, in arrival order. A backend whose
 * keys belong to several devices names a lane for each (`lanes((key) => key.split('/')[1])`, before start()): then only
 * the requests of one lane wait for each other, and a device that does not answer holds up no other.
 * With `startAt=<show ms>` all of it happens at that instant instead of on arrival (schedule.js). The handlers get that
 * instant as `updated`, and the write is stamped with it (or just after this process's last write, when newer).
 *
 * The backend's own writes (params.set) are checked the same way and stored at once; their handlers then run in
 * turn with `own: true` (a handler may await params.set without waiting for itself). A throwing handler of an
 * own write is reported (`event/<id>/error`) and the previous value written back.
 * start() replays the stored keys (`initial: true`), the channels before everything else, and then serves the requests.
 * Keys without a handler are held for `get` and written like any other. The contract: docs/MESH.md "Rule 1".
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
import { isId } from '../../public/util.js';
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
 * change is stamped with.
 */
export async function serveSet(schedule, wire, data, parameters, apply) {
  const opts = setOptions(parameters);
  if (opts.startAt != null && (await schedule.until(opts.startAt, wire))) opts.at = opts.startAt;
  return apply(opts.delete ? undefined : data, opts);
}

/** The value a set request applies: its payload, or with `merge` the payload merged into `current` (an object). */
export function requested(key, value, current, opts) {
  if (!opts?.merge) return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw fail('invalid', `${key}: merge takes an object`);
  return mergePatch(current, value);
}

/**
 * The job queue: functions run one at a time, in order, each settling its own promise. A
 * throwing job is reported to its caller only. A job never runs inside run() itself: the caller finishes its
 * synchronous work first (a listener registered right after queueing its replay is there when the replay runs).
 */
export function createQueue() {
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
          try {
            job.resolve(await job.fn());
          } catch (err) {
            job.reject(err);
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
    run: (fn) =>
      new Promise((resolve, reject) => {
        jobs.push({ fn, resolve, reject });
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

export function createParams({ id, kv, events, properties = {}, $defs, warn = console.warn, serve = null, now = () => Date.now(), prefix = `${id}/`, channels = true, schedule = createSchedule(now) }) {
  const state = createValues({ id, kv, events, properties, $defs, warn });
  const handlers = new Set(); // { pattern, fn, check }
  const handlerCache = new Map(); // key → the handlers matching it (registrations are rare; cleared when they change)
  const queues = new Map(); // lane → its queue; one for all unless the backend says otherwise
  let laneOf = () => '';
  const queueOf = (key) => {
    const lane = channelOf(key) == null ? laneOf(key) : CHANNELS;
    if (!queues.has(lane)) queues.set(lane, createQueue());
    return queues.get(lane);
  };
  const idle = () => Promise.all([...queues.values()].map((queue) => queue.idle())).then(() => {});
  let started = null;
  let serving = [];
  let seeds = {};

  const channelPrefix = channels ? `channel/${id}/` : null;
  const reserved = reservedChannelIds({ id, properties });
  /** The channel whose record a key is, or null for any other key. */
  const channelOf = (key) => (channelPrefix && key.startsWith(channelPrefix) ? key.slice(channelPrefix.length) : null);
  /** Refuses a key that is not this owner's, and a channel of an impossible name. */
  const owned = (key) => {
    const channel = channelOf(key);
    if (channel == null) {
      if (isValidKey(key) && key.startsWith(prefix)) return;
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
    const previous = state.get(key);
    const before = state.revision(key);
    const updated = opts.at ?? now();
    const meta = { key, revision: null, updated, initial: false, own: false, deleted: value === undefined, previous };
    if (opts.check) {
      await runChecks(handlersFor(key), value, meta).catch((err) => {
        throw refusal(err);
      });
      return { ok: true, value: value ?? null, revision: null };
    }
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
    const revision = await state.write(key, value, updated);
    // Before start() the replay delivers it (initial), as it does every stored key.
    const closes = value === undefined && channelOf(key) != null;
    if (started && (closes || handlersFor(key).length)) queueOf(key).run(() => applyOwn(key, value, previous, revision, updated));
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
      await queueOf(key).run(async () => {
        const mine = state.has(key);
        let value = mine ? state.get(key) : storedValue;
        try {
          owned(key);
          value = state.check(key, value);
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
        await queueOf(key).run(() => deliver(key, value, { revision, updated, own: true }));
      } catch (err) {
        warn(`${key}: ${err.message}`);
      }
    }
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
    request: (key, value, opts) => (opts?.check ? applySet(key, value, opts) : queueOf(key).run(() => applySet(key, value, opts))), // a check changes nothing, so no take waits for it
    /** `fn(key)` names the lane of a key: requests of different lanes do not wait for each other. Before start(). */
    lanes(fn) {
      laneOf = fn;
    },
    /** The channels to begin with, `{ <channel>: record }`: start() writes them when the extension has none. Before start(). */
    seedChannels(records) {
      seeds = records ?? {};
    },
    /** Resolves once every queued request and own write's handlers have run. */
    idle,
    /** The host's: what this process holds against what the storage holds (values.js, sdk/node/host.js). */
    reconcile: (opts) => state.reconcile([`${prefix}**`, ...(channelPrefix ? [`${channelPrefix}*`] : [])], opts),
    start() {
      return (started ??= (async () => {
        if (channelPrefix) {
          await replay(channelPrefix, '*');
          await seed();
        }
        await replay(prefix, '**');
        await idle();
        const patterns = [`${prefix}**`, ...(channelPrefix ? [`${channelPrefix}*`] : [])];
        if (serve)
          serving = patterns.map((pattern) =>
            serve(`set/${pattern}`, (data, wire, { parameters } = {}) => serveSet(schedule, wire, data, parameters, (value, opts) => api.request(keyOfSet(wire), value, opts))),
          );
        await Promise.all(serving.map((off) => off?.ready));
      })());
    },
    stop() {
      for (const off of serving.splice(0)) off?.();
    },
  };
  return api;
}
