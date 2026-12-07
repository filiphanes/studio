# AGENTS.md

Orientation for AI agents and new contributors: why this project exists, how it is put together, and the rules that keep it coherent. `README.md` is the user-facing reference (every flag, subject and API); this file explains the reasoning behind it. When the two disagree about *why*, trust this file; about *what exists*, trust the code.

## What this is

**Studio Hub** is a distributed broadcast and show-control hub for live productions: church services, small studios, event rooms. One hub process runs on the LAN. Several people open its web UI at the same time (technical director, worship/lyrics operator, graphics operator, playout operator), each with their own arrangement of panels. Show-control logic lives in **extensions**: song lyrics, Bible verses, OGraf graphics, media channels, rundowns, video playout.

The hub is the shared nervous system: a NATS server (message bus plus a JetStream KV bucket) with a small Go core around it. Extensions are the limbs, separate processes in any language. The UI is a tiling window manager for extension panels.

## Motivations (the "why" behind the big decisions)

1. **A small, stable core; zero build everywhere else.** The core (bus, KV, HTTP, extension process manager) is Go: it changes rarely, has to be fast and robust, and ships as one static binary. Everything people edit at a show (the UI in `public/`, extensions, their SDKs) is zero-build: vanilla ES2024 in the browser, native ESM on Node 22+. No TypeScript, JSX, bundler or transpiler there; every file runs exactly as written.
   - Show machines are not dev machines. Editing a UI or extension file and reloading must be the whole workflow; there is no toolchain to break on Sunday morning. The only build is the core's, done by CI.
   - Do not introduce a build step, a `.ts` file, or a dependency that needs one outside the core. Third-party browser code is vendored unmodified (VanJS in `public/vendor/`) so the LAN works offline. The Node SDK has no npm dependencies (it carries its own NATS client).
   - Go dependencies are few and deliberate: `nats-server` and `nats.go` (the bus), `zeroconf` (mDNS). No cgo.
2. **Crash isolation, in any language.** A crashing video engine must not take down the lyrics on screen. Each extension backend is its own process, supervised with backoff, and may be Node or a compiled binary. Browser panels have error boundaries for the same reason.
3. **NATS is the core, and everyone talks to it directly.** The bus is an embedded `nats-server`, not an imitation: subject rules (`*`, `>`), request/reply, JetStream KV. Browsers (over WebSocket), extension backends in any language, the `nats` CLI, devices and other hubs (leafnodes) are all plain NATS clients; the hub translates nothing. It is also the most efficient channel that works from every language: a length-prefixed protocol with write coalescing on both sides, fan-out done by nats-server on several cores, and mature clients everywhere.
4. **Distributed, per-role UI.** The UI is composed from panels, not pages. Layouts are data (KV `layout.*`) with their own URLs (`/worship`), shared by all stations.
5. **Extensions are the unit of everything.** Backend, panels, output pages (OBS/vMix browser sources), commands, translations, files and HTTP endpoints are all declared by an extension's manifest. The core knows nothing about lyrics, video or OGraf.
6. **Easy to ship.** One executable per platform (~20 MB) with NATS, JetStream and the app inside, cross-compiled and smoke-tested by GitHub Actions. JavaScript extensions need Node on the show machine; the core needs nothing.
7. **Don't hurt a live show.** Fast ephemeral data never touches disk. Messages are dropped rather than queued for slow clients. Nothing depends on the internet at show time.

## Repository map

```
core/
  hub/                   The core (one package)
    hub.go               Wiring and lifecycle (startup order, shutdown), /api/info content
    natsserver.go        Embedded nats-server: JetStream, the WebSocket listener browsers use, leafnodes
    kv.go                The hub's handle on the JetStream KV bucket (official nats.go; the hub keeps no copy)
    persist.go           data/state.json (core prefixes + every extension's own keys, minus `"persist": false` properties)
    ext.go               Manager: discovery, the enable/start steps, ext.<id>, the resolved manifest, operations, hot reload
    manifest.go          Reading and checking manifest.json (panels/ discovery, properties/commands/events, outputs, http, config)
    process.go           A backend's process: environment, output, ready, exit → its status record
    runtime.go           How a backend starts: Node host, executables, per-platform commands; finding node
    control.go           The NATS service studio-hub (hub.ext.*, hub.layout.reset, hub.time): extension control,
                         factory layouts and the hub clock
    supervisor.go        Generic process supervisor (fixed backoff, graceful → TERM → KILL)
    proc_unix.go, proc_windows.go   process groups, signals, CPU time
    watch.go             Polling hot-reload watcher (batched, debounced)
    httpserver.go        Routing, generic static files, /api/info, the bridge to extension HTTP mounts
    ui.go                UI delivery: import map into HTML, vendored packages, layout URLs
    files.go             FileStore over HTTP (/files), event.<ns>.file: the one implementation (backends use it via HTTP)
    payload.go           Bus payloads: JSON, bytes/text marked by Content-Type (public/payload.js is the JS half)
    events.go            The event shape (event.<origin>.<name>) for the hub's own events (crashed backends, file changes)
    busstats.go          slow-consumer reports
    mdns.go, home.go, subject.go, log.go, config.go
    default-layouts.json Seed layouts, written to KV only when absent; `hub.layout.reset` writes one back
  payload/               The app embedded by `-tags payload` (app.tar.gz is generated, not tracked)
  studio-hub/            The hub executable: flags/env → hub.Config, finds the app (checkout or embedded payload)
  release/               Release builds: payload, cross-compile, package, smoke test (go run ./core/release)
sdk/
  node/                  host.js (runs a JS backend: the ctx on public/bus-client.js, over TCP through vendor/nats-transport-node.js) + values.js (the KV
                         validation/echo/CAS pipeline shared by params.js and channels.js), commands.js,
                         presenter.js, files.js (ctx.files: path/url/put/remove over /files),
                         ext-http.js (the ext.<id>.http router every backend with an HTTP mount serves)
public/                  Browser: served as-is, wired by importmap.json (the hub inserts it into every HTML page)
  shell.js               System bar, layout tabs/URLs, KV watches, commands wiring, the station's own panels
  panel.html/panel-page.js  one panel as a page: /panel.html?panel=<id>&…state… (kiosk screens, monitors)
  panel-ctx.js           The panel contract, shared by the shell and the panel page: catalog (the extensions'
                         panels), module loading, the ctx factory, commands wiring, and the shared page boot
                         (`loadShellCatalogs`, `mountWorkspace`)
  extensions.js          ext.<id> status (KV) merged with the resolved manifest (/ext/<id>/manifest.json, once per rev): the
                         one catalog of panels, outputs, commands and contributions; @studio/extensions
  toast.js               Toasts + screen-reader announcements
  layout-engine.js       Recursive split tree, Blender-style headers, docking tabs, error boundaries, ctx.header API
  bus-client.js          The bus: connection (discovery, reconnect, status, the hub clock), pub/sub, request, scopes,
                         isInternal(); composes kv.js (KV + watches), services.js (Services Framework), hub-info.js
                         (/api/info), payload.js (JSON payloads, Content-Type). Also what Node backends use
  events.js              The event shape (event.<origin>.<name>): emit, parse, subscribe
  vendor/node_modules/   nats.js 3.4 (JSR builds: nats-core, jetstream, kv, services, nuid, nkeys) + tweetnacl, vendored unmodified
  subject.js             NATS subject rules for browser and Node code (Go: core/hub/subject.go, same tests)
  presenter.js           Browser half of the presenter kit (stage core, output page, transport, key binding)
  media-channel.js       Timed media transport contract: live record shape, playhead, sync rule (pure; Node too)
  media-follower.js      MediaFollower: per-element seek/nudge/pause decision for renderer pages
  media-play.js          playMedia(): autoplay after a refresh with no user gesture; probeDuration (playlists summed)
  m3u.js                 Extended M3U: parse/serialize (pure; Node too)
  rundown-format.js      the rundown file format (.rundown.json): parse/serialize; cues carry `media` (written by the Rundown)
  sequence.js            a rundown file or M3U as a timeline: sequenceOf() (cue `media` only, never guessed), item lengths,
                         positionAt() (pure; Node too)
  schema-registry.js     JSON Schema subset: pattern matching, local $refs, soft validation, parameter coerce (pure)
  schema-form.js         One field and whole-record forms (objects, array repeaters, x-ui widgets), the
                         inspector field row (address menu, ⇠ link badge, read-only-while-linked) and the
                         link menu over the declared linkable values
  schemas.js             Manifest properties/commands/events → resolvable entries + the owner's translations,
                         and linkTargets(kv): the declared linkable values as a link menu's suggestions
  presence.js            Client name per tab/layout: plain KV `presence.<layout>.<client>` values, heartbeat, cleanup
  station.js             The browser profile's station id/name (`ctx.station`), shared by its tabs
  commands.js            Command registry: what an operator can do, handlers, run(), shortcut bindings
  i18n.js, files.js      Translations; the file-storage client
  ui-kit.js              h(), Btn/IconBtn/Field/Row/Card/Grid/Select, channelPicker, <sc-fader>/<sc-meter>/<sc-toggle>/<sc-led>
  icons.js               One monochrome line-icon set: icon(name) / iconEl(value), legacy glyph fallback (also re-exported by ui-kit)
  table.js               createTable(): one sortable table for panels, resizable/reorderable columns, column menu, saved setup,
                         schema-driven editable cells, expandable/editable cells, row actions
  locales/{en,sk}.json   Shell catalogs
ext/<id>/               Each extension: manifest.json, backend.js, panels/<id>.js, locales/
  shell  lyrics  bible  ograf  media  rundown  recorder  logic  displays  playout  gst
                         shell: the shell's own tools as panels (Inspector, Channels, Clock, Bus Monitor, KV
                         Browser, Extensions with its Services view, Web, Commands); no backend, always enabled (it
                         holds the Extensions panel)
                         media: channels, the panel and the backend; the transport contract lives in public/media-*.js
                         recorder: generic KV capture, playback and JSON export (patterns + event table); other tools read recorder.events
                         logic: reactive functions over KV/bus values (one V8-compiled backend, one folding panel; dependencies discovered from input[...])
                         displays: the Displays panel + the backend that detects displays and runs the windows (plan.js shared)
                         playout: the playout server (Node): channels, layers, takes, transitions, tally, audio, outputs;
                         it derives gst.producer.* / gst.channel.* / gst.consumer.* from its own persisted keys
                         (server/templates.js, derive.js, layer.js)
                         gst: the Rust GStreamer engine (gst-host): reconciles gst.producer.* / gst.channel.* /
                         gst.consumer.* to isolated pipelines, the GL mixer with hot-plugged layer branches, wipes and
                         master FX, meters/loudness, RTSP mounts, WHEP sessions, screen windows (glimagesink in an
                         engine-placed window) and the statically linked
                         stromdsp-* audio elements
.github/workflows/       build.yml: vet, test, cross-build, smoke-test, release on v* tags
Formula/studio-hub.rb    The Homebrew formula: the repo is its own tap, and `go run ./core/release formula` refreshes its version and checksums from the release archives
files/                   File storage root (see "On-disk layout"). Tracked: files/ograf/graphics and files/ograf/paper-shaders (the bundled OGraf graphics)
data/  nats/             Runtime state, gitignored. NEVER edit or delete casually
```

## Architecture

### Processes

```
 browser stations, output pages ─NATS/WebSocket :4223─┐                 ┌── node sdk/node/host.js   (lyrics, OGraf, playout, …)
 nats CLI, devices, any NATS client ──NATS/TCP :4222──┤   nats-server   ├── bin/driver               one supervised process, any language
 other hubs ─────────────────────────leafnode :7422───┘  (+JetStream KV) └── (per extension)          NATS/TCP
                                                              ▲
 browsers ──HTTP :8080── HUB (Go): UI files · /api/info · /files · extension HTTP mounts · supervisor
```

The hub owns the NATS server, the KV bucket and the HTTP server, and translates no messages. Its own components (extension manager, persistence watcher, HTTP mounts) connect to NATS in-process. Browsers learn the WebSocket port from `/api/info`. Extension backends get `STUDIO_NATS_URL` and connect over loopback TCP.

### Bus and KV (`core/hub/{natsserver,kv}.go`, `public/{bus-client,kv,services}.js`)

- **Subjects** carry ephemeral data: faders, meters, commands. Fire-and-forget; dropped when nobody listens or a client is slow.
- **KV** is the JetStream KV bucket `studio` in **memory storage**. Each entry is `{ value, revision, updated }`; revisions are bucket sequence numbers (one counter). Every client uses the standard KV API. The browser client keeps a cache fed by its watches (`kv.get` is synchronous); each watched pattern is one ordered push consumer per page (last value per key, then changes, flow control and heartbeats), shared by every watcher of the pattern and recreated after a reconnect, a sequence gap or a missed heartbeat. The hub keeps no copy: it reads keys when it needs them, and persistence follows a watcher.
- **Browsers** speak the NATS protocol over WebSocket straight to nats-server (port 4223 by default; the client reads it from `/api/info` with the hub info and the clock). Slow consumers are NATS's: a client too far behind is disconnected, reconnects and resyncs.
- **Request/reply** is NATS request/reply; no-responders fails a request at once.
- **Services** use the NATS Services Framework in both runtimes (nats.js `@nats-io/services`, nats.go `micro`): each client is one service (backends are named after their extension, the hub is `studio-hub`), each `serve()` an endpoint, discoverable with `$SRV.*` / `nats micro`, with standard stats and standard errors (`Nats-Service-Error[-Code]` headers; `request()` rejects with message and code). Queue groups are disabled so broadcast-style serves (several renderer pages) keep working.
- **Ordering:** bus messages and KV changes travel different paths (core NATS vs JetStream), so they are not ordered relative to each other. A backend that must have a KV change seen before its reply awaits `kv.put` first.
- **Payloads are JSON**, on the bus and in KV alike (`public/payload.js`, `core/hub/payload.go`): one encoding everywhere, readable with `nats sub` / `nats kv get`, and what every language and device already speaks. The one exception is binary streams: a `Uint8Array` is sent as raw bytes marked `Content-Type: application/octet-stream` (a meter frame), and `text/*` marks a plain string. A headerless payload that is not valid JSON came from a foreign client and is read leniently (text, then bytes), so `nats req hub.ext.restart lyrics` works. No value is an empty payload. A more compact encoding can come later behind the same header without changing the API.
- **The hub clock:** `hub.time` (a queue-group endpoint of `studio-hub`) answers the hub's wall clock; every client samples it NTP-style (a burst on connect, then every 15 s, lowest round trip of the last 8 wins) on a monotonic local clock, so `bus.now()` in browsers and backends agrees across machines to about a millisecond on a LAN. Every time origin in KV (`startedAt`, a timer's start) is hub time.
- **Persistence:** KV keys with prefixes `layout.`, `config.`, `channel.`, `timer.`, `keymap.`, plus every key under a known extension's own id prefix (minus the properties its manifest marks `"persist": false`), are written to `data/state.json` (atomic, throttled to one write per 2 s, flushed on clean shutdown; saved keys of a disabled or missing extension are kept). There is deliberately **one** persistence mechanism: the bucket is memory-only and extensions do not write state files of their own.
- **Never persist high-rate data.** Meters and live output streams (`playout.<c>.meter`, loudness) are subjects. A fast parameter (a fader) is a KV key written latest-wins with `kv.set`, so the bucket sees at most one write in flight per key and `data/state.json` at most one save per 2 s; a stream that changes every frame never goes to KV.
- **Several hubs** link with leafnodes (`--leaf-port` / `--leaf`): one subject space, separate JetStream domains, so each hub keeps its own KV and extensions.

### State model: parameters, channels, commands, events

The studio is **stateful**: what an operator or a device changes is state, and commands only exist as named state changes. Four concepts cover every extension, for video, audio and light alike:

- **Parameters** are KV keys under the owner's id: `<ext>.<param>` for a single-channel extension (`lyrics.index`, `bible.ref`), `<ext>.<channel>.<param…>` for channels (`media.main.file`, `ograf.main.lower-third.data.name`). **Clients write them directly** (a panel, a rundown cue, a control-surface bridge, `nats kv put`); the owning backend watches its prefix, applies each write and derives its outputs. A write is a *take*: every write is applied, also one that repeats the value (writing `lyrics.index` 3 again takes verse 3 of the song loaded meanwhile). The owner corrects or rejects after the fact: the manifest schema for the key is the parameter's declaration (type, range, enum, unit, `titleKey`), `sdk/node/params.js` coerces and clamps a write against it and restores the last good value for an invalid one (with an `event.<id>.error` naming the key), so handlers only see valid values. A handler that throws gets the same restore, and a client write to a `readOnly` property is reverted to the owner's last value (`code: "read-only"`), because only the owner writes outputs (through `params.set`). A replayed value at startup is `initial` (restore, do not act); an owner's own writes are `own` (a command moving a parameter). Fast parameters (faders) are written with `kv.set` (latest-wins, one write in flight per key).
- **Read-only properties** are KV keys the owner derives and clients only read, marked `readOnly: true` in the schema: `lyrics.live`, `media.main.live`, the renderer state. Nothing else writes them. ("Output" means a browser-source page, declared in the manifest's `outputs`.)
- **The key is the unit of atomic change.** Values that must change together form one record parameter; everything else gets its own key, so a write is small, a watch can be narrow, two operators editing different things never collide, and `kv.put(…, { expect })` protects a record that several clients edit. Never pack an extension's whole state into one key.
- **Channels** are the named units an operator creates (media channels, OGraf renderers, playout channels): one record `channel.<ext>.<id>` each (`{ name?, order?, …config }`), persisted by the hub. Clients add or remove a channel by writing or deleting its key; the backend brings it up or down (`ctx.channels`, which applies one change at a time and deletes a removed channel's parameters `<ext>.<id>.…`). The manifest's `channel.<ext>.*` property schema is the record's declaration: `ctx.channels` shares the `ctx.params` validation/echo/CAS pipeline (`sdk/node/values.js`), so an invalid record or a listener that throws restores the previous record with an `event.<ext>.error` instead of half-applying a channel. Generic tools list every channel of every extension with one watch on `channel.>`.
- **Commands** are named state transitions an operator triggers (NEXT, BLACKOUT, STOP ALL): declared in the manifest and executed as a **request** on `command.<ext>.<id>`, served by the backend (`ctx.commands.register({ id, run })`); stations list them while the backend's status is `running`. The reply confirms; a failure (no backend, a timeout, the command's own error) is toasted on the station, so a GO never vanishes silently. `run` only writes parameters. Absolute changes (take verse 3, blackout on) are parameter writes, not commands; commands are for relative or compound ones.
- **Events** are facts about a moment, in one shape: `event.<origin>.<name>` with `{ level: info|warn|error, message?, code?, address?, data?, time }`, `address` naming the parameter or channel concerned. The shell toasts every warn/error; the hub emits `event.<id>.crashed` when a backend dies and `event.<ns>.file` when files change. Use events instead of ad-hoc `*.error` / `*.changed` subjects.
- **Bus subjects** that are not commands, events or services carry streams: meters, waveforms, live telemetry. They are never the way to change state.
- **Cue actions** (the steps a cue performs, as a Companion button's actions; not to be confused with *commands*, what an operator runs, or OGraf's spec actions such as `playAction`) use one address grammar (`ext/rundown/address.js`): a plain key is a parameter write, `$command.<ext>.<id>` runs a command, `$bus.<subject>` publishes. A rundown therefore records and replays state, and a new parameter of any extension is cue-able the moment it exists. Content a panel can offer is dragged into a rundown as a cue drop (`ctx.ui.cueDrag` → `cueFromDrop`): the payload names the contributed cue item and its values, so the Songs panel, the media library and the Graphics panel know only their own item, never the Rundown.
- **Naming:** core namespaces are singular nouns (`layout.<id>`, `command.<ext>.<id>`, `event.…`, `channel.…`); a key reads as a path to one thing. Manifest keys that hold collections stay plural (`panels`, `outputs`, `schemas`), as JSON collections do.
- **Reserved namespaces:** an extension id is a top-level namespace, so the core's own (`command`, `channel`, `config`, `event`, `ext`, `files`, `hub`, `keymap`, `layout`, `panel`, `presence`, `shared`, `studio`, `timer`) cannot be extension ids (`core/hub/manifest.go`).

### Extension model

An extension is a folder under `ext/`, described by one `manifest.json`, plus files found by convention: `panels/<id>.js` are its panels and `locales/*.json` its catalogs. Panels are plain ES modules: the shell imports `<baseUrl><module>` directly, cache-busted by the extension's `rev`.

| Manifest key | Action |
| --- | --- |
| `backend` | A supervised process: `"x.js"` (Node, through `sdk/node/host.js`), `"bin/x"` or `{ "command", "args", "entry" }` (any executable, per-platform map allowed). See `core/hub/runtime.go` |
| `enabled` | Default enable state: absent means `true`; `false` keeps the extension off until an operator writes `config.ext.<id>` (the shell is always enabled) |
| `panels/` (folder) | Every `panels/<id>.js` is a panel (the hub adds it to the manifest it serves); the hub reads its icon and role from literals `export const icon = '…'` and `export const role = '…'` without running the module (`discoverPanels` in `manifest.go`), and the title is the locale key. The **role** is what the operator does with the panel — `operate`, `browse`, `sequence`, `monitor`, `inspect`, `configure`, `system` — and the panel picker groups by it across extensions, so the same job is found in the same place whoever offers it. A manifest `panels` entry `{ id, module, icon }` is only for a module elsewhere or an override |
| `outputs` | Browser-source pages, listed in the Web panel's ★ menu; `"channel": true` repeats one per channel, `{channel}` in its url |

The hub scans `ext/*/manifest.json` (the static source of truth) and writes `ext.<id>` as **live status only** (enabled, status, pid, restarts, startedAt, lastError, rev). Browsers merge that with the manifest they fetch from `/ext/<id>/manifest.json` once per `rev`, which the hub serves resolved: the file plus the panels found in `panels/` and the languages in `locales/` (`public/extensions.js`). **Nothing an extension declares is copied into KV:** panels exist while the extension is enabled, commands while its backend runs, and a `"channel": true` output once per `channel.<ext>.<id>`, so a crash, a disable or a deleted channel never leaves a stale record to clean up. `rev` starts at the hub's start time, so it never repeats across hub runs (open stations cache panel modules by `?rev=`).

| `http` | Path prefixes (e.g. `/ograf/v1`) forwarded to the backend as NATS requests on `ext.<id>.http` |
| `properties`, `commands`, `events` | The extension's interface (a W3C Thing Description's properties/actions/events, with actions called commands), each with a small JSON Schema subset: KV keys it owns (`<id>.…`, `config.<id>.…`, `channel.<id>.…`; `readOnly` marks read-only properties, `"persist": false` keeps one of the extension's own keys out of `data/state.json`), commands (`input`, `output`, `keys`, `scope`, `safe`, `idempotent`) and events (`data`, or a `subject` for a stream). `declarationIssues` warns about broken entries |
| `i18n`, `locales/` | Localized manifest strings; translation catalogs are the files in `locales/` (the hub derives the language list, the manifest declares nothing) |
| `config` | Defaults passed to the backend (in `STUDIO_EXTENSION`, as `ctx.config` in JS) |
| `contributes` | What the extension offers another one: `{ "<ext>.<point>": { "<id>": {…} } }`. The point's owner gives the entries their meaning (`rundown.cue` is the Rundown's Add menu); browsers read them from the manifest (`contributions(point)` in `@studio/extensions`), nothing is written to KV |

Operator **commands** are declared in the manifest (`"commands"`: input/output schemas, default keys, scope) and served by the backend, which only supplies the code (`ctx.commands.registerAll({ id: run })` or `register({ id, run })`). A command is available while its backend's status is `running`: stations derive that from `ext.<id>`, so nothing is in KV and nothing needs clearing when a backend crashes or the extension is disabled. The title/description are locale keys `commands.<id>[.description]` in the extension's catalog, and running the command is a request on `command.<ext>.<id>`: the SDK checks the argument against `input` (code 400 when invalid) and replies with `run`'s result. The declaration is the manifest's so that menus, the cue editor's argument form and validation work from the static file, without the backend's code; this is the object model of a W3C Thing Description (state = properties, methods = its actions, here called commands as in a command palette, notifications = events), with the difference that the state is public and any client may write it.

**Cue items** are contributions, not a runtime registry: an extension declares what the Rundown cue editor's Add menu offers in its manifest, `"contributes": { "rundown.cue": { "<id>": { icon?, address, value? | actions: [{ address, value, show?, required?, duration? }], match?, order? } } }`, and titles it in its own catalog (`contributes.rundown.cue.<id>`). `address`/`value` (or `actions`) is what the item inserts — a parameter key, `$command.<ext>.<id>` or `$bus.<subject>` — with `{channel}` standing for the contributor's first channel, and `match` (default: the address) is the address pattern it represents in existing cues. An action's `show` (`value`, `file`, `leaf` for a path's last segment, `percent`) says how a cue row names it, `required` marks the cue incomplete while the value is empty, and `duration: "media"` makes the value's media file length the cue's duration (unless the cue sets its own), so the Rundown names and checks every item without knowing any extension. The manifest is the declaration, so the menu exists without the backend's code and follows the extension's enabled state with no cleanup; the generic Address item is built in, so any subject is cue-able. Contribution points are the general mechanism: a new kind of thing one extension offers another is a new point, not a core change. The points in use:

| Point (owner) | Entry | Meaning |
| --- | --- | --- |
| `rundown.cue` (Rundown) | `{ icon, address, value \| actions, match, order }` | An item of the cue editor's Add menu |
| `rundown.import` (Rundown) | `{ icon, request }` | Whole lists to import as rundowns: the Rundown requests `<request>`, the reply is `[{ id, name, cues: [cueDropPayload] }]` (Lyrics setlists) |
| `shell.inspector` (shell) | `{ kinds: ["<ext>.<kind>"], module }` | The Inspector's editor for those selection kinds (`ext/<id>/inspect/*.js`) |
| `shell.cueTarget` (shell) | `{ request }` | Where a panel's "add to the rundown" (ui-kit `addCue`) goes when no collecting panel is mounted in the page: the shell requests `<request>` with the cue payload (the Rundown's `rundown.add` builds it from `ext/rundown/cues.js`, the same code its panel uses) |

A contributed `module` is mounted by the host panel with `ctx.mountView(el, entry, arg)`: a nested view **of its own extension** (that extension's scoped bus/kv, catalog, backend state and files; the host's layout selection and suspension; a namespaced slice of the host tab's state; its header items appended to the host's header and removed with it). It exports only `mount(el, ctx, arg)`, no `icon`/`role`, since it is not a panel. The hub serves every `module` a manifest's `contributes` names, wherever it lives in the extension.

**Control** is the NATS service `studio-hub`: `hub.ext.reload|restart|kill|toggle` (replies `{ ok }`, failures are service errors), `hub.layout.reset` (writes one embedded built-in layout back to KV and replies with the record) and `hub.time` (the hub clock); the Extensions panel uses it like any NATS client could, and its Services view lists every service's endpoint stats. HTTP keeps only `/api/info`.

**Backend process contract** (every language): env `STUDIO_NATS_URL` (loopback TCP, what the Node SDK uses too) / `STUDIO_NATS_WS_URL` (the same server over WebSocket, a fallback), `STUDIO_KV_BUCKET`, `STUDIO_EXTENSION` (JSON), `STUDIO_FILES_DIR`, `STUDIO_HTTP_URL`, `STUDIO_HOME` (also the working directory); publish `ext.<id>.ready` when up; on `ext.<id>.shutdown` or stdin EOF, clean up and exit (the hub then sends SIGTERM at 1.5 s, SIGKILL at 3 s). stdout/stderr go to the hub log. A node a backend announced is shown offline everywhere when it dies: consumers derive online from the owner's status record (`ext.<id>`), so nothing has to rewrite the node.

JS backend `ctx`: `params`, `channels`, `events`, `commands`, `bus`, `kv`, `files`, `config`, `env`, `log/warn`, `createPresenter()`. Backends in other languages use the same contract with their official NATS client (no SDK ships for them yet). Panel `ctx`: scoped `bus`/`kv` (subscriptions are released on unmount; `kv.write` toasts a failed parameter write), `backend` (the owning backend's `{ online, status }` with `onChange`), `van`, `ui`, `t`, `header`, `state`, `station` (`{ id, name }` of this browser profile), `files`, `commands`, `presenter`, `toast`, `addDisposer`, `suspended`/`onSuspend(fn)` (hidden-tab suspension, see "Things that look odd"), and more (built by `panel-ctx.js`'s `createExtendContext`, with `ctx.header` and the host plumbing in `layout-engine.js`). A panel's `mount()` returns its cleanup, or registers one with `ctx.addDisposer`; no other release protocol is supported.

Hot reload: the extensions folder is polled (size + mtime, 2 s, batched and debounced). Saving a UI file bumps the extension's `rev` and open panels remount; saving any other file restarts the backend; a new folder is discovered and started.

### Frontend

- **Shell and layout engine.** A recursive split tree (`split` and `pane` nodes) renders in two modes sharing one data model: Blender-style tiling (panel selector in each header) and tab docking. The DOM is reconciled in place (one persistent element per split/pane node): a render touches only the panes that changed, so switching a panel or tab in one pane never rebuilds, moves or re-connects the other panels (no iframe reloads, no focus loss). Panel hosts live in their pane's body and move only on structural edits — with `moveBefore` where the engine has it, so even those keep iframes and focus. Maximize is CSS on the tree as it stands, never a re-parent.
- **Header API.** Panels put controls in the pane header (`ctx.header.addButton/addToggle/addInput/addSelect/addMenu/addText/add…`) instead of toolbar rows in their body. This saves vertical space; headers compact automatically (icon only) when narrow. Header controls follow one order, left to right: context selects, back, filters/search, readouts, view toggles, a spacer, transport (prev/next, play/GO), off-air (blank/stop/clear), utilities (upload/refresh/open), destructive last.
- **Panels are plain ES modules.** The shell imports a panel's `module` by URL, cache-busted with the extension's `rev` (which bumps on every UI-file save), so hot reload is a fresh dynamic import. `public/importmap.json` is the single place that maps `@studio/*`, `vanjs-core` and the vendored NATS client; the hub inserts it into every HTML page it serves (shell, output pages, renderers), so pages never carry their own. Shared modules are the import map: every panel gets the shell's own bus, ui-kit, i18n and presenter instances — no federation layer, no version negotiation.
- **VanJS** is the shell's UI library and is optional for extensions (plain DOM and `h()` are fine). Avoid private VanJS APIs (`rawVal`) and `van.derive` that outlives its owner; update explicitly instead.
- **Routing.** Each layout has a URL (`/worship`); the server falls back to `index.html` for such paths. Layout changes are saved to KV `layout.<id>` (skipped when unchanged).
- **Presence and tab order.** Each tab writes its operator name to plain KV `presence.<layout>.<client>` (the value is the name; heartbeat via the KV timestamp, never persisted), so the shell can list who is on the current layout and clean up stale tabs. Layout tab order is the shared `order` field of `layout.<id>`, changed by dragging or `Alt+Shift+←/→`.
- **Commands and shortcuts.** The registry is of *commands* (what an operator can do); shortcuts are key bindings of commands, never the other way round. Declare extension commands in the manifest and serve them from the backend (`ctx.commands.registerAll`; stations list them while the backend runs, nothing is in KV); running one is a request on `command.<ext>.<id>` that the backend serves, and the shell toasts a failure. Panels **call** commands (`ctx.commands.run`) instead of executing them, and a panel that needs context (selected channel/source) supplies it with `ctx.commands.context(...)` (keys) or `run(id, arg)` (buttons). Scope is `global` (anywhere but typing) or `panel` (focus inside). Panel-only conveniences (focus an input, toggle a view) live in the panel with `define()`/`handle()` and are not in KV. User key overrides live in KV `keymap.<command id>` (one key per command; absent = the defaults). Every new capability an operator might want should be registered as a command.
- **Value schemas.** A manifest's `properties` (KV keys), `commands` (`input`/`output`) and `events` (`data`; streams by `subject`) carry a small JSON Schema subset. `public/schema-registry.js` is the one implementation of pattern matching, manifest-wide and local `$defs`/`$ref` and soft validation; `public/schema-form.js` renders a field and a whole record (objects, array repeaters) and owns the inspector field row: the label (its title carries the full schema text and the required state), the trailing address menu, and the ⇠ link badge with the manual control locked while a link feeds the field (link strings are `"<key>[#<path>]"`; the kit renders and copies them, the owner's link parameters parse and validate them). `public/schemas.js` binds manifests to addresses and the owner's catalogs, and resolves `x-ui.link`/`x-ui.visibility` declarations into a link menu's suggestions (`linkTargets`). The KV Browser's expanded value, the Inspector's record editor and the Rundown cue editor's parameter, command-argument and payload editors render these forms. Forms write with revision CAS (`kv.put(…, { expect })`) and merge only the edited path; a widget named by `x-ui.widget` is supplied by the consuming panel, so shared code never learns an extension's UI (a widget returning `group: true` spans the form; other consumers fall back to the schema type). `x-ui.visibleWhen: { "<sibling>": value | [values] }` shows a field only while its siblings hold those values, `x-ui.order` orders fields (the hub serves manifests with sorted keys, so declaration order is lost), and a consumer's `hide(key, path, schema)` leaves out fields it shows elsewhere. `x-ui.block: true` puts a field's label above a full-width control (a list's Add then sits on that row), `x-ui.expanded: true` keeps every item of a list of records open, and a consumer may supply a list's item `summary` and its own `addItem` (a menu). The Rundown cue editor is such a form over `$defs.cue`: a `cueDuration` widget and the generic list of actions, each item drawn by the `cueAction` widget. A text field whose values come from a list the owner knows declares `x-ui.suggest: "<ext>.<op>"`: forms given a `suggest` function (`suggestFrom(request)` in `@studio/schema-form`) autocomplete from it — the owner answers `{ q, limit }` with `{ items: [{ value, label?, hint?, title? }] }` (the song field: `lyrics.suggest`). A read-only record declares its linkable fields with `x-ui.link` and its visibility value with `x-ui.visibility`, and an address whose schema depends on its value marks it `x-ui.remote` (the owner answers `<ext>.schema`), so consumers build forms and suggestions from the schemas. Never hard-code a record shape in a panel when the extension can declare it.
- **i18n.** English and Slovak. Shell strings are in `public/locales/*.json`, extension strings in `ext/<id>/locales/*.json`, looked up extension → shell → `en`. Plural keys use `.one/.few/.other` suffixes. **Titles of declarations are their path in the manifest**: in an extension's catalog, `panels.<id>`, `commands.<id>`, `outputs.<id>` and `contributes.<point>.<id>` (plus `.description`), with no extension prefix (the catalog is the namespace) and plural like the manifest's collections, unlike the singular KV namespaces (`command.<ext>.<id>` is the request and record, `commands.<id>` its title). They are looked up in the extension's own catalog only (`ownText`), so a missing title falls back to the id, never to a shell string. **Every user-visible string goes through `t()` and exists in both catalogs.** Schema labels use `titleKey`/`descriptionKey`, resolved in the schema owner's catalog (literal `title`/`description` for third-party GDD graphics).
- **Selection is per layout.** `ctx.selection` (`public/selection.js`) is the one store of what the operator picked, shared by every panel of the current layout (the panel page has its own): `set({ kind: '<ext>.<kind>', channel?, id?, ids?, address?, … })`, `get(ext?)` (the current item, or that extension's last one), `clear(ext?)`, `on(fn)` (released with the panel). Each extension keeps a thin typed view of it in its own module (`ografSelection`, `playoutSelection`, `cueSelection`) that filters on its kinds. An item that names one KV record (`address`) is editable in the Inspector from its declared schema even when no editor is contributed. Selection is never in KV: two stations, or two layouts, pick independently.
- **Hosts and views.** Two shell panels know no extension and host contributed views: the **Inspector** (the editor of the current selection, by `shell.inspector` kinds, else the record form) and **Channels** (every `channel.<ext>.<id>` record by owner, selecting `<ext>.channel` into the Inspector). A new extension adds an editor by contribution, never a parallel panel; a content browser is the extension's own panel (Songs in lyrics, Graphics in ograf).
- **Panel body kit.** Sections, empty states, banners and lists have one look (`public/styles.css`, helpers on `ctx.ui`): `.sc-view`/`.sc-scroll` (panel root and scrolling body), `Section({ title, actions })` (`.sc-sec`/`.sc-sec-h`), `Empty(text, hint)` (`.sc-empty`; also "backend down"), `Banner({ level })` (`.sc-banner`), and `.sc-list` > `.sc-row` with `is-sel` (blue), `is-live` (red bar + tint), `is-next` (green bar), `is-off`, plus `.sc-row-main/-t/-s/-acts`. A status light shows health only, `healthLevel(state)`; on air is the row's red bar. Extensions add domain modifiers on top and never restate these.
- **Platform features.** Prefer native web platform APIs (popover menus, anchor positioning, `moveBefore`, view transitions, `ariaNotify`) with a fallback where support is not baseline. The repo was reviewed with the modern-web-guidance skill; keep that bar.

### Presenter kit (lyrics, Bible, media channels)

Anything that puts a "live" record on screen follows one pattern: a backend presenter (`ctx.createPresenter`, `sdk/node/presenter.js`) keeps the read-only output `<id>.live` consistent with the extension's parameters (and owns the `<id>.blank` parameter); the extension's own parameters (`lyrics.song`, `lyrics.index`, `bible.ref`, `media.<ch>.file`) are the interface, and the presenter registers the shared next/prev/clear commands when given the extension's `step`/`clear` (NEXT/PREV keep blank, an explicit take unblanks). The browser half provides the stage core, the output page and the transport header. A live-output extension declares the fields of its read-only record (`titleKey`s in its own catalog, `x-ui.link` on the linkable ones, `x-ui.visibility` on `visible`); consumers read those declarations instead of naming the extension. New live-output extensions should reuse the presenter rather than reimplement it. Media channels are presenters too. The Media extension is deliberately decoupled from OGraf: it owns the channels (`channel.media.<ch>`), their parameters (`media.<ch>.file|paused|blank|position|loop|volume|speed|in|out|duration`) and the derived transport record `media.<ch>.live` (including the playback origin `startedAt` on the hub clock); its library is the shared content folder `files/ograf/media/` (using a folder is not OGraf runtime state), and it never reads OGraf renderer/source state. OGraf separately owns the wiring: a source field's link is the parameter `ograf.<r>.<s>.link.<field>` = `"media.<ch>.live#file"` (a KV key and an optional path), the OGraf backend applies the channel's live values, and renderer pages derive playback position from the same origin and the hub clock — there is no feedback subject, so windows and refreshes stay in step.

### Files and HTTP

- **File storage** (`core/hub/files.go` over HTTP, `sdk/node/files.js` in Node backends): `files/<extension id | shared>/…`, served at `/files/<ns>/…` (GET with Range/ETag, PUT, DELETE, PATCH `{name}` renaming in place, directory listings), `ctx.files` in backends and panels, `event.<ns>.file` events. Writes are atomic; hidden names and traversal are refused; uploaded HTML/SVG is served sandboxed. A manifest's `files.managed` folders are the only places other clients may rename or delete in its namespace (403 elsewhere); the extension's backend sends `STUDIO_FILES_TOKEN` and may change any of its files. Policy like this belongs in the hub, never only in a panel.
- **Panels reach backends over NATS**, never through the hub's HTTP port: reads and owner operations are NATS service endpoints `<ext>.<op>` (`lyrics.search`, `bible.lookup`, `ograf.load`) answered with `bus.serve`, and a panel calls them with `ctx.bus.request`. A rejection with a `.code` is the backend's error; without one the backend is down. Whether a backend is up is its `ext.<id>` status record (watch it), not a polling probe.
- **Extension HTTP mounts** exist for external HTTP standards only: the hub forwards requests under a declared prefix to the extension as a NATS request on `ext.<id>.http`. The OGraf Server API (`/ograf/v1`) is the one user.
- **Security model:** there is no authentication anywhere, NATS included. The hub is for a trusted LAN. Do not add partial auth that gives a false sense of safety; if auth is needed it should be designed for the whole hub (NATS accounts would be the natural place).

### OGraf (`ext/ograf`)

An [EBU OGraf](https://ograf.ebu.io) server on layered renderers, and the extension that shows how far the state model goes: a composition is nothing but parameter keys (`ograf.<r>.<s>.graphic|layer|playing|visible|data.<field>|link.<field>`), so panels, cues, the Server API and any NATS client drive it the same way, and the startup replay is the composition. Two rules matter beyond it: sources with the same layer number are **exclusive** (the backend keeps that invariant, renderer pages only display state), and a source's inputs are **its own link keys** naming any KV key, so the owner of the value knows nothing about OGraf. A graphic declares the media kind it plays with `mediaKind` in its manifest, and a media-linked source matches the channel's item kind from that metadata, not from a list in the media extension. Stay compatible with the OGraf specification (step model, `ReturnPayload`, problem documents). Code map, key layout, links, media sync and the bundled graphics: `ext/ograf/README.md`.

### Playout and GStreamer (`ext/playout`, `ext/gst`)

Two extensions, one contract (`ext/playout/README.md`, `ext/gst/README.md`): playout owns the operator state (`playout.<c>.layer.<n>.*`, inputs,
outputs, audio records) and derives three domain primitives — `gst.producer.<id>` (a source pipeline from a
`gst-launch` string), `gst.channel.<id>` (a fixed `glvideomixer` stage with hot-plugged layer branches) and
`gst.consumer.<id>` (an output pipeline, or a screen window the engine draws into with `glimagesink`). The Rust
`gst-host` engine runs each
spec to its own GStreamer pipeline, reports `<key>.status`, publishes meters/loudness, serves RTSP mounts and
WHEP sessions, and never diffs element/link graphs. A changed Producer or Consumer is replaced; a Channel
hot-plugs only changed layer branches, and both sides of a layer stay attached so TAKE is a runtime-record update.
Playout never drives GStreamer directly: a take is a layer machine transition (server/layer.js) that writes the
layer's `live` record and the channel layer's typed runtime record; the engine applies it and reports back. The channel
mixer is `glvideomixer` with `glshader` passes. Audio is the **only** new code dependency
(`strom-dsp`, pinned by revision, statically
linked); its twelve `stromdsp-*` elements give the master broadcast processor/loudness meter and the per-layer
gate/compressor/EQ. State and recovery follow the normal rules: playout re-derives after a crash, the engine
replays `gst.producer.>` / `gst.channel.>` / `gst.consumer.>` after a restart, and the hub replays the persisted
playout keys after a hub restart. Media files are probed once for audio because `uridecodebin3` cannot be asked
for an audio pad a file does not have (the producer's tail would never link); a silent clip gets a video-only
producer.

### On-disk layout

Everything the hub writes sits next to each other under **HOME**: the project folder when run from a checkout, or the working folder of a release executable (`STUDIO_HOME`). Each folder has an override (`STUDIO_DATA_DIR`, `STUDIO_FILES_DIR`, `STUDIO_NATS_DIR`; `--data`, `--files`, `--nats-store`).

| Folder | Holds | Notes |
| --- | --- | --- |
| `data/` | `state.json`: KV `layouts.`, `config.`, `timer.` plus every extension's own `<id>.*` keys (minus `"persist": false` properties) | Never served over HTTP |
| `files/` | `files/<extension id or shared>/…` (uploads, media, bundled content) | Served at `/files/…`; `ctx.files` |
| `nats/` | `nats/hub/`: JetStream bookkeeping of the embedded server | The KV bucket itself is memory-only |

Rules of thumb: *anything a browser or output page may fetch* → `files/`; *state that must survive a restart* → KV with a persisted prefix (so `data/state.json`); *anything that must never be written at show time* (meters, faders) → nowhere. The repo's `files/` folder ships content (the OGraf graphics and the Paper Shaders collection); a release executable carries a copy in its payload and `SeedFiles` copies it into the working folder's `files/` once per version, never overwriting. Other places the hub touches: the release unpack cache (`~/Library/Caches/studio-hub`, per version, safe to delete) and, for lyrics, the LenVerse folders it edits.

### Build and release

`go run ./core/release` packs the app (`public/`, `ext/`, `sdk/node`, `files/ograf/graphics`, `files/ograf/paper-shaders`) into `core/payload/app.tar.gz`, builds `./core/studio-hub` with `-tags payload -trimpath`, `CGO_ENABLED=0` for macOS arm64/amd64, Windows amd64 and Linux amd64/arm64, and writes `dist/release/studio-hub-<version>-<target>.zip|.tar.gz` with a QUICKSTART and a `.sha256`. `Formula/studio-hub.rb` is the Homebrew formula (the repo is its own tap); the release job runs `go run ./core/release formula release` after publishing and commits the refreshed version and checksums to `main`. On first start the executable unpacks the payload into a per-version cache. `--smoke` (or `go run ./core/release smoke <exe>`) runs the smoke test. `.github/workflows/build.yml` vets, tests, builds every target, smoke-tests the native ones and publishes releases on `v*` tags (which must match `package.json`'s version).

## Working in this repo

### Commands

```bash
npm start                 # go run ./core/studio-hub → http://localhost:8080, NATS on :4222
npm test                  # go vet ./... && go test ./... && the OGraf/lyrics workflow tests
npm run build:release     # release build for this machine + smoke test
node --check <file>       # the only "compiler" for UI, extension and Node SDK files
```

### Verification

1. **Never use the user's live hub or its `data/`, `files/` and `nats/`.** Copy `public/`, `ext/`, `files/`, `sdk/` and `package.json` to a scratch directory and run the hub with `STUDIO_ROOT=<copy>` (its own `data/`, `files/`, `nats/` then live there), a spare `PORT` and a spare `NATS_PORT` (or `-1`). Do not touch whatever is on 8080 or 4222. Deleting `data/` once cost the user their saved state.
2. Point extension configs at copies of third-party folders (`../lenverse`, `../web-overlays`) when a test writes to them; the lyrics backend reads LenVerse song and list files (the Rundown imports setlists).
3. Drive the UI with headless Chrome over CDP and assert on DOM and KV state, not just screenshots. Check for zero console errors. Any NATS client can assert on bus and KV directly.
4. Core changes (`core/`) need a rebuild and hub restart; run them under `go build -race` at least once. UI and extension files hot-reload.
5. Run `go vet ./...` and `go test ./...` for Go, `node --check` over JS you touched, and JSON files through a parser.
6. `test/ui-conventions.test.mjs` checks the UI rules a reader can check without a browser (panel icon and role, icon names, catalog parity, literal `t()` keys, the commands API, header controls, hex colours); a colour that is data says so on its line (`// data colour`).

### Conventions

- **No migrations or compatibility shims (for now).** The project is in early development: when a key, format, id or URL changes, change it everywhere and delete the old one. Do not add code that converts old saved state, redirects old URLs or accepts old names; reset `data/state.json` instead.
- **Respect the build boundary** (see Motivations). Go only in the core (`core/`); plain ESM elsewhere, no transpile-only syntax.
- **Keep the layers separate.** Bus/KV in nats-server itself (configured in `natsserver.go`) and the official clients (`public/bus-client.js` and its modules wrap nats.js); manifests are read in `manifest.go` only (the hub), while browsers read the resolved `manifest.json` over HTTP and `ext.<id>` carries the live status (`public/extensions.js` derives panels, outputs and commands from the two), process exit only updates `ext.<id>`, UI delivery is `ui.go`; extension lifecycle in `ext.go`/`runtime.go`/`supervisor.go`; HTTP in `httpserver.go`/`files.go`; UI composition in `layout-engine.js`/`shell.js`. Extensions use only the public contract (env, subjects, KV, SDK `ctx`).
- **Official NATS clients only.** nats.go in the core, nats.js (vendored unmodified; update by replacing the folder) in the browser and the Node SDK. Do not write protocol code. Node backends use the official TCP transport (`sdk/node/vendor/nats-transport-node.js`: @nats-io/transport-node converted from CommonJS to ESM so it shares the vendored nats-core; redo that conversion when nats.js is updated). Tune nats.js with its own options (`BusClient` sets `noAsyncTraces`), not by patching the vendored files; profiling the Logic backend put all of nats.js at ~11% of its busy CPU.
- **One implementation per concept, per language.** Subject rules exist twice, in `public/subject.js` (browser and Node) and `core/hub/subject.go`, kept identical (`subject_test.go` mirrors the JS cases). The presenter helper lives in `sdk/node`; `Supervisor` runs every backend. Extend these instead of copying.
- **The wire protocol is NATS.** Do not add a hub-specific protocol or a translating gateway; if a client needs something, it is a subject (a service for commands), a KV key, or (only for bootstrapping) `/api/info`. `public/bus-client.js` keeps its public API stable for panels and output pages.
- **Panels must not keep module-level state** (two instances can be mounted at once). What panels share is the layout's selection (`ctx.selection`), never a module variable. The **channel is per panel** (`ctx.state`), never shared: several Sources/Compositor/Preview panels may watch different channels at once.
- **Release resources on unmount** (`ctx.bus`/`ctx.kv` are scoped and auto-released; use `ctx.addDisposer` for the rest).
- **Choose the right channel:** a change of state → a parameter write (KV, under the owner's id; `kv.set` when it is fast); a derived result → an output key; a named relative change → a command (request); something that happened → an event; a high-rate stream nobody needs later (meters) → a bus subject; a read or owner operation a panel asks its backend for → a request on `<ext>.<op>`; something offered to another extension (a cue item in its menu) → a `"contributes"` entry in the manifest, never a runtime registry in KV; must survive restart → KV under the extension's own id prefix (opt momentary keys out with `"persist": false` in their schema; on-air outputs such as `*.live` stay persisted so a restart resumes them), or `ctx.files` for files people upload.
- **State is the source of truth; commands only change it.** A show-affecting control keeps its current value in KV; its button writes the parameter (or, for a relative change, calls the command with `ctx.commands.run`) and the backend applies it, so every station and every panel instance converge on the same state. Panels render from that state, never from a local mirror. This is what lets a station that connects after the command see the same blackout, live item, translation or layer. Anything that changes what the audience sees must end in KV; panel-local `ctx.state` is only for view preferences.
- **Accessibility and keyboard:** menus are native popovers with keyboard support, and reorderable lists announce their changes. An item's secondary actions are its context menu (`contextMenu(el, items)` in the UI kit: right-click at the pointer, a long press on touch and pen, the menu key or Shift+F10 on the focused item), not a ⋯ button; a data table derives each row's menu from its `actions` (or `rowMenu(row)`). Keep the action an operator presses all service as a visible button. New controls should be reachable and operable by keyboard.
- **Live-state vocabulary:** red = on air, green = next up, blue = selection. In dense lists the state is color alone — a strong bar + tint on the row, no text badges (they distract while scanning); text labels are for single-item status displays only. Destructive controls fire on press-and-hold (`holdable()` in the UI kit, `hold: true` on header buttons); BLANK-type panic controls stay instant on purpose. Action icons are one per meaning: `trash` removes an item or record, `stop` takes content off air (hide, blank, clear, stop, close a window). Promote the control an operator presses all service with the header variant `go` (Lyrics/Bible NEXT, Rundown GO) and mark the panic control `danger` (BLANK); presenters share one transport (`ctx.presenter.transport`). Header controls carry no keyboard-hint chips and no separator spans. Panels run commands with `ctx.commands.run(id, arg)`, or `ctx.commands.request(id, arg)` when they need the reply, never by requesting `command.*` themselves. A destructive control holds (a header or row button, or a menu item with `hold`); never the browser's `confirm()`, and no modal dialogs: a single value is edited in place (`inlineEdit`, a header input, `promptPopover`).
- **Visual language:** square controls (zero corner radius), borderless buttons separated by a 1px gap, and 1px hairlines; panes may carry a larger `--pane-radius` (8px). No shadows, gradients or gloss. One interaction accent (blue) plus the semantic live colours; everything else is a neutral graphite ramp. Hierarchy comes from surface steps and density, not font sizes. Elements butt together: layout flex/grid containers use `gap: 0` or `1px` — a 1px gutter is the only space between buttons/rows, and any larger separation is a 1px rule. Row command buttons fill the full row height (Sources, Cues, Inspector rows), so their hover/active surface is the row, not a small chip inside it. Field rows use the shared label/value grammar (`.sc-field` + `.sc-field-label` + `.sc-field-control`, with `--field-label` for the label column width) and the label is right-aligned. Icons come from `public/icons.js` / `ctx.ui.iconEl`; never add a one-off glyph or emoji to a panel or manifest. Panel defs and headers name an icon (`clock`, `sources`, `play`), and the old single-character glyphs stay only as a compatibility fallback.
- **Space must be earned:** anything that takes permanent panel space must pay for itself in live operations. Setup-time chrome — bus addresses, field descriptions, dev metrics — hides behind a menu, tooltip or toggle; per-field rows show label + control, nothing else. Panel names are one word (the panel menu already shows the extension as the group).
- **Docs:** update `README.md` when behavior, subjects, flags or APIs change, and `locales/*.json` (both languages) for any new text. Keep `AGENTS.md` for architecture and rationale, not feature lists; an extension's design detail goes in its own `ext/<id>/README.md` (see `ext/ograf/README.md`).
- **Don't commit** `data/`, `nats/`, `dist/`, `node_modules/`, `core/payload/app.tar.gz`, built example binaries, user uploads under `files/` (only `files/ograf/graphics` and `files/ograf/paper-shaders` are tracked), or secrets. Commit messages and PRs follow the attribution rules in the session instructions.

### Things that look odd but are deliberate

- Browsers connect to the NATS WebSocket port directly: routing deliveries through the hub's HTTP port costs a second socket each (measured 69 % vs 23 % CPU at 60k deliveries/s), and a translating gateway was measured and removed too. Measure before changing the path.
- The Bus Monitor hides `$`-subjects and JetStream acks by default: in NATS `>` also matches JetStream's API, advisories, KV writes and every KV watch delivery.
- The hub keeps no copy of KV: it reads the bucket when it needs a value, and persistence follows a watcher, with one direct read of the persisted prefixes on shutdown.
- JS endpoints complete their own stats: nats.js services time only the synchronous part of a handler, and ours are async, so `services.js` adds the real processing time and errors to the endpoint's standard stats record when the work finishes. nats.js also cannot remove a single endpoint, so stopping one rebuilds the client's service (the new one starts before the old one stops).
- Vendored nats.js sits in an npm-style `public/vendor/node_modules` so its own bare imports resolve in Node unchanged and through the import map in browsers; the static server refuses `node_modules` everywhere else.
- The KV bucket is memory-only on purpose: `data/state.json` is the one persistence mechanism, and only chosen prefixes reach disk.
- Hot reload polls instead of using file-system events: identical on every OS, no descriptor per file, catches every editor's way of saving.
- Backends learn that the hub died from stdin EOF, which works on every OS without signals or parent-death tricks.
- Off-screen panels stay in the DOM — `hidden`, not destroyed — in the layout engine: it is what keeps VanJS bindings alive (VanJS garbage-collects bindings on detached nodes). They are **suspended** instead of torn down: a hidden tab's bus subscriptions and KV watches go quiet (checked before decoding a message) and replay what changed when it becomes active again (`ctx.suspended` / `ctx.onSuspend` in a panel; ephemeral streams are not replayed).
- `public/subject.js` is imported by Node code too; do not add browser-only or Node-only APIs to it.
- Source links are parameters of the source, `ograf.<r>.<s>.link.<field>` = `"<kv key>[#<path>]"`; OGraf watches each linked key and applies it, so any parameter or output of any extension can feed a graphic field. Owners put linkable values (including `visible`) into their live records (`createPresenter({ derive })`) instead of OGraf deriving them. Text clears when hidden unless the source has a `$visible` link (so graphics can animate out with their last text). OGraf auto-manages visibility for media-linked sources and selects only the source whose graphic kind matches the item. The Media panel itself never inspects those links.
- Displays are browser windows launched by the hub, not tabs in the operator's browser. Only the hub process can start windows on its own monitors without a click, and the displays belong to the machine the hub runs on. CDP over `--remote-debugging-pipe` is the default because fullscreen placement needs `Browser.setWindowBounds` rather than command-line window flags, and because `Emulation.getScreenInfos` reports the machine's real displays independently of the operator browser's Window Management API (which privacy browsers can farble). Chromium gets exact placement; Firefox/Safari use a direct runner with OS-level placement where available (macOS AppleScript/System Events), and the flags runner remains for kiosk mode and platforms where CDP fullscreen is awkward. Display detection falls back to a native OS probe (NSScreen, Screen API, xrandr) when no Chromium browser is installed to report it. The pipe opens no debugging port. Each Chromium/Firefox window gets a disposable profile; for Brave it is seeded with the P3A notice acknowledged, and Firefox with its welcome wizard disabled, because fresh profiles would show those bars on every start and neither has a command-line switch for it.

## Related projects (sibling folders, not part of this repo)

- `../lenverse`: song library and setlists (`songs/`, `var/list/`), read by the lyrics extension and importable into the Rundown.
- `../web-overlays`: Bible data (`static/bible/`) used by the bible extension.
- `../SPX-GC`: source of most bundled OGraf graphics (`ASSETS/templates/ograf/`); the rest are the official EBU examples (`files/ograf/graphics/ebu-ograf/`, from <https://github.com/ebu/ograf>) and the Paper Shaders collection (`files/ograf/paper-shaders/`, from <https://github.com/paper-design/shaders>).
- `../web-overlays`: source of the Paper Shaders registry/presets (`static/shaders/`) and the vendored `@paper-design/shaders` build adapted into `files/ograf/paper-shaders/`.

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.

OpenCode puts the MCP server's key in front of each tool's name, so it lists this tool as `codegraph_codegraph_explore` where other agents list `codegraph_explore`; if the server is registered under another key, that key replaces the first `codegraph_`.
<!-- CODEGRAPH_END -->
