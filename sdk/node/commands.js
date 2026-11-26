/**
 * Operator commands for extension backends: the manifest declares them, the backend runs them.
 *
 *   manifest.json   "commands": { "next": { "keys": ["n"], "scope": "panel" },
 *                                "playPause": { "input": { "type": ["object", "string"], … }, "keys": ["k"] } }
 *   const commands = createCommands(info, bus, manifest)
 *   await commands.register({ id, run })              run(arg) → result; throw to fail the command
 *   await commands.registerAll({ next: run, prev: run })
 *   commands.unregister(id) · commands.dispose()      (dispose: everything this process serves)
 *
 * A command is a named state transition an operator triggers (Next verse, Blackout, Stop all): `run` changes
 * state — it writes parameters (ctx.params.set) — and its return value is the reply, but only when the manifest
 * declares an `output` for it (otherwise the reply is null). Running a command is a
 * request on `command.<ext>.<id>`, served here as an endpoint of the extension's NATS service: the caller gets
 * the reply, or the error at once when no backend serves it, so an operator's GO never disappears silently.
 * `arg` is the context a panel or cue forwards (a channel id, a verse), or null.
 *
 * The declaration is the manifest's and nothing is written to KV: browsers list an extension's declared commands
 * while its status record (`ext.<id>`) says it is running, so a crashed backend leaves nothing stale. `input` is
 * the argument's JSON Schema (checked and coerced before `run`; an invalid argument fails with code 400 and never
 * reaches it), `output` describes the reply, `keys`/`scope` are the default shortcut and where it applies,
 * `safe`/`idempotent` say what running it twice does. Titles and descriptions are locale keys
 * `commands.<id>[.description]` in the extension's catalog. A command missing from the manifest can still be
 * served (any NATS client may request it), but no station lists it.
 */
import { coerce, deref } from '../../public/schema-registry.js';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function createCommands(info, bus, manifest = {}) {
  const declared = manifest.commands ?? manifest; // a manifest, or a bare command map (tests)
  const served = new Map(); // id → stop serving
  const subject = (id) => `command.${info.id}.${id}`;
  const checked = (def) => async (arg) => {
    let value = arg ?? null;
    // The input may `$ref` a manifest-wide `$defs` entry; validate against the resolved schema.
    const input =
      def.input && typeof def.input === 'object'
        ? deref(def.input, { ...def.input, $defs: { ...(manifest.$defs ?? {}), ...(def.input.$defs ?? {}) } })
        : null;
    if (input) {
      const res = coerce(value, input);
      if (res.errors.length) {
        const why = res.errors.map((e) => `${e.path.join('.') || 'argument'}: ${e.rule}`).join(', ');
        throw Object.assign(new Error(`${subject(def.id)}: invalid argument (${why})`), { code: 400 });
      }
      value = res.value;
    }
    const result = await def.run(value);
    return def.output ? (result ?? null) : null;
  };

  const api = {
    /** Serve (or replace) one command; resolves once the endpoint is up. */
    async register({ id, run }) {
      if (!ID_RE.test(String(id ?? ''))) throw new TypeError(`command id must match ${ID_RE}`);
      if (typeof run !== 'function') throw new TypeError(`command ${id}: run must be a function`);
      if (!declared?.[id]) console.warn(`[commands] ${subject(id)} is not declared in the manifest: it is served, but no station lists it`);
      served.get(id)?.();
      const stop = bus.serve(subject(id), checked({ ...(declared?.[id] ?? {}), id, run }));
      served.set(id, stop);
      await stop.ready;
    },
    /** Register several concurrently: `{ id: run }`. */
    async registerAll(runs) {
      await Promise.all(Object.entries(runs).map(([id, run]) => api.register({ id, run })));
    },
    /** Stop serving one command. */
    unregister(id) {
      served.get(id)?.();
      served.delete(id);
    },
    /** Stop serving every command (called on shutdown). */
    dispose() {
      for (const stop of served.values()) stop();
      served.clear();
    },
    /** The ids this process serves. */
    list: () => [...served.keys()],
  };
  return api;
}
