/**
 * Channels (ctx.channels): the named, operator-created units of an extension — media channels, OGraf
 * renderers, playout programs, display windows. Each is one KV record `channel/<ext>/<id>` ({ name?, order?, …its
 * config }), persisted by the hub and owned by the extension (docs/MESH.md "Rule 1"): another client adds, edits or
 * removes a channel with a request on `set/channel/<ext>/<id>` (`?delete` removes it), which this module serves;
 * the backend brings it up or down before it answers. The channel's parameters live under `<ext>/<id>/…`
 * (media/main/file), so every channel of every extension is addressed the same way.
 *
 *   ctx.channels.watch((id, config | undefined, meta) => …) → off   current channels first (meta.initial);
 *                                        off.ready resolves once this listener has seen them
 *   await ctx.channels.ready()           the current channels are known (and delivered to the listeners so far)
 *   ctx.channels.get(id) → config        ctx.channels.list() → [[id, config]]
 *   await ctx.channels.put(id, config)   await ctx.channels.delete(id)   the backend's own changes
 *   await ctx.channels.seed(defaults) → [[id, config]]   write { id: config } entries when the extension has
 *                                        no channel yet and return the channels known afterwards
 *
 * Listeners run one at a time, in order (an async listener finishes before the next change is handled), so
 * bringing a channel up and taking it down never interleave. A request is checked like a parameter
 * (sdk/node/params.js): `merge` and `create` work as there, the manifest's `channel/<id>/*` schema coerces it or
 * refuses it (`invalid`), `check` stops there, and a listener that throws refuses it with its error (OGraf refuses to remove a
 * renderer that still has sources). Nothing refused is written. A removed channel takes its parameters with it:
 * once the listeners have run, every key under `<ext>/<id>/` is deleted.
 *
 * Some ids are not channels at all: every literal second chunk of the manifest's `<id>/…` property patterns
 * (and of a per-channel stream key `<id>/<seg>/*`) is reserved (see `reservedChannelIds`) because it names
 * an extension-level collection — `input` in `playout/input/**`, `presets` in `ograf/presets/*`. A channel of
 * that name would have its purge delete the collection, so a request for `channel/<id>/<reserved>` is refused
 * (`invalid`), and the purge never touches `<id>/<reserved>/**`.
 */
import { createValues, failure, refusal } from './values.js';
import { createQueue, requested, serveSet } from './params.js';
import { createSchedule } from './schedule.js';
import { keyOfSet } from '../../public/keyexpr.js';
import { isId } from '../../public/util.js';

/**
 * The channel ids a manifest reserves (a `Set` of strings).
 *
 * - Every `properties` pattern `<id>/<seg>/…` whose second chunk `<seg>` is a literal (not `*` or `**`):
 *   `<seg>` names an extension-level collection (`playout/input/**`, `ograf/presets/*`), so a channel of
 *   that name would have its purge delete the collection.
 * - Every stream `events.<name>.key` pattern `<id>/<seg>/<field>` whose second chunk is a literal and
 *   whose third is a wildcard: the stream is per-`<seg>`, so a channel named `<seg>` would share the
 *   namespace. An extension-wide stream with two chunks (`playout/stats`) does not reserve a channel id.
 *
 * Exported for panels, which hold the same resolved manifest (`catalog/<id>`) and must not offer
 * a reserved name.
 */
export function reservedChannelIds(manifest) {
  const out = new Set();
  const id = manifest?.id;
  const properties = manifest?.properties;
  if (typeof id !== 'string' || !id || typeof properties !== 'object' || properties === null) return out;
  for (const pattern of Object.keys(properties)) {
    const segs = String(pattern).split('/');
    const seg = segs[1];
    if (segs[0] !== id || segs.length < 2 || !seg || seg === '*' || seg === '**') continue;
    out.add(seg);
  }
  const events = manifest?.events;
  if (typeof events === 'object' && events !== null) {
    for (const event of Object.values(events)) {
      const key = event?.key;
      if (typeof key !== 'string') continue;
      const segs = key.split('/');
      const seg = segs[1];
      const perChannel = segs.length >= 3 && (segs[2] === '*' || segs[2] === '**');
      if (segs[0] !== id || !seg || seg === '*' || seg === '**' || !perChannel) continue;
      out.add(seg);
    }
  }
  return out;
}

export function createChannels({ id, kv, warn = console.warn, properties = {}, events, params, serve = null, schedule = createSchedule(() => Date.now()) }) {
  const prefix = `channel/${id}/`;
  // `params` is a createParams instance: the channels share its manifest schema and its writer, and a purge
  // deletes the parameters through it (their handlers see the deletion). A standalone caller passes
  // `properties`/`events` instead.
  const state = params?.values ?? createValues({ id, kv, events, properties, warn });
  const report = events ?? state.events;
  const reserved = reservedChannelIds({ id, properties }); // ids naming `<id>/<seg>/…` collections, never channels
  const listeners = new Set();
  const queue = createQueue();
  let started = null;
  let serving = null;
  const check = (instanceId) => {
    if (!isId(instanceId)) throw failure('invalid', 'instance id must be 1-64 letters, digits, "-" or "_", starting with a letter or digit');
    return `${prefix}${instanceId}`;
  };
  const channels = () => state.entries(prefix);
  const notify = async (instanceId, value, meta) => {
    for (const fn of [...listeners]) if (listeners.has(fn)) await fn(instanceId, value, meta);
  };
  /** A removed channel's parameters go with it (never an extension-level collection). */
  const purge = async (instanceId) => {
    if (reserved.has(instanceId)) return;
    const keys = new Set([...state.entries(`${id}/${instanceId}/`).map(([key]) => key), ...(await kv.keys(`${id}/${instanceId}/**`).catch(() => []))]);
    const remove = params?.delete ?? ((key) => state.write(key, undefined));
    await Promise.allSettled([...keys].map((key) => remove(key)));
  };

  /** The shared checks of a change: the id, `create`, `merge` and the schema. Returns the value as it will be written. */
  const accept = (key, value, opts = {}) => {
    const instanceId = key.slice(prefix.length);
    check(instanceId);
    if (reserved.has(instanceId)) throw failure('invalid', `${key} is a reserved channel id`);
    if (opts.create && state.has(key)) throw failure('exists', `${key} exists`);
    return state.check(key, requested(key, value, state.get(key), opts));
  };

  /** A set request: validate, apply (the listeners), write, answer. */
  async function apply(key, value, opts = {}) {
    value = accept(key, value, opts);
    const instanceId = key.slice(prefix.length);
    if (opts.check) return { ok: true, value: value ?? null, revision: null };
    const previous = state.get(key);
    const before = state.revision(key);
    if (value === undefined && !state.has(key)) return { ok: true, value: null, revision: null };
    // Held before the listeners run, so they read the record they apply (get/list); a refusal puts the last back.
    state.commit(key, value);
    try {
      await notify(instanceId, value, { key, initial: false, own: false, deleted: value === undefined, previous });
    } catch (err) {
      if (value === undefined ? !state.has(key) : state.get(key) === value) state.commit(key, previous, before);
      throw refusal(err);
    }
    if (value === undefined ? state.has(key) : state.get(key) !== value) return { ok: true, value: state.get(key) ?? null, revision: state.revision(key) };
    const revision = await state.write(key, value, opts.at);
    if (value === undefined) await purge(instanceId);
    return { ok: true, value: value ?? null, revision };
  }

  /**
   * The backend's own change: checked and written at once; the listeners then see it in turn (own: true), so a
   * listener may await it. A listener that throws puts the previous record back. Resolves with the revision.
   */
  async function own(instanceId, value, { create } = {}) {
    const key = check(instanceId);
    value = accept(key, value, { create });
    const previous = state.get(key);
    if (value === undefined && !state.has(key)) return null;
    const revision = await state.write(key, value);
    if (started)
      queue.run(async () => {
        if (value === undefined ? state.has(key) : state.get(key) !== value) return; // replaced before its turn
        try {
          await notify(instanceId, value, { key, revision, initial: false, own: true, deleted: value === undefined, previous });
        } catch (err) {
          warn(`${key}: ${err.message}`);
          report?.error('error', err, { address: key });
          await state.write(key, previous).catch(() => {});
          return;
        }
        if (value === undefined) await purge(instanceId);
      });
    else if (value === undefined) await purge(instanceId);
    return revision;
  }

  const ready = () =>
    (started ??= (async () => {
      const stored = [];
      const off = kv.watch(`${prefix}*`, (key, value, meta) => {
        if (meta.initial && value !== undefined) stored.push({ key, value, meta });
      });
      await off.ready;
      off();
      // Records this process wrote before (seed, activate()) are delivered with their own values.
      const seen = new Set(stored.map((e) => e.key));
      for (const [key, value] of channels()) if (!seen.has(key)) stored.push({ key, value, meta: { revision: state.revision(key) } });
      for (const { key, value, meta } of stored) {
        await queue.run(async () => {
          const instanceId = key.slice(prefix.length);
          let checked = state.get(key);
          if (!state.has(key)) {
            try {
              checked = accept(key, value);
            } catch (err) {
              // An event names what went wrong in the domain's word: a reserved id, else an invalid record.
              report?.error('error', err.message, { code: reserved.has(instanceId) ? 'reserved' : 'invalid', address: key, data: { value } });
              await state.write(key, undefined).catch(() => {});
              return;
            }
            state.commit(key, checked, meta.revision);
          }
          try {
            await notify(instanceId, checked, { key, revision: meta.revision, initial: true, own: false, deleted: false });
          } catch (err) {
            warn(`${key}: ${err.message}`);
            report?.error('error', err, { address: key });
          }
        });
      }
      if (serve)
        serving = serve(`set/${prefix}*`, (data, wire, { parameters } = {}) => serveSet(schedule, wire, data, parameters, (value, opts) => api.request(keyOfSet(wire), value, opts)));
      await serving?.ready;
    })());

  const api = {
    ready,
    watch(fn) {
      let replayed;
      if (started) {
        replayed = queue.run(async () => {
          for (const [key, value] of channels()) {
            if (!listeners.has(fn)) return;
            try {
              await fn(key.slice(prefix.length), value, { key, initial: true });
            } catch (err) {
              warn(`${key}: ${err.message}`);
            }
          }
        });
      }
      listeners.add(fn);
      replayed ??= ready();
      const off = () => listeners.delete(fn);
      off.ready = replayed.then(() => {});
      return off;
    },
    get: (instanceId) => state.get(`${prefix}${instanceId}`),
    list: () => channels().map(([key, value]) => [key.slice(prefix.length), value]),
    put: (instanceId, config, opts) => own(instanceId, config, opts),
    delete: (instanceId, opts) => own(instanceId, undefined, opts),
    /** A set request for `channel/<id>/<instance>` (undefined deletes), as the queryable runs it. */
    request: (key, value, opts) => (opts?.check ? apply(key, value, opts) : queue.run(() => apply(key, value, opts))),
    stop() {
      serving?.();
      serving = null;
    },
    /**
     * First run: write the defaults when the extension has no channel yet (never overwrites). Returns the
     * channels known afterwards, `[[id, config]]`: the existing records, or the defaults it wrote.
     */
    async seed(defaults) {
      await ready();
      const existing = channels();
      if (existing.length) return existing.map(([key, value]) => [key.slice(prefix.length), value]);
      const seeded = [];
      for (const [instanceId, config] of Object.entries(defaults ?? {})) {
        try {
          await own(instanceId, config, { create: true });
          seeded.push([instanceId, state.get(`${prefix}${instanceId}`)]);
        } catch (err) {
          warn(`${prefix}${instanceId}: ${err.message}`);
        }
      }
      return seeded;
    },
  };
  return api;
}
