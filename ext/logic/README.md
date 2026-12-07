# Logic

Logic is the studio's reactive layer: one folding panel, one editor, no input/output tables.

## A function is one KV record

```json
{
  "name": "Background follows the program volume",
  "enabled": true,
  "code": "return { 'media/background/volume': input['media/program/volume'] * 0.7 };"
}
```

The key is `logic/rule/<id>`. The body is a JavaScript function of `input`, `now` and `ctx`, compiled
once per revision by V8. (`in` is a JavaScript keyword, so the reactive proxy is named `input`.)

- `input["lyrics/index"]` reads a KV key. `input["bus:media/main/live"]` or `input["$media/main/live"]`
  reads the last message on a bus key.
- The returned object is the output: keys are KV keys by default; `bus:<key>` (or `$<key>`)
  publishes. `undefined` values are skipped.
- A bus output is a live value: subscribers get every change, and the backend answers a get on that key
  (a Zenoh queryable) with the last value it published — a station that starts later, `curl` through the REST
  plugin, or another function sees the current value without waiting for the next change. The queryable goes
  away with the last function that publishes the key.
- A KV address may name a field inside its record: `"<key>#<path>"` with a dotted path
  (`input['playout/main/layer/10/gate#openThreshold']`). Reading gives the field. Writing merges the field
  into the record: the record must exist (a field output never creates one), several fields of one key in
  one run become one write, field writes of a key land in order, and a merge that changes nothing is not
  written. Status and Test list such outputs with their `path`.
- Parameter links are functions too (`public/param-links.js`): an Inspector field's ⇠ link is the generated
  function `logic/rule/link-<hash>` with `link: { target, source }` and the body
  `return { '<target>': input['<source>'] };`, and a function whose body names a field's address as a string
  literal shows on that field as "ƒ <name>" (its manual control locked while the function is enabled).
- The **first evaluation registers the dependencies**: every property read through `input` becomes a
  watch. A dependency needs a value before an automatic run: a missing KV key or a bus dependency with no
  message yet (and no value published there by a function of this backend) keeps the function waiting; the Run button still executes it. If the code changes the keys it reads, the dependency set is updated on
  the next run.
- An enabled function runs once after loading and then whenever a dependency changes. A disabled
  function still performs a dry discovery so it is ready when enabled, but never writes or
  reacts. **Run** (the row's play button, or `command/logic/run`) executes even when disabled;
  **Test** (`command/logic/test`) is a dry run with the discovered inputs, outputs and `ctx.log`.
- Functions are synchronous. The context has no `process`, `require` or `fetch`; `eval` and
  `new Function` are disabled. `config.timeoutMs` (50 ms) bounds each run, a function that runs more
  than `config.maxRunsPerSecond` (100) times in one second is paused as a possible loop, and a direct write back to the same input
  with the same value is ignored for 250 ms. A loop is shown in the row and clears on edit or Run.
  Setting `timeoutMs` to `0` removes Node's per-batch watchdog (about 100 µs on macOS; see Throughput); an
  endless loop then freezes the Logic backend until the extension is restarted.
- A change schedules a batch for the next event-loop turn: every due function runs once, with no timer
  per function. `config.debounceMs` (0) waits that many milliseconds instead, coalescing a fast stream
  (a fader) into one evaluation. Output keys of one run are written concurrently, and a run does not wait
  for their acknowledgements: `kv.set` keeps one write in flight per key and sends only the newest value
  next, so an input that changes meanwhile runs at once and its writes still land in order. A failed write
  is reported in the row status and as `event/logic/error` when the acknowledgement arrives.
- `now` is hub time in milliseconds; `ctx.log(...)` writes to the backend log (and is returned by
  Test), `ctx.rule` is `{ id, name }`.

## State and API

| Key | Meaning |
| --- | --- |
| `logic/rule/<id>` | `{ name, enabled, code }`; the panel edits it with revision checks |
| `command/logic/run` | `{ id }` — run now and write outputs; returns `{ ok, deps, outputs, logs, ms }` |
| `command/logic/test` | `{ id }` — dry run; returns the same shape, writes nothing |
| queryable `logic/fn/<id>` | `{ input?: { <address>: value } }` — the function as a callable service: a dry run with those inputs over the current values (a field address `key#path` patches the record); returns the same shape, writes nothing |
| queryable `<bus output key>` | the last value a function published there |
| queryable `logic/status` | in-memory `{ rules: { <id>: { enabled, compiled, runs, lastRun, lastMs, lastSource, lastError, tripped, deps, lastOutputs } } }` |

`deps` is `[{ kind, address, value, has, ready }]`; `lastOutputs` is `[{ kind, address, value }]`. Nothing
about a run is written to KV, so a busy function cannot flood persistence.

## Panel

- One list of functions. A collapsed row is its enabled dot, name, status, **Run**, **Test**,
  **Duplicate** and **Delete**; clicking the name expands it. Only one function is open at a time.
  The dot toggles enabled, so the editor needs no second switch.
- The name is edited inline in the row. The open editor is a line-numbered code editor (Tab,
  Ctrl/Cmd+Enter, Ctrl/Cmd+S) whose height follows the typed lines — one line at minimum, 90 % of the
  panel at most — plus Test results and errors and a small "How it works" card from the header. A
  successful Run is reported by the row status; only a Test (which writes nothing) also lists its
  outputs.
- Edits autosave with revision checks. A competing edit from another station offers **Reload** or
  **Overwrite**. A missing dependency shows as waiting; the row's Run button bypasses readiness for a
  manual take.

The editor does not require an input/output table: the code's reads and returned object are the
contract. That keeps a function one key, and the first run discovers the watches.

## Throughput

(The figures below were measured before the bus moved to Zenoh; re-run the hub bench for current numbers.)

What limits a rule, from the outside in (measured with `ext/logic/test/logic.hub.bench.mjs --saturate`, backend over
the hub's WebSocket, KV in and out, one machine):

1. **The loop guard.** `config.maxRunsPerSecond` (100) is the only cap that is there on purpose: a rule
   above it is paused until edited or Run. A legitimate stream faster than 100 Hz needs it raised.
2. **A hot KV key is coalesced.** KV keeps one value per key, so when a key changes faster than a run
   (and the delivery behind it) completes, a rule sees the newest value, not every one. Use a bus key
   (`input["bus:…"]`) when every message matters.
3. **The watchdog.** With `timeoutMs` 50 each automatic batch pays Node's per-call watchdog (~100 µs), about
   two thirds of the backend's CPU at saturation. One rule on an input written 8,000 times a second runs
   once per write at ~70% of a core; with `timeoutMs: 0` the same load takes ~36% and the single-rule
   ceiling rises from ~8k to ~20k runs/s. With many rules in one batch the cost is shared (100 rules on one
   input: ~100k runs/s either way).
4. **Output writes.** Each output key is one KV write in flight at a time (`kv.set`, latest wins), so
   many rules writing distinct keys at 100k runs/s see about 60–80% of those values at the station: the
   rest were overwritten before they were sent.

Beneath 100 Hz none of this matters: a rule at the guard's limit costs about 1% of a core.

## Benchmark

`node ext/logic/test/logic.bench.mjs` runs the engine against an in-process KV/bus mock (no hub), reporting
trigger→output latency, runs/s and CPU per trigger; `--no-timeout` measures without Node's per-run
watchdog. `node ext/logic/test/logic.hub.bench.mjs` measures the whole path through a real scratch hub (only the
shell and logic extensions): a station's KV write, the router and its storage, the backend's watch, the run, the backend's
write and the station's watch, next to the one-hop floor of a plain write seen by a watch, with backend and
hub CPU per trigger (`SCENARIO=…` picks scenarios, `PROFILE_DIR=…` writes a CPU profile of the backend,
`--no-timeout` drops the watchdog). `--saturate` measures capacity instead: unpaced writes with the loop guard
lifted, at several offered rates (`SWEEP=rules,outputs,rate|inf,kv|bus` runs one). Pace a load generator with
`setImmediate`, not `setTimeout(1)`: that is ~1.4 ms on macOS, sends in bursts, and KV coalesces each burst into
one value, which looks exactly like a ~650/s cap.
With one rule the end-to-end latency is about two floors: the engine is a few microseconds per rule, and
most backend CPU is the KV write behind each output. `ext/logic/test/logic.test.mjs` covers the
behaviour through a real hub.
