# Writing extensions



How to build an extension: its manifest, backend and panels, the bus and KV API, commands, and the panel toolkit. The rules behind these APIs are in [AGENTS.md](../AGENTS.md); every extension's keys, commands and events are generated into [reference/](reference/README.md); [ARCHITECTURE.md](ARCHITECTURE.md) is the one-page overview.



## The extension model

```
ext/my-ext/
  manifest.json      { id, name, version, backend?: "backend.js", properties?, commands?, events?, contributes? }
  backend.js         export async function activate(ctx) { …; return cleanup }   // runs in its own process
  panels/faders.js   export const icon = 'faders'; export function mount(container, ctx) { …; return cleanup }
  locales/en.json    { "panels.faders": "Faders", "panels.faders.description": "…", "commands.next": "Next" }
  layouts/mixing.json  { "name": "Mixing", "i18n": { "sk": { "name": "Mix" } }, "order": 4, "tree": { … } }
```

**The manifest** is the extension's whole declaration; stations read it resolved from the catalog (`catalog/<id>`) and the hub warns about entries that cannot work, without refusing the extension.

| Key | What it declares |
| --- | --- |
| `id`, `name`, `version`, `description`, `author` | Identity. The id is the folder name and the extension's namespace (see **Id** below) |
| `i18n` | `{ "<lang>": { "name", "description" } }`: the extension's own name and description in other languages |
| `backend` | How to start its process (see the table below); omit it for a UI-only extension |
| `enabled` | Default enable state (absent = `true`); `false` keeps the extension off until an operator enables it in `config/ext/<id>` (the shell is always enabled) |
| `config` | Defaults passed to the backend (`ctx.config`) |
| `instances` | `"agent"`: one active instance of the backend on every agent instead of one leader per show (see **Leadership** below) |
| `properties` | Its KV keys with JSON Schemas: parameters, read-only properties (`readOnly`), keys kept out of `data/state/` (`"persist": false`) |
| `commands` | What an operator can run: `{ "<id>": { input?, output?, keys?, scope?, safe?, idempotent? } }` (see [Commands](#commands-and-keyboard-shortcuts)) |
| `events` | What it announces: `{ "<name>": { data? } }`, or a stream `{ "key": "<id>/…" }` |
| `contributes` | What it offers another extension: `{ "<owner>.<point>": { "<id>": { … } } }` (see **Contributions** below) |
| `outputs` | Browser-source pages: `[{ "id", "url", "icon"? }]`, listed in the Web panel's ★ menu and the Browser windows panel |
| `panels` | Only for a panel module outside `panels/` or to override an icon: `[{ "id", "module", "icon" }]` |
| `http` | Path prefixes the hub forwards to the backend, only for external HTTP standards (see **HTTP endpoints**) |

The interface reference (`docs/reference/<id>.md`, with the parameters, channels, commands and events) is generated from `properties`, `commands` and `events` by `node docs/reference.mjs`, so run that after changing them: `test/docs-reference.test.mjs` fails until the files are regenerated.

**Factory layouts** are the files in `layouts/`: `layouts/<layout id>.json` is a layout record (`name`, `i18n`, `order`, `tree`, as `layout/<id>` holds it, without the `id`). Nothing is declared: the hub lists the ids in the resolved manifest (`layouts`), and the shell puts each layout of an installed extension (enabled or not) into `layout/<id>` the first time the show has that extension (`config/shell/layouts` = `{ "seeded": [ids] }` remembers which, so a layout an operator deletes stays deleted). A tab's **Reset to factory layout** and **Restore deleted built-in layouts** read the file again. A layout may hold panels of other extensions (a pane shows a "missing" card while one is not installed); layout ids are one namespace, so pick one no other extension uses (of two with the same id, the shell takes the first extension's, by id). To write one, arrange the layout in the UI and copy its `layout/<id>` record without `id` and `builtIn`.

**Locale keys of declarations are their path in the manifest.** In `ext/<id>/locales/<lang>.json`, a declaration's title is the key of its path, with no extension prefix (the catalog is already the extension's) and plural like the manifest's collections; `.description` adds the description:

```json
{
  "panels.faders": "Faders",           "panels.faders.description": "8-channel fader bank",
  "commands.next": "Next verse",       "commands.next.description": "Take the next verse of the loaded song",
  "outputs.lower": "Lyrics – lower third",
  "contributes.rundown.cue.song": "Song"
}
```

These titles are looked up in the extension's own catalog only (`ownText`, see [Languages](#languages-i18n)): a missing one shows the id, never an unrelated shell string. Everything else in the catalog (`schemas.…` for `titleKey`s, a panel's own strings) is free-form.

**Panels are files:** every `panels/<id>.js` is the panel `<my-ext>/<id>`, with no manifest entry. Its title and description are the locale keys `panels.<id>[.description]`, and its icon is the literal `export const icon = '…'` at the top of the module, which the hub reads without running it (the module can use the same export). A manifest `"panels": [{ id, module, icon }]` entry is only needed for a module elsewhere or to override the icon. Panels are plain ES modules: the shell imports `<baseUrl><module>` directly (served by the agents' gateway, `/n/<id>/`, and cache-busted with the extension's catalog `hash`), and everything a panel shares with the shell — the bus, VanJS, the UI kit — resolves through the import map the hub injects into every page, so every panel gets the same instances. No manifest format, build step or bundler in between.

**Backends in any language.** Each backend is its own process, supervised by the hub (crash → restart with backoff), and a plain Zenoh client of the hub. The manifest's `backend` says how to start it:

| `backend` | Runs |
| --- | --- |
| `"backend.js"` (`.mjs`, `.cjs`) | Node 22+ through `sdk/node/host.js`, with the `ctx` below |
| `"bin/driver"` | that executable, from the extension folder |
| `{ "command": "bin/driver", "args": ["--fast"] }` | the same, with arguments; a bare name (`"deno"`, `"bun"`) is looked up on `PATH`, `"entry": "main.ts"` adds a script |
| `{ "command": { "darwin-arm64": "bin/drv-mac", "windows-amd64": "bin/drv.exe", "linux": "bin/drv-linux" } }` | one binary per platform (`<os>-<arch>`, then `<os>`, then `"*"`; `macos` works as an alias of `darwin`) |

The contract is the same for every language:

- **Environment:** `STUDIO_ZENOH_URL` (connect here: `tcp/127.0.0.1:7447`, a native client's TCP link), `STUDIO_ZENOH_WS_URL` (the same router over WebSocket; the Node SDK uses it only with `STUDIO_BUS_LINK=ws`), `STUDIO_NAMESPACE` (the Zenoh session namespace; empty when the hub runs without one), `STUDIO_EXTENSION` (JSON: `id`, `name`, `version`, `dir`, `backendPath`, `config`), `STUDIO_FILES_DIR` (your files are in `<that>/<id>`), `STUDIO_HTTP_URL`, `STUDIO_HOME`, `STUDIO_NAME` (the agent's name) and `STUDIO_RANK` (its rank, your place in the leader election below). The working directory is `STUDIO_HOME`.
- **Ready:** declare the liveliness token `svc/<id>/<session zid>` (your service name) once you are up (the Node SDK does this after `activate` returns); until then the hub shows the extension as starting and its HTTP mounts answer 503. The token is the backend's online state: browsers and stations derive it from the token, which goes with the session (at once over the default TCP link, within the 10 s lease over the opt-in UDP link).
- **Leadership:** the Node host runs one instance of an extension per show. Every instance holds `lead/<id>/<rank>/<zid>`; the lowest rank, then the lowest zid, leads and is the only one whose `activate` runs. The others stand by (connected, describing themselves, writing nothing, and serving no `set/<id>/**`) while their agents keep a replica of the extension's domain; when the leader's token goes, the next one activates from that replica. A leader that sees a better one (two sides of a split meeting again) exits, and its agent starts it again as a standby. The leader's set requests carry `lead=<zid>`: an output node that knows the owner's leader refuses a request from anyone else (fencing; `gst-host` does). An output that every machine shows (browser windows on each machine's monitors) declares `"instances": "agent"` in its manifest instead: every agent's instance activates, with no election, and `ctx.instance` is its agent's name. An instance owns only `<id>/<agent>/…` (its params serve `set/<id>/<agent>/**`) and has no `ctx.channels`; what the instances share are documents (`config/<id>/…`, declared in the manifest's properties, written by any station), and every instance hears each command and acts on its own part. [ext/browser-windows](../ext/browser-windows/README.md) is the example.
- **Stop:** the agent puts `{ pid, agent }` to `ext/<id>/@shutdown`; every instance of the extension in the show hears the put, so stop only when it names your pid and `STUDIO_NAME`; then SIGTERM after 1.5 s and SIGKILL after 3 s (Windows: kill). Your stdin is empty (`/dev/null`) and says nothing about the agent.
- **Outliving the agent** (local launch): every backend is started detached and keeps running when its agent dies. Declare the liveliness token `run/<STUDIO_NAME>/<id>/<your pid>` as soon as you are connected, and hold it while you run: it is how your agent's next run finds you, and it adopts you (same pid) instead of starting a second copy; after a crash it waits up to 12 s for the backends of enabled extensions to reconnect (a disabled one's is stopped when its token appears), and a backend that is up but has not declared its service token within 20 s is replaced. Your stdout/stderr go to `data/run/<id>.out.log` / `.err.log`, which the agent follows into its log. Your Zenoh client reconnects on its own (same port). The new agent restores the state it saved (a change is written within 20 ms, so a take or a cue made just before the crash is in it and the restore does not roll it back), but its KV holds only what was saved: write your keys again when a new agent's service token `svc/studio-agent/<zid>` appears (a new zid: a new agent process, declared once every storage is up, your extension's domain included). You are their only writer, so your values are the truth; a standby writes nothing. The Node host does all of this: it writes every key `ctx.params` and `ctx.channels` hold and removes the stored ones they no longer hold. `gst-host` and `dmx-host` do the same (the specs gst-host only read at start count as held; dmx-host lists the stored keys off its output thread, so a slow storage never delays a DMX frame). A stop the agent asks for (shutdown, disable, restart, reload) still ends the backend: a clean agent shutdown stops them all. Under systemd, use `KillMode=process` so an agent crash does not take the backends' cgroup with it.
- **Logs:** stdout goes to the agent's log (through `data/run/<id>.out.log`), stderr too (as errors, ✖); a stderr line starting with `⚠ ` is logged as a warning (⚠) instead, which is what the Node host's `console.warn`/`ctx.warn` write. The last stderr lines become `lastError` when the process crashes.
- **HTTP mounts** (`"http"` in the manifest) arrive as queries on `ext/<id>/@http` (see below).
- **Id:** the extension id is its namespace (`<id>/…` keys, `event/<id>/…`, `files/<id>`), so the core's namespaces are reserved: `agent`, `bus`, `catalog`, `channel`, `clock`, `command`, `config`, `core`, `domain`, `event`, `ext`, `files`, `hub`, `keymap`, `kv`, `layout`, `lead`, `node`, `palette`, `panel`, `presence`, `run`, `set`, `shared`, `studio`, `svc`, `timer` (`agent` names the launch lists, `config/agent/<name>`, and `core` the core's state file, `data/state/core.cbor`). The id is the folder name, which must be one key chunk (letters, digits, `-`, `_`; no dots, spaces or wildcards) — a folder that isn't is skipped with a log message, since its keys could never exist.

The **Node** SDK wraps this (`sdk/node/host.js`, automatic for `.js` backends, on the same `public/bus-client.js` as the browser). Any other language uses a Zenoh client and the contract above.

**Backend `ctx`** (JavaScript) has these members:

- `params`: the extension's state, which only this backend writes. `params.on(pattern, (value, meta) => …, { check })` applies every change of matching keys (`meta`: `key`, `initial` for values replayed at start, `own` for the backend's own writes, `previous`, `updated`), one at a time; `check(value, meta)` throws when the value names something that is not there (a file, a channel) and changes nothing: it runs before the handlers (not for a value replayed at start), and alone when a request only asks (`check`), so the show check finds the fault before GO; `params.set(key, value, { create })` and `params.delete(key)` are the backend's own writes, `params.get(key)` the last value of any key under the extension's id (not only keys with a handler; it holds the stored values once `params.start()` has replayed them, which the host does after `activate()` returns, so `activate` reads a stored value with `kv.get` or calls `params.start()` first), and `params.entries(prefix)` the keys it holds under a prefix as `[[key, value]]` (a collection: one key per item). A backend whose keys belong to several devices calls `params.lanes((key) => <device>)` before `params.start()`: requests then wait only for others of their lane, so a device that does not answer holds up no other (audio's desks). The host serves `set/<id>/**` once `activate()` is done (docs/MESH.md "Rule 1"): another client's request takes `delete`, `merge`, `create`, `check`, `lead` and `startAt` (any other parameter is `unsupported`), is held until its `startAt=<show ms>` when it has one (that instant is then the handlers' `updated`), is checked against the manifest schema (coerced and clamped, or refused as `invalid`), refused for a `readOnly` key (`read-only`) or a `create` of a key that holds a value (`exists`), applied by the handlers (a throwing handler refuses it with its message: its `code` when it is one of [public/codes.js](../public/codes.js), else `invalid`), and only then written and answered with `{ ok, value, revision }` (`sdk/node/params.js`). Every accepted request is a write, the same value again too. Nothing refused reaches the KV. The backend's own writes are checked the same way and stored at once; their handlers run in turn, and one that throws puts the previous value back with an `event.<id>.error`.
- `channels`: `channel/<id>/<name>` records, owned by this backend: `watch(fn)` (listeners run one change at a time; `off.ready` once it has seen the current channels), `ready()`, `put(name, config)` (`undefined` deletes) and `seed(defaults)` (writes the defaults when no channel exists and returns the channels known afterwards, `[[id, config]]`). The host serves `set/channel/<id>/*`: a request is checked against the manifest's `channel/<id>/*` schema like a parameter, and a listener that throws refuses it (OGraf refuses to remove a renderer that still has sources). Removing a channel also deletes its parameters `<id>/<name>/…`; a refused removal keeps them.
- `commands.registerAll({ <id>: run })`: serves the operator commands declared in the manifest's `"commands"` until the backend stops; `run(arg)` changes parameters and its result is the reply when the manifest declares an `output` for the command (otherwise the reply is `null`). Rundown cue items are declared in the manifest's `"contributes"`, not registered.
- `events.emit(name, fields)` / `events.warn|error(name, message | Error, fields)`.
- `kv`: requests to other owners and reads of any key. `kv.put/set/delete(key)` is a `set/<key>` request to the key's owner (`set` is latest-wins: while one is in flight only the newest value follows); a key of the backend's own is refused (`invalid`): it writes those with `params` or `channels`, so there is one way to write each key. `kv.get(key)`, `kv.keys(pattern)`, `kv.getAll(pattern)` (a Map of every value under the pattern, in one query) and `kv.watch(pattern, fn)` read the storage.
- `bus.publish/subscribe/serve/request/now/alive`, `files` (see File storage below), `log`, `config` (manifest `config`), `env` and `createPresenter(…)`.

```js
export async function activate({ params, commands, createPresenter }) {
  const p = await createPresenter({ id: 'quiz', idle: { question: -1 } });          // output quiz/live, parameter quiz/blank
  params.on('quiz/question', (n, { initial }) => initial || p.update({ question: n })); // clients write quiz/question
  await commands.registerAll({ next: () => params.set('quiz/question', p.live.question + 1) });   // declared in the manifest's "commands"
}
```

**The interface is declared: properties, commands, events.** The manifest describes what an extension exposes in the vocabulary of a [W3C Web of Things Thing Description](https://www.w3.org/TR/wot-thing-description11/) (whose *actions* are called commands here, as in a command palette), each part with a JSON Schema. The backend checks writes and command arguments against it, and the UI renders proper forms instead of raw JSON:

```json
"properties": {
  "lyrics/song":     { "type": ["string", "null"], "titleKey": "schemas.song", "x-ui": { "widget": "song" } },
  "lyrics/index":    { "type": "integer", "minimum": 0, "titleKey": "schemas.index" },
  "lyrics/live":     { "type": "object", "readOnly": true, "properties": {
                       "text":    { "type": "string", "titleKey": "schemas.live.text", "x-ui": { "link": true } },
                       "visible": { "type": "boolean", "titleKey": "schemas.live.visible", "x-ui": { "visibility": true } } } },
  "channel/media/*": { "type": "object", "properties": { "name": { "type": "string", "maxLength": 60 } } }
},
"commands": {
  "next":      { "keys": ["arrowright", "space"], "scope": "panel" },
  "playPause": { "keys": ["k"], "input": { "type": ["object", "string"], "properties": { "channel": { "type": "string" } } } },
  "stopAll":   { "idempotent": true, "output": { "type": "object", "properties": { "stopped": { "type": "integer" } } } }
},
"events": {
  "error":  { "data": { "type": "object" } },
  "meter":  { "key": "playout/*/@meter", "data": { "type": "string", "contentMediaType": "application/octet-stream" } }
}
```

- **Properties** are KV keys by key expression (`*`, `**`): a parameter clients change (with a request the backend answers), or with `readOnly: true` a read-only property the backend derives. An extension may only describe its own keys (`<id>/…`, `config/<id>/…`, `channel/<id>/…`).
- **Commands** are what the backend serves on `<ext>/@command/<id>`: `input` is the argument's schema (coerced, and an invalid argument fails with `invalid` before the handler runs; the Rundown Cue editor renders it as the form for a `<ext>/@command/…` action), `output` the reply's (no `output` means the reply is `null`), `keys`/`scope` the default shortcut, `safe`/`idempotent` what running it twice does. The backend only supplies the code: `ctx.commands.registerAll({ next: () => …, playPause: (arg) => … })`. Any command can be scheduled: a request with the selector parameter `startAt=<hub ms>` (`ctx.commands.request(id, arg, { startAt })` in a panel) runs at that instant of the shared clock instead of on arrival, and replies once it has run. The argument is checked first, a time already past runs at once, and one more than 60 s ahead is refused (`invalid`). With `check` only the argument is checked and nothing runs. Any other parameter is `unsupported`. The Node SDK and dmx-host do this; a native backend that serves commands should do the same.
- **Events** are `event/<ext>/<name>` notifications whose `data` the schema describes, or, with a `key` (under `<id>/`, with an `@` chunk: `playout/*/@meter`), a stream published there.

The hub warns about entries that cannot work at load. The supported subset is `type`, `enum`, `const`, `default`, `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`, `items`, `minItems`/`maxItems`, `properties`, `required`, `additionalProperties`, `$defs`/`$ref` (at the manifest's top level or inside one schema) and `readOnly`, plus `persist` (`false` keeps one of the extension's own keys out of `data/state/`); `x-ui` adds `widget` (`duration` shows a number of ms or s as its non-zero units, `1h2m3s` or `500ms`, and nothing for zero; `segmented` forces a toggle, which an enum of 2–4 short options gets anyway; `search` makes a long enum a field to type in: a click lists all of it, typing narrows it, and only a picked option is written), `order`, `readOnly`, `labels` (locale keys), pairs shown as one row (`rangeEnd: "<key>"` on the low end of a range, `xy: "<key>"` on the x of a point, `pairTitleKey`), `meter: true` (a live level drawn under a threshold where the form has one: the playout layer gate and compressor), number display hints (`unit`, else a known unit the title ends with in parentheses such as `(ms)` or `(dB)`; `scale: "log"` for a positive range such as frequency; `origin`, the value a parameter bar fills from, by default 0 when the range holds it, so −24…24 fills from the centre; `factor`, so a 0…1 value with `factor: 100` and `unit: "%"` shows as 50%; `step`), `remote` (the owner answers `<ext>/@schema { address, actions }` for this dynamic address: `{ schema, root?, dependsOn? }`, and for a value that brings its own fields, such as a graphic, `fields: [{ address, value?, schema? }]` that a cue may set beside it, with `actionsPrefix`, the addresses that belong to the value and go with it), and, on a read-only record, `link` (a field another extension may follow) and `visibility` (the value a `$visible` link reads), and `titleKey`/`descriptionKey` resolve in the extension's catalog (literal `title`/`description` stay for third-party GDD graphics); a property that leaves them out gets `schemas.<base>.<property>` (the base is the address without the extension and wildcards, or the `$defs` name) and `.description` after it, and an enum value's label is `<titleKey>.<value>`. `x-ui.visibleWhen` shows a field only while its siblings hold given values (`{ "kind": "stream", "uri": { "pattern": "^srt:" } }`: a value, a list of them, or a pattern in any case; a list of such objects asks for any one of them); it, `block` and `expanded` are described at the top of `public/schema-form.js`. A text with `"format": "uri"` is an address: the form writes it on Enter or on leaving the field. The KV Browser's expanded value renders the form with a `Form`/`JSON` switch and a per-field ⌁ menu that copies the record's key or the field's `"<key>#<path>"` link — the reference a source link, a cue action or a REST write uses; the Rundown Cue editor uses the same schemas for its parameter writes, command arguments and stream payloads. A generated write of a field sends only that field (`kv.put(key, { field: value }, { merge: true })`), and the owner merges it into the record it holds, so two stations that edit different fields never undo each other; a field that breaks a type/range/enum/pattern rule is not written. A widget named in `x-ui.widget` is supplied by the panel (with a `column`, a grid track, it also fits the rows of a list); an unknown widget falls back to its JSON type. `x-ui.suggest: "<ext>/@<op>"` makes a text field autocomplete from its owner (`{ q, limit, address? }` → `{ items: [{ value, label?, hint?, title?, icon? }] }`; `q` is empty for an empty field, which may offer what there is, and `address` is the key the value is for, when the form knows it; the song field uses `lyrics/@suggest`, a media channel's file `media/@suggest`). A key pattern instead of a request (`"channel/media/*"`) offers the records that exist, by their `name`. With `x-ui.pick: true` beside it, typing is only a search: the value changes when a result is picked or a full path (with a `pattern`: a text it accepts) is entered, and leaving the field brings the old one back (leave it out where any typed name is a value, such as an audio scene).

**File storage.** Every extension gets its own folder, `files/<extension id>/` (next to `data/`), served over HTTP at `/files/<extension id>/…`. There is also `shared` for files that several extensions use. Use it for media and assets people upload: backgrounds, logos, videos, fonts, imports. An extension may declare `"files": { "managed": ["media"] }` in its manifest: then any client may rename and delete only inside those folders of its namespace (403 elsewhere; none with `[]`, as for the song library and the Bibles), while its own backend may change any of its files (the hub gives it a `STUDIO_FILES_TOKEN`, which `ctx.files` sends). OGraf manages `media`, so graphics cannot be renamed or deleted through `/files`; uploading (PUT) is not limited. Stored files can be used directly in `<img>`, `<video>` (seeking works through Range requests), CSS or output pages. Every agent also serves its files folder on the bus as `@files/<agent>`, in ranges. A GET of a file an agent does not have is answered from the agent that has it, so a `/files/…` URL works on any agent of the show. A listing holds every agent's entries: one only another agent has carries `agent`, its name. A delete or rename of a file reaches every agent with that version of it (the reply's `agents` names them); `config/files` `{ "pull": [{ "folder" }] }` has agents keep folders copied from each other (docs/MESH.md "Files"). A gst spec names a file as `studio-file:<ns>/<path>`, and the engine mirrors it from there (docs/MESH.md "Files"). An admitted node has a namespace on every agent even where it is not installed.

- **Browser** (`ctx.files`, scoped to the panel's extension; `@studio/files` elsewhere):
  ```js
  const { url } = await ctx.files.upload(fileInput.files[0], 'backgrounds');   // → /files/my-ext/backgrounds/sunset.jpg
  await ctx.files.put('settings.json', { theme: 'dark' });                      // string, Blob/File, ArrayBuffer or JSON-able object
  const items = await ctx.files.list('backgrounds');                            // [{ name, path, type, size, mtime, url }]
  await ctx.files.remove('backgrounds/old.jpg');                                // files or whole folders
  await ctx.files.rename('backgrounds/sunset.jpg', 'dusk.jpg');                // a new name in the same folder
  ctx.files.onChange(({ op, path }) => refresh());                              // any client or backend; released on unmount
  ctx.files.in('shared').url('logo.png');                                       // another namespace
  ```
- **Backend** (`ctx.files`, the same folder): `path(p)` (on disk, for reading with `node:fs`), `url(p)`, `put(p, body)`, `remove(p)`, `rename(p, name)`, `onChange(fn)`. Reads are local disk I/O; writes and deletions go through the hub's `/files` API, so the rules (atomic writes, limits, change events) live only in the hub.
- **Change events:** every write or delete publishes the event `event/<namespace>/file` with `data: { op: 'put' | 'delete' | 'rename', path, size?, from? }` (`ctx.files.onChange(fn)` receives the `data`).
- **Details:**
  - Writes are atomic (temp file, then rename), and folders are created as needed.
  - Hidden names (`.x`) and `..` are refused.
  - Uploads are limited to `STUDIO_FILES_MAX_MB` (default 2048).
  - Stored HTML and SVG are served with a sandboxing Content-Security-Policy, so an uploaded file can't run scripts on the hub's origin.
  - As with the rest of the hub, there is no authentication: anyone who can reach the hub on the network can read and write files.

**HTTP endpoints.** For an external HTTP standard (the OGraf Server API), an extension can serve HTTP on the hub's own port; panels use requests instead. List path prefixes in the manifest, e.g. `"http": ["/ograf/v1"]`. The hub forwards each request under a prefix to the backend as a bus request on `ext/<id>/@http` with `{ method, path, query, headers, body }`, where `body` is parsed JSON when the request's content type is JSON, text for text types, otherwise raw bytes (sent as `bodyBase64`, since the request is JSON; `handle(routes)` turns it into a `Uint8Array`). The backend answers with `bus.serve(\`ext/${ctx.extension.id}/@http\`, …)` (or `handle(routes)` from `ext/ograf/server/ext-http.js`), returning `{ status, headers, body }` or `{ redirect }`; a byte body travels as `bodyBase64` (`handle(routes)` converts a `Uint8Array` body), an object is written as JSON and a string as text unless a `content-type` header says otherwise. A handler that throws becomes a problem response with its code. Any agent's gateway serves the mount: the request reaches the backend wherever it runs, on this agent or another (a remote one, or one this machine's launch list leaves out). If no backend answers, the hub answers 503, and after 15 s it answers 504.

**Source links.** OGraf source inputs are owned by the source, not by the presenter. Each linked field is one parameter key of the source, `ograf/<renderer>/<source>/link/<field>`, whose value is the KV key that feeds it: `"<key>"` for the whole value, or `"<key>#<path>"` for a dot path into a record:

```
ograf/main/program-video/link/file          "media/program/live#file"
ograf/main/program-video/link/currentTime   "media/program/live#position"
ograf/main/lower/link/text                  "lyrics/live#text"
ograf/main/lower/link/=24visible            "lyrics/live#visible"      ($visible, key-encoded)
ograf/main/meter/link/level                 "media/program/live#volume"  (any key works)
```

The Inspector's ⇠ menu suggests the fields every extension marks `x-ui.link` on a read-only record (the lyrics, Bible and media-channel live records) and has **Other KV key…** for anything else; deleting a key unlinks the field. A link names a KV key, not a bus address, so moving a source to another layer or renaming it does nothing to the link; a rename moves the keys with the source key, and clearing/reloading the same key reattaches it. A `$visible` link plays and stops the source with the truthiness of its value. The OGraf backend is the linker: it watches each linked key once and applies the values to the linked fields, so an owner only keeps its own state and never a consumer list. Presenters put the linkable values in the live record and declare them in the manifest (`lyrics/live`: `text`, `title`, `name`; `bible/live`: `text`, `text2`, `ref`, `ref2`, `translation`; `media/<ch>/live`: `file`, `loop`, `volume`, `speed`, `start`, `end`, `position`) plus the `visible` value a `$visible` link reads; a record whose `visible` is false clears linked text unless the source has a `$visible` link. A link to `media/<ch>/live#file` also brings the media behaviour (kind matching, the channel's visibility and pause, playback from `startedAt` on the hub clock).

**Requests: how a panel reaches its backend.** Reads and owner operations that are not a plain parameter write (search the song library, look up a Bible chapter, load an OGraf graphic) are queryable endpoints named `<ext>/@<op>`, never HTTP:

```js
// backend
const requests = { search: (d) => find(d?.q, d?.limit), lists: () => readLists() };
const stops = Object.entries(requests).map(([op, fn]) => ctx.bus.serve(`lyrics/@${op}`, fn));
// panel
const res = await ctx.bus.request('lyrics/@search', { q: 'grace', limit: 20 });
```

- `bus.serve(key, async (data, key) => result)` adds an endpoint to the client's service; `stop.ready` resolves once it is registered. It is the same API in backends and in the browser.
- To fail, throw: `Object.assign(new Error('…'), { code: 'not-found' })` sets the code (one of [public/codes.js](../public/codes.js); any other is `failed`), and the requester's promise rejects with that message and `.code`. A request nobody answers (the backend is down, or the bus is offline) fails at once with `offline`, not after a timeout; one unanswered in time with `timeout`.
- Whether a backend is up is its service token `svc/<id>/<zid>`, not a probe: panels read `ctx.backend.online`, and other clients watch `svc/<id>/*`. Each agent's status record `ext/<id>/<agent>` says how its own instance is doing (`status`, `restarts`, `lastError`; `elsewhere` when that machine's launch list `config/agent/<name>` leaves the extension out, `remote` at a remote site: no instance there) and names the agent's session (`zid`); it counts only while that agent's token `svc/studio-agent/<zid>` is up, and the agents that remain delete it a minute after its agent has gone (`STUDIO_DEPARTED_MS`). A station shows its own agent's record, else the most alive live one, with every live agent's in `agents` (`extensionStatus(id)` in `public/extensions.js`); a backend that reads the records filters them the same way (`liveRecords` in `public/agent-records.js`).
- A request does not replace state: an operation that changes what the audience sees must end in KV (it writes parameters), so every station sees the result. Commands are the named, keyboard-bindable subset of these operations (see [Commands](#commands-and-keyboard-shortcuts)).
- Name endpoints after the operation (`lyrics/@search`, `bible/@lookup`, `ograf/@load`). The `@` chunk is verbatim (docs/MESH.md "Rule 2"): only a key that names it matches it, so a watch or a storage on `lyrics/**` never reaches the endpoint, and the endpoint never answers a get on your state. Streams take one too (`playout/<c>/@meter`), so keep channel ids and operation names apart.

**Contributions: what one extension offers another.** An extension can add entries to a *contribution point* that another extension owns, by declaring them in its manifest. The Rundown's cue editor builds its Add menu this way: Lyrics contributes a Song item, Bible a Verse, OGraf a Graphic, and the Rundown knows none of them.

```json
"contributes": {
  "rundown.cue": {
    "graphic": {
      "icon": "grid",
      "actions": [
        { "address": "ograf/{channel}/{source}/graphic", "value": "" },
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

- **The point's name is `<owner>.<name>`**: the extension that gives the entries their meaning, then a name (`rundown.cue`). The entries are keyed by an id unique within the contributing extension; the title is `contributes.<point>.<id>` in the contributor's own catalog.
- **Nothing is registered at runtime and nothing is written to KV.** Browsers already load every manifest, so the owner reads the entries from there, and an entry follows its extension: disabling the extension removes it, a manifest edit updates it with the next catalog `hash`.
- **Reading a point** (in the owner's panels): `contributions(point)` from `@studio/extensions` returns `[{ ...entry, extension, id }]` for every enabled extension; re-read it on `onExtensionsChange(fn)`. Titles: ``ownText(`contributes.${point}.${id}`, extension)`` from `@studio/i18n` (every page loads an extension's catalogs with its manifest).
  ```js
  import { contributions, onExtensionsChange } from '@studio/extensions';
  import { ownText } from '@studio/i18n';
  const items = () => contributions('my-ext.widget').map((e) => ({ ...e, title: ownText(`contributes.my-ext.widget.${e.id}`, e.extension) ?? e.id }));
  ctx.addDisposer(onExtensionsChange(render));
  ```
- **Defining your own point** needs no core change: pick the name `<your id>.<name>`, document the entry fields in your README, and validate entries when you read them (the hub only checks the shape: an object of objects with valid ids).
- **`rundown.cue`** (the bundled point): `{ icon?, address, value? | actions: [{ address, value? }], targets?, running?, transition?, files?, match?, order? }`. `address`/`actions` are what the item inserts into a cue (see [Rundown](../ext/rundown/README.md)); `{channel}` in an address is the contributor's first channel (`channel/<ext>/*` by `order`, then id), and an item whose extension has no channel yet is left out; any other `{name}` is something the operator chooses (a desk's strip, a layer), described in `targets` (see the same README); `running` says how to tell that what the item put on air is still there, and how to take it off: `on` and `content` are links (`<key>#<path>`) to whether it is on and what is there; `clock` the live record of a clip (`file`, `position`, `startedAt`, `duration`, `paused`…, as `public/media-channel.js` reads it) `stop` the action that ends it and `pause` the address that pauses the clip while it is `true`. A cue with such an item runs, red in the list, until its content is off, hidden or replaced; an item without `running` is over at once; `transition` (`{ address?, value?, styles? }`) says that its content can come in by the cue's transition: the action's value gets `transition: { style, duration }`, or `address` and `value` are sent instead where the value cannot hold it (`{value}` is the value), with the owner's names in `styles`; `files` (`{ in, folder }`: a file namespace and a folder in it) makes the item the one for files dropped on the Rundown, which are stored there; `match` (default: the first address) is the address pattern the item represents in existing cues, for their icon and title; `order` sorts the menu (default 100).
- **`rundown.import`**: `{ icon?, request }`. The Rundown's manage menu lists it; choosing it requests `<request>` and expects `[{ id, name, cues: [{ item, value?, title? }] }]` (cue-drop payloads), each list becoming a rundown. Lyrics offers its setlists this way.
- **`rundown.check`**: `{ request }`. What only this extension knows can go wrong in a show, whatever the cues say (a display unplugged, a disk nearly full). The Rundown's show check requests `<request>` and expects `[{ code, message?, … }]`, empty when all is well; the panel shows the text `check.<code>` of the contributor's catalog with the problem's other fields as its parameters, or else `message`. `{agent}` in the request is each agent that runs the extension (`"instances": "agent"`). Browser windows checks its machines this way.
- **`logic.learn`**: `{ key, except? }`. Messages of devices that an operator can point at by pressing or moving something: **Learn** in a Logic rule listens to the stream `key` (a key expression) and makes the address of what was played the rule's source. `except` lists key expressions inside it that are nobody's gesture or already act by themselves. OSC and MIDI offer what they receive.
- **`media.playlists`**: `{ list, create, append, remove, event, ready }`. The playlist service the Media panel uses: the request keys that list playlist rundowns, make one, append a cue and remove one, the `event` bus key saying they changed, and the `ready` liveliness pattern of the provider. The Rundown offers it.
- **`shell.inspector`**: `{ kinds: ["<ext>.<kind>", …], module }`. The Inspector mounts `module` (`ext/<id>/inspect/*.js`, `export function mount(el, ctx)`) while the layout's selection is one of those kinds. Without an editor, an item with an `address` gets that record's schema form.
- **`shell.cueTarget`**: `{ request }`. A panel's "add to the rundown" (`ctx.ui.addCue(payload)`, the payload it drags) goes to a mounted Rundown panel when the page has one, else the shell requests `<request>` with the payload. The Rundown declares `rundown/@add`, so songs, verses, graphics and media are added with no Rundown panel open.
- **`shell.notice`**: `{ key, seen }`. Messages from people to people: the shell pops up every record of `key` (`{ text, author?, station, time, to?, level?, seen? }`; `to` is a role of public/station.js, without one it is for everyone) that another station wrote in the last ten minutes, over whatever panel is open, until the operator presses Seen; it then requests `<seen>` with `{ keys, station, name }`, and the extension adds the station to the record's `seen` (`{ <station id>: name }`). Panel pages (`panel.html`) show none: they may be on a projector. Chat offers its messages this way (`public/notices.js`).
- A contributed `module` runs as a nested view of its own extension (`ctx.mountView`): its own catalog, scoped bus/kv and backend state, the layout's selection, header items in the host's header. It exports only `mount`, no `icon`/`role`.

**Presenter kit** (anything that puts a "live" record on screen, like lyrics or the Bible):

- **Backend:** `const p = await ctx.createPresenter({ id, idle })` gives you:
  - the read-only output `<id>/live` (restored after crashes) and `p.update(patch)` — derive it from your parameters (`ctx.params.on`);
  - the parameter `<id>/blank` (any client sets it; the backend writes it with `ctx.params.set`), `p.take()` (an explicit take unblanks), and `p.clear()`;
  - with `step(delta)` and `clear()` it registers the shared `blank`/`clear`/`next`/`prev` commands, so an extension supplies only what moves or empties its content (NEXT/PREV keep blank; an explicit take does not);
- **Browser:** `ctx.presenter` provides:
  - `transport(ctx, id)` for the header's previous, **NEXT** (promoted), **BLANK** (instant) and clear (held) buttons (they call the `<id>.*` backend commands), the same in Lyrics and the Bible;
  - `createStageCore(...)` for crossfade, shrink-to-fit and full/lower modes;
  - `outputPage({ kvKey, createStage })` in an `output.html`, which is a whole OBS browser source.
- Lyrics and the Bible are built entirely from these. Shared texts use `common.*` catalog keys, and an extension can override one by defining the same key.

**Panel `ctx`** has these members (plus `van`, the shared VanJS instance, and `presenter`):

- `bus` / `kv`: a scoped view of the shared bus. Every subscription is released on unmount, and an exception in a callback shows an error strip instead of breaking the shell. `kv.write(key, value, { latest })` is the way a panel changes a parameter: it toasts a failed write instead of leaving it silent and resolves with the owner's reply, or null when the write failed (`latest` coalesces a fast control, and `undefined` deletes the key).
- `suspended` / `onSuspend(fn)`: a hidden tab (or a pane hidden by Solo) is suspended — its bus subscriptions and KV watches go quiet and resume with a replay of what changed (a KV watch's listener also accepts `{ active }` and its `off.refresh()` triggers the replay by hand). `off.ready` of a watch made while hidden resolves after that first replay, so "no such record" is decided only once the panel has been given the records. Ephemeral bus streams are not replayed: a resumed panel takes the next frame. Use the hook to stop a panel's own timers or animations while it cannot be seen.
- `backend`: the owning backend's live state, `{ online, status }` (`online` is its ready token, `status` the agents' merged record: this station's agent's, else the most alive one, with `agents` by name), with `onChange(fn)` for a panel that has to re-enable controls when its process comes back; the shared offline message is `common.backendDown`.
- `ui`: the shared uiKit.
- `header.addButton/addToggle/addInput/addSelect/addMenu/addText(…)`: controls in the pane header (see Header API). `addButton({ variant: 'go' })` is the promoted forward step, `variant: 'danger'` the panic control, `hold: true` a destructive action.
- `selection`: the layout's selection (`get(ext?)`, `set(item)`, `clear(ext?)`, `on(fn)`); items are `{ kind: '<ext>.<kind>', channel?, id?, ids?, address? }`. Shared by every panel of the layout and edited by the Inspector.
- `mountView(el, { extension, module }, arg)`: mount another extension's contributed module as a nested view (how the Inspector hosts editors); returns `{ ready, dispose() }`.
- `openView(el, (el, ctx) => …)`: a part of your own panel that comes and goes as a whole, such as everything shown of one channel. It gets a `ctx` of its own; its watches, tokens, listeners and header items end with the returned `dispose()`.
- `state.get/set`: per-instance state, saved inside the layout.
- `station`: this browser profile's identity (`{ id, name }`, public/station.js): the id is shared by the browser's tabs and survives reloads; `name` is the operator name presence already uses.
- `toast`. A panel's title is its catalog title (`panels.<id>`): it never changes with the content or the selection.
- `files`: the extension's file storage (see File storage above).
- `commands`: the narrow panel registry — `run`, `request` (run a backend command and get its reply), `keysFor`, `format`, `titleFor`, `onChange`, and `handle`/`define` scoped to this panel and released on unmount (see [Commands and keyboard shortcuts](#commands-and-keyboard-shortcuts) for the API).
- `t(key, params)`: the extension's catalog (then the shell's, then English); `addDisposer(fn)` for anything else to release on unmount. A panel's `mount()` may also return a cleanup function; that and `addDisposer` are the only release hooks.

Panels must not keep module-level state: two instances of the same panel can be mounted at once. What panels share is `ctx.selection`.

**Panel files.** `panels/<id>.js` exports `mount(el, ctx)` plus two literals the hub reads without running it: `export const icon = '<name>'` (from `public/icons.js`) and `export const role = '<role>'` — `operate`, `browse`, `sequence`, `monitor`, `inspect`, `configure` or `system` — which is the panel's hint in the picker (the picker groups panels by extension). Bodies use the shared kit (`.sc-view`, `.sc-scroll`, `ctx.ui.Section`, `ctx.ui.Empty`, `ctx.ui.Banner`, `.sc-list`/`.sc-row` with `is-sel`/`is-live`/`is-next`, `ctx.ui.healthLevel` for status lights); `test/ui-conventions.test.mjs` checks the rules that can be checked statically.

**Hot reload** (dev mode only: the Extensions panel's **Dev** toggle, `config/hub/dev` = `{ "enabled": true }`, or `--dev`). Saving a UI file (a panel `module`, locales, CSS, images) changes the extension's catalog `hash` (`catalog/<id>`), and every open instance remounts with a cache-busted import. Saving any other file restarts the backend. Dev mode is off by default, so a file saved during a show never restarts a backend on air; turning it on picks up files saved from then on. In any mode you can request `hub/ext/reload` (the Extensions panel's Reload).

**Panels from elsewhere.** Panels, outputs and commands are derived from manifests, never from records in KV, so an extension that only offers a remote UI is a folder with a `manifest.json` whose panel `module` is an absolute URL (`"panels": [{ "id": "console", "module": "http://device.local/ui.js", "icon": "panel" }]`) and its catalogs; the shell imports the module from there like any other panel.

**Self-description and the catalog.** Every Node backend describes itself over Zenoh (`sdk/node/describe.js`): `<id>/@info` (`{ contract, id, version, hash, kind, caps, urls }`), `<id>/@manifest` (the resolved manifest, with `panels`, `locales` and `layouts` as the hub resolves them) and `<id>/@ui/<path>` (a file of its folder, never the backend source), served from the start, and the liveliness token `node/<id>/<instance>` once activated. `hash` fingerprints the folder (the paths, sizes and modification times of its files, leaving out hidden entries, `node_modules` and the top-level `engine`, `bin`, `test`, `third_party` and `target` folders); the hub computes the same value for the folders it installed. Stations never read a folder: they read the catalog domain, `catalog/<id>` = `{ id, hash, version, admitted, manifest, agent | info }`. An agent writes the record of every extension in its folder (`agent` is its `--name`), and lists a node it discovers through `node/*/*` that is in no folder as pending (`admitted: false`, its `info` only) until an operator admits it in the Extensions panel (`hub/ext/admit`; `hub/ext/forget` removes a record). Nothing of a pending node reaches a station. An admitted node gets a storage for its domain and its state is saved; its UI loads through the gateway, `/n/<id>/<path>`, which serves an installed extension from its folder and anything else from the agent's cache (`data/catalog/<id>/<hash>/`), fetching a file from the node the first time, so the UI of an admitted node keeps loading while the node is offline. A new hash from an admitted node is fetched and recorded. A node's keys written before it was admitted were not stored (no agent held its domain): the admitting agent creates the storage before it writes the record, and the Node host writes every key it holds again when its own record turns admitted. The engines describe themselves the same way from a copy of their folder their build puts in the binary (`sdk/node/describe-bundle.mjs`: gst-host's `build.rs`, dmx-host's Makefile, which takes the manifest only), so a service-run engine needs no folder installed on any agent.

## The bus

The bus contract (requests, error codes, the kinds of keys, KV, revisions, payloads) is [docs/MESH.md](MESH.md) "Node contract", and set requests are its "Rule 1". What a client and a backend add to it:

- **The client API:** `bus.request(key, data)`, `bus.serve(key, fn)`, `bus.publish(key, data, { qos })`; `bus.token(key)` holds a liveliness token while the client is connected, and `bus.alive(pattern, fn)` reports tokens appearing and vanishing. A panel whose backend works only while somebody looks (meters, waveforms) holds one while it is visible: `ctx.ui.holdToken(ctx, () => key)`, with `ctx.ui.viewId(ctx)` in the key, so that two views have two. `kv.put(key, value, { merge, create, startAt })`, `kv.set` and `kv.delete` send set requests; `kv.watch(pattern)` replays and follows a domain. A rejection carries the reply's `message` and `code` ([public/codes.js](../public/codes.js)).
- **The show clock:** every client samples `clock/time` on connect (a burst of 4) and every 15 s and keeps the lowest-round-trip estimate, so `bus.now()` is the same instant on every machine to about a millisecond on a LAN. Every time origin stored in KV (a media item's `startedAt`, the on-air timer) is show time.
- **An extension's own keys persist by default:** every key under `<its id>/` is saved in `data/state/` and restored before the backend starts, so the backend reads them back with `params.get`. To opt a momentary key out, declare `"persist": false` in its property schema (`"my-ext/*/meter": { "type": "number", "persist": false }`; wildcards allowed, only the extension's own keys; it holds for the matching keys and those under them, and where several properties match, the most specific one decides, as for the schema: `"my-ext/**"` unsaved leaves `"my-ext/setup"` saved). Read-only outputs stay persisted unless marked: presenters resume from their saved `*/live` record, so what is on air comes back. A change is written within 20 ms, and a key changed many times in that window is written once; keep high-rate data on stream keys. A disabled extension's saved keys stay in KV and in the file. Delete `data/state/` to reset everything, or one extension's `<id>.cbor` to reset only that extension.

## Commands and keyboard shortcuts

**Commands registry** (`@studio/commands`, `ctx.commands` in panels). A *command* is something an operator can do: "Hide / show lyrics", "Next verse", "Rundown GO", "Maximize area", "Open panel: KV Browser". **Shortcuts are key bindings of commands**, so keys can be assigned, changed or removed without touching code.

A command is a named change of state. The current value of everything it changes lives in KV — the parameters and read-only properties, blackout, timer — so a station that connects later sees the result instead of a missed command. Absolute changes (take verse 3, blackout on) are parameter writes; commands are for relative or compound ones (next, toggle, stop all).

- **Declare** commands in the manifest's `"commands"` (input schema, default keys, scope) and **serve** them from the backend: `ctx.commands.registerAll({ id: run })` (served until the backend stops). Nothing is written to KV: every station lists an extension's declared commands while its backend is online (it holds its service token `svc/<id>/<zid>`), so a crashed or disabled backend's commands disappear by themselves. The command id is `<ext>.<id>`; the title and description are locale keys `commands.<id>` and `commands.<id>.description` in `ext/<id>/locales/<lang>.json`.
  ```js
  // manifest: "commands": { "blank": { "keys": ["h"], "input": { "type": ["boolean", "null"] } }, "next": {} }
  await ctx.commands.registerAll({ blank: (v) => ctx.params.set('lyrics/blank', v ?? !p.live.blank), next: () => ctx.params.set('lyrics/index', next()) });
  // stations now list lyrics.blank (key h) and lyrics.next; running one is a request on lyrics/@command/blank / lyrics/@command/next
  ```
- **The backend executes its command.** Running a command is a request on its key (`<ext>/@command/<id>`), served by the backend: the shell sends it when the command runs and no panel handles it, so it works from any station, with or without a panel open, and a failure (no backend, a timeout, the command's own error) is toasted. A panel-scoped key press falls back to that backend handler when no element handler matches, provided focus is in a panel of the command's extension. One implementation serves the panel, the shortcut, the Commands panel and `curl http://studio.local:8000/lyrics/@command/next`.
- **Panel buttons call commands, never execute them.** Buttons use `ctx.commands.run('<ext>.<id>', arg)`; the backend is the single owner of the effect, so two panels or two stations cannot diverge. A panel that needs context (the selected media channel, the selected OGraf source) registers it once; a panel-scoped key then reaches the extension's backend handler with that argument:
  ```js
  ctx.commands.context(() => ({ channel: channelId }));
  ```
- **Panel-only commands** (focus a search box, toggle a view) are defined by the panel with `ctx.commands.define`/`handle`; they run only while a panel that handles them is mounted (the Commands panel lists them as inactive otherwise) and are not in KV. `run(id)` performs a command from code, whatever its scope. Titles for panel commands use the same `commands.<id>` locale keys in the extension's catalog.
- **Scopes (for key presses):** `panel` commands run only while focus is inside the panel that handles them. `global` commands run anywhere except while typing in a field (chords with Ctrl/Alt/Meta still work there). If several panels handle the same command, the focused one wins, then the most recently clicked one. When two different commands share a combo, the more specific binding wins: the focused panel's, then the last-used panel's while focus is on shell chrome, then a global one. Running a command from the Commands panel ignores scope.
- **Combos** are lowercase with modifiers first (`h`, `shift+k`, `ctrl+space`, `alt+1`). Letters and digits come from the physical key (`KeyboardEvent.code`), so they work on Slovak/QWERTZ layouts and with Alt held.
- **Command palette:** `Ctrl+K` / `Cmd+K` (`shell.palette`) opens a searchable list of every active command with its group, title and shortcut. Type to rank matches, use ↑/↓ and Enter (or click) to run one; the palette closes first, so a panel or prompt it opens is visible. It is a view over `commands.list()`, not a second registry.
- **One press, one run.** A held key does not repeat its command, nor the press of a focused button or row (Enter).
- **Tooltips follow the keys.** Transport buttons (NEXT, PREV, BLANK, CLEAR, GO, FULL…) show their live shortcut through `ctx.commands.titleFor(label, id)`, refreshed by `commands.onChange`, so a `keymap.<id>` override updates the tooltip on every station.
- **Commands panel** (⌘, in the panel list):
  - It lists every command by group, with a **▶** button that runs it now.
  - Click **+** and press a key to add a shortcut (Esc cancels), × removes one, ↺ resets a command, and **Reset all** resets everything.
  - Keys that collide with another command in an overlapping scope are outlined in amber, with a tooltip naming the other command.
- **Shortcuts** are stored as overrides, one KV key per command: `keymap/<command id>` = `["combo", …]` (`[]` unbinds it; deleting the key brings back the defaults, including later changes to them). Every station connected to the hub shares them and they survive restarts. Defaults come with the command registration.

**The browser API** (`ctx.commands` in panels, `@studio/commands` elsewhere):

| Call | Does |
| --- | --- |
| `define({ id, keys?, scope?, title? })` | declare a panel-only command (in a panel its extension is filled in, for the title and group) |
| `handle(id, (event, combo, arg) => …)` → `off` | attach behaviour; a panel's handler is scoped to it, wins over the backend fallback while the panel is focused or last used, and is released on unmount |
| `run(id, arg?)` → `boolean` | perform it now, whatever its scope; false when nothing can handle it |
| `has(id)`, `get(id)`, `list()` | the registry: `list()` gives `{ id, title?, keys (effective), defaultKeys, scope, group, active }` |
| `keysFor(id)`, `isOverridden(id)`, `setKeys(id, keys \| null)`, `resetAll()` | shortcuts: `setKeys` writes `keymap.<id>` (null deletes it), `resetAll` deletes every override |
| `conflicts(id, combo)` | other commands sharing that combo in an overlapping scope |
| `format(combo)`, `onChange(fn)` | a display string (`⌥1`, `⌃Space`); a listener for registry or key changes |
| `titleFor(label, id)` | the label plus the command's first effective key (`Next (→)`); unchanged when it has none. Panels use it for button tooltips and refresh on `onChange` |

**Built-in commands**
- **Shell:** `shell.layout1`…`9`, next / previous layout, toggle tiling / docking, switch language, toggle full screen, `shell.lockLayout`, the `Ctrl/Cmd+K` command palette (`shell.palette`), and one **Open panel** command for every panel (`open.<panel id>`, e.g. `open.rundown/rundown`).
- **Pane under the pointer:** maximize / restore, split side by side or top and bottom, close, next / previous tab.
- **Lyrics:** hide / show, next and previous verse, clear, show / hide section labels, focus the song search (taking a verse and loading a song are parameter writes).
- **Bible:** hide / show, next and previous verse(s), clear, focus the search box (showing a reference and changing the translation are parameter writes).
- **Media:** play / pause and stop the channel, restart the item (arg `{ channel }`; the Media panel supplies its channel with `ctx.commands.context`). Taking a file, seeking, trimming, looping, volume and speed are parameter writes.
- **OGraf:** stop all sources, clear all sources, play / stop the selected source, next step of the selected source (playing, stopping or editing a known source is a parameter write).
- **Rundown:** GO — next cue (**Space** or `G`), playhead back one cue, playhead to the top (firing a specific cue is a write of `rundown.cue`).

Default keys:

- `Alt+1`…`9` switches layouts. `Ctrl+K` / `Cmd+K` opens the command palette. Double-click the active layout tab to rename it, and use `+` to save the current arrangement as a new layout.
- `Ctrl+Space` maximizes or restores the area under the pointer. `Esc` also restores it.
- Double-click a splitter to reset it to 50/50.
- On faders: arrows, PageUp/PageDown, Home/End, Shift for fine steps, and the mouse wheel on faders. Double-click resets to the default value.

## Control and HTTP

Controlling the hub is the service `studio-agent` (listed under `svc/studio-agent/<zid>`): `bus.request('hub/ext/restart', 'lyrics')`, or `z_get -s 'hub/ext/restart' -p lyrics` from a Zenoh tool. Replies are `{ "ok": true }`; failures are error replies with a code (`invalid` for a bad payload, `not-found` for an unknown id, `failed` otherwise). State is in KV (`ext/<id>/<agent>`, one record per agent). The hub writes nothing on a client's behalf: an extension's key is changed with a `set/<key>` request its owner answers, a document is put directly.

| Key (request) | Payload |
| --- | --- |
| `hub/ext/reload` | extension id, or `null` to rescan the extensions folder |
| `hub/ext/restart`, `hub/ext/kill` | extension id (kill = SIGKILL, to test crash recovery) |
| `clock/time` | none → `{ t, by }`: the elected clock's wall clock in ms (µs precision) and its zid |

Enabling and disabling an extension is a document write, not a request: put `config/ext/<id>` = `{ …, "enabled": true }` (or `false`). The hub watches `config/ext/*`, starts or stops the extension at once, resets its restart backoff, and refuses to disable `shell`. The Extensions panel writes that key.

HTTP is for what a browser needs before it reaches Zenoh, and for what has to be HTTP:

| Method | Path | Body |
| --- | --- | --- |
| GET | `/api/info` | hub details (`zenoh: { version, zid, port, websocketPort, restPort, namespace }`), the clock |
| GET | `/files/<ns>/<path>` | a stored file (ETag, Range); one only another agent has is streamed from it (`x-studio-file-agent`) |
| GET | `/files/<ns>/<dir>/` | JSON listing `{ path, entries }` of every agent's entries (an entry only another agent has carries `agent`); empty if no agent has the folder |
| PUT | `/files/<ns>/<path>` | raw file body → `{ path, size, sha256, url }` |
| DELETE | `/files/<ns>/<path>` | file or folder → `{ path, deleted, agents }`: a file's copies of the same version on other agents go too (`agents`), and a file only they have is deleted there; a folder is deleted here only |
| PATCH | `/files/<ns>/<path>` | `{ "name": "<new name>" }` renames a file or folder in place → `{ path, from, url }`: the name may not contain `/`, `\`, control characters or start with a dot (400), and an existing name is never replaced (409); a file's copies of the same version on other agents are renamed too (`agents` in the reply) |

## Languages (i18n)

The UI ships in **English** and **Slovak**. The `EN`/`SK` button in the header switches the language live for this browser (stored in localStorage). The initial language follows the browser: Slovak for `sk` and `cs`, English otherwise. On a switch the header re-renders reactively and every panel is remounted. Panel state lives in the layout and KV, so nothing is lost.

- `public/i18n.js` is the shared runtime (one instance per page, import-mapped as `@studio/i18n`). It provides `t(key, params)` with `{name}` interpolation and plural forms via `Intl.PluralRules` (`key.one`, `key.few`, `key.other`), plus `localized(record, field)` and `formatDate`.
- Catalogs are flat JSON files: `public/locales/<lang>.json` for the shell and `ext/<id>/locales/<lang>.json` for extensions. Nothing is declared: the hub lists the files in `ext/<id>/locales/` and adds the languages to the manifest it serves (`locales`). Every page loads an extension's catalogs together with its manifest, and editing them hot-reloads like any UI file.
- In panels, `ctx.t('key', params)` looks up the extension's catalog first, then the shell's (shared strings such as `common.backendDown`), then English, then returns the key itself.
- **Titles of declarations** (panels, commands, outputs, contributions) are their path in the manifest: `panels.<id>`, `commands.<id>`, `outputs.<id>`, `contributes.<point>.<id>`, plus `.description` (see [Writing an extension](#the-extension-model)). `ownText(key, ns)` reads them from the extension's own catalog only and returns `null` when missing, so a title never falls back to a shell string with the same key; the caller shows the id instead.
- The extension's own name and description are translated in its manifest: `"i18n": { "sk": { "name": "…", "description": "…" } }`. Layouts work the same way (`i18n.sk.name`). Renaming a layout replaces its translations with your custom name.
- To add a language, add it to `LANGUAGES` in `public/i18n.js` and drop a `<lang>.json` next to each `en.json`.

Not translated on purpose: data coming from drivers (file titles, channel names), log output, and established broadcast terms such as BLACKOUT, MASTER, TALLY and PROGRAM.

## Panel toolkit

### Header API

Every panel gets `ctx.header`. Items go into the panel's part of the pane header:

```js
const b = ctx.header.addButton({ icon: 'stop', label: 'BLACKOUT', title, variant: 'danger', onClick }) // b.setActive/setLabel/setIcon/setTitle/setDisabled/remove
const kill = ctx.header.addButton({ icon: 'trash', title, hold: true, onClick })                       // press-and-hold to fire (destructive)
const tg = ctx.header.addToggle({ icon: 'frame', value: false, onChange: (on) => … })                  // tg.value
const url = ctx.header.addInput({ placeholder: 'URL', onSubmit: (v) => …, onInput, mono: true })       // url.value, url.focus()
const sel = ctx.header.addSelect({ options: [{ value, label }], value, onChange })                     // sel.setOptions(), sel.value
ctx.header.addMenu({ icon: 'star', label: 'Outputs', items: () => [{ group: 'Lyrics' }, { label, icon, onClick, active }, '-'] })
const txt = ctx.header.addText('5 songs')                                                              // txt.set()
ctx.header.addSpacer();                                                                                 // pushes the rest right
ctx.header.add(anyElement)                                                                             // your own control (e.g. a VanJS-bound select)
ctx.header.add(segmented({ options: [{ value, label: '%', title }], value, label, onChange }).el)       // 2–4 short choices: a toggle (@studio/schema-form)
```

Panels build controls from `ctx.ui.Btn`, `IconBtn`, `Field`, `Card`, `Grid` and `Select`; those emit the shared `sc-*` classes. A panel that switches an extension-owned channel uses `ctx.ui.channelPicker(ctx, { ext, value, onChange, … })`: it builds the header select, the optional add/rename/remove menu and the order-then-name sort, while the panel keeps its own KV watch and per-panel `ctx.state`. A list that scrolls with its live row uses `ctx.ui.followLive(scroller, liveRow)`, which pauses while the operator scrolls it by hand. Extension CSS should add only domain modifiers on top, never a second button/card/field implementation.

Panels open no modal dialogs (the shell's command palette is the only one). A single value is asked for in place: `ctx.ui.inlineEdit(host, { value, onCommit })` renames inline, `ctx.ui.promptPopover(anchor, { label, value })` returns a promise for one field in a popover (Enter submits, Escape or a light dismiss cancels), and a destructive control holds: `holdable(el, { onConfirm })` or `hold: true` on a button or a menu item fills red while pressed, and a press that is too short says "Hold to confirm". Never call `window.prompt`/`window.confirm` in a show, because they block the tab.

Icons are semantic names from the shared monochrome set in `public/icons.js` (re-exported by `@studio/ui-kit`): `clock`, `sources`, `play`, `trash`, `star`, … Legacy single-character glyphs still render, but new panels and manifests should use names so every surface shares one icon language; `uiKit.icon(name)` / `uiKit.iconEl(value)` render the same SVG.

Prefer the header over a toolbar row inside the panel body: it costs no vertical space. When the items don't fit the pane width, buttons that have an icon drop their text label automatically (it stays in the tooltip), and whatever still doesn't fit scrolls sideways. The transport stays in view while it does: `variant: 'go'` and `'danger'` buttons always, others with `pin: true` (previous, stop, CUT). A dropdown used with the pointer gives the keyboard back to its panel, so the shortcuts keep working. On touch screens (`pointer: coarse`) every button, field and row grows to 44px without the panel's help; a panel that fixes the height or a table column's width of its own controls reads `--target` (`height: max(24px, var(--target))`; 0px with a mouse). Items with the `hidden` attribute are removed from the header layout.

What the bundled panels put there:

- **Bus Monitor:** key pattern, msg/s, pause, clear.
- **KV Browser:** key filter, key count, expand all / collapse all; double-click a writable value to edit it with its schema control (read-only values stay view-only).
- **Bible Operator:** translation, parallel translation, a reference field and a word search field, verses at a time, then the transport.
- **Lyrics Song:** song search, ¶ labels and the transport in the header; the loaded song's title is a heading above the verses (folder, format and verse count in its tooltip).
- **Songs:** search, with the open folder's path below it (a folder icon opens the top level, each segment its folder).

### Data tables

`@studio/table` is the one table for panels that show records (the Bus Monitor, KV Browser, Extensions and Commands panels all use it). It is plain DOM with keyed row updates, so a live panel can update one cell without rebuilding the row's buttons or an open editor.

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
  actions: { width: '54px', cell: (r) => [{ icon: 'trash', title: 'Delete', onClick: () => del(r) }] },
  group: (r) => r.group,               // optional section headings
  state: ctx.state, store: 'items',  // remember this table's setup in the panel tab
});
host.append(table.el);
table.setRows(rows);                    // keyed diff; unchanged cells keep focus
table.addRows(rows, { at: 'start' });   // live logs; `limit` trims the oldest
table.expandAll(); table.collapseAll();
```

- **Sortable columns:** a column with `sortable: true` and `value(row)` cycles ascending → descending → unsorted. The sort is part of the saved table setup.
- **Column menu:** the ▦ button in the table corner opens native checkboxes for every hideable column.
- **Column widths:** drag a header's right edge to make it a fixed pixel width; the `1fr`/`minmax()` columns reflow around it. Dragging goes down to `minWidth` (24px without one), whatever the header or a `minmax()` minimum says: those only size the column until it is dragged. A tight column crops its header instead of showing an ellipsis, and the full name is on the header's hover title. Double-click the edge (or press Home on it) to fit the column to its content; arrow keys resize by 8px (Shift: 24px). `width: 'auto'` sizes a column to its content.
- **Column order:** drag a column name onto another header to move it before or after that column; the actions column stays pinned last. A pinned column (the row actions, or any column with `pinned: true`) also sticks to the right edge while a wide table scrolls sideways.
- **Narrow panels:** header labels crop rather than ellipsize, and hovering one shows its full name; header text itself never forces the table to overflow.
- **Expandable cells:** `expand(row)` returning text or a Node adds a caret; clicking the cell (or Enter/Space with it focused) shows the content in a full-width detail row. String content is shown in a `<pre>`. Add `expandable(row)` when producing that content is expensive: it decides the caret cheaply and the content is built only when opened.
- **Inline editing:** `edit(row)` returns `{ value, onCommit, placeholder? }`; double-click or F2 opens a plain input in place. Enter/blur commit, Escape cancels.
- **Schema editing:** `edit(row)` may instead return `{ schema, root?, value, t?, filePicker?, widgets?, onCommit }`. The table renders the JSON-schema control for the field and refuses to edit when `isReadOnly(schema)` is true. Text, number, enum select, checkbox and color edit inline; textarea, file, object and array values open a small popover (objects and arrays use `recordForm()`, so nested groups and repeaters work) where Save/click-outside commits and Escape/Cancel discards. A value with a picker of its own returns `{ open(cell) }`: the gesture calls it, and the cell shows the value alone (the images of the DMX tables). The owner's `onCommit(value)` writes the value; the KV Browser and the playout Channels, Inputs and Outputs tables use this.
- **Row selection:** `onRowClick(row)` makes the row a pick target (click, Enter/Space) without stealing clicks from buttons, links and form controls; `rowSelected(row)` marks the picked row with the shared blue selection background and `aria-current`. The row's own data is unchanged — a panel keeps the selection in KV or in the layout's selection (`ctx.selection`).
- **Inline row actions:** `actions.cell(row)` returns `{ icon|label, title, onClick, danger?, disabled?, hold? }` buttons in the last column (`hold: true` makes the button press-and-hold, for destructive actions).
- **Row hooks:** `rowClass(row)` adds classes (on-air, selected) and `rowAttrs(row)` adds row attributes such as `data-layer` for a panel's drag/drop delegate.
- **Saved setup:** pass the panel's `state` and a unique `store` key. Column order, widths, hidden columns and the sort are written to the tab's state (so they travel in `layout/<id>` in KV) and restored when the panel remounts or the layout is opened again.
- **Efficiency:** rows are only re-rendered when `rowVersion(row)` (or a column's `version(row)`) changes, and `addRows(..., { at: 'start' })` prepends a batch without rebuilding the list. Without a version function the row object itself is the version, so pass new row objects when content changes (the Bus Monitor appends immutable rows).

### Output pages

Extensions declare pages meant for OBS/vMix or monitors in their manifest. They show up as shortcuts in the Web panel, the Extensions panel and the Browser windows panel:

```json
"outputs": [{ "id": "lower", "url": "output.html?mode=lower" }]
```

The title is `outputs.lower` in the extension's catalogs (`"outputs.lower": "Lyrics – lower third"`). An optional `"icon"` (a shell icon name) replaces the "opens a page" icon on its button, which tells two outputs of one channel apart. An output marked `"channel": true` repeats for every channel of the extension (`channel/<ext>/<id>`), with `{channel}` in its URL standing for the channel id and the channel's `name` as its title: OGraf declares `{ "id": "renderer", "channel": true, "url": "renderer.html?renderer={channel}" }`, so every renderer an operator adds is an output page at once. Nothing is written to KV: stations derive the list (`extensionOutputs()` in `@studio/extensions`).
