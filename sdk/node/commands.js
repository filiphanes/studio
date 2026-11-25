/**
 * Operator commands for extension backends: the manifest declares them, the backend runs them.
 *
 *   manifest.json   "commands": { "next": { "keys": ["n"], "scope": "panel" },
 *                                "playPause": { "input": { "type": ["object", "string"], … }, "keys": ["k"] } }
 *   const commands = createCommands(info, kv, bus, manifest.commands)
 *   await commands.register({ id, run })              run(arg) → result; throw to fail the command
 *   await commands.registerAll({ next: run, prev: run })
 *   await commands.unregister(id) · await commands.dispose()   (dispose: everything this process registered)
 *
 * A command is a named state transition an operator triggers (Next verse, Blackout, Stop all): `run` changes
 * state — it writes parameters (ctx.params.set) — and its return value is the reply. Running a command is a
 * request on `command.<ext>.<id>` (the same string as the KV key), served here as an endpoint of the extension's
 * NATS service: the caller gets the reply, or the error at once when no backend serves it, so an operator's GO
 * never disappears silently. `arg` is the context a panel or cue forwards (a channel id, a verse), or null.
 *
 * The declaration is the manifest's: `input` is the argument's JSON Schema
 * (checked and coerced before `run`; an invalid argument fails with code 400 and never reaches it), `output`
 * describes the reply, `keys`/`scope` are the default shortcut and where it applies, `safe`/`idempotent` say what
 * running it twice does. A def passed to register() may add or override keys/scope for commands defined at runtime.
 * The KV value is only what the shell needs before it has read the manifest: `{ keys?, scope? }`. Titles and
 * descriptions are locale keys `commands.<id>[.description]` in the extension's catalog. The hub clears command.<ext>.* when the extension
 * is disabled, removed or restarted; a backend registers its commands again on activate().
 */
import { coerce } from '../../public/schema-registry.js';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createCommands(info, kv, bus, declared = {}) {
  const registered = new Map(); // id → stop serving
  const key = (id) => `command.${info.id}.${id}`;
  const record = (def) => {
    const out = {};
    const keys = Array.isArray(def.keys) ? def.keys.map((k) => String(k).toLowerCase()).filter(Boolean) : [];
    if (keys.length) out.keys = keys;
    if (def.scope === 'panel') out.scope = 'panel';
    return out;
  };
  const checked = (def) => async (arg) => {
    let value = arg ?? null;
    if (def.input && typeof def.input === 'object') {
      const res = coerce(value, def.input);
      if (res.errors.length) {
        const why = res.errors.map((e) => `${e.path.join('.') || 'argument'}: ${e.rule}`).join(', ');
        throw Object.assign(new Error(`${key(def.id)}: invalid argument (${why})`), { code: 400 });
      }
      value = res.value;
    }
    return (await def.run(value)) ?? null;
  };

  const api = {
    /** Register (or replace) one command and serve it; resolves to the record written to KV. */
    async register(own) {
      if (!own || !ID_RE.test(String(own.id ?? ''))) throw new TypeError(`command id must match ${ID_RE}`);
      const def = { ...(declared?.[own.id] ?? {}), ...own };
      registered.get(def.id)?.();
      const stop = typeof def.run === 'function' ? bus.serve(key(def.id), checked(def)) : () => {};
      registered.set(def.id, stop);
      await stop.ready;
      const rec = record(def);
      await kv.put(key(def.id), rec);
      return rec;
    },
    /** Register several: `{ id: run }`. */
    async registerAll(runs) {
      for (const [id, run] of Object.entries(runs)) await api.register({ id, run });
    },
    /** Stop serving one command and remove it from KV. */
    async unregister(id) {
      registered.get(id)?.();
      registered.delete(id);
      await kv.delete(key(id));
    },
    /** Remove every command this process registered (called on shutdown). */
    async dispose() {
      const ids = [...registered.keys()];
      for (const stop of registered.values()) stop();
      registered.clear();
      await Promise.allSettled(ids.map((id) => kv.delete(key(id))));
    },
    /** The ids this process registered. */
    list: () => [...registered.keys()],
  };
  return api;
}
