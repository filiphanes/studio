# Logic

Logic connects the studio's values: a target follows its sources, converted on the way, or is held while conditions are
true and then goes back, or something is done once when they become true. Rules are built in a panel, not written: a rule
is plain data, and no JavaScript runs.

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
  "when": { "all": [{ "formula": "verse = count" }] },
  "then": [
    { "to": "dmx/house", "value": 0.2 },
    { "to": "chat/@command/send", "value": { "level": "ok" } },
    { "to": "chat/@command/send#text", "text": "Verse {verse} of {count}: last one" }
  ]
}
```

(The keys are examples.) The record is `logic/rule/<id>`. [public/rule.js](../../public/rule.js) is the format, its checks
(`ruleProblems`) and its one evaluation (`compileRule`), used by the backend and by the panel's live preview alike;
[public/formula.js](../../public/formula.js) is the formula language.

- **`in`: the sources.** `name: "<address>"`, or `name: ["<address>", value]` with the value to use while there is none.
  An address is a key, or `<key>#<field path>` for a field inside its record: stored state or, with an `@` chunk, a
  stream (`public/keyexpr.js` `keyKind`). A name is letters, digits and `_`, begins with no digit, and is no word of the formula language.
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

## Follow, hold, or act once

- **Follow** (the default): the targets are written when the conditions start to hold, and then whenever a result
  changes, until they no longer hold; the targets then keep their last value. It is for a knob on a fader: whoever moved it last wins.
- **Hold** (`hold: true`): while the conditions are met, the targets have these values, and then what they had comes back
  ([docs/MESH.md](../../docs/MESH.md#held-values)). It is for ducking, and for what should be so only during something.
  - `fadeIn` and `fadeOut` (seconds) are the way there and back; without `fadeOut` it goes back as it came.
  - A formula also has `under`, the value beneath, and `t`, the seconds since the rule began to hold: `under - 12`, or
    `under * (0.8 + 0.2 * abs(5 - t % 10) / 5)`. No source of a rule that holds can have one of these names, and the conditions cannot use them.
  - A cue lies over a rule, and a hand over both. Who moves the fader has it until the rule lets go.
  - Each target is a whole key that can be held; it is nothing to run by hand. The rule writes `playback/logic/<id>`, and the owners of the
    targets work out the values, also while Logic is down.
- **Act once** (`once: true`): everything in `then` is written each time the conditions *become* true; without
  conditions, each time a stored source changes (`<key>#<field>` only when that field does) and at every message of a
  stream, also when it says the same again (a button pressed twice). With conditions the same message again changes nothing: `cue = 3` was true already, so a
  trigger that repeats belongs in the address (`osc/@in/cue/3`), not in a condition. Only such a rule can run a command, `<ext>/@command/<id>`: `value` is the
  command's argument, and `<ext>/@command/<id>#<field>` fills one field of it. Lines for one command are one call.
- **Nothing fires by itself:** the first look after a start, or after the rule was edited or enabled, only notes where
  things stand. The first value of a stored key is no change either; the first message of a stream is.
- A command that cannot be delivered (no session, nobody answers) is reported and never repeated later.

## How it runs

- Changes are batched: what arrives together is taken in first, then every rule with a source that changed runs once, in
  the same event-loop turn (`config.debounceMs`, 0, waits that long instead). A rule fed by another rule's target runs in
  the same batch, and what the batch wrote is sent together.
- A stored target is a `set` request to the key's owner, the newest value waiting while one is in flight; what the owner
  refuses is the rule's error. A stream target is a publish, and the backend answers a get on that key with the last
  value.
- A followed field, a target `<record>/@follow/<field>` (docs/extensions.md "Followed fields"), is a stream whose owner uses
  the value in place of the stored one. It gets the newest value at most 44 times a second, and once more a second after
  the last change. When no enabled rule writes it any longer its key is deleted, and the field has its stored value again.
- A rule that runs more than `config.maxRunsPerSecond` (100) times a second is stopped as a loop; editing or
  re-enabling it clears that. The panel warns while a loop is being built.
- A rule with a mistake is not run, nor is the version it replaced. A disabled rule may be unfinished.
- Parameter links are rules too (`public/link-rule.js`, `public/param-links.js`): an Inspector field's ⇠ link is
  `logic/rule/link-<hash>` with `link: { target, source }`. A rule that follows into a field shows on it as "ƒ <name>",
  its manual control locked while the rule is enabled; a rule that acts once leaves the field free. Where the Inspector
  offers a followed field, that is the target of the link and of a new rule, and the address its menu copies.
- Records from when rules were JavaScript (`code`) are kept and shown, never run. A link record is generated again.
- **Generated links follow their record's life.** An extension declares `"contributes": { "logic.cleanup": { "<id>": { "object": "<record key template>", "target": "<link target pattern>" } } }`
  (DMX: `dmx/effect/{id}` → `dmx/effect/{id}/@follow/**`). Logic watches those object keys and deletes a generated link rule
  (`link: { target, source }`) when the record it targets is deleted or absent; hand-written rules and old-format records are
  never touched. A record counts as absent only when a storage that answers does not have it, and one whose deletion was not seen only
  when it is still missing two seconds later.

## State and API

| Key | Meaning |
| --- | --- |
| `logic/@command/run` | `{ id }`: write the targets now, whatever the conditions say, also for a disabled rule; returns `{ ok, met, outputs: [{ to, value }] }` |
| `logic/@command/test` | `{ id }`: the same, writing nothing |
| queryable `logic/@eval/<id>` | `{ <name or address>: value }`: a dry run with those sources over the current values; returns `{ met, outputs }` |
| queryable `<stream target>` | the last value a rule published there |
| queryable `logic/@status` | in memory: `{ now, topics, outputs, rules: { <id>: { enabled, ready, met, tripped, runs, acted, lastError, errorKind? } } }` |

`runs` counts evaluations, `acted` those that wrote something. `errorKind` marks a record that does not run: `rule` (a
mistake), `draft` (unfinished and disabled), `format` (old). Errors are also published as `event/logic/error`. Nothing
about a run is written to KV, so a busy rule cannot flood persistence.

## Behaviour worth knowing

- **Learn** takes a source from a device (OSC, MIDI). It chooses 0.4 s after the first message, and the control that sent
  the most wins (`learn.js`); 30 s without a message ends it. The gesture is a real one: other rules that use that
  control act on it.
- **An enabled rule is saved only while it has no mistakes,** so the version that runs is never a half-typed one. When
  another station has changed the rule meanwhile, the panel offers **Reload** or **Overwrite**.

## Throughput

What limits a rule:

1. **The loop guard.** `config.maxRunsPerSecond` (100) is the only cap that is there on purpose. A legitimate
   stream faster than 100 Hz needs it raised.
2. **A hot KV key is coalesced.** KV keeps one value per key, so a rule sees the newest value, not every one. Use
   a stream (a key with an `@` chunk, `probe/@level`) when every message matters: a rule that acts once takes them one
   by one, in order. A rule that follows takes the newest.
3. **Output writes.** Each stored target is a request to the key's owner, and its answer. Evaluating a rule costs
   about a microsecond.

Beneath 100 Hz none of this matters.

## Tests and measurements

`ext/logic/test/logic.test.mjs` covers the behaviour through a real hub, `rule.test.mjs` the format and the formulas,
`logic-panel.test.mjs` the panel in a browser. `node ext/logic/test/logic.bench.mjs` measures the engine alone,
`node ext/logic/test/logic.hub.bench.mjs` the whole path through a scratch hub; results are in
[docs/BENCHMARKS.md](../../docs/BENCHMARKS.md). `--saturate` measures capacity instead of latency: unpaced writes with the
loop guard lifted, at several offered rates (`SWEEP=rules,outputs,rate|inf,kv|bus` runs one). Pace a load generator with
`setImmediate`, not `setTimeout(1)`: that is ~1.4 ms on macOS and sends in bursts that KV coalesces.
