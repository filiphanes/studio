# Logic

Logic connects the studio's values: a target follows its sources, converted on the way, or something is done once when
conditions become true. Rules are built in a panel, not written: a rule is plain data, and no JavaScript runs.

## A rule is one KV record

```json
{
  "name": "Background follows the program volume",
  "enabled": true,
  "in": { "volume": "media/program/volume", "duck": ["audio/@duck", false] },
  "then": [{ "to": "media/background/volume", "formula": "if(duck, volume * 0.2, volume * 0.7)" }]
}
```

```json
{
  "name": "Dim the house on the last verse",
  "enabled": true,
  "once": true,
  "in": { "verse": "lyrics/live#index", "count": "lyrics/live#count" },
  "when": { "all": [{ "formula": "verse = count - 1" }] },
  "then": [
    { "to": "dmx/house", "value": 0.2 },
    { "to": "chat/@command/send", "value": { "level": "ok" } },
    { "to": "chat/@command/send#text", "text": "Verse {verse + 1} of {count}: last one" }
  ]
}
```

(The keys are examples.) The record is `logic/rule/<id>`. `common.js` is the format, its checks (`ruleProblems`) and
its one evaluation (`compileRule`), used by the backend and by the panel's live preview alike; `formula.js` is the
formula language.

- **`in`: the sources.** `name: "<address>"`, or `name: ["<address>", value]` with the value to use while there is none.
  An address is a key, or `<key>#<field path>` for a field inside its record: stored state or, with an `@` chunk, a
  stream (`public/keyexpr.js` `keyKind`). A name is letters, digits and `_`, and no word of the formula language.
- **`when`: the conditions** (optional), `all` or `any` of `{ value: "<name>", is, to }` and `{ formula }`. `is` is one of
  `= != > >= < <= contains empty filled`. A source without a value meets no condition but `empty`.
- **`then`: the targets**, each `to` an address and one conversion:

  | Conversion | Writes |
  | --- | --- |
  | `from: "<name>"` | the value as it is |
  | `from`, `scale: { in: [lo, hi], out: [lo, hi], digits? }` | one range moved onto another, clamped; either may run downwards |
  | `from`, `table: [[in, out], …]`, `else?` | the row's value, `else` for any other, nothing without `else` |
  | `formula: "a * 0.7"` | the result |
  | `text: "Verse {index + 1}"` | a text; each `{…}` is a formula |
  | `value: …` | always the same |

  A result that is missing or no finite number writes nothing. A field (`<key>#<path>`) is merged into its record by
  the key's owner, so the rest of the record is left alone.
- **Formulas:** numbers, `"text"`, `true false null`, the sources by name, `+ - * / %`, `= != < <= > >=`,
  `and or not`, parentheses, and `if(test, then, else)`, `abs ceil clamp contains db floor gain length lower max min
  round scale upper` (`db(x)`: a linear gain in dB, `gain(x)`: back). `+` joins when either side is a text.

## Follow, or act once

- **Follow** (the default): the targets are written when the conditions start to hold, and then whenever a result
  changes, until they no longer hold; the targets then keep their last value.
- **Act once** (`once: true`): everything in `then` is written each time the conditions *become* true; without
  conditions, each time a stored source changes and at every message of a stream, also when it says the same again
  (a button pressed twice). With conditions the same message again changes nothing: `cue = 3` was true already, so a
  trigger that repeats belongs in the address (`osc/@in/cue/3`), not in a condition. Only such a rule can run a command, `<ext>/@command/<id>`: `value` is the
  command's argument, and `<ext>/@command/<id>#<field>` fills one field of it. Lines for one command are one call.
- **Nothing fires by itself:** the first look after a start, or after the rule was edited or enabled, only notes where
  things stand. The first value of a stored key is no change either; the first message of a stream is.
- A command that cannot be delivered (no session, nobody answers) is reported and never repeated later.

## How it runs

- Changes are batched: every due rule runs once on the next event-loop turn (`config.debounceMs`, 0, waits that long
  instead), and a rule fed by another rule's target runs in the same batch.
- A stored target is a `set` request to the key's owner, the newest value waiting while one is in flight; what the owner
  refuses is the rule's error. A stream target is a publish, and the backend answers a get on that key with the last
  value.
- A rule that runs more than `config.maxRunsPerSecond` (100) times a second is stopped as a loop; editing or
  re-enabling it clears that. The panel warns while a loop is being built.
- A rule with a mistake is not run, nor is the version it replaced. A disabled rule may be unfinished.
- Parameter links are rules too (`public/link-rule.js`, `public/param-links.js`): an Inspector field's ⇠ link is
  `logic/rule/link-<hash>` with `link: { target, source }`. A rule that follows into a field shows on it as "ƒ <name>",
  its manual control locked while the rule is enabled; a rule that acts once leaves the field free.
- Records from when rules were JavaScript (`code`) are kept and shown, never run. A link record is generated again.

## State and API

| Key | Meaning |
| --- | --- |
| `logic/rule/<id>` | `{ name, enabled, in, when?, once?, then }` (and `link` for a parameter link) |
| `logic/@command/run` | `{ id }`: write the targets now, whatever the conditions say, also for a disabled rule; returns `{ ok, met, outputs: [{ to, value }] }` |
| `logic/@command/test` | `{ id }`: the same, writing nothing |
| queryable `logic/@eval/<id>` | `{ <name or address>: value }`: a dry run with those sources over the current values; returns `{ met, outputs }` |
| queryable `<stream target>` | the last value a rule published there |
| queryable `logic/@status` | in memory: `{ now, topics, outputs, rules: { <id>: { enabled, ready, met, tripped, runs, acted, lastError, errorKind? } } }` |

`runs` counts evaluations, `acted` those that wrote something. `errorKind` marks a record that does not run: `rule` (a
mistake), `draft` (unfinished and disabled), `format` (old). Errors are also published as `event/logic/error`. Nothing
about a run is written to KV, so a busy rule cannot flood persistence.

## Panel

- One list of rules: the enabled dot, the name, what feeds what, the status and **Run**; clicking the name opens the
  rule. **Duplicate** and **Delete** (held) are beside Run.
- The open rule (`builder.js`) is three lists. **Sources** and targets take an address with suggestions from everything the
  studio holds and declares, each with its value now; a new source is named after its address, and renaming it renames
  it in every condition and formula. **Conditions** show a dot that is lit while each holds. **Targets** show what would
  be written; a fixed value and a command's argument are edited with the form their extension declares.
- **Learn**, on a source's line while an extension offers it (OSC, MIDI), takes the source from a device: press it, then
  press the key or move the control. It chooses 0.4 s after the first message, and the control that sent the most wins
  (`learn.js`); Esc or a second press ends it, and so do 30 s without a message. The gesture is a real one: other rules
  that use that control act on it.
- Edits save themselves with revision checks; a competing edit from another station offers **Reload** or **Overwrite**.
  An enabled rule is saved only while it has no mistakes, so the version that runs is never a half-typed one.

## Throughput

What limits a rule:

1. **The loop guard.** `config.maxRunsPerSecond` (100) is the only cap that is there on purpose. A legitimate
   stream faster than 100 Hz needs it raised.
2. **A hot KV key is coalesced.** KV keeps one value per key, so a rule sees the newest value, not every one. Use
   a stream (a key with an `@` chunk, `probe/@level`) when every message matters: a rule that acts once takes them one
   by one, in order. A rule that follows takes the newest.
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
coalesces. `ext/logic/test/logic.test.mjs` covers the behaviour through a real hub, `rule.test.mjs` the format and the
formulas, `logic-panel.test.mjs` the panel in a browser.
