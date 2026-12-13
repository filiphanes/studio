# Logic

Logic is the studio's reactive layer: small JavaScript rules that compute KV and bus values from other values. All
rules live in one folding panel.

## A rule is one KV record

```json
{
  "name": "Background follows the program volume",
  "enabled": true,
  "in": { "prog": "media/program/volume", "duck": ["audio/@duck", false] },
  "out": { "bg": "media/background/volume" },
  "code": "out.bg = inp.duck ? inp.prog * 0.2 : inp.prog * 0.7;"
}
```

The key is `logic/rule/<id>`. The engine is `createLogicEngine` in `backend.js`; the backend runs it straight on
its Zenoh session (`transport.js`), with no BusClient on the hot path.

- `in` names the inputs: `alias: "<key>"`, or `alias: ["<key>", default]`. `out` names the outputs:
  `alias: "<key>"`. A key is a Zenoh key expression: stored state (`media/program/volume`) or, with an `@`
  chunk, a stream on the bus (`audio/@duck`; `public/keyexpr.js` `keyKind`). An alias is a JavaScript
  identifier; a key has no spaces and none of `* ? $ #`. A key that still starts with `kv/` (written before state
  keys lost that prefix, `docs/MESH.md`) is an error that names the key to use.
- `code` is the body of `function (inp, out, state, now)`, compiled once per record revision. It reads
  `inp.<alias>`, assigns `out.<alias>`, and may keep values in `state` between runs (reset when the record
  changes). `now` is hub time in milliseconds. An output left `undefined` writes nothing, and an output whose
  value did not change is not written again.
- **Readiness:** an input without a default must have a value before the rule runs: a missing KV key, or a bus key
  with no message yet, keeps it waiting. An input with a default runs as soon as the key was looked up, with the
  default until a value arrives. A rule with no inputs runs once.
- An enabled rule runs once when it is ready and then whenever an input changes. Changes are batched: every due
  rule runs once on the next event-loop turn (`config.debounceMs`, 0, waits that long instead), and a rule whose
  output is another rule's input runs in the same batch.
- A KV output is a KV put; a bus output is a publish, and the backend answers a get on that key (a Zenoh
  queryable) with the last value, so a station that starts later or another rule sees it at once. The queryable
  goes away with the last rule that writes the key.
- **Run** (the row's play button, or `logic/@command/run`) evaluates the rule over the current values and writes
  its outputs, even when disabled. **Test** (`logic/@command/test`) does the same without writing.
- The code is plain JavaScript in the backend's process: there is no sandbox and no time limit, so an endless
  loop freezes the Logic backend until it is restarted. A rule that runs more than `config.maxRunsPerSecond` (100)
  times a second is paused as a possible feedback loop; editing it (or toggling enabled) clears that.
- Parameter links are rules too (`public/link-rule.js` is the record format, `public/param-links.js` the Inspector's link chrome): an Inspector field's ⇠ link is the rule
  `logic/rule/link-<hash>` with `link: { target, source }`, `in: { src }`, `out: { dst }`. A link to or from a
  field of a record (`<key>#<path>`) reads the record and merges the field (`in.cur` is the target record, which
  must exist). A rule whose `out` names a field's key shows on that field as "ƒ <name>", its manual control
  locked while the rule is enabled.
- Records from before `in`/`out` (`input[...]` and `return { ... }`) are not run. A link record is converted on
  load; any other shows "old format" in the panel until it is edited and saved in the new form.

## State and API

| Key | Meaning |
| --- | --- |
| `logic/rule/<id>` | `{ name, enabled, in, out, code }` (and `link` for a parameter link); the panel edits it with revision checks |
| `logic/@command/run` | `{ id }`: evaluate now and write the outputs; returns `{ ok, outputs: [{ alias, key, value }], ms }` |
| `logic/@command/test` | `{ id }`: the same, writing nothing |
| queryable `logic/@eval/<id>` | `{ <alias or key>: value }`: the rule as a callable service, a dry run with those inputs over the current values; returns `{ <out alias>: value }` |
| queryable `<bus output key>` | the last value a rule published there |
| queryable `logic/@status` | in memory: `{ now, topics, outputs, rules: { <id>: { enabled, ready, tripped, runs, lastError, compiled?, errorKind? } } }` |

`compiled: false` with `errorKind` (`compile`, `format`) marks a record the engine refused. Errors are also
published as `event/logic/error`. Nothing about a run is written to KV, so a busy rule cannot flood persistence.

## Panel

- One list of rules. A collapsed row is its enabled dot, name, status, **Run**, **Test**, **Duplicate** and
  **Delete**; clicking the name expands it. Only one rule is open at a time. The dot toggles enabled.
- The open editor has an inputs and an outputs list (alias, key and, for an input, an optional JSON default), a
  line-numbered code editor (Tab, Ctrl/Cmd+Enter, Ctrl/Cmd+S) and the Test results. An alias or key the engine
  would refuse is marked and the rule is not saved until it is fixed.
- Edits autosave with revision checks. A competing edit from another station offers **Reload** or **Overwrite**.

## Throughput

What limits a rule:

1. **The loop guard.** `config.maxRunsPerSecond` (100) is the only cap that is there on purpose. A legitimate
   stream faster than 100 Hz needs it raised.
2. **A hot KV key is coalesced.** KV keeps one value per key, so a rule sees the newest value, not every one. Use
   a stream (a key with an `@` chunk, `probe/@level`) when every message matters.
3. **Output writes.** Each output is one put on the backend's Zenoh session; the engine itself costs a few
   microseconds per rule.

Beneath 100 Hz none of this matters.

## Benchmark

`node ext/logic/test/logic.bench.mjs` runs the engine against an in-memory transport (no hub), reporting
trigger→output latency, runs/s and CPU per trigger. `node ext/logic/test/logic.hub.bench.mjs` measures the whole
path through a real scratch hub (only the shell and logic extensions): a station's KV write, the router and its
storage, the backend's subscriber, the run, the backend's put and the station's watch, next to the one-hop floor of
a plain write seen by a watch, with backend and hub CPU per trigger (`SCENARIO=…` picks scenarios,
`PROFILE_DIR=…` writes a CPU profile of the backend). `--saturate` measures capacity instead: unpaced writes with
the loop guard lifted, at several offered rates (`SWEEP=rules,outputs,rate|inf,kv|bus` runs one). Pace a load
generator with `setImmediate`, not `setTimeout(1)`: that is ~1.4 ms on macOS and sends in bursts that KV
coalesces. `ext/logic/test/logic.test.mjs` covers the behaviour through a real hub.
