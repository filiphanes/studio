# Writing extensions

How to build an extension: its manifest, backend and panels, the bus and KV API, commands, and the panel toolkit. The rules
behind these APIs are in [AGENTS.md](../AGENTS.md); every extension's keys, commands and events are generated into
[reference/](reference/README.md); [ARCHITECTURE.md](ARCHITECTURE.md) is the one-page overview.

## The extension model

```
ext/my-ext/
  manifest.json      { id, name, version, backend?: "backend.js", properties?, commands?, events?, contributes? }
  backend.js         export async function activate(ctx) { …; return cleanup }   // runs in its own process
  panels/faders.js   export const icon = 'faders'; export function mount(container, ctx) { …; return cleanup }
  locales/en.json    { "panels.faders": "Faders", "panels.faders.description": "…", "commands.next": "Next" }
  layouts/mixing.json  { "name": "Mixing", "i18n": { "sk": { "name": "Mix" } }, "order": 4, "tree": { … } }
```

### Your own extensions

In a checkout an extension is a folder in `ext/`. An installed hub has its bundled extensions in a cache folder that every update
replaces, so your own go into `ext/` in the hub's working folder, beside `data/` and `files/`. The hub reads both folders:

- **One with the id of a bundled extension takes its place**; the log and the Extensions panel (**Yours**) say so. Delete the folder
  to have the bundled one back. An update no longer changes that extension, so copy one only to change it.
- **A new folder is found** at the next start, by **Rescan** in the Extensions panel (it restarts every backend), or at once in dev
  mode.
- **To share an extension**, archive its folder; the other person unpacks it there. A native program goes into
  `bin/<goos>-<goarch>/` ([Backends](#backends)), so make one archive for each platform. A folder without a backend and panels
  is an extension too: `gst-page` carries only a program for the gst engine.
- **Say which hub it needs** with `"hub": "1.2"` in the manifest: 1.2 or a later 1.x. Other forms are Cargo's: `">=1.2, <3"`,
  `"=1.2.0"`. One that does not fit the hub stays off; the Extensions panel says **Version** and, in the opened row, why; if it was in the
  place of a bundled extension, the bundled one runs again.
- **It imports the hub's modules by name**, in panels and backends ([The hub's modules](#the-hubs-modules)).
- **It runs with the rights of the hub's user.** There is no sandbox: install what you trust.

### The manifest

It is the extension's whole declaration. Stations read it resolved from the catalog (`catalog/<id>`), and the hub warns about
entries that cannot work, without refusing the extension.

| Key | What it declares |
| --- | --- |
| `id`, `name`, `version`, `description`, `author` | Identity. The id is the extension's namespace (see **Id** below) |
| `i18n` | `{ "<lang>": { "name", "description" } }`: the extension's own name and description in other languages |
| `backend` | How to start its process (see [Backends](#backends)); omit it for a UI-only extension |
| `hub` | The versions of the hub it runs on, such as `"1.2"` (see [Your own extensions](#your-own-extensions)); omit it for any |
| `enabled` | Default enable state (absent = `true`); `false` keeps the extension off until an operator enables it in `config/ext/<id>` (the shell is always enabled) |
| `config` | Defaults passed to the backend (`ctx.config`); a machine's launch list can set others |
| `instances` | `"agent"`: one active instance of the backend on every agent instead of one leader per show |
| `properties` | Its KV keys with JSON Schemas: parameters, read-only properties (`readOnly`), keys kept out of `data/state/` (`"persist": false`), records whose edits can be undone (`"undo": true`) |
| `commands` | What an operator can run: `{ "<id>": { input?, output?, keys?, scope?, safe?, idempotent? } }` (see [Commands](#commands-and-keyboard-shortcuts)) |
| `events` | What it announces: `{ "<name>": { data? } }`, or a stream `{ "key": "<id>/…" }` |
| `contributes` | What it offers another extension: `{ "<owner>.<point>": { "<id>": { … } } }` (see [Contributions](#contributions)) |
| `outputs` | Browser-source pages: `[{ "id", "url", "icon"? }]` (see [Output pages](#output-pages)) |
| `panels` | Only for a panel module outside `panels/` or to override an icon: `[{ "id", "module", "icon" }]` |
| `files` | `{ "managed": ["<folder>"], "library": ["<folder>"] }`: the only folders where clients may rename and delete; the folders every machine keeps a copy of (see [Files](#files)) |
| `http` | Path prefixes the hub forwards to the backend, only for external HTTP standards (see [HTTP endpoints](#http-endpoints)) |

- **Id.** It is the manifest's `id`, else the folder's name, and every key of the extension starts with it (`<id>/…`,
  `event/<id>/…`, `files/<id>`). It must be one key chunk without dots (letters, digits, `-`, `_`); a folder that is not is
  skipped with a log message, since its keys could never exist. The core's namespaces are reserved: `agent`, `bus`,
  `catalog`, `channel`, `clock`, `command`, `config`, `core`, `event`, `ext`, `files`, `hub`, `keymap`, `kv`,
  `layout`, `lead`, `node`, `palette`, `panel`, `presence`, `run`, `set`, `shared`, `studio`, `svc`, `timer`.
- **The reference** (`docs/reference/<id>.md`) is generated from `properties`, `commands` and `events` by
  `node docs/reference.mjs`. Run it after changing them: `test/docs-reference.test.mjs` fails until the files are regenerated.
- **Locale keys of declarations are their path in the manifest.** In `ext/<id>/locales/<lang>.json`, a declaration's title is
  the key of its path, without the extension's id and plural like the manifest's collections; `.description` adds the
  description:

  ```json
  {
    "panels.faders": "Faders",           "panels.faders.description": "8-channel fader bank",
    "commands.next": "Next verse",       "commands.next.description": "Take the next verse of the loaded song",
    "outputs.lower": "Lyrics – lower third",
    "contributes.rundown.cue.song": "Song"
  }
  ```

  These titles are looked up in the extension's own catalog only: a missing one shows the id, never an unrelated shell string.
  Everything else in the catalog (`schemas.…` for `titleKey`s, a panel's own strings) is free-form.
- **Panels are files:** every `panels/<id>.js` is the panel `<my-ext>/<id>`, with no manifest entry. Its icon and role are
  literals the hub reads without running the module (see [Panels](#panels)). Panels are plain ES modules: the shell imports them
  from the agents' gateway (`/n/<id>/`, cache-busted with the extension's catalog `hash`), and everything a panel shares with
  the shell (the bus, VanJS, the UI kit) resolves through the import map the hub injects into every page, so every panel gets
  the same instances. There is no build step or bundler.
- **Factory layouts** are the files in `layouts/`: `layouts/<layout id>.json` is a layout record (`name`, `i18n`, `order`,
  `tree`, as `layout/<id>` holds it, without the `id`). The shell puts each layout of an installed extension (enabled or not)
  into `layout/<id>` the first time the show has that extension (`config/shell/layouts` = `{ "seeded": [ids] }` remembers
  which, so a layout an operator deletes stays deleted). **Reset to factory layout** (a tab's context
  menu) and the command **Restore deleted built-in layouts** read the file again. A layout may hold panels of other extensions (a pane shows a "missing" card while one is not
  installed). Layout ids are one namespace: of two with the same id, the shell takes the first extension's, by id. To write
  one, arrange the layout in the UI and copy its `layout/<id>` record without `id` and `builtIn`.

### Backends

Each backend is its own process, supervised by the hub (crash → restart with backoff), and a plain Zenoh client of the hub, so
it can be written in any language. The manifest's `backend` says how to start it:

| `backend` | Runs |
| --- | --- |
| `"backend.js"` (`.mjs`, `.cjs`) | Node.js 22.15+ (a release brings its own) through `sdk/node/host.js`, with the `ctx` below |
| `"bin/driver"` | that executable, from the extension folder |
| `{ "command": "bin/driver", "args": ["--fast"] }` | the same, with arguments; a bare name (`"deno"`, `"bun"`) is looked up on `PATH`, `"entry": "main.ts"` adds a script |
| `{ "command": { "darwin-arm64": "bin/drv-mac", "windows-amd64": "bin/drv.exe", "linux": "bin/drv-linux" } }` | one binary per platform (`<os>-<arch>`, then `<os>`, then `"*"`; `macos` works as an alias of `darwin`) |

**The contract** is the same for every language. The Node SDK does all of it; `gst-host` (Rust) and `dmx-host` (C) are the
other examples, and [MESH.md](MESH.md) "What is built" has the reasons.

- **Environment.** The working directory is `STUDIO_HOME`.

  | Variable | Value |
  | --- | --- |
  | `STUDIO_ZENOH_URL` | connect here: `tcp/127.0.0.1:7447`, a native client's TCP link |
  | `STUDIO_ZENOH_WS_URL` | the same router over WebSocket; the Node SDK uses it only with `STUDIO_BUS_LINK=ws` |
  | `STUDIO_NAMESPACE` | the Zenoh session namespace; empty when the hub runs without one |
  | `STUDIO_EXTENSION` | JSON: `id`, `name`, `version`, `dir`, `backendPath`, `config` |
  | `STUDIO_EXTENSION_DIRS` | JSON: the folder of every extension that is on, by id; one may carry a program for another |
  | `STUDIO_FILES_DIR` | the agent's files folder: yours is `<that>/<id>` |
  | `STUDIO_FILES_TOKEN` | lets the backend change files outside its `managed` folders (`ctx.files` sends it) |
  | `STUDIO_HTTP_URL`, `STUDIO_HOME` | the agent's HTTP address, its home folder |
  | `STUDIO_NAME`, `STUDIO_RANK` | the agent's name and rank |

- **Running:** declare the liveliness token `run/<STUDIO_NAME>/<id>/<your pid>` as soon as you are connected and hold it. Every
  backend is started detached and outlives its agent; this token is how the agent's next run finds you and adopts you instead
  of starting a second copy.
- **Ready:** declare the liveliness token `svc/<id>/<session zid>` (your service name) once you are up; the Node SDK does it
  after `activate` returns. Until then the hub shows the extension as starting and its HTTP mounts answer 503; an adopted backend
  that has not declared it within 20 s is replaced. The token is the backend's online state everywhere.
- **Leadership:** one instance of an extension leads in a show. Each holds `lead/<id>/<rank>/<zid>`; the lowest rank, then the
  lowest zid, leads. The others stand by: connected and describing themselves, writing nothing and serving no `set/<id>/**`. The
  leader's set requests carry `lead=<zid>`, on which an engine refuses anyone else.
- **An output that every machine shows** (browser windows on each machine's monitors) declares `"instances": "agent"` instead:
  every agent's instance is active, with no election. An instance owns only `<id>/<agent>/…` and has no channels; what the
  instances share are documents (`config/<id>/…`, declared in the manifest's properties, written by any station), and every
  instance hears each command and acts on its own part. [ext/browser-windows](../ext/browser-windows/README.md) is the example.
- **Stop:** the agent puts `{ pid, agent }` to `ext/<id>/@shutdown`. Every instance in the show hears it, so stop only when it
  names your pid and `STUDIO_NAME`; SIGTERM follows after 1.5 s and SIGKILL after 3 s (Windows: kill). Your stdin is empty and
  says nothing about the agent. Under systemd, run the agent with `KillMode=process`, so its crash does not take the backends
  with it.
- **After an agent's restart:** your Zenoh client reconnects on its own (same port), but the new agent's KV holds only what was
  saved to disk. When a new `svc/studio-agent/<zid>` token appears, put every key you own there again, each with the timestamp it
  was written with, and your deletions with theirs. If the storage holds a newer write than yours, another instance ran while you
  were away: exit, and start over from the storage ([MESH.md](MESH.md) "Newest wins"). The Node host does all this.
- **Logs:** stdout and stderr go to `data/run/<id>.out.log` and `.err.log`, which the agent follows into its log, stderr as
  errors (✖); a stderr line starting with `⚠ ` is a warning (the Node host's `console.warn` and `ctx.warn` write those). The last
  stderr lines become `lastError` when the process crashes.

**The Node `ctx`:**

```js
export async function activate({ params, commands, createPresenter }) {
  const p = await createPresenter({ id: 'quiz', idle: { question: -1 } });          // output quiz/live, parameter quiz/blank
  params.on('quiz/question', (n, { initial }) => initial || p.update({ question: n })); // clients write quiz/question
  await commands.registerAll({ next: () => params.set('quiz/question', p.live.question + 1) });   // declared in the manifest's "commands"
}
```

- **`params`** is the extension's state, which only this backend writes.
  - `on(pattern, (value, meta) => …, { check })` applies every change of matching keys, one at a time. `meta` has `key`,
    `initial` (replayed at start), `own` (the backend's own write), `previous` and `updated` (when it takes effect, show time).
    `check(value, meta)` throws when the value names something that is not there (a file, a channel) and changes nothing: it
    runs before the handlers, and alone when a request only asks (`check`), so the show check finds the fault before GO.
  - `set(key, value, { create })` and `delete(key)` are the backend's own writes. They are checked against the schema too and
    stored at once; when a handler of one throws, the previous value is put back, with an `event/<id>/error`.
  - `get(key)` is the last value of any key under the extension's id, and `entries(prefix)` the keys under a prefix as
    `[[key, value]]`. They hold the stored values once `start()` has replayed them, which the host does after `activate()`
    returns: inside `activate`, read a stored value with `kv.fetch`, or call `params.start()` first.
  - `heard(key, value)` is for an owner that queues what its device reports: called when the report arrives, it lets a hand on the device
    win at once over what holds the key ([Values that can be held](#values-that-can-be-held)).
  - `lanes((key) => <device>)`, before `start()`: requests then wait only for others of their lane, so a device that does not
    answer holds up no other (audio's desks).
- **What the host does with a request** on `set/<id>/**`, once `activate()` is done ([MESH.md](MESH.md) "Rule 1"): it holds one
  with `startAt` until then, refuses a key that the manifest does not declare (`invalid`), checks the value against its schema
  (coerced and clamped, or `invalid`), refuses a `readOnly` key (`read-only`) and a `create` of a key that holds a value
  (`exists`), runs the handlers (one that throws refuses it with its message, and its `code` when it is one of
  [public/codes.js](../public/codes.js), else `failed`), and only then writes and answers `{ ok, value, revision }`. Every accepted
  request is a write, the same value again too. Nothing refused reaches the KV. The requests of a lane run one at a time: the log
  names a key whose handlers take longer than 2 s, with how many changes wait for it, and a request whose sender has stopped
  waiting by its turn is refused (`timeout`), not applied.
- **Channels are parameters too:** the records `channel/<id>/<name>`. `params.on('channel/<id>/*', async (record, { key }) => …)`
  brings one up or down (`undefined`: it is removed), one change at a time and the stored ones first; it refuses a change by throwing (OGraf
  refuses to remove a renderer that still has sources). `params.seedChannels({ <name>: record })`, before `start()`, is what to begin
  with when there is none. Removing a channel also deletes its parameters `<id>/<name>/…`; a refused removal keeps them.
- **`playbacks`** holds values of any extension for as long as something lasts ([MESH.md](MESH.md) "Held values"):
  `start(id, { name, band, fadeIn?, fadeOut?, in?, then: [{ to, value }] })` writes `playback/<ext>/<id>` (`startedAt` is now unless given),
  `release(id, { fadeOut? })` lets go, and the record is gone when the fade is over. `get(id)`, `entries()` and `on((id, record) => …)`
  read them. They are kept over a restart: release then what no longer has a reason.
- **`commands.registerAll({ <id>: run })`** serves the commands the manifest declares until the backend stops. `run(arg)` changes
  parameters; its result is the reply when the manifest declares an `output` for the command, otherwise the reply is `null`.
- **`events.emit(name, fields)`**, `events.warn(name, message | Error, fields)` and `events.error(…)`.
- **`kv`** asks other owners and reads any key. `put(key, value, { merge, create, latest })` and `delete(key)` are `set/<key>` requests
  (`latest`: while one is in flight only the newest value follows). A key of the backend's own is refused (`invalid`): it writes
  those with `params`, so there is one way to write each key. A document (`config/…`, `layout/…`) has no owner: `put` replaces it
  whole and takes no `merge` or `create`, and `edit(key, change)` changes a part of it. `fetch(key)`, `keys(pattern)` and
  `fetchAll(pattern)` (a Map of every value, in one query) read the storage, `fetchEntry` and `fetchEntries` with the revisions;
  `watch(pattern, fn)` follows it, and `map(pattern, fn)` keeps what is there as a Map ([The bus](#the-bus)).
- **`bus`**: `publish`, `subscribe`, `serve`, `request`, `requestAll`, `now`, `alive`.
- **The rest:** `extension`, `manifest` (the extension's own manifest as written), `config`, `env`, `instance` (the agent's name with
  `"instances": "agent"`, else null), `files` (see [Files](#files)), `log`, `warn`, `createPresenter`, and `session()` /
  `onSession(fn)`, the Zenoh session itself for a hot path that skips the KV layer (ext/logic).

**Presenter kit** (anything that puts a "live" record on screen, like lyrics or the Bible). Shared texts use `common.*` catalog
keys, and an extension can override one by defining the same key.

- **Backend:** `const p = await ctx.createPresenter({ id, idle, derive?, onUpdate?, step?, clear?, blank? })` gives
  - the read-only output `<id>/live`, restored after a crash or restart, and `p.update(patch)`: derive it from your parameters
    (`ctx.params.on`). `derive(live)` adds the fields others link to (`visible`, a joined `text`);
  - the parameter `<id>/blank`, `p.take()` (an explicit take unblanks) and `p.clear()`; `blank: false` leaves the parameter out;
  - with `step(delta)`, the shared commands `next`, `prev`, `blank` and `clear`, so an extension supplies only what moves or
    empties its content. NEXT and PREV keep blank; an explicit take does not.
- **Browser:** `ctx.presenter` has
  - `transport(ctx, id)` for the header's previous, **NEXT** (promoted), **BLANK** (instant) and clear (held) buttons, which call
    the `<id>.*` commands;
  - `createStageCore(...)` for crossfade, shrink-to-fit and full/lower modes;
  - `outputPage({ kvKey, createStage })` in an `output.html`, which is a whole OBS browser source.

### The hub's modules

An extension imports what it shares with the hub by name, never by the path of a file in the hub:

- **`@studio/<name>`**, in panels and in Node.js backends alike: the modules in [importmap.json](../public/importmap.json). Those
  without a browser in them work in a backend: `agent-records`, `codes`, `files`, `formula`, `keyexpr`, `levels`, `link`, `link-rule`, `m3u`,
  `media-channel`, `payload`, `playback`, `revision`, `rule`, `rundown-format`, `schema-registry`, `sequence`, `util`, `zenoh`.
- **`@studio/node/<name>`**, in backends only: `ext-http` (HTTP endpoints), `files` (paths inside a folder), `osc` (OSC packets),
  `pace` (rate limits), `values` (patches); and for the tests of a backend `params`, `commands` and `zenoh`, which its `ctx` gives
  it when it runs.

The bundled extensions do the same, so a copy of one runs in the user's folder as it is. [sdk/node/names.js](../sdk/node/names.js)
gives Node.js these names: the hub loads it for a backend, `node test/run.mjs [files]` for the tests of a checkout, and a test of
your own extension runs with `node --import <hub>/sdk/node/names.js --test`.

### Properties, commands, events

The manifest describes what an extension exposes in the vocabulary of a
[W3C Web of Things Thing Description](https://www.w3.org/TR/wot-thing-description11/) (whose *actions* are called commands here,
as in a command palette), each part with a JSON Schema. The backend checks writes and command arguments against it, and the UI
renders forms from it instead of raw JSON:

```json
"properties": {
  "lyrics/song":      { "type": ["string", "null"], "titleKey": "schemas.song", "x-ui": { "widget": "song" } },
  "lyrics/index":     { "type": "integer", "minimum": 0, "titleKey": "schemas.index" },
  "lyrics/live":      { "type": "object", "readOnly": true, "properties": {
                        "text":    { "type": "string", "x-ui": { "link": true } },
                        "visible": { "type": "boolean", "x-ui": { "link": "visible" } } } },
  "channel/lyrics/*": { "type": "object", "properties": { "name": { "type": "string", "maxLength": 60 } } }
},
"commands": {
  "next":      { "keys": ["arrowright", "space"], "scope": "panel" },
  "blank":     { "keys": ["h"], "input": { "type": ["boolean", "null"] } },
  "stopAll":   { "idempotent": true, "output": { "type": "object", "properties": { "stopped": { "type": "integer" } } } }
},
"events": {
  "error":  { "data": { "type": "object" } },
  "meter":  { "key": "lyrics/*/@meter", "data": { "type": "string", "contentMediaType": "application/octet-stream" } }
}
```

- **Properties** are KV keys by key expression (`*`, `**`): a parameter clients change (with a request the backend answers), or
  with `readOnly: true` a read-only property the backend derives. An extension describes only its own keys: under `<id>/`,
  `config/<id>/`, `channel/<id>/` and `playback/<id>/`. The hub ignores others, with a warning. Declare every key the extension
  stores: a value for any other is refused (`invalid`), from a client and from the backend itself. One that is stored already
  (another version declared it) is left as it is: the Node host names it in the log when it starts, and a request may delete it.
- **Commands** are what the backend serves on `<ext>/@command/<id>`. `input` is the argument's schema: it is coerced, and an
  invalid argument fails with `invalid` before the handler runs. `output` is the reply's schema, `keys`/`scope` the default
  shortcut, `safe`/`idempotent` say what running it twice does. Any command can be scheduled with `startAt=<show ms>` or only
  checked with `check` ([MESH.md](MESH.md) "Node contract"); a native backend that serves commands does the same.
- **Events** are `event/<ext>/<name>` notifications whose `data` the schema describes, or, with a `key` (under `<id>/`, with an
  `@` chunk), a stream published there.

**The supported schema subset** is `type`, `enum`, `const`, `default`, `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`,
`items`, `minItems`/`maxItems`, `properties`, `required`, `additionalProperties`, `$defs`/`$ref` (at the manifest's top level or
inside one schema) and `readOnly`, plus `persist` (`false` keeps one of the extension's own keys out of `data/state/`), `undo`
(`true`: see [Undo](#undo)) and `hold` ([Values that can be held](#values-that-can-be-held)).

- **Titles:** `titleKey`/`descriptionKey` resolve in the extension's catalog (literal `title`/`description` stay for third-party
  GDD graphics). A property that leaves them out gets `schemas.<base>.<property>` (the base is the address without the extension
  and wildcards, `channel` for a channel record, or the `$defs` name) and `.description` after it, so a manifest names a key only where
  it is another one (`test/ui-conventions.test.mjs`). An enum value's label is `<titleKey>.<value>`.
- A text with `"format": "uri"` is an address: the form writes it on Enter or on leaving the field.
- **Writes from a form send only the field that changed** (`kv.put(key, { field: value }, { merge: true })`), and the owner merges
  it into the record it holds, so two stations that edit different fields never undo each other. A field that breaks a type,
  range, enum or pattern rule is not written.

**`x-ui`** says how a form shows a field:

| `x-ui` | Meaning |
| --- | --- |
| `widget` | `duration`: a number of ms or s as its non-zero units (`1h2m3`, `0.5`: seconds have no unit; nothing for zero). `segmented`: a toggle, which an enum of 2–4 short options gets anyway. `search`: a long enum as a field to type in (a click lists all of it, only a picked option is written). `textarea`, `color`, `file`. Any other name is a control the panel supplies (with a `column`, a grid track, it also fits the rows of a list); an unknown one falls back to the JSON type |
| `order`, `labels` | the field's place; locale keys for enum values (a field that is shown and not edited has the schema's own `readOnly`) |
| `section` | a locale key: neighbouring fields that name the same one stand under it as their heading |
| `block`, `expanded`, `table` | the label above a full-width control; every item of a list with its form open; a list item of more than 6 plain fields as a table row all the same |
| `all`, `own` | a table that begins with a row for all its items, or for those picked in a picture of them: a field in which they differ shows its range or ≠, and setting it sets them all; a field that belongs to one record (a name, an address), left out where several are edited |
| `pair` | two fields shown as one row: `{ "range": "<key>" }` on the low end of a range, `{ "xy": "<key>" }` on the x of a point; `titleKey` names the row |
| `unique` | on a choice in a table: each option once. Add is a menu of those that are not in the list yet, and a row does not offer what another one has |
| `span`, `reset` | the part of the range that a bar or a knob covers, `[0, 300]` of a tempo up to 1000 (typing takes all of it); what a double-click sets where that is not the `default` |
| `none`, `drag` | the text of 0 where it means no number of its own (`"auto"`), a locale key; `"step"`: a drag moves one step a pixel, for a range so wide that a pixel would skip some |
| `unit`, `scale`, `origin`, `factor`, `step` | how a number shows: a unit (else a known one the title ends with, such as `(ms)`), `"log"` for a positive range such as frequency, the value a bar fills from (0 when the range holds it, so −24…24 fills from the centre), a factor (0…1 with `factor: 100` and `unit: "%"` shows 50 %) |
| `meter` | a live level drawn under a threshold where the form has one (the playout layer gate and compressor) |
| `alpha`, `extensions` | `false` leaves out a color's transparency; the file types a file field takes (`["m3u"]`) |
| `visibleWhen` | shows a field only while its siblings hold given values: `{ "kind": "stream", "uri": { "pattern": "^srt:" } }`, each a value, a list of them, or a pattern in any case; a list of such objects asks for any one of them. `"set"`: only while the value has the field, for a part that most records lack |
| `suggest` | `"<ext>/@<op>"`: the field autocompletes from the value's owner, `{ q, limit, address? }` → `{ items: [{ value, label?, hint?, title?, icon? }] }`. `q` is empty for an empty field, which may offer what there is; `address` is the key the value is for, when the form knows it. A key pattern instead (`"channel/media/*"`) offers the records that exist, by their `name` |
| `pick` | what `suggest` takes, where only a result will do: typing is only a search. The value changes when a result is picked or a full path (with a `pattern`: a text it accepts) is entered, and leaving the field brings the old one back. Use `suggest` where any typed name is a value, such as an audio scene. A DMX record names another by its number the same way (`"dmx/fixture/*"`), and its forms offer those |
| `remote` | the owner answers `<ext>/@schema { address, actions }` for this dynamic address: `{ schema, root?, dependsOn? }`, and for a value that brings its own fields, such as a graphic, `fields: [{ address, value?, schema? }]` that a cue may set beside it, with `actionsPrefix`, the addresses that belong to the value and go with it |
| `live`, `confirm` | on a [live parameter](#live-controls): `false` keeps it out of the live controls (a playhead, a measured length); the value of a switch that takes a second click (`false` on what puts an output off) |
| `for`, `icon`, `confirm`, `order` | on the `input` of a command: the object it is a button of ([Live controls](#live-controls)) |
| `link` | on a read-only record: `true` for a field another extension may follow, `"visible"` for the value a `$visible` link reads ([Source links](#source-links)) |

**Live parameters** are single values with keys of their own beside a record, for what changes at fader speed:
`dmx/group/*/master` beside `dmx/group/*`. `parametersOf(key)` in `@studio/schemas` gives those of a record as one form schema,
so an Inspector shows them with its [live controls](#live-controls) and a table with `schemaEditor(…, { knob: true })`, a knob for a
number of a declared range, and neither names them. Every control may be told the live value as often as it changes: it waits while it is held or
typed into.

#### Live controls

What operates an object stands above its settings in the Inspector, and comes from the manifest: a button for every command that is
for the object, a switch for every live parameter that is a boolean, and a form of its other live parameters. The live parameters of
a channel record `channel/<ext>/<id>` are those under `<ext>/<id>/`.

A command says what it is for on its `input`, with its arguments in the place of the key's parts:

```jsonc
"commands": {
  "clear": { "input": { "$ref": "#/$defs/layerArg", "x-ui": { "for": "playout/{channel}/layer/{layer}", "icon": "trash", "confirm": true, "order": 4 } } }
}
```

- The button sends the request to the backend with those arguments, so it acts on the object in the Inspector and not on what a panel has
  selected. A command that requires any other argument gets no button.
- `confirm: true` asks for a second click. `commands.<id>.short` in the catalog is a shorter text for the button; the title is then its tooltip.
- An object that the generic Inspector edits needs nothing more. An editor of the extension's own puts
  `liveControls(ctx, key, { shows })` of `@studio/live-controls` where it wants them: `{ el, update, dispose }`, or `null` when the manifest
  declares nothing for the key. `shows(name)` leaves out a value (`loop`) or a command (`playout.stinger`) that has no use now, and
  `update()` asks it again.

#### Values that can be held

`"hold": true` on a property lets a cue or a rule hold it: the value goes there with a fade, and what was there comes back
([MESH.md](MESH.md) "Held values"). It is for what an operator would otherwise put back by hand (a level, a mute, a blackout), not for
content (a file, a song), which is replaced. The SDK does all of it. Every step of a fade comes to the handlers of `ctx.params.on` like
a set request, up to 25 times a second.

- `{ "mix": "fader" }` is for a level in dB, which then fades along a fader's travel; `{ "mix": "switch" }` for a number with nothing in
  between, such as that of a cue. Any other number fades in a straight line, and what is no number switches.
- **In a panel**, `followHeld(ctx)` of `@studio/held` says what holds a key: `badge(() => [key])` is a mark for the corner of a control, there
  while something does, with a menu to give the value back, keep it, or end what holds it. `mark(el, key)` does it for a button of a header. The field menu of an
  Inspector has the same, and the live parameters of a table of records and of the live controls have the mark by themselves.

The same schemas serve the Inspector, the Rundown's cue editor and the tables. The Tree panel copies the key of any value, or
the `"<key>#<path>"` link of a field, from its context menu. The form itself is described at the top of
`public/schema-form.js`.

### Undo

Each page keeps a history of what was edited on it, for Ctrl/Cmd+Z and the buttons in the system bar
([public/undo.js](../public/undo.js)). `"undo": true` on a property puts its keys into it:

```json
"my-ext/cue/*": { "type": "object", "undo": true, "properties": { … } }
```

- **Mark what people prepare** (cues, fixtures, inputs, rules, channels), never what operates the show: taking back a take, a
  fader or BLANK would be another take. Such a property is writable and saved.
- **A panel does nothing for it.** Every `kv.put`, `kv.delete` and `ctx.kv.write` of the page is seen. What one gesture writes is
  one step, and so are a drag and typing in one field.
- **Only the changed fields go back,** and of those only the ones nobody changed since. An undo is an ordinary set request: the
  owner checks it, and may refuse it.
- **Deleting takes more along.** The keys below a deleted one, and `<ext>/<id>/…` of a deleted `channel/<ext>/<id>`, come back
  with it, in the order in which they were written before. Where the owner deletes others too, the panel names them in `along`, both
  when it creates the record and when it deletes it: `['my-ext/cue/3/*']`, or `[{ keys: 'my-ext/cue/*', where: { parent: '3' } }]` for
  those with these fields (`where` may also be a function of the value).
- **What is in use is not deleted.** Undoing the creation of a record leaves it when any of those keys was written since: a channel
  that plays, a list with somebody else's cues. Nor does it go when another record names it since, which only the extensions that hold
  such records know: `shell.inUse` ([Contributions](#contributions)).
- **`{ undo: false }`** in the options of a write keeps it out of the history: one that takes something back itself, or that nobody
  asked for.
- **What a backend does** is not seen (a request that changes ten records, an import), unless its reply says how to take it back:
  `undo: { request, data, title }`, a request key, its payload and what to call it. A panel's `ctx.bus.request` puts that into the history. The
  reply to that request has the `undo` that does it again. It refuses with `exists`, `not-found` or `busy` when things are no longer as they were
  left, so `data` says how that was (the song library sends a hash of the file), and a deletion brings back all that went with the record.
  `unused: "<key>"` beside them names a record that was made: it stays when `shell.inUse` finds another one that names it. The cue that a `shell.cueTarget` request adds is seen by the
  `key` in the reply.
- **Files:** `ctx.files.remove` and `rename` are steps too; `put` and `upload` are not.
- **A record is named** in the tooltip and the message by the title of its schema, its id when that is a number, and its `name` or `title`.

### Files

Every extension has a folder, `files/<extension id>/` (next to `data/`), served over HTTP at `/files/<extension id>/…`, for media
and assets people upload. `shared` is for files that several extensions use. A stored file works directly in `<img>`, `<video>`
(seeking works through Range requests), CSS or output pages, and its URL works on any agent of the show: one that lacks the file
answers from the agent that has it. How agents share, list, delete and copy files is [MESH.md](MESH.md) "Files"; the HTTP calls are
in [Control and HTTP](#control-and-http).

- **Browser** (`ctx.files`, scoped to the panel's extension; `@studio/files` elsewhere):
  ```js
  const { url } = await ctx.files.upload(fileInput.files[0], 'backgrounds');   // → /files/my-ext/backgrounds/sunset.jpg
  await ctx.files.put('settings.json', { theme: 'dark' });                      // string, Blob/File, ArrayBuffer or JSON-able object
  await ctx.files.read('settings.json');                                       // Uint8Array of the file's bytes
  const items = await ctx.files.list('backgrounds');                            // [{ name, path, type, size, mtime, url }]
  const { trash } = await ctx.files.remove('backgrounds/old.jpg');              // files or whole folders
  await ctx.files.restore('backgrounds/old.jpg', trash);                        // back in its place, within a day
  await ctx.files.rename('backgrounds/sunset.jpg', 'dusk.jpg');                // a new name in the same folder
  ctx.files.onChange(({ op, path }) => refresh());                              // any client or backend; released on unmount
  ctx.files.in('shared').url('logo.png');                                       // another namespace
  ```
- **Backend** (`ctx.files`, the same folder): `path(p)` (on disk, for reading with `node:fs`), `url(p)`, `read(p)`, `put(p, body)`,
  `remove(p)`, `restore(p, trash)`, `rename(p, name)`, `list(dir)`, `onChange(fn)`, and `in(ns)` for another namespace. Reads are local disk I/O or `read` through the hub; writes and deletions go through the hub's `/files` API,
  so its rules hold for them too.
- **Managed folders.** With `"files": { "managed": ["media"] }` in the manifest, clients may rename and delete only inside those
  folders of the namespace (403 elsewhere; nowhere with `[]`, as for the song library and the Bibles), while the backend may change
  any of its files. Uploading (PUT) is not limited.
- **The library.** `"files": { "library": ["songs", "media", "!media/takes"] }` names the folders that every machine running the
  extension, or standing by for it, keeps a copy of (`"/"` is the whole namespace, `!` leaves a folder out), so a backend that
  takes over finds its files on its own disk. Write, rename and delete them through `ctx.files`, never with `node:fs`: that is
  what tells the other machines, and a file renamed behind the hub's back comes back under its old name
  ([MESH.md](MESH.md) "Files").
- **Change events:** every write or delete publishes `event/<namespace>/file` with
  `data: { op: 'put' | 'delete' | 'rename', path, size?, from? }`; `ctx.files.onChange(fn)` receives the `data`.
- **Limits:** writes are atomic (a temporary file, then a rename), and folders are created as needed. Hidden names (`.x`) and `..`
  are refused. An upload may have `STUDIO_FILES_MAX_MB` (default 2048). Stored HTML and SVG are served with a sandboxing
  Content-Security-Policy, so an uploaded file cannot run scripts on the hub's origin. As everywhere on the hub, there is no
  authentication: anyone who can reach it on the network can read and write files.

### Requests

Reads and owner operations that are not a plain parameter write (search the song library, look up a Bible chapter, load an OGraf
graphic) are queryable endpoints named `<ext>/@<op>`, never HTTP:

```js
// backend
const requests = { search: (d) => find(d?.q, d?.limit), lists: () => readLists() };
const stops = Object.entries(requests).map(([op, fn]) => ctx.bus.serve(`lyrics/@${op}`, fn));
// panel
const res = await ctx.bus.request('lyrics/@search', { q: 'grace', limit: 20 });
```

- `bus.serve(key, async (data, key) => result)` adds an endpoint to the client's service; `stop.ready` resolves once it is
  registered. It is the same API in backends and in the browser.
- **A wildcard query runs only endpoints that read.** Anyone can ask for everything (`GET /**` on the REST port,
  `bus.requestAll('*/@command/*')`), so an endpoint leaves a query on a key with a `*` unanswered. One that changes nothing and should
  answer it says so: `bus.serve(key, fn, { reads: true })`. Never set it on an endpoint that acts.
- **To fail, throw:** `fail('not-found', '…')` of `@studio/codes` (one of [public/codes.js](../public/codes.js); an unknown code
  is a `TypeError`; an error without a code is answered as `failed`), and the requester's promise rejects with that message and
  `.code`. A request nobody answers (the backend is down) fails at once with `offline`, one unanswered in time with `timeout`; while
  the client itself is not connected, it fails at once with `offline` too.
- **Whether a backend is up** is its service token `svc/<id>/<zid>`, not a probe: panels read `ctx.backend.online`, other clients
  watch `svc/<id>/*`. How it is doing on each machine is in the status records `ext/<id>/<agent>` (`status`, `restarts`,
  `lastError`; [MESH.md](MESH.md) "Local launch"), read merged with `extensionStatus(id)` in `public/extensions.js`, or `liveRecords`
  in `public/agent-records.js` in a backend.
- **A request does not replace state:** an operation that changes what the audience sees must end in KV (it writes parameters), so
  every station sees the result. Commands are the named, keyboard-bindable subset of these operations.
- Name endpoints after the operation (`lyrics/@search`, `bible/@lookup`, `ograf/@load`). The `@` chunk is verbatim
  ([MESH.md](MESH.md) "Rule 2"): only a key that names it matches it, so a watch or a storage on `lyrics/**` never reaches the
  endpoint, and the endpoint never answers a get on your state. Streams take one too (`playout/<c>/@meter`), so keep channel ids and
  operation names apart.

### HTTP endpoints

For an external HTTP standard (the OGraf Server API), an extension can serve HTTP on the hub's own port; panels use requests
instead. List path prefixes in the manifest, e.g. `"http": ["/ograf/v1"]`. The hub forwards each request under a prefix to the
backend as a bus request on `ext/<id>/@http`, from any agent that has the extension enabled, wherever the backend runs.

- **The request** is `{ method, path, query, headers, body }`. `body` is parsed JSON when the content type is JSON (400 when it
  does not parse), text for text types, otherwise raw bytes, sent as `bodyBase64`. It may have 4 MB (413).
- **The reply** is `{ status, headers, body }` or `{ redirect }`. An object is written as JSON and a string as text unless a
  `content-type` header says otherwise; bytes travel as `bodyBase64`.
- **`handle(routes)`** from `sdk/node/ext-http.js` builds the handler from `[method, pathRegExp, handler]` and converts bytes both
  ways: ``bus.serve(`ext/${ctx.extension.id}/@http`, handle(routes))``. A handler that throws becomes a problem response with its
  code.
- If no backend answers, the hub answers 503, and after 15 s it answers 504.

### Source links

OGraf source inputs are owned by the source, not by the presenter. Each linked field is one parameter key of the source,
`ograf/<renderer>/<source>/link/<field>`, whose value is the KV key that feeds it: `"<key>"` for the whole value, or
`"<key>#<path>"` for a dot path into a record:

```
ograf/main/program-video/link/file          "media/program/live#file"
ograf/main/program-video/link/currentTime   "media/program/live#position"
ograf/main/lower/link/text                  "lyrics/live#text"
ograf/main/lower/link/=24visible            "lyrics/live#visible"      ($visible, key-encoded)
ograf/main/meter/link/level                 "media/program/live#volume"  (any key works)
```

- **What can be linked:** the Inspector's ⇠ menu suggests the fields every extension marks `x-ui.link` on a read-only record and
  has **Other KV key…** for anything else. Presenters put the linkable values in the live record and declare them (`lyrics/live`:
  `text`, `title`, `name`; `bible/live`: `text`, `text2`, `ref`, `ref2`, `translation`; `media/<ch>/live`: `file`, `loop`,
  `volume`, `speed`, `start`, `end`, `position`).
- **A `$visible` link** plays and stops the source with the truthiness of its value. A record whose `visible` is false clears
  linked text unless the source has a `$visible` link.
- **A link to `media/<ch>/live#file`** also brings the media behaviour: kind matching, the channel's visibility and pause, playback
  from `startedAt` on the hub clock.
- **A link names a KV key, not a place:** moving a source to another layer does nothing to it, a rename moves the keys with the
  source, and loading a graphic on the same source again finds it. Deleting the key unlinks the field.
- The OGraf backend is the linker: it watches each linked key once and applies the values, so an owner only keeps its own state and
  never a list of who follows it.

### Followed fields

A parameter link of the Inspector (`public/param-links.js`) is a Logic rule that writes its target. For a field of a record that
means a `set` request, a stored record and an answer at every change. A field that changes fast, or whose owner is behind a slow
link, can have a stream of its own instead, `<record's key>/@follow/<field>` (`followKey` in `public/keyexpr.js`):

```
dmx/effect/1/@follow/speedHz      0.8        the engine uses 0.8 in place of the stored speed
dmx/effect/1/@follow/size         (deleted)  the stored size again
```

- **The owner** subscribes to `<ext>/…/@follow/**` and uses the value in place of the stored one. The record stays as it is. It keeps
  the last value until the key is deleted, so what follows holds still when Logic or the network is away. When it starts, and when it
  has a hub again, it asks with a get on the same pattern (`bus.requestAll(pattern)` in JavaScript).
- **Logic** publishes the newest value at most 44 times a second, and once more a second after the last change, as a message on a
  stream may be lost. It answers the get, and deletes the key when no enabled rule writes it any longer.
- **The form** gives `recordForm` such a key as the link's target: `link: ([field]) => links.bag(followKey(key, field))`, only for the
  fields the owner takes this way. Scaling, formulas and conditions are the rule's.
- **A link that is deleted while Logic is not running** leaves its last value with the owner until the owner starts again.

DMX does this for effects ([ext/dmx](../ext/dmx/README.md#effects)). Many values at once, such as the colors of a picture, have a
stream of their own format (`playout.sampler`).

### Contributions

An extension can add entries to a *contribution point* that another extension owns, by declaring them in its manifest. The
Rundown's cue editor builds its Add menu this way: Lyrics contributes a Song item, Bible a Verse, OGraf a Graphic, and the Rundown
knows none of them.

- **The point's name is `<owner>.<name>`**: the extension that gives the entries their meaning, then a name (`rundown.cue`). The
  entries are keyed by an id unique within the contributing extension; the title is `contributes.<point>.<id>` in the
  contributor's own catalog.
- **Nothing is registered at runtime and nothing is written to KV.** Browsers already load every manifest, so the owner reads the
  entries from there, and an entry follows its extension: disabling the extension removes it, a manifest edit updates it.
- **Reading a point:** `contributions(point)` returns `[{ ...entry, extension, id }]` for every enabled extension.
  ```js
  import { contributions, onExtensionsChange } from '@studio/extensions';
  import { ownText } from '@studio/i18n';
  const items = () => contributions('my-ext.widget').map((e) => ({ ...e, title: ownText(`contributes.my-ext.widget.${e.id}`, e.extension) ?? e.id }));
  ctx.addDisposer(onExtensionsChange(render));
  ```
- **Defining your own point** needs no core change: pick the name `<your id>.<name>`, document the entry fields in your README, and
  validate entries when you read them (the hub only checks the shape: an object of objects with valid ids).
- A contributed `module` runs as a nested view of its own extension (`ctx.mountView`): its own catalog, scoped bus/kv and backend
  state, the layout's selection, header items in the host's header. It exports only `mount`, no `icon` or `role`.

**`rundown.cue`: what a cue can do.** `{ icon?, address, value? | actions: [{ address, value? }], targets?, running?, transition?,
files?, match?, order? }`:

```json
"contributes": {
  "rundown.cue": {
    "graphic": {
      "icon": "grid",
      "actions": [
        { "address": "ograf/{channel}/{source}/graphic", "value": "", "show": "value", "required": true },
        { "address": "ograf/{channel}/{source}/playing", "value": true }
      ],
      "targets": { "source": { "titleKey": "schemas.source", "default": "cue", "unique": true } },
      "running": {
        "on": "ograf/{channel}/{source}/playing",
        "content": "ograf/{channel}/{source}/state#instanceId",
        "stop": { "address": "ograf/{channel}/{source}/playing", "value": false }
      },
      "match": "ograf/**",
      "order": 30
    }
  }
}
```

- **`address`/`value`** for one action, or **`actions`** for several: what the item inserts into a cue. An action (or the item
  itself, when it has a single address) may add
  - `show`, how a row names its value: `value` (as it is), `file` (the file name), `leaf` (the file name without its extension) or
    `percent` (a 0…1 level);
  - `required: true`: the cue is incomplete (⚠) while the value is empty;
  - `duration: "media"`: the length of the media file in the value is the cue's duration, and the rundown file names it as `media`;
  - `match`: the addresses these hold for, when not only its own.
- **`{channel}`** in an address is the contributor's first channel (`channel/<ext>/*` by `order`, then id); an item whose extension
  has no channel yet is left out. What the extension calls its channels, if not that, is `targets.channel.titleKey` (a mixing desk).
- **`targets`**: any other `{name}` in an address is something the operator chooses in the Inspector, such as a desk's strip:
  `{ titleKey?, chunks?, pattern?, default?, unique?, suggest?, names? }`. `chunks` is how many key chunks it takes (`ch/1` is 2),
  `pattern` what may be typed, `suggest` the keys that exist (`audio/{channel}/{strip}/fader`) and `names` the keys that name them (a
  text, or a record with a `name`). `unique: true` gives a second such item in one cue a free value of its own (`cue-2`), since it
  would replace the first. Changing a target moves all the item's actions with it. Without a `default` a new cue has nothing chosen:
  its address keeps the `{name}`, the cue is incomplete (⚠), and firing it is an error that touches nothing.
- **`running`** says how to tell that what the item put on air is still there, and how to take it off: `on` and `content` are links
  (`<key>#<path>`) to whether it is on and what is there; `stop` is the action that ends it; `clock` the live record of a clip
  (`file`, `position`, `startedAt`, `duration`, `paused`…, as `public/media-channel.js` reads it) and `pause` the address that pauses
  it while it is `true`. A cue with such an item runs, red in the list, until its content is off, hidden or replaced. An item without
  `running` is over at once, unless the cue holds its value ([Values that can be held](#values-that-can-be-held)).
  - `next` is for content with steps: `{ address, value?, more? }`, what takes it one step on, and a link to whether there is another step.
    The Rundown's NEXT sends it to what came on last. Content whose `more` is `false` is passed over; without `more` it always has one.
- **`transition`** (`{ address?, value?, styles? }`) says that the item's content can come in by the cue's transition: the action's
  value gets `transition: { style, duration }` (seconds); where the value cannot hold it, `address` and `value` are sent instead, with
  `{value}` standing for the value (a media channel's file: `media/@command/take`). `styles` maps fade, dip, slide and zoom to the
  owner's names for them (Playout: `mix`, `dip`, `push`, `mix`).
- **`clip`** (`{ start, end, speed, position? }`, addresses) makes the item's file a clip with a trim and a speed of its own in each cue: the
  Inspector shows them on a timeline, and the cue sets them right after the file (a value that is the default, 0, 0 or 1, is not set, so
  the owner starts a new file with those). `position` is where the timeline seeks while the cue is on air.
- **`files`** (`{ in, folder }`: a file namespace and a folder in it) makes the item the one for files dropped on the Rundown, which
  are stored there.
- **`match`** (default: the first address) is the address pattern the item represents in existing cues, for their icon and title;
  the most specific one wins. `order` sorts the menu (default 100).

**The other bundled points:**

- **`rundown.import`**: `{ icon?, request }`. The Rundown's manage menu lists it; choosing it requests `<request>` and expects
  `[{ id, name, cues: [{ item, value?, title? }] }]`, each list becoming a rundown. Lyrics offers its setlists this way.
- **`rundown.check`**: `{ request }`. What only this extension knows can go wrong in a show, whatever the cues say (a display
  unplugged, a disk nearly full). The Rundown's show check requests `<request>` and expects `[{ code, message?, … }]`, empty when all
  is well; the panel shows the text `check.<code>` of the contributor's catalog with the problem's other fields as its parameters, or
  else `message`. `{agent}` in the request is each agent that runs the extension (`"instances": "agent"`).
- **`logic.learn`**: `{ key, except? }`. Messages of devices that an operator can point at by pressing or moving something: **Learn**
  in a Logic rule listens to the stream `key` (a key expression) and makes the address of what was played the rule's source. `except`
  lists key expressions inside it that are nobody's gesture or already act by themselves. OSC and MIDI offer what they receive.
- **`logic.cleanup`**: `{ object, target }`. Records whose deletion makes generated parameter links stale: `object` is a key template
  (`dmx/effect/{id}`), `target` the key expression of its links (`dmx/effect/{id}/@follow/**`). Logic watches the object keys and
  prunes a generated link rule (`link: { target, source }`) when the record it targets is deleted or absent; hand-written rules remain.
- **`dmx.showFiles`**: `{ list, save, load, import }`. The DMX show-files service, offered by DMX show files: request keys that list
  the saved shows (`dmx-files/@shows`), run save and load commands and import one GDTF file. DMX's Playback menu and Types import
  use it; without an enabled provider those controls are disabled and no fallback writes records directly.
- **`media.playlists`**: `{ list, create, append, remove, event, ready }`. The playlist service the Library's Media folder uses: the request
  keys that list playlist rundowns, make one, append a cue and remove one, the `event` bus key saying they changed, and the `ready`
  liveliness pattern of the provider. The Rundown offers it.
- **`playout.sampler`**: `{ address, field?, on?, frames }`. The colors of parts of a channel's or an input's picture, or their
  palettes, as bytes on a key of your own ([ext/playout](../ext/playout/README.md#colors-for-lights)). DMX lights follow a picture this way.
- **`dmx.picture`**: `{ module }`. The picture under the areas of the DMX Pixels panel ([ext/dmx](../ext/dmx/README.md#pixels)).
  Playout contributes its preview.
- **`shell.inspector`**: `{ kinds: ["<ext>.<kind>", …], module }`. The Inspector mounts `module` (`ext/<id>/inspect-<what>.js`,
  `export function mount(el, ctx)`) while the layout's selection is one of those kinds. Without an editor, an item with an `address`
  (and a `path`, for a field inside the value) gets its [live controls](#live-controls) and the form of its schema, or its raw JSON or bytes: that is how the Tree panel edits any value.
- **`shell.cueTarget`**: `{ request }`. A panel's "add to the rundown" (`ctx.ui.addCue(payload)`, the payload it drags) goes to a
  mounted Rundown panel when the page has one, else the shell requests `<request>` with the payload; the `key` of the new cue in the
  reply lets the page undo it. The Rundown declares
  `rundown/@add`, so songs, verses, graphics and media are added with no Rundown panel open.
- **`shell.library`**: `{ icon, module, order?, onEnter? }`. A folder of the Library panel: what an operator can show or play from this
  extension, and what a search finds of it. `module` is `ext/<id>/library-<what>.js`, see [The Library](#the-library). OGraf, Media
  and Songs are folders; the online search of Media is one with `onEnter: true`: no folder, asked only when Enter is pressed.
- **`shell.inUse`**: `{ module }`. Who uses a record that an undo is about to delete: `export async function usedBy(key, kv)` in `module`
  returns `[{ key, revision }]`, the records of this extension that name it (`kv.fetchEntries(pattern)` has both). One written after the record was
  made keeps it. Playout tells the layers that play an input, DMX what names a fixture or a group, the Rundown the cues that use anything.
- **`shell.notice`**: `{ key, seen }`. Messages from people to people: the shell pops up every record of `key`
  (`{ text, author?, station, time, to?, level?, seen? }`; `to` is a role of public/station.js, without one it is for everyone) that
  another station wrote in the last ten minutes, over whatever panel is open, until the operator presses Seen; it then requests
  `<seen>` with `{ keys, station, name }`, and the extension adds the station to the record's `seen` (`{ <station id>: name }`). Panel
  pages (`panel.html`) show none: they may be on a projector. Chat offers its messages this way.

### Panels

`panels/<id>.js` exports `mount(el, ctx)` plus two literals the hub reads without running it: `export const icon = '<name>'` (from
`public/icons.js`) and `export const role = '<role>'` (`operate`, `browse`, `sequence`, `monitor`, `inspect`, `configure` or
`system`), the panel's hint in the picker. The title and description are the locale keys `panels.<id>[.description]`; a title never
changes with the content or the selection. Bodies use the shared kit (`.sc-view`, `.sc-scroll`, `ctx.ui.Section`, `ctx.ui.Empty`,
`ctx.ui.Banner`, `.sc-list`/`.sc-row` with `is-sel`/`is-live`/`is-next`, `ctx.ui.healthLevel` for status lights);
`test/ui-conventions.test.mjs` checks the rules that can be checked statically.

Panels keep no module-level state: two instances of the same panel can be mounted at once. What panels share is `ctx.selection`.

**Panel `ctx`:**

- `bus` / `kv`: a scoped view of the shared bus. Every subscription is released on unmount, and an exception in a callback shows an
  error strip instead of breaking the shell. `kv.write(key, value, { latest, merge, create, message })` is the way a panel changes a
  parameter: it toasts a failed write and resolves with the owner's reply, or null when the write failed (`latest` coalesces a fast
  control, and `undefined` deletes the key). `kv.edit(key, change)` changes a part of a document, and rejects when it fails.
- `backend`: `online`, `status`, `machines` (the names of those where an instance runs) and `onChange(fn)`; `onExtensionsChange(fn)`: an
  extension was installed, turned on or off, or has other channels. Both are released with the panel, like its watches.
- `suspended` / `onSuspend(fn)`: a hidden tab (or a pane hidden by Solo) is suspended. Its bus subscriptions and KV watches go quiet
  and resume with a replay of what changed (a KV watch's listener also accepts `{ active }`, and its `off.refresh()` triggers the
  replay by hand); streams are not replayed, a resumed panel takes the next frame. `off.ready` of a watch made while hidden resolves
  after that first replay, so "no such record" is decided only once the panel has been given the records. Use the hook to stop the
  panel's own timers and animations.
- `backend`: the owning backend's live state, `{ online, status }` (`online` is its ready token, `status` the agents' merged record:
  this station's agent's, else the most alive one, with every live agent's in `agents`), with `onChange(fn)`. The shared offline
  message is `common.backendDown`.
- `ui` (the shared kit), `van` (the shared VanJS instance), `presenter` (above), `toast`, `header` (see [Header API](#header-api)).
- `selection`: the layout's selection (`get(of?)`, `set(item, beside?)`, `note(item)`, `clear(of?)`, `on(fn)`); items are
  `{ kind: '<ext>.<kind>', channel?, id?, ids?, address?, path? }`. Shared by every panel of the layout and edited by the Inspector. `of` is an
  extension or a kind, each with its last item: `get('dmx.fixture')` while a cue is current. The browser tab keeps it over a reload, so a
  panel starts with an item whose record may not have arrived yet: do not clear it for that. `note` remembers an item as the last of its kind
  without selecting it: what a panel shows, for the panels beside it (the Player notes the channel selected in it, so the Library plays a file there).
- `mountView(el, { extension, module }, arg)`: mount another extension's contributed module as a nested view (how the Inspector hosts
  editors); returns `{ ready, dispose() }`.
- `openView(el, (el, ctx) => …)`: a part of your own panel that comes and goes as a whole, such as everything shown of one channel.
  It gets a `ctx` of its own; its watches, tokens, listeners and header items end with the returned `dispose()`.
- `state.get/set`: per-instance state, saved inside the layout. `instanceId` and `container` name this instance and its element.
- `station`: this browser profile's identity (`{ id, name }`): the id is shared by the browser's tabs and survives reloads; `name` is
  the operator's name.
- `files` (see [Files](#files)), `commands` (see [Commands](#commands-and-keyboard-shortcuts)), `listPanels`, `reportError(err)`, and
  `shell` (`openExtensionManager`, `openUrl`, and `layoutId()`: the id of the layout shown; a panel page has none).
- `t(key, params)`: the extension's catalog (then the shell's, then English).
- `addDisposer(fn)` for anything else to release on unmount. `mount()` may also return a cleanup function; those two are the only
  release hooks.

**Hot reload** (dev mode only: the Extensions panel's **Dev** toggle, `config/hub/dev` = `{ "enabled": true }`, or `--dev`). Saving a
UI file (a panel, locales, CSS, images) changes the extension's catalog `hash`, and every open instance remounts with a cache-busted
import. Saving any other file restarts the backend. Dev mode is off by default, so a file saved during a show never restarts a
backend on air; turning it on picks up files saved from then on, and it stays on until it is turned off. In any mode you can request
`hub/ext/reload` (the Extensions panel's Reload).

**Panels from elsewhere.** An extension that only offers a remote UI is a folder with a `manifest.json` whose panel `module` is an
absolute URL (`"panels": [{ "id": "console", "module": "http://device.local/ui.js", "icon": "panel" }]`) and its catalogs; the shell
imports the module from there like any other panel.

### The Library

The Library panel draws every item, handles every gesture (click, double-click, drag, keys, menu, rename in place) and searches all
folders at once. The module of a [`shell.library`](#contributions) contribution only says what there is:

```js
export function mount(_el, ctx, library) {
  library.provide({
    list: async (path) => ({ entries: () => [...] }),     // a folder: '' or 'a/b'
    search: async (query) => ({ entries: () => [...], note: '' }),
    upload: { label: ctx.t('upload'), run: (files, path) => … },
  });
  ctx.addDisposer(ctx.files.onChange(library.changed));
}
```

- **`library.provide(source)`** names what the folder can do. `list(path)` and `search(query)` return entries, or `{ entries, note?, title? }`,
  or a promise of them; an error shows with a Retry (one with the code `offline` or `timeout` as "The backend is not responding").
  Optional: `view: 'rows'` (it has no pictures, so never cards), `empty` (the text of an empty folder), `tools`
  (`[{ icon, label, make?, run(anchor, path) }]`, header buttons; `make` ones stand in an empty folder too), `upload`
  (`{ label, hint?, accept?, run(files, path) }`: a button, and files dropped on the panel), `refresh(path)` (before the ⟳ button asks again) and, with
  `onEnter`, `offer(query)` (the text of the section's search button; the button asks only its library, Enter asks every `onEnter` library).
- **`library.changed()`** asks again. **`library.redraw()`** draws this library's last answer once more (only its own group in view);
  **`library.redraw(id)`** or `library.redraw([ids])` draws just those items, when a job writes to one row. Give `entries` as a function
  where a mark or a label can change without the list. Items keep their element by `id`, so do not worry about the focus, a menu that is open
  or a player.

An entry:

| Field | Meaning |
| --- | --- |
| `id` | unique in the folder. A folder has **`folder`** instead: the path a click opens |
| `title`, `sub`, `snippet`, `tip`, `badge` (`{ icon?, text?, title? }`), `fault` | its texts; `fault` is red |
| `thumb()`, `thumbKey`, or `icon` | its picture as an element, made again when `thumbKey` is another |
| `mark` | `live` (on air, red) or `loaded` (taken off, still there; amber) |
| `use` (`{ icon, label, disabled?, run }`) | the double-click, Enter and the first menu item |
| `cue()` | its cue payload (`ctx.ui.cueDrag`): makes it draggable and gives it the + |
| `drag(dataTransfer)` | more to put on a drag, for targets of the extension's own |
| `select()` | it was selected: usually `ctx.selection.set(…)`, so the Inspector shows it |
| `menu()` | more menu items: `{ icon, label, run(anchor) }`, `{ group }` or `'-'` |
| `rename` (`{ value?, label?, save(name) }`), `remove` (`{ label, run }`) | rename in place (`save` may return the new id), and delete, which asks for a second click |
| `actions` | buttons on the item: `{ id, icon?, sign?, label?, title, active?, disabled?, progress?, confirm?, menu?, run(anchor) }`; `sign` is a small second icon, `menu: true` says that it opens one |
| `progress`, `below` | percent of a job as a bar, and an element under the item (a player) |
| `drop(payload)` | it takes a cue payload that is dropped on it |

What a `run` or `save` throws is shown in a toast, once.

### The catalog

Stations never read a folder: they read `catalog/<id>` = `{ id, hash, version, manifest, agent }`, which the agent that installed the
extension writes, and load its files through any agent. [MESH.md](MESH.md) "The catalog" has the whole protocol. `hash` fingerprints the
folder: the paths, sizes and modification times of its files, leaving out hidden entries, `node_modules` and the top-level `engine`,
`bin`, `test`, `third_party` and `target` folders.

## The bus

The bus contract (requests, error codes, the kinds of keys, KV, revisions, payloads) is [MESH.md](MESH.md) "Node contract", and set
requests are its "Rule 1". What a client and a backend add to it:

- **The client API:** `bus.request(key, data)`, `bus.requestAll(pattern)` (every answer, a Map), `bus.serve(key, fn, { reads })`, `bus.publish(key, data, { qos })`; `bus.token(key)` holds a
  liveliness token while the client is connected, and `bus.alive(pattern, fn)` reports tokens appearing and vanishing. A panel whose
  backend works only while somebody looks (meters, waveforms) holds one while it is visible: `ctx.ui.holdToken(ctx, () => key)`, with
  `ctx.ui.viewId(ctx)` in the key, so that two views have two. `kv.put(key, value, { merge, create, latest, startAt })` and
  `kv.delete` send set requests (`undo` and `along` in their options: [Undo](#undo)); `kv.edit(key, change)` changes a part of a
  document, with a merge patch or a function from its value to the new one; `kv.watch(pattern)` replays and follows a domain, one call for each record, so a list renders
  through `ctx.ui.rafThrottle(render)`, or it is built once per record. A rejection carries the reply's `message` and `code`.
- **Reading KV has one set of names**, in a panel and in a backend: `fetch(key)`, `fetchAll(pattern)` and `keys(pattern)`, and
  `fetchEntry` and `fetchEntries` for `{ value, revision }`, ask the storage and return a promise, which rejects when the hub does not
  answer ([MESH.md](MESH.md) "Node contract": a failed read is not an empty one); in a panel `get(key)`, `entry` and
  `entries(pattern)` answer at once from what its watches hold.
  `kv.map(pattern, fn)` is a watch that keeps a Map: `const channels = ctx.kv.map('channel/media/*', () => render())` holds the records by
  what the wildcards stand for (`main`; `a/b` for `channel/**`), up to date when `fn(id, value, meta)` runs. `.ready` and `.stop()` are the
  watch's.
- **The show clock:** every client samples `clock/time` on connect (a burst of 4) and every 15 s and keeps the lowest-round-trip
  estimate, so `bus.now()` is the same instant on every machine to about a millisecond on a LAN. Every time origin stored in KV (a
  media item's `startedAt`, the on-air timer) is show time.
- **An extension's own keys persist by default:** every key under `<its id>/` is saved in `data/state/` and restored before the
  backend starts, so what is on air comes back (presenters resume from their saved `*/live` record). A change is written within
  20 ms, and a key changed many times in that window is written once; keep high-rate data on stream keys. A disabled extension's keys
  stay saved. Delete `data/state/` to reset everything, or one extension's `<id>.cbor` to reset only that extension.
- **`"persist": false`** in a property schema opts a momentary key out (`"my-ext/*/meter": { "type": "number", "persist": false }`;
  wildcards allowed). It holds for the matching keys and those under them, and where several properties match, the most specific one
  decides, as for the schema: `"my-ext/**"` unsaved leaves `"my-ext/setup"` saved. It works only for keys under `<id>/`: documents
  and channels are always saved.

## Commands and keyboard shortcuts

A *command* is something an operator can do: "Next verse", "Rundown GO", "Open panel: Tree". **Shortcuts are key bindings of
commands**, so keys can be assigned, changed or removed without touching code. A command is a named change of state: the current value
of everything it changes lives in KV, so a station that connects later sees the result instead of a missed command. Absolute changes
(take verse 3, blackout on) are parameter writes; commands are for relative or compound ones (next, toggle, stop all).

- **Declare** commands in the manifest's `"commands"` and **serve** them from the backend. Nothing is written to KV: every station
  lists an extension's declared commands while its backend is online, so a crashed or disabled backend's commands disappear by
  themselves. The command id is `<ext>.<id>`; the title and description are the locale keys `commands.<id>[.description]`.
  ```js
  // manifest: "commands": { "blank": { "keys": ["h"], "input": { "type": ["boolean", "null"] } }, "next": {} }
  await ctx.commands.registerAll({ blank: (v) => ctx.params.set('lyrics/blank', v ?? !p.live.blank), next: () => ctx.params.set('lyrics/index', next()) });
  // stations now list lyrics.blank (key h) and lyrics.next; running one is a request on lyrics/@command/blank / lyrics/@command/next
  ```
- **The backend executes its command.** The shell sends the request when the command runs and no panel handles it, so it works from any
  station, with or without a panel open, and a failure (no backend, a timeout, the command's own error) is toasted. One
  implementation serves the panel, the shortcut, the Commands panel and `curl http://studio.local:8000/lyrics/@command/next`.
- **Panel buttons call commands, never execute them:** `ctx.commands.run('<ext>.<id>', arg)`. A panel that needs context (the
  selected media channel, the selected OGraf source) registers it once, and a panel-scoped key reaches the backend with that argument:
  `ctx.commands.context(() => ({ channel: channelId }))`.
- **Panel-only commands** (focus a search box, toggle a view) are defined by the panel with `define`/`handle`; they run only while a
  panel that handles them is mounted, and are not in KV.
- **Scopes (for key presses):** `panel` commands run only while focus is inside a panel that handles them, or inside a panel of the
  command's extension. `global` commands run anywhere except while typing in a field (chords with Ctrl/Alt/Meta still work there). If
  several panels handle the same command, the focused one wins, then the most recently clicked one. When two different commands share a
  combo, the more specific binding wins: the focused panel's, then the last-used panel's while focus is on shell chrome, then a global
  one. Running a command from the Commands panel ignores scope.
- **Combos** are lowercase with modifiers first (`h`, `shift+k`, `ctrl+space`, `alt+1`). A letter is the one printed on the
  key, so Ctrl+Z is where a QWERTZ keyboard has its Z. Digits, and letters on a layout without Latin ones or with Alt held on a Mac,
  come from the physical key (`KeyboardEvent.code`): the digit row works on a Slovak layout without Shift.
- **`yields: true`** leaves the key to a text field that was typed in since it got the focus (Ctrl+Z there takes back the typing).
- **One press, one run.** A held key does not repeat its command, nor the press of a focused button or row (Enter).
- **A panel that uses the arrow keys itself** (it turns a view, it nudges a shape) sets `ctx.container.dataset.arrows = ''`. The registry
  sees every key first, so without it an arrow that is a shortcut of the extension's own command never reaches the panel.
- **Overrides** are documents, one per command: `keymap/<command id>` = `["combo", …]` (`[]` unbinds it; deleting the key brings back
  the defaults, including later changes to them). Every station shares them. The Commands panel edits them; the command palette
  (`Ctrl+K` / `Cmd+K`) runs any active command by name.

**The browser API.** `ctx.commands` in a panel has the first group, scoped to the panel and released on unmount; `@studio/commands` has
all of it:

| Call | Does |
| --- | --- |
| `run(id, arg?)` → `boolean` | perform it now, whatever its scope; false when nothing can handle it |
| `request(id, arg, { timeout, startAt })` | run a backend command and get its reply, past any panel handler; `startAt` (show ms) schedules it (`ctx.commands` only) |
| `context(fn)` | the argument a panel-scoped backend command gets from this panel |
| `define({ id, keys?, scope?, title?, yields? })` | declare a panel-only command (in a panel its extension is filled in, for the title and group) |
| `handle(id, (event, combo, arg) => …)` → `off` | attach behaviour; a panel's handler is scoped to it and wins over the backend while the panel is focused or last used |
| `keysFor(id)`, `format(combo)` | the effective keys; a display string (`⌥1`, `⌃Space`) |
| `titleFor(label, id)` | the label plus the command's first effective key (`Next (→)`), for button tooltips; refresh it on `onChange` |
| `onChange(fn)` | a listener for registry or key changes |
| | |
| `has(id)`, `get(id)`, `list()` | the registry: `list()` gives `{ id, title?, keys (effective), defaultKeys, scope, group, active }` |
| `isOverridden(id)`, `setKeys(id, keys \| null)`, `resetAll()` | overrides: `setKeys` writes `keymap/<id>` (null deletes it), `resetAll` deletes every one |
| `conflicts(id, combo)` | other commands sharing that combo in an overlapping scope |

## Control and HTTP

Controlling the hub is the service `studio-agent`: `bus.request('hub/ext/restart', 'lyrics')`, or
`z_get -s 'hub/ext/restart' -p lyrics` from a Zenoh tool. Replies are `{ "ok": true }`; failures are error replies with a code
(`invalid` for a bad payload, `not-found` for an unknown id, `failed` otherwise). The hub writes nothing on a client's behalf: an
extension's key is changed with a `set/<key>` request its owner answers, a document is put directly.

| Key (request) | Payload |
| --- | --- |
| `hub/ext/reload` | extension id, or `null` to rescan the extensions folder |
| `hub/ext/restart`, `hub/ext/kill` | extension id (kill = SIGKILL, to test crash recovery) |
| `hub/ext/forget` | `{ id }`: take the record of an extension that only a departed agent had out of the catalog |
| `hub/show/export` | none → the show file: the saved state of the whole show as one JSON document |
| `hub/show/import` | that document → `{ ok, keys }` |
| `clock/time` | none → `{ t, by }`: the elected clock's show time in ms (µs precision) and its zid |

**Enabling and disabling an extension** is a document write, not a request: put `config/ext/<id>` = `{ …, "enabled": true }` (or
`false`). The hub starts or stops the extension at once, resets its restart backoff, and refuses to disable `shell`.

HTTP is for what a browser needs before it reaches Zenoh, and for what has to be HTTP:

| Method | Path | Body |
| --- | --- | --- |
| GET | `/api/info` | hub details (`zenoh: { version, zid, port, websocketPort, restPort, namespace }`), the clock |
| GET | `/files/<ns>/<path>` | a stored file (ETag, Range); one only another agent has is streamed from it (`x-studio-file-agent`) |
| GET | `/files/<ns>/<dir>/` | JSON listing `{ path, entries }` of every agent's entries (an entry only another agent has carries `agent`); empty if no agent has the folder |
| PUT | `/files/<ns>/<path>` | raw file body → `{ path, size, sha256, url }` |
| DELETE | `/files/<ns>/<path>` | file or folder, moved to the trash → `{ path, deleted, agents, trash }` (`trash`: the id that restores it; null when it could not be kept). With `If-Match` a file that has another ETag stays (412): a file's copies of the same version on other agents go too (`agents`), and a file only they have is deleted there; a folder is deleted here only |
| PATCH | `/files/<ns>/<path>` | `{ "name": "<new name>" }` renames a file or folder in place → `{ path, from, url }`: the name may not contain `/`, `\`, control characters or start with a dot (400), and an existing name is never replaced (409); a file's copies of the same version on other agents are renamed too (`agents` in the reply). `{ "restore": "<trash>" }` puts back what a DELETE moved to the trash, on every agent that has it there → `{ path, restored, url, agents, etag }`: 409 when something has that path, 404 when it is no longer in the trash |

## Languages (i18n)

The UI ships in **English** and **Slovak**, switched per browser. The initial language follows the browser: Slovak for `sk` and `cs`,
English otherwise. On a switch every panel is remounted; its state lives in the layout and KV, so nothing is lost.

- `public/i18n.js` is the shared runtime (import-mapped as `@studio/i18n`): `t(key, params)` with `{name}` interpolation and plural
  forms via `Intl.PluralRules` (`key.one`, `key.few`, `key.other`), plus `localized(record, field)` and `formatDate`.
- Catalogs are flat JSON files: `public/locales/<lang>.json` for the shell and `ext/<id>/locales/<lang>.json` for extensions. Nothing
  is declared: the hub lists the files and adds the languages to the manifest it serves (`locales`).
- In panels, `ctx.t('key', params)` looks up the extension's catalog first, then the shell's (shared strings such as
  `common.backendDown`), then English, then returns the key itself. `ownText(key, ns)` reads one extension's catalog only and returns
  `null` when missing; titles of declarations use it.
- The extension's own name and description, and a layout's name, are translated in their files (`"i18n": { "sk": { … } }`). Renaming a
  layout replaces its translations.
- To add a language, add it to `LANGUAGES` in `public/i18n.js` and put a `<lang>.json` next to each `en.json`.

Not translated on purpose: data coming from drivers (file titles, channel names), log output, and established broadcast terms such as
BLACKOUT, MASTER, TALLY and PROGRAM.

## Panel toolkit

### Header API

Every panel gets `ctx.header`. Items go into the panel's part of the pane header, which costs no vertical space, so prefer it over a
toolbar inside the panel:

```js
const b = ctx.header.addButton({ icon: 'stop', label: 'BLACKOUT', title, variant: 'danger', onClick }) // b.setActive/setLabel/setIcon/setTitle/setDisabled/remove
const kill = ctx.header.addButton({ icon: 'trash', title, confirm: true, onClick })                    // fires on a second click (destructive)
const tg = ctx.header.addToggle({ icon: 'frame', value: false, onChange: (on) => … })                  // tg.value
const url = ctx.header.addInput({ placeholder: 'URL', onSubmit: (v) => …, onInput, mono: true })       // url.value, url.focus()
const sel = ctx.header.addSelect({ options: [{ value, label }], value, onChange })                     // sel.setOptions(), sel.value
ctx.header.addMenu({ icon: 'star', label: 'Outputs', items: () => [{ group: 'Lyrics' }, { label, icon, onClick, active }, '-'] })
const txt = ctx.header.addText('5 songs')                                                              // txt.set()
ctx.header.addSpacer();                                                                                 // pushes the rest right
ctx.header.add(anyElement)                                                                             // your own control (e.g. a VanJS-bound select)
ctx.header.add(segmented({ options: [{ value, label: '%', title }], value, label, onChange }).el)       // 2–4 short choices: a toggle (@studio/schema-form)
```

- **When the items don't fit the pane,** buttons that have an icon drop their text label (it stays in the tooltip), and whatever still
  doesn't fit scrolls sideways. The transport stays in view while it does: `variant: 'go'` (the promoted forward step) and `'danger'`
  (the panic control) always, others with `pin: true` (previous, stop, CUT).
- A dropdown used with the pointer gives the keyboard back to its panel, so the shortcuts keep working. Items with the `hidden`
  attribute are left out of the header layout.
- **On touch screens** (`pointer: coarse`) every button, field and row grows to 44px without the panel's help; a panel that fixes the
  height or a table column's width of its own controls reads `--target` (`height: max(24px, var(--target))`; 0px with a mouse).

**Controls** come from `ctx.ui.Btn`, `IconBtn`, `Field`, `Card`, `Grid` and `Select`, which emit the shared `sc-*` classes; extension CSS
adds only domain modifiers on top, never a second button, card or field.

- A panel that switches an extension-owned channel uses `ctx.ui.channelPicker(ctx, { ext, value, onChange, … })`: the header select,
  the optional add/rename/remove menu and the order-then-name sort, while the panel keeps its own KV watch and `ctx.state`.
- A list that scrolls with its live row uses `ctx.ui.followLive(scroller, liveRow)`, which pauses while the operator scrolls by hand.
- **Panels open no modal dialogs,** and never call `window.prompt` or `window.confirm`, which block the tab.
  `ctx.ui.inlineEdit(host, { value, onCommit })` renames in place (Enter or leaving it commits, Escape cancels), and with `instead: 'sc-input grow'`
  in the place of a control, such as a header select; `ctx.ui.promptPopover(anchor, { label, value })` returns a promise
  for one field in a popover (Enter submits, Escape or a light dismiss cancels).
- **A destructive control asks for a second click:** `confirmable(el, { onConfirm })`, or `confirm: true` on a button, a menu item or a row action.
  The first click turns it red and says "Click again to confirm"; the second one runs it. A press elsewhere, Escape or 4 s without
  an answer take the question back.
- **Icons** are semantic names from the shared monochrome set in `public/icons.js`: `clock`, `sources`, `play`, `trash`, `star`, …
  `uiKit.icon(name)` / `uiKit.iconEl(value)` render the same SVG. Single-character glyphs in old manifests still render.

### Data tables

`@studio/table` is the one table for panels that show records. It is plain DOM with keyed row updates, so a live panel can update one
cell without rebuilding the row's buttons or an open editor.

```js
import { createTable } from '@studio/table';

const table = createTable({
  columns: [
    { id: 'name', title: 'Name', width: '1fr', sortable: true, value: (r) => r.name, cell: (r) => r.name },
    { id: 'data', title: 'Data', width: '2fr', minWidth: 80, expand: (r) => JSON.stringify(r.value, null, 2),
      edit: (r) => ({ value: JSON.stringify(r.value), onCommit: (v) => save(r, v) }) },
  ],
  rows, rowKey: (r) => r.id, rowVersion: (r) => r.revision,
  rowSelected: (r) => r.id === selected, // optional: blue "selection" row (aria-current)
  onRowClick: (r) => (selected = r.id),  // optional: row pick by click, Enter or Space
  actions: { cell: (r) => [{ icon: 'trash', title: 'Delete', onClick: () => del(r) }] },
  group: (r) => r.group,               // optional section headings
  state: ctx.state, store: 'items',  // remember this table's setup in the panel tab
});
host.append(table.el);
table.setRows(rows);                    // keyed diff; unchanged cells keep focus
table.addRows(rows, { at: 'start' });   // live logs; `limit` trims the oldest
table.expandAll(); table.collapseAll();
```

- **Sortable columns:** a column with `sortable: true` and `value(row)` cycles ascending → descending → unsorted. `sort` is the first
  one.
- **Columns** can be hidden (the ▦ menu; `hidden` names those that start so, `hideable: false` keeps one), resized and reordered by
  the operator. `width` is a grid track (`'1fr'`, `'120px'`, `'minmax(120px, 1fr)'`, `'auto'` for its content); dragging fixes it in
  pixels, down to `minWidth` (24px without one), whatever the track's own minimum says. A pinned column (the row actions, or any with
  `pinned: true`) stays last and sticks to the right edge while a wide table scrolls sideways. A tight column crops its header, never
  the table.
- **Expandable cells:** `expand(row)` returning text or a Node adds a caret; clicking the cell (or Enter/Space with it focused) shows
  the content in a full-width detail row. String content is shown in a `<pre>`. Add `expandable(row)` when producing that content is
  expensive: it decides the caret cheaply and the content is built only when opened.
- **Inline editing:** `edit(row)` returns `{ value, onCommit, placeholder? }`; double-click or F2 opens a plain input in place.
  Enter/blur commit, Escape cancels.
- **Schema editing:** `edit(row)` may instead return `{ schema, root?, value, t?, filePicker?, widgets?, onCommit }`. The table renders
  the schema's control for the field and refuses to edit a read-only one. Text, number, enum, checkbox and color edit inline;
  textarea, file, object and array values open a small popover (`recordForm()`, so nested groups and repeaters work) where
  Save/click-outside commits and Escape/Cancel discards. A value with a picker of its own returns `{ open(cell) }`: the gesture calls
  it, and the cell shows the value alone (the images of the DMX tables).
- **Row selection:** `onRowClick(row)` makes the row a pick target (click, Enter/Space) without stealing clicks from buttons, links and
  form controls; `rowSelected(row)` marks the picked row. A panel keeps the selection in KV or in `ctx.selection`.
- **Row actions:** `actions.cell(row)` returns `{ icon|label, title, onClick, danger?, disabled?, confirm? }` buttons in the last column.
  The column is as wide as the icons of the row that has the most of them; buttons with a `label` need a `width`.
  They are also the row's context menu (right-click, a long press on touch, the menu key), unless `rowMenu(row)` returns its own
  items (null leaves the browser's menu).
- **Row hooks:** `rowClass(row)` adds classes (on-air, selected) and `rowAttrs(row)` attributes such as `data-layer` for a panel's
  drag/drop delegate.
- **Saved setup:** pass the panel's `state` and a unique `store` key. Column order, widths, hidden columns and the sort are then saved
  with the layout and restored when the panel remounts.
- **Efficiency:** rows are only re-rendered when `rowVersion(row)` (or a column's `version(row)`) changes, and
  `addRows(..., { at: 'start' })` prepends a batch without rebuilding the list. Without a version function the row object itself is the
  version, so pass new row objects when content changes.

### Tables of records

`@studio/record-table` makes such a table from what the manifest declares: a column per field of the record, edited in place by its
schema, and a knob per live parameter declared beside the record (`dmx/cuelist/*/level`). A panel names only what differs, so a field
added to the manifest is a column at once:

```js
import { recordTable } from '@studio/record-table';

const table = recordTable(ctx, {
  keyOf: (r) => `channel/playout/${r.id}`,      // a row is its record with its `id`; an edit is merged into the record
  fields: ['name', 'width', 'height'],          // these first; `hide` leaves fields out, `hidden` starts them switched off
  cells: { name: { cellTitle: (r) => r.id } },  // parts of a column, over the generated ones
  rowClass: (r) => (onAir.has(r.id) ? 'is-live' : ''),
  store: 'channels',                            // this and the rest are options of createTable
});
host.append(table.el);
table.setRows(rows);
```

`before` and `after` add columns of the panel's own. An extension whose values need its help reads them with `text(schema, value)` and
adjusts the editors with `edit(descriptor)`: `showTable` in `ext/dmx/lib/objects.js` shows references by the name of their record.

### Output pages

Extensions declare pages meant for OBS, vMix or monitors in their manifest. They show up as shortcuts in the Web panel, the
Extensions panel and the Browser windows panel:

```json
"outputs": [{ "id": "lower", "url": "output.html?mode=lower" }]
```

The title is `outputs.lower` in the extension's catalogs. An optional `"icon"` (a shell icon name) replaces the "opens a page" icon on
its button, which tells two outputs of one channel apart. An output marked `"channel": true` repeats for every channel of the extension
(`channel/<ext>/<id>`), with `{channel}` in its URL standing for the channel id and the channel's `name` as its title: OGraf declares
`{ "id": "renderer", "channel": true, "url": "renderer.html?renderer={channel}" }`, so every renderer an operator adds is an output page
at once. Nothing is written to KV: stations derive the list (`extensionOutputs()` in `@studio/extensions`).
