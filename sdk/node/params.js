/**
 * Parameters (ctx.params): an extension's state as KV keys under its own id. Only this backend writes them
 * (docs/MESH.md "Rule 1"); every other client asks with a request on `set/<id>/<key>`, which this module serves.
 *
 *   ctx.params.on(pattern, async (value, meta) => …, { check }) → off
 *       meta: { key, revision, updated, initial, own, deleted, previous }
 *       check(value, meta) throws when the value cannot work now (a file that is gone, an unknown channel) and
 *       changes nothing. It runs before the handlers, and alone for a request that only asks (`check`); not for a
 *       value replayed at start, which was accepted when it was written.
 *   ctx.params.set(key, value, { create }) → revision     delete(key) · get(key) · start()
 *   ctx.params.entries(prefix) → [[key, value]]           the keys held under a prefix, in write order
 *   ctx.params.lanes((key) => lane)                       keys that need not wait for each other (below)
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
 * start() replays the stored keys (`initial: true`) and then serves the requests. Keys without a handler are
 * held for `get` and written like any other. The contract: docs/MESH.md "Rule 1".
 */
import { isValidKey, keyOfSet, matchKey } from '../../public/keyexpr.js';
import { createSchedule, parseStartAt } from './schedule.js';
import { createValues, failure, mergePatch, refusal } from './values.js';

/** What a set request may carry here: `lead` is a leader's zid, which only an engine checks (fencing). */
const SET_PARAMETERS = new Set(['delete', 'merge', 'create', 'check', 'lead', 'startAt']);

/** `delete`, `merge`, `create` and (when given) `check` and `startAt` from a set request's selector parameters (`;` or `&` separated); any other is refused. */
export function setOptions(parameters = '') {
  const out = { delete: false, merge: false, create: false };
  for (const part of String(parameters).split(/[;&]/)) {
    if (!part) continue;
    const [name, value] = part.split('=');
    if (!SET_PARAMETERS.has(name)) throw failure('unsupported', `a set request here takes no ${JSON.stringify(name)}`);
    if (name === 'startAt') out.startAt = parseStartAt(value);
    else if (name !== 'lead') out[name] = true;
  }
  if (out.delete && (out.merge || out.create)) throw failure('invalid', 'delete takes neither merge nor create');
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
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw failure('invalid', `${key}: merge takes an object`);
  return mergePatch(current, value);
}

/**
 * The job queue both pipelines use: functions run one at a time, in order, each settling its own promise. A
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
export function createParams({ id, kv, events, properties = {}, warn = console.warn, serve = null, now = () => Date.now(), prefix = `${id}/`, channels = true, schedule = createSchedule(now) }) {
  const state = createValues({ id, kv, events, properties, warn });
  const handlers = new Set(); // { pattern, fn, check }
  const handlerCache = new Map(); // key → the handlers matching it (registrations are rare; cleared when they change)
  const queues = new Map(); // lane → its queue; one for all unless the backend says otherwise
  let laneOf = () => '';
  const queueOf = (key) => {
    const lane = laneOf(key);
    if (!queues.has(lane)) queues.set(lane, createQueue());
    return queues.get(lane);
  };
  const idle = () => Promise.all([...queues.values()].map((queue) => queue.idle())).then(() => {});
  let started = null;
  let serving = null;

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
    if (!isValidKey(key) || !key.startsWith(prefix)) throw failure('invalid', `${key} is not a key of ${prefix.slice(0, -1)}`);
    const it = state.info(key);
    if (it.readOnly) throw failure('read-only', `${key} is read-only`);
    if (opts.create && state.has(key)) throw failure('exists', `${key} exists`);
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
    }
  }

  /** The owner's write: checked, stored at once, its handlers queued. Resolves with the revision. */
  async function own(key, value, { create } = {}) {
    if (!key.startsWith(prefix)) throw failure('invalid', `${key} is not a key of ${prefix.slice(0, -1)}`);
    if (create && state.has(key)) throw failure('exists', `${key} exists`);
    value = state.check(key, value);
    const previous = state.get(key);
    const updated = now();
    const revision = await state.write(key, value, updated);
    // Before start() the replay delivers it (initial), as it does every stored key.
    if (started && handlersFor(key).length) queueOf(key).run(() => applyOwn(key, value, previous, revision, updated));
    return revision;
  }

  /** The startup replay: every stored key, in storage order, as initial; a key this process already wrote keeps its value. */
  async function replay() {
    const stored = [];
    const off = kv.watch(`${prefix}**`, (key, value, meta) => {
      if (meta.initial && value !== undefined) stored.push({ key, value, meta });
    });
    await off.ready;
    off();
    // Keys this process wrote during activate() that the read did not see yet are replayed too.
    const seen = new Set(stored.map((e) => e.key));
    for (const [key, value] of state.entries(prefix)) if (!seen.has(key)) stored.push({ key, value, meta: { revision: state.revision(key), updated: now() } });
    for (const { key, value: storedValue, meta } of stored) {
      await queueOf(key).run(async () => {
        const mine = state.has(key);
        let value = mine ? state.get(key) : storedValue;
        try {
          value = state.check(key, value);
        } catch (err) {
          // Stored by an older version of the extension, or by hand: reported and removed, never applied.
          events?.error('error', err.message, { code: 'invalid', address: key, data: { value } });
          await state.write(key, undefined).catch(() => {});
          return;
        }
        if (!mine) state.commit(key, value, meta.revision);
        const full = { key, revision: meta.revision, updated: meta.updated, initial: true, own: mine, deleted: false, previous: undefined };
        try {
          await runHandlers(handlersFor(key), value, full);
        } catch (err) {
          warn(`${key}: ${err.message}`);
          events?.error('error', err, { address: key });
        }
      });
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
    /** Resolves once every queued request and own write's handlers have run. */
    idle,
    /** The host's: what this process holds against what the storage holds (values.js, sdk/node/host.js). */
    reconcile: (opts) => state.reconcile([`${prefix}**`, ...(channels ? [`channel/${id}/*`] : [])], opts),
    start() {
      return (started ??= (async () => {
        await replay();
        await idle();
        if (serve)
          serving = serve(`set/${prefix}**`, (data, wire, { parameters } = {}) => serveSet(schedule, wire, data, parameters, (value, opts) => api.request(keyOfSet(wire), value, opts)));
        await serving?.ready;
      })());
    },
    stop() {
      serving?.();
      serving = null;
    },
  };
  // The shared schema and value core, so ctx.channels (same manifest, same writer) reuses it.
  Object.defineProperty(api, 'values', { value: state });
  return api;
}
