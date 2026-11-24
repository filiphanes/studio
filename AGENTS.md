# AGENTS.md

Orientation for AI agents and new contributors: why this project exists, how it is put together, and the rules that keep it coherent. `README.md` is the user-facing reference (every flag, subject and API); this file explains the reasoning behind it. When the two disagree about *why*, trust this file; about *what exists*, trust the code.

## What this is

**Studio Hub** is a distributed broadcast and show-control hub for live productions: church services, small studios, event rooms. One hub process runs on the LAN. Several people open its web UI at the same time (technical director, lighting operator, worship/lyrics operator, graphics operator), each with their own arrangement of panels. Show-control logic lives in **extensions**: DMX lighting, song lyrics, Bible verses, OGraf graphics, media channels, rundowns.

The hub is the shared nervous system: a NATS server (message bus plus a JetStream KV bucket) with a small Go core around it. Extensions are the limbs, separate processes in any language. The UI is a tiling window manager for extension panels.

## Motivations (the "why" behind the big decisions)

1. **A small, stable core; zero build everywhere else.** The core (bus, KV, HTTP, extension process manager) is Go: it changes rarely, has to be fast and robust, and ships as one static binary. Everything people edit at a show (the UI in `public/`, extensions, their SDKs) is zero-build: vanilla ES2024 in the browser, native ESM on Node 22+, plain Python. No TypeScript, JSX, bundler or transpiler there; every file runs exactly as written.
   - Show machines are not dev machines. Editing a UI or extension file and reloading must be the whole workflow; there is no toolchain to break on Sunday morning. The only build is the core's, done by CI.
   - Do not introduce a build step, a `.ts` file, or a dependency that needs one outside the core. Third-party browser code is vendored unmodified (VanJS in `public/vendor/`) so the LAN works offline. The Node SDK has no npm dependencies (it carries its own NATS client).
   - Go dependencies are few and deliberate: `nats-server` and `nats.go` (the bus), `zeroconf` (mDNS). No cgo.
2. **Crash isolation, in any language.** A flaky Art-Net driver must not take down the lyrics on screen. Each extension backend is its own process, supervised with backoff, and may be Node, Python or a compiled binary. Browser panels have error boundaries for the same reason.
3. **NATS is the core, and everyone talks to it directly.** The bus is an embedded `nats-server`, not an imitation: subject rules (`*`, `>`), request/reply, JetStream KV. Browsers (over WebSocket), extension backends in any language, the `nats` CLI, devices and other hubs (leafnodes) are all plain NATS clients; the hub translates nothing. It is also the most efficient channel that works from every language: a length-prefixed protocol with write coalescing on both sides, fan-out done by nats-server on several cores, and mature clients everywhere.
4. **Distributed, per-role UI.** The UI is composed from panels, not pages. Layouts are data (KV `layouts.*`) with their own URLs (`/worship`), shared by all stations.
5. **Extensions are the unit of everything.** Backend, panels, output pages (OBS/vMix browser sources), actions, translations, files and HTTP endpoints are all declared by an extension's manifest. The core knows nothing about lyrics, DMX or OGraf.
6. **Easy to ship.** One executable per platform (~20 MB) with NATS, JetStream and the app inside, cross-compiled and smoke-tested by GitHub Actions. JavaScript extensions need Node on the show machine; the core needs nothing.
7. **Don't hurt a live show.** Fast ephemeral data never touches disk. Messages are dropped rather than queued for slow clients. Nothing depends on the internet at show time.

## Repository map

```
core/
  hub/                   The core (one package)
    hub.go               Wiring and lifecycle (startup order, shutdown), /api/info content
    natsserver.go        Embedded nats-server: JetStream, the WebSocket listener browsers use, leafnodes, monitoring
    kv.go                The hub's handle on the JetStream KV bucket (official nats.go; the hub keeps no copy)
    persist.go           data/state.json (core prefixes + every extension's own keys, minus their "ephemeral" lists)
    ext.go               Manager: discovery, the enable/register/start steps, ext.<id>, operations, hot reload
    manifest.go          Reading and checking manifest.json (pure: panels, outputs, http, ephemeral, config)
    registry.go          registry.* records: load facts only (strings are locale keys; ext.<id> is status only)
    process.go           A backend's process: environment, output, ready, exit → its status record
    runtime.go           How a backend starts: Node host, Python, executables, per-platform commands; finding node/python
    control.go           The NATS service studio-hub (hub.ext.*), an adapter to the Manager's operations
    supervisor.go        Generic process supervisor (backoff, stableAfter, graceful → TERM → KILL)
    proc_unix.go, proc_windows.go   process groups, signals, CPU time
    watch.go             Polling hot-reload watcher (batched, debounced)
    httpserver.go        Routing, generic static files, /api/info, the bridge to extension HTTP mounts, /nats fallback pipe
    ui.go                UI delivery: import map into HTML, vendored packages, layout URLs
    files.go             FileStore over HTTP (/files), files.<ns>.changed: the one implementation (backends use it via HTTP)
    busstats.go          bus totals in /api/info (on demand) and slow-consumer reports
    mdns.go, home.go, subject.go, log.go, config.go
    default-layouts.json Seed layouts, written to KV only when absent
  payload/               The app embedded by `-tags payload` (app.tar.gz is generated, not tracked)
  studio-hub/            The hub executable: flags/env → hub.Config, finds the app (checkout or embedded payload)
  release/               Release builds: payload, cross-compile, package, smoke test (go run ./core/release)
sdk/
  node/                  host.js (runs a JS backend: the classic ctx on public/bus-client.js) + presenter.js,
                         files.js (ctx.files: writes through the hub's /files API)
  python/studio_hub.py   Python SDK on nats-py
  go/studioext/          Go SDK on nats.go
  examples/              python-hello, go-hello (not loaded unless copied into ext/)
public/                  Browser: served as-is, wired by importmap.json (the hub inserts it into every HTML page)
  shell.js               System bar, layout tabs/URLs, KV watches, actions wiring, the station's own panels
  panel.html/panel-page.js  one panel as a page: /panel.html?panel=<id>&…state… (kiosk screens, monitors)
  panel-ctx.js           The panel contract, shared by the shell and the panel page: catalog (built-ins +
                         KV panels.*), module loading, the ctx factory, actions wiring
  extensions.js          ext.<id> status (KV) merged with the static manifest (/ext/<id>/manifest.json, once per rev)
  toast.js               Toasts + screen-reader announcements
  layout-engine.js       Recursive split tree, Blender-style headers, docking tabs, error boundaries, ctx.header API
  bus-client.js          The bus: connection (discovery, reconnect, status), pub/sub, request, scopes, isInternal();
                         composes kv.js (KV + watches), services.js (Services Framework), hub-info.js (/api/info),
                         payload.js (JSON payloads). Also what Node backends use
  registry.js            Registry records → panel/output/action definitions (titles, groups, translations)
  vendor/node_modules/   nats.js 3.4 (JSR builds: nats-core, jetstream, kv, services, nuid, nkeys) + tweetnacl, vendored unmodified
  subject.js             NATS subject rules for browser and Node code (Go: core/hub/subject.go, same tests)
  presenter.js           Browser half of the presenter kit (stage core, output page, transport, key binding)
  presenter-views.js     Presenter live-record views (fields/visible): shared by the presenter owners and OGraf's links
  media-channel.js       media channel contract: kinds, fields, visibility, presenter descriptor
  schema-registry.js     JSON Schema subset: pattern matching, local $refs, soft validation (pure; no bus/DOM)
  schema-form.js         One field and whole-record forms (objects, array repeaters, x-ui widgets)
  schemas.js             Manifest `schemas` → resolvable entries + the owner's translations
  presence.js            Client name per tab/layout: plain KV `presence.<layout>.<client>` values, heartbeat, cleanup
  actions.js             Action registry: what an operator can do, handlers, run(), shortcut bindings
  i18n.js, files.js      Translations; the file-storage client
  ui-kit.js              h(), <sc-fader>/<sc-meter>/<sc-toggle>/<sc-led>, small utilities
  table.js               createTable(): one sortable table for panels, column menu, expandable/editable cells, row actions
  builtin-panels.js      Clock, Bus Monitor, KV Browser, Health, Extensions, Web, Actions
  locales/{en,sk}.json   Shell catalogs
ext/<id>/               Each extension: manifest.json, backend.js, panel modules, locales/
  dmx  lyrics  bible  ograf  media  rundown
.github/workflows/       build.yml: vet, test, cross-build, smoke-test, release on v* tags
bench/                   e2e.mjs: a real hub with real browser clients (npm run bench)
files/                   File storage root (see "On-disk layout"). Tracked: files/ograf/graphics (the bundled OGraf graphics)
data/  nats/             Runtime state, gitignored. NEVER edit or delete casually
```

## Architecture

### Processes

```
 browser stations, output pages ─NATS/WebSocket :4223─┐                 ┌── node sdk/node/host.js   (DMX, lyrics, OGraf, …)
 nats CLI, devices, any NATS client ──NATS/TCP :4222──┤   nats-server   ├── python3 backend.py       one supervised process
 other hubs ─────────────────────────leafnode :7422───┘  (+JetStream KV) └── bin/driver               per extension, NATS/TCP
                                                              ▲
 browsers ──HTTP :8080── HUB (Go): UI files · /api/info · /files · extension HTTP mounts · supervisor
```

The hub owns the NATS server, the KV bucket and the HTTP server, and translates no messages. Its own components (extension manager, persistence watcher, HTTP mounts) connect to NATS in-process. Browsers learn the WebSocket port from `/api/info`; `/nats` on the HTTP port is a byte-pipe fallback. Extension backends get `STUDIO_NATS_URL` and connect over loopback TCP.

### Bus and KV (`core/hub/{natsserver,kv}.go`, `public/{bus-client,kv,services}.js`)

- **Subjects** carry ephemeral data: faders, meters, commands. Fire-and-forget; dropped when nobody listens or a client is slow.
- **KV** is the JetStream KV bucket `studio` in **memory storage**. Each entry is `{ value, revision, updated }`; revisions are bucket sequence numbers (one counter). Every client uses the standard KV API. The browser client keeps a cache fed by its watches (`kv.get` is synchronous); each watched pattern is one ordered push consumer per page (last value per key, then changes, flow control and heartbeats), shared by every watcher of the pattern and recreated after a reconnect, a sequence gap or a missed heartbeat. The hub keeps no copy: it reads keys when it needs them, and persistence follows a watcher.
- **Browsers** speak the NATS protocol over WebSocket straight to nats-server (port 4223 by default; the client reads it from `/api/info` with the hub info and the clock). `/nats` on the HTTP port is a byte pipe to the same listener for HTTPS pages: measured at 3× the CPU of a direct connection, so it is only a fallback. Slow consumers are NATS's: a client too far behind is disconnected, reconnects and resyncs.
- **Request/reply** is NATS request/reply; no-responders fails a request at once.
- **Services** use the NATS Services Framework in every runtime (nats.js `@nats-io/services`, nats.go `micro`, nats-py `nats.micro`): each client is one service (backends are named after their extension, the hub is `studio-hub`), each `serve()` an endpoint, discoverable with `$SRV.*` / `nats micro`, with standard stats and standard errors (`Nats-Service-Error[-Code]` headers; `request()` rejects with message and code). Queue groups are disabled so broadcast-style serves (several renderer pages) keep working; nats-py cannot disable them (Python endpoints use group `q`).
- **Ordering:** bus messages and KV changes travel different paths (core NATS vs JetStream), so they are not ordered relative to each other. A backend that must have a KV change seen before its reply awaits `kv.put` first.
- **Payload convention:** put the meaning in the subject and send the plain value (`dmx.fader.3` → `0.5`, `lyrics.cmd.go` → `3`, `dmx.blackout` → `true`, `bible.cmd.ref` → `Jn 3,16` with no quotes). Use an object only for real records or several arguments. On the wire, text is UTF-8 as-is, numbers and booleans are their literal form, and no value is an empty payload; a string that JSON would read back as another type is quoted so it stays a string. KV values are always JSON. The full table is in the README.
- **Persistence:** KV keys with prefixes `layouts.`, `config.`, `timer.`, plus every key under a known extension's own id prefix (minus the prefixes it lists in its manifest's `"ephemeral"`), are written to `data/state.json` (atomic, throttled to one write per 2 s, flushed on clean shutdown; saved keys of a disabled or missing extension are kept). There is deliberately **one** persistence mechanism: the bucket is memory-only and extensions do not write state files of their own.
- **Never persist high-rate data.** Meters, faders and live state flows (`dmx.state`, `media.<channel>.feedback`) are subjects; only the committed values go to KV.
- **Several hubs** link with leafnodes (`--leaf-port` / `--leaf`): one subject space, separate JetStream domains, so each hub keeps its own KV and extensions.

### Extension model

An extension is a folder under `ext/`, described by one `manifest.json`. Its panels are plain ES modules: the shell imports `<baseUrl><module>` directly, cache-busted by the extension's `rev`.

| Manifest key | Effect |
| --- | --- |
| `backend` | A supervised process: `"x.js"` (Node, through `sdk/node/host.js`), `"x.py"` (Python), `"bin/x"` or `{ "command", "args", "entry" }` (any executable, per-platform map allowed). See `core/hub/runtime.go` |
| `panels` | Panels offered in every pane's panel menu (`panels.*` in KV) |
| `outputs` | Browser-source pages, listed in the Web panel's ★ menu (`outputs.*`) |

The hub scans `ext/*/manifest.json` (the static source of truth) and writes `ext.<id>` as **live status only** (enabled, status, runtime, pid, restarts, startedAt, lastExit, lastError, rev, plus `locales` derived from the extension's `locales/` folder). Browsers merge that with the static manifest they fetch from `/ext/<id>/manifest.json` once per `rev` (`public/extensions.js`), so a status update never carries a copy of the declaration and a language or description never reaches KV.

Operator **actions** are not in the manifest: a backend registers them at runtime (`ctx.actions.register(def)` in Node, `ext.actions.register` in Python, `ext.RegisterAction` in Go) under KV `actions.<ext>.<id>`; they are removed when the backend stops and the hub clears them when the extension is disabled or restarted. The key is the action id; the value is only `{ keys?, scope? }`, the title/description are locale keys `actions.<ext>.<id>[.description]`, and the backend executes the action by subscribing to `actions.<ext>.<id>` (the shell publishes it). The Actions panel lists them.
| `http` | Path prefixes (e.g. `/ograf/v1`) forwarded to the backend as NATS requests on `ext.<id>.http` |
| `ephemeral` | KV prefixes (must start with `<id>.`) the hub must NOT save in `data/state.json`. Everything else under `<id>.` is persisted by default and restored before the backend starts |
| `i18n`, `locales/` | Localized manifest strings; translation catalogs are the files in `locales/` (the hub derives the language list, the manifest declares nothing) |
| `config` | Defaults passed to the backend (in `STUDIO_EXTENSION`, as `ctx.config` in JS) |

**Control** is the NATS service `studio-hub`: `hub.ext.reload|restart|kill|toggle` (replies `{ ok }`, failures are service errors); the Extensions panel uses it like any NATS client could, and the Health panel lists every service's endpoint stats. HTTP keeps only `/api/info`.

**Backend process contract** (every language): env `STUDIO_NATS_URL` (TCP) / `STUDIO_NATS_WS_URL` (WebSocket, used by the Node SDK), `STUDIO_KV_BUCKET`, `STUDIO_EXTENSION` (JSON), `STUDIO_FILES_DIR`, `STUDIO_HTTP_URL`, `STUDIO_HOME` (also the working directory); publish `ext.<id>.ready` when up; on `ext.<id>.shutdown` or stdin EOF, clean up and exit (the hub then sends SIGTERM at 1.5 s, SIGKILL at 3 s). stdout/stderr go to the hub log. A node a backend announced is shown offline everywhere when it dies: consumers derive online from the owner's status record (`ext.<id>`), so nothing has to rewrite the node.

JS backend `ctx` (unchanged API): `bus`, `kv`, `files`, `config`, `env`, `log/warn/error`, `createPresenter()`. Python (`sdk/python`) and Go (`sdk/go/studioext`) SDKs offer the same concepts. Panel `ctx`: scoped `bus`/`kv` (subscriptions are released on unmount), `van`, `ui`, `t`/`i18n`, `header`, `state`, `files`, `actions`, `presenter`, `toast`, `setTitle`, `onResize`, `addDisposer`, and more (built by `panel-ctx.js`'s `createExtendContext`, with `ctx.header` and the host plumbing in `layout-engine.js`).

Hot reload: the extensions folder is polled (size + mtime, 2 s, batched and debounced). Saving a UI file bumps the extension's `rev` and open panels remount; saving any other file restarts the backend; a new folder is discovered and started.

### Frontend

- **Shell and layout engine.** A recursive split tree (`split` and `pane` nodes) renders in two modes sharing one data model: Blender-style tiling (panel selector in each header) and tab docking. The DOM is reconciled in place (one persistent element per split/pane node): a render touches only the panes that changed, so switching a panel or tab in one pane never rebuilds, moves or re-connects the other panels (no iframe reloads, no focus loss). Panel hosts live in their pane's body and move only on structural edits — with `moveBefore` where the engine has it, so even those keep iframes and focus. Maximize is CSS on the tree as it stands, never a re-parent.
- **Header API.** Panels put controls in the pane header (`ctx.header.addButton/addToggle/addInput/addSelect/addMenu/addText/add…`) instead of toolbar rows in their body. This saves vertical space; headers compact automatically (icon only) when narrow.
- **Panels are plain ES modules.** The shell imports a panel's `module` by URL, cache-busted with the extension's `rev` (which bumps on every UI-file save), so hot reload is a fresh dynamic import. `public/importmap.json` is the single place that maps `@studio/*`, `vanjs-core` and the vendored NATS client; the hub inserts it into every HTML page it serves (shell, output pages, renderers), so pages never carry their own. Shared modules are the import map: every panel gets the shell's own bus, ui-kit, i18n and presenter instances — no federation layer, no version negotiation.
- **VanJS** is the shell's UI library and is optional for extensions (plain DOM and `h()` are fine). Avoid private VanJS APIs (`rawVal`) and `van.derive` that outlives its owner; update explicitly instead.
- **Routing.** Each layout has a URL (`/worship`); the server falls back to `index.html` for such paths. Layout changes are saved to KV `layouts.<id>` (skipped when unchanged).
- **Presence and tab order.** Each tab writes its operator name to plain KV `presence.<layout>.<client>` (the value is the name; heartbeat via the KV timestamp, never persisted), so the shell can list who is on the current layout and clean up stale tabs. Layout tab order is the shared `order` field of `layouts.<id>`, changed by dragging or `Alt+Shift+←/→`.
- **Actions and shortcuts.** The registry is of *actions* (what an operator can do); shortcuts are key bindings of actions, never the other way round. Register extension actions from the backend (`ctx.actions.register`, written to KV `actions.<ext>.<id>` as `{ keys?, scope? }`), and execute them in that backend by subscribing to `actions.<ext>.<id>`; the shell publishes that subject when the action runs with no panel handler. Panels **call** actions (`ctx.actions.run`) instead of executing them, and a panel that needs context (selected channel/source) forwards it to the backend action. Scope is `global` (anywhere but typing) or `panel` (focus inside). Panel-only conveniences (focus an input, toggle a view) live in the panel with `define()`/`handle()` and are not in KV. User key overrides live in KV `keymap`. Every new capability an operator might want should be registered as an action.
- **Value schemas.** A manifest's `schemas` describes the extension's own KV records (`<id>.…`, `config.<id>.…`) and bus payloads (`$bus.<id>.…`) with a small JSON Schema subset. `public/schema-registry.js` is the one implementation of pattern matching, local `$defs`/`$ref` and soft validation; `public/schema-form.js` renders a field and a whole record (objects, array repeaters); `public/schemas.js` binds manifests to addresses and the owner's catalogs. The KV Browser's expanded value and the Rundown Cue's payload/KV editors render these forms. Forms write with revision CAS (`kv.put(…, { expect })`) and merge only the edited path; a widget named by `x-ui.widget` is supplied by the consuming panel, so shared code never learns an extension's UI. Never hard-code a record shape in a panel when the extension can declare it.
- **i18n.** English and Slovak. Shell strings are in `public/locales/*.json`, extension strings in `ext/<id>/locales/*.json`, looked up extension → shell → `en`. Plural keys use `.one/.few/.other` suffixes. **Every user-visible string goes through `t()` and exists in both catalogs.** Schema labels use `titleKey`/`descriptionKey`, resolved in the schema owner's catalog (literal `title`/`description` for third-party GDD graphics).
- **Platform features.** Prefer native web platform APIs (popover menus, anchor positioning, `moveBefore`, view transitions, `ariaNotify`) with a fallback where support is not baseline. The repo was reviewed with the modern-web-guidance skill; keep that bar.

### Presenter kit (lyrics, Bible, media channels)

Anything that puts a "live" record on screen follows one pattern: a backend presenter (`ctx.createPresenter`, `sdk/node/presenter.js`) owns KV `<id>.live` and commands on `<id>.cmd.<action>`. The browser half provides the stage core, the output page and the transport header. New live-output extensions should reuse it rather than reimplement it. Media channels are presenters too. The Media extension is deliberately decoupled from OGraf: it owns `media.<channel>.live`, its commands and `media.<channel>.feedback`; its library is the shared content folder `files/ograf/media/` (using a folder is not OGraf runtime state), and it never reads OGraf renderer/source state. OGraf separately owns the wiring: a source field stores `{ presenter, value }` in `ograf.renderers.<id>.links`, the OGraf backend applies the channel's live values, and renderer pages report playback on the media channel's feedback subject. The kit's target-list publishing (`config.<id>.targets`) remains a generic bus feature, but OGraf no longer uses it; old lists are migrated once at startup.

### Files and HTTP

- **File storage** (`core/hub/files.go` over HTTP, `sdk/node/files.js` in Node backends): `files/<extension id | shared>/…`, served at `/files/<ns>/…` (GET with Range/ETag, PUT, DELETE, directory listings), `ctx.files` in backends and panels, `files.<ns>.changed` events. Writes are atomic; hidden names and traversal are refused; uploaded HTML/SVG is served sandboxed.
- **Extension HTTP mounts**: the hub forwards requests under a declared prefix to the extension as a NATS request on `ext.<id>.http`. This is how the OGraf Server API is exposed, and how the bundled panels reach their backends (the lyrics `/lyrics/v1`, Bible `/bible/v1`, rundown `/rundown/v1` and OGraf panel `/ograf/v1/panel` APIs are HTTP mounts, not request/reply).
- **Security model:** there is no authentication anywhere, NATS included. The hub is for a trusted LAN. Do not add partial auth that gives a false sense of safety; if auth is needed it should be designed for the whole hub (NATS accounts would be the natural place).

### OGraf (`ext/ograf`)

An [EBU OGraf](https://ograf.ebu.io) server: graphics (Web Components with `load/updateAction/playAction/stopAction/customAction/dispose`) on layered renderers. Channels (renderers) live in KV `config.ograf.renderers` — the manifest's `config.renderers` seeds the key once and the Sources `⋯` menu manages it live (add/rename/remove/URL), so a stage screen is a runtime change, not an edit-and-restart. The backend owns state: each source has a stable slug key (the bus/presenter address) and a numeric `layer` draw order, published under `ograf.renderers.<id>.sources` with `layers` as the ordered compatibility view. Sources with the same layer number are **exclusive**: the backend makes playing/showing one hide and stop the others, and stopping/hiding it leaves the slot empty (no fallback); renderer pages only display the state. This is how lyrics, the Bible and media channels can share one output through source-owned links, without a special setup mode. Each source carries its inputs in `ograf.renderers.<id>.links` (`field → { presenter, value }`), so renaming or moving it does not rewrite links; the backend applies the presenter's live values and drives visibility. Media graphics report elapsed/duration/paused; renderer pages relay them on `media.<channel>.feedback` when the source is linked to a media channel (or `ograf.feedback` otherwise). It implements the standard Server API at `/ograf/v1` (numeric RenderTargets `{layer}` select the active source in the slot; keyed selectors address one variant); renderer pages (`renderer.html`, an OBS browser source) reconcile from KV `ograf.renderers.<id>` and execute graphic methods on request, in order, after `load()` resolves. Stay compatible with the specification (step model, `ReturnPayload`, problem documents). The bundled graphics live in `files/ograf/graphics/` like any uploaded graphic: most are copied from SPX-GC, the rest are the official EBU examples under `ebu-ograf/` (third-party content; do not edit them casually). The backend scans and watches that folder, so there is no "built-in vs uploaded" distinction. Its composition lives in KV `ograf.renderers.<id>`, persisted by the hub by default (every `ograf.` key; no manifest entry, no state file of its own).

### On-disk layout

Everything the hub writes sits next to each other under **HOME**: the project folder when run from a checkout, or the working folder of a release executable (`STUDIO_HOME`). Each folder has an override (`STUDIO_DATA_DIR`, `STUDIO_FILES_DIR`, `STUDIO_NATS_DIR`; `--data`, `--files`, `--nats-store`).

| Folder | Holds | Notes |
| --- | --- | --- |
| `data/` | `state.json`: KV `layouts.`, `config.`, `timer.` plus every extension's own `<id>.*` keys (minus `"ephemeral"` lists) | Never served over HTTP |
| `files/` | `files/<extension id or shared>/…` (uploads, media, bundled content) | Served at `/files/…`; `ctx.files` |
| `nats/` | `nats/hub/`: JetStream bookkeeping of the embedded server | The KV bucket itself is memory-only; an old `nats/jetstream/` (the Node hub's spawned nats-server) is ignored |

Rules of thumb: *anything a browser or output page may fetch* → `files/`; *state that must survive a restart* → KV with a persisted prefix (so `data/state.json`); *anything that must never be written at show time* (meters, faders) → nowhere. The repo's `files/` folder ships content (the OGraf graphics); a release executable carries a copy in its payload and `SeedFiles` copies it into the working folder's `files/` once per version, never overwriting. Earlier layouts that kept `files/` and `nats/` inside `data/` are moved automatically on startup. Other places the hub touches: the release unpack cache (`~/Library/Caches/studio-hub`, per version, safe to delete) and, for lyrics, the LenVerse folders it edits.

### Build and release

`go run ./core/release` packs the app (`public/`, `ext/`, `sdk/node`, `sdk/python`, `files/ograf/graphics`) into `core/payload/app.tar.gz`, builds `./core/studio-hub` with `-tags payload -trimpath`, `CGO_ENABLED=0` for macOS arm64/amd64, Windows amd64 and Linux amd64/arm64, and writes `dist/release/studio-hub-<version>-<target>.zip|.tar.gz` with a QUICKSTART and a `.sha256`. On first start the executable unpacks the payload into a per-version cache. `--smoke` (or `go run ./core/release smoke <exe>`) runs the smoke test. `.github/workflows/build.yml` vets, tests, builds every target, smoke-tests the native ones and publishes releases on `v*` tags (which must match `package.json`'s version).

## Working in this repo

### Commands

```bash
npm start                 # go run ./core/studio-hub → http://localhost:8080, NATS on :4222
npm test                  # go vet ./... && go test ./... && the OGraf/lyrics workflow tests
npm run build:release     # release build for this machine + smoke test
npm run bench             # end-to-end benchmark: the Go hub with real browser clients
node --check <file>       # the only "compiler" for UI, extension and Node SDK files
```

### Verification

1. **Never use the user's live hub or its `data/`, `files/` and `nats/`.** Copy `public/`, `ext/`, `files/`, `sdk/` and `package.json` to a scratch directory and run the hub with `STUDIO_ROOT=<copy>` (its own `data/`, `files/`, `nats/` then live there), a spare `PORT` and a spare `NATS_PORT` (or `-1`). Do not touch whatever is on 8080 or 4222. Deleting `data/` once cost the user their saved state.
2. Point extension configs at copies of third-party folders (`../lenverse`, `../web-overlays`) when a test writes to them; the lyrics Setlist panel edits real LenVerse list files.
3. Drive the UI with headless Chrome over CDP and assert on DOM and KV state, not just screenshots. Check for zero console errors. Any NATS client can assert on bus and KV directly.
4. Core changes (`core/`) need a rebuild and hub restart; run them under `go build -race` at least once. UI and extension files hot-reload.
5. Run `go vet ./...` and `go test ./...` for Go, `node --check` over JS you touched, `python3 -m py_compile` for Python, and JSON files through a parser.

### Conventions

- **Respect the build boundary** (see Motivations). Go only in the core (`core/`) and the Go SDK; plain ESM and plain Python elsewhere, no transpile-only syntax.
- **Keep the layers separate.** Bus/KV in nats-server itself (configured in `natsserver.go`) and the official clients (`public/bus-client.js` and its modules wrap nats.js); manifests are read in `manifest.go` only (the hub), while browsers read the static `manifest.json` over HTTP and `ext.<id>` carries the live status, registry records are load facts (presentation is `public/registry.js`), process exit only updates `ext.<id>`, UI delivery is `ui.go`; extension lifecycle in `ext.go`/`runtime.go`/`supervisor.go`; HTTP in `httpserver.go`/`files.go`; UI composition in `layout-engine.js`/`shell.js`. Extensions use only the public contract (env, subjects, KV, SDK `ctx`).
- **Official NATS clients only.** nats.go in the core and the Go SDK, nats.js (vendored unmodified; update by replacing the folder) in the browser and the Node SDK, nats-py in Python. Do not write protocol code.
- **One implementation per concept, per language.** Subject rules exist twice, in `public/subject.js` (browser and Node) and `core/hub/subject.go`, kept identical (`subject_test.go` mirrors the JS cases). The presenter helper lives in `sdk/node`; `Supervisor` runs every backend. Extend these instead of copying.
- **The wire protocol is NATS.** Do not add a hub-specific protocol or a translating gateway; if a client needs something, it is a subject (a service for commands), a KV key, or (only for bootstrapping) `/api/info`. `public/bus-client.js` keeps its public API stable for panels and output pages.
- **Panels must not keep module-level state** (two instances can be mounted at once). The deliberate exception is per-page *sharing*: the OGraf selection (`ext/ograf/common.js`) so a source picked in Sources/Compositor shows in the Inspector. The **channel is per panel** (`ctx.state`), never shared: several Sources/Compositor/Preview panels may watch different channels at once.
- **Release resources on unmount** (`ctx.bus`/`ctx.kv` are scoped and auto-released; use `ctx.addDisposer` for the rest).
- **Choose the right channel:** high-rate or momentary → bus subject; needed by late joiners → KV; must survive restart → KV under the extension's own id prefix (opt momentary keys out with the manifest's `"ephemeral"`), or `ctx.files` for files people upload.
- **State is the source of truth; actions only change it.** A show-affecting control keeps its current value in KV; its button calls the action (`ctx.actions.run`) and the backend executes it, so every station and every panel instance converge on the same state. Panels render from that state, never from a local mirror. This is what lets a station that connects after the action see the same blackout, live item, translation or layer. Anything that changes what the audience sees must end in KV; panel-local `ctx.state` is only for view preferences.
- **Accessibility and keyboard:** menus are native popovers with keyboard support, and reorderable lists announce their changes. New controls should be reachable and operable by keyboard.
- **Live-state vocabulary:** red = on air, green = next up, blue = selection. In dense lists the state is color alone — a strong bar + tint on the row, no text badges (they distract while scanning); text labels are for single-item status displays only (the clock's ON AIR pill). Destructive controls fire on press-and-hold (`holdable()` in the UI kit, `hold: true` on header buttons); BLANK-type panic controls stay instant on purpose. Promote the control an operator presses all service (lyrics NEXT) and show its live keyboard hint.
- **Space must be earned:** anything that takes permanent panel space must pay for itself in live operations. Setup-time chrome — bus addresses, field descriptions, dev metrics — hides behind a menu, tooltip or toggle; per-field rows show label + control, nothing else. Panel names are one word (the panel menu already shows the extension as the group).
- **Docs:** update `README.md` when behavior, subjects, flags or APIs change, and `locales/*.json` (both languages) for any new text. Keep `AGENTS.md` for architecture and rationale, not feature lists.
- **Don't commit** `data/`, `nats/`, `dist/`, `node_modules/`, `core/payload/app.tar.gz`, built example binaries, user uploads under `files/` (only `files/ograf/graphics` is tracked), or secrets. Commit messages and PRs follow the attribution rules in the session instructions.

### Things that look odd but are deliberate

- Browsers connect to the NATS WebSocket port rather than through the hub's HTTP port: the pipe costs a second socket per delivery (measured 69 % vs 23 % CPU at 60k deliveries/s). A translating gateway was measured too and removed. Benchmark (`npm run bench`) before changing the path.
- The Bus Monitor hides `$`-subjects and JetStream acks by default: in NATS `>` also matches JetStream's API, advisories, KV writes and every KV watch delivery.
- The hub keeps no copy of KV: it reads the bucket when it needs a value, remembers which registry keys it wrote (the bucket is memory-only, so nothing is stale after a restart), and persistence follows a watcher, with one direct read of the persisted prefixes on shutdown.
- JS endpoints complete their own stats: nats.js services time only the synchronous part of a handler, and ours are async, so `services.js` adds the real processing time and errors to the endpoint's standard stats record when the work finishes. nats.js also cannot remove a single endpoint, so stopping one rebuilds the client's service (the new one starts before the old one stops).
- Vendored nats.js sits in an npm-style `public/vendor/node_modules` so its own bare imports resolve in Node unchanged and through the import map in browsers; the static server refuses `node_modules` everywhere else.
- The KV bucket is memory-only on purpose: `data/state.json` is the one persistence mechanism, and only chosen prefixes reach disk.
- Hot reload polls instead of using file-system events: identical on every OS, no descriptor per file, catches every editor's way of saving.
- Backends learn that the hub died from stdin EOF, which works on every OS without signals or parent-death tricks.
- Off-screen panels stay in the DOM — `hidden`, not destroyed — in the layout engine: it is what keeps VanJS bindings alive (VanJS garbage-collects bindings on detached nodes).
- `public/subject.js` is imported by Node code too; do not add browser-only or Node-only APIs to it.
- Source links are stored with the source key in `ograf.renderers.<id>.links`; OGraf watches presenter live records and applies them. Text clears when hidden unless the source has a `$visible` link (so graphics can animate out with their last text). OGraf auto-manages visibility for media-linked sources and selects only the source whose graphic kind matches the item. The Media panel itself never inspects those links.

## Related projects (sibling folders, not part of this repo)

- `../lenverse`: song library and setlists (`songs/`, `var/list/`), read and edited by the lyrics extension.
- `../web-overlays`: Bible data (`static/bible/`) used by the bible extension.
- `../SPX-GC`: source of most bundled OGraf graphics (`ASSETS/templates/ograf/`); the rest are the official EBU examples (`files/ograf/graphics/ebu-ograf/`, from <https://github.com/ebu/ograf>).
