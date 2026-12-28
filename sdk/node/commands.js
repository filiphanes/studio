/**
 * Operator commands for extension backends: the manifest declares them, the backend runs them.
 *
 *   manifest.json   "commands": { "next": { "keys": ["n"], "scope": "panel" },
 *                                "playPause": { "input": { "type": ["object", "string"], … }, "keys": ["k"] } }
 *   const commands = createCommands(info, bus, manifest)
 *   await commands.register({ id, run })              run(arg) → result; throw to fail the command
 *   await commands.registerAll({ next: run, prev: run })
 *   commands.dispose()                                (everything this process serves)
 *
 * A command is a named state transition an operator triggers (Next verse, Blackout, Stop all): `run` changes
 * state — it writes parameters (ctx.params.set) — and its return value is the reply, but only when the manifest
 * declares an `output` for it (otherwise the reply is null). Running a command is a
 * request on `<ext>/@command/<id>`, served here as a queryable of the extension's service: the caller gets
 * the reply, or the error at once when no backend serves it, so an operator's GO never disappears silently.
 * `arg` is the context a panel or cue forwards (a channel id, a verse), or null.
 *
 * A scheduled command (docs/MESH.md "Remote operators"): a request with the selector parameter `startAt=<hub ms>`
 * runs at that instant of the shared clock (bus.now()), not when it arrives, so a GO sent over a slow link lands
 * on time. The argument is checked first, so a refusal comes at once; the reply comes once the command has run.
 * A time already past runs at once, and one more than MAX_SCHEDULE_MS ahead is refused (`invalid`). With the parameter
 * `check` the argument is checked and nothing runs. A command takes no other parameter (`unsupported`).
 *
 * The declaration is the manifest's and nothing is written to KV: browsers list an extension's declared commands
 * while its backend holds its service token (`svc/<id>/<zid>`), so a crashed backend leaves nothing stale. `input` is
 * the argument's JSON Schema (checked and coerced before `run`; an invalid argument fails with `invalid` and never
 * reaches it), `output` describes the reply, `keys`/`scope` are the default shortcut and where it applies,
 * `safe`/`idempotent` say what running it twice does. Titles and descriptions are locale keys
 * `commands.<id>[.description]` in the extension's catalog. A command missing from the manifest can still be
 * served (any Zenoh client may request it), but no station lists it.
 */
import { coerce, errorsText } from '../../public/schema-registry.js';
import { commandKey } from '../../public/keyexpr.js';
import { isId } from '../../public/util.js';
import { fail } from '../../public/codes.js';
import { createSchedule, parseStartAt } from './schedule.js';

/** `{ startAt (hub ms, or null), check }` from a command request's selector parameters (`;` or `&` separated); any other is refused. */
function commandOptions(parameters = '') {
  const out = { startAt: null, check: false };
  for (const part of String(parameters).split(/[;&]/)) {
    if (!part) continue;
    const [name, value] = part.split('=');
    if (name === 'startAt') out.startAt = parseStartAt(value);
    else if (name === 'check') out.check = true;
    else throw fail('unsupported', `a command takes no ${JSON.stringify(name)}`);
  }
  return out;
}

export function createCommands(info, bus, manifest = {}, { settled, schedule = createSchedule(() => (typeof bus.now === 'function' ? bus.now() : Date.now())) } = {}) {
  const declared = manifest.commands ?? manifest; // a manifest, or a bare command map (tests)
  const served = new Map(); // id → stop serving
  const subject = (id) => commandKey(`${info.id}.${id}`);
  const checked = (def) => {
    // The input may `$ref` the manifest's `$defs`, at any depth: they are looked up in `root`.
    const input = def.input && typeof def.input === 'object' ? def.input : null;
    const root = input && { ...input, $defs: { ...manifest.$defs, ...input.$defs } };
    return async (arg, _key, { parameters } = {}) => {
      let value = arg ?? null;
      const { startAt, check } = commandOptions(parameters);
      if (input) {
        const res = coerce(value, input, root);
        if (res.errors.length) {
          const why = errorsText(res.errors, 'argument');
          throw fail('invalid', `${subject(def.id)}: invalid argument (${why})`);
        }
        value = res.value;
      }
      if (check) return null;
      if (startAt != null) await schedule.until(startAt, subject(def.id));
      const result = await def.run(value);
      // The caller reads what the command wrote as soon as it has the reply: store those writes first.
      if (settled) await settled();
      return def.output ? (result ?? null) : null;
    };
  };

  const api = {
    /** Serve (or replace) one command; resolves once the endpoint is up. */
    async register({ id, run }) {
      if (!isId(id)) throw new TypeError('command id must be 1-64 letters, digits, "-" or "_", starting with a letter or digit');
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
    /** Stop serving every command (called on shutdown). */
    dispose() {
      for (const stop of served.values()) stop();
      served.clear();
    },
  };
  return api;
}
