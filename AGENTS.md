# AGENTS.md

The rules that keep Studio Hub coherent, and why. Read this before changing anything.

**Where else to look:**
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the one-page overview.
- [docs/extensions.md](docs/extensions.md): the extension and panel APIs.
- `ext/<id>/README.md`: one extension's design and operator guide.
- [docs/reference/](docs/reference/README.md): every extension's keys, commands and events, generated from its manifest.
- The header comment of each module: the mechanism in detail.

When this file and the code disagree about *what exists*, trust the code.

## What this is

A show-control hub for live productions on a LAN: church services, small studios, event rooms. One hub process runs a Zenoh router (bus plus KV storage), the HTTP server and the extension process manager. Several operators open its web UI at once, each with their own panels. All show logic lives in **extensions**; the core knows nothing about lyrics, graphics or video.

## Motivations

1. **A small, stable core; zero build everywhere else.** The Rust core (`core/src`) changes rarely and ships as one binary. Everything people edit at a show (`public/`, `ext/`, `sdk/`) is plain ES2024 or Node ESM that runs as written. Show machines are not dev machines: there must be no toolchain to break on Sunday morning.
2. **Crash isolation, in any language.** Each backend is its own supervised process, Node or a compiled binary, so a crashing video engine cannot take the lyrics off screen. Panels have error boundaries for the same reason.
3. **Zenoh is the only protocol, and everyone speaks it directly.** Browsers (WebSocket), backends (TCP), devices, the Zenoh tools and other hubs are plain Zenoh clients. The hub translates nothing.
4. **A distributed, per-role UI.** The UI is panels composed into layouts. Layouts are data (`layout/<id>` in KV) with their own URLs, shared by every station.
5. **Extensions are the unit of everything.** An extension's manifest declares its backend, panels, output pages, commands, schema, translations, files and HTTP mounts.
6. **Don't hurt a live show.**
   - Fast ephemeral data never touches disk.
   - A publish a slow link cannot take is dropped, not queued.
   - Nothing depends on the internet at show time.
   - What is on air outlives the control plane: every backend keeps running when its agent dies, and the agent's next run adopts it (local launch).
   - Nothing restarts because a file was saved: hot reload is dev mode, off by default.

## Repository map

```
core/src/        the hub (Rust): router.rs (Zenoh router + a KV storage per domain), kv.rs, persist.rs (data/state/*.cbor),
                 ext.rs + manifest.rs + runtime.rs + supervisor.rs (extensions), catalog.rs (catalog/<id>, admission),
                 http.rs + files.rs + ui.rs (the /n/ gateway), control.rs
core/release/    the release tool (cargo rel): payload, per-target builds, smoke test, Homebrew formula
core/spike/      the Zenoh measurements behind docs/MESH.md (cargo spike); its own crate, not shipped
sdk/node/        host.js runs a JS backend: ctx.params/channels/commands/files/presenter over the bus client;
                 describe.js serves its self-description (<id>/@info, @manifest, @ui/**, node/<id>/<instance>)
                 osc.js: OSC packets (ext/osc, the X32 driver of ext/audio); pace.js: thins out faders (osc, midi)
public/          the browser (no build; importmap.json maps @studio/*): shell.js, layout-engine.js, panel-ctx.js,
                 bus-client.js + kv.js + services.js, zenoh-native/ (our Zenoh client, shared with Node),
                 schema-registry.js + schema-form.js, ui-kit.js, table.js, icons.js, i18n.js, locales/
ext/<id>/        manifest.json, backend.js, panels/<id>.js, inspect/, locales/, test/, README.md
                 shell lyrics bible ograf media rundown recorder logic osc midi chat browser-windows playout gst dmx audio
ext/gst/engine/  the GStreamer engine (Rust)      ext/dmx/engine/  the lighting engine (C, zenoh-pico)
files/           file storage root; tracked: files/ograf/graphics, files/ograf/paper-shaders
data/            runtime state (gitignored); edit only when asked
docs/            ARCHITECTURE.md, extensions.md, BENCHMARKS.md, reference/ (generated)
```

## The state model

The studio is stateful. Choose the right channel for each thing:

| It is… | Use | Example |
| --- | --- | --- |
| a change of state | a **parameter**: KV key under the owner's id that only the owner writes; any client asks with a `set/<key>` request (`kv.put`), and every applied request is a take | `lyrics/index`, `media/main/file` |
| a value the owner derives | a **read-only property** (`readOnly` in the schema); only the owner writes it | `lyrics/live` |
| a unit operators create | a **channel** record `channel/<ext>/<id>` | media channels, OGraf renderers |
| a relative or compound change | a **command**: a query on `<ext>/@command/<id>`, declared in the manifest, served by the backend | NEXT, BLACKOUT |
| something that happened | an **event** `event/<origin>/<name>` `{ level, message?, code?, address?, data?, time }` | `event/bible/error` |
| a high-rate stream nobody needs later | a bus key with an `@` chunk (never stored) | `playout/<c>/@meter` |
| a read or owner operation for a panel | a queryable `<ext>/@<op>` | `lyrics/@search` |
| something offered to another extension | a `"contributes"` entry in the manifest | `rundown.cue` items |

Rules:

- **State is the source of truth; commands only change it.** Anything that changes what the audience sees must end in KV, so a station that connects later sees the same state. Panels render from KV, never from a local mirror. Panel-local `ctx.state` is for view preferences only.
- **The key is the unit of atomic change.** Values that must change together form one record; everything else gets its own key. Never pack an extension's state into one key. A client that edits part of a record sends that part with `kv.put(…, { merge: true })`, and the owner merges it into the value it holds; there is no compare-and-set.
- **One writer per key.** `<ext>/…` and `channel/<ext>/…` are written only by the owner's session; everyone else sends `set/<key>` and the owner validates, applies, writes and replies `{ ok, value, revision }`, or refuses with a code of `public/codes.js` (`invalid`, `read-only`, `exists`, …; `offline` when nobody serves the key). Every accepted set is a write, the same value again too. A refusal is the reply: nothing is written and nothing needs restoring. Documents (`layout`, `keymap`, `config`, `timer`, `palette`, `ext`) are put directly, last write wins. Never write another node's key with `kv.write`.
- **A fault is found before GO.** A parameter that can name something missing (a file, a channel, a graphic) refuses it in the `check` of `ctx.params.on`, which changes nothing, so the Rundown's show check finds it in every cue. A fault of a machine or a device is a `rundown.check` contribution.
- **A key is state unless it says otherwise.** A key with a verbatim `@` chunk (services, commands, streams) or under a bus root (`set/`, `event/`, `svc/`, `hub/`…) is never stored; every other key is stored as it is by its domain's storage (each core root, each extension id). Never watch or get `**`: name a domain (`lyrics/**`).
- **The manifest schema is the declaration.** The owner's SDK coerces, clamps and refuses requests against it (its own writes too), and forms, the Inspector and the cue editor are built from it. Never hard-code a record shape in a panel when the extension can declare it.
- **Nothing declared is copied into KV.** Panels, commands, outputs and contributions come from the manifest; liveness comes from liveliness tokens (`svc/<id>/<zid>`). A crash or a disable leaves nothing stale to clean up. No runtime registries in KV.
- **One persistence mechanism.** KV under core prefixes and each extension's own id prefix is saved to `data/state/` within 20 ms, each entry with its write's timestamp (restored with it), deletions as tombstones until `--retention` ends. Extensions write no state files of their own. Opt momentary keys out with `"persist": false`. Never persist high-rate data: faders use `kv.set` (latest-wins), meters are bus keys.
- **Revisions are strings.** Compare them with `newerRevision` (`public/revision.js`), never with `<`.
- **Bus samples and KV changes are not ordered relative to each other.** A backend that must have a KV change seen before its reply awaits its own write (`params.set`) first.
- **Time origins are show time** (`bus.now()`, the elected clock's `clock/time`), never a machine's own clock.

## The show mesh

Several hubs (agents) with the same `--namespace` are one show ([docs/MESH.md](docs/MESH.md) has the design and what is still open). Rules that hold now:

- **Every domain is replicated** (`--no-replicate` turns it off). Each core root and each extension id is its own storage; placement (`config/domain/<id>`) limits where an admitted node's domain is stored. A key written anywhere ends in every replica; a restart restores saved keys with their original timestamps, so a newer value elsewhere wins.
- **One instance of a Node extension runs per show.** The Node host elects it (`lead/<id>/<rank>/<zid>`, lowest `--rank`, then zid) and keeps the others on standby; never write state from code that runs before `activate`. The leader's set requests carry `lead=<zid>`, and output nodes (gst) refuse requests from anyone else.
- **Output nodes have addresses.** A gst engine's keys are `gst/<node>/…` (`STUDIO_GST_NODE`, else `config.node`, set per machine in `config/agent/<name>`; default `main`); code names them node-relative (`gst/producer/<id>`) and maps at its edge (`ext/playout/node.js`, the engine's `kv::Bus`). Two engines never share a node name: each holds `lead/gst/<node>/<rank>/<zid>`, and the second stays inert.
- **Extensions describe themselves.** Stations read `catalog/<id>` and load UI through `/n/<id>/…`; nothing reads an extension folder over HTTP.
- **A token is the only "already running" signal.** An agent adopts a backend by its run token (`run/<agent>/<id>/<pid>`) and keeps no pid files; a twin found by its token stays inert or stands by, never writes.
- **A message for one process names it.** A put every instance hears (`ext/<id>/@shutdown`) carries `{ pid, agent }`; never send a bare signal key that several machines act on.
- **What an agent sees of its own processes is its own record.** Status records are `ext/<id>/<agent>`, one per agent; readers merge them (`extensionStatus` in `public/extensions.js`), and no reader trusts one agent's record to speak for the show. A record names its agent's session (`zid`) and counts only while `svc/studio-agent/<zid>` is up (`public/agent-records.js`, gst's `owner.rs`); the agents that remain delete a departed agent's records.
- **Where a backend runs is the machine's launch list** (`config/agent/<name>`: `launch`, `skip`, and `config` over the manifest's per extension; core/src/launch.rs), never a check in the extension. `config/ext/<id>` says whether it is on in the show. Left out, it is `elsewhere` in that agent's record, and `elsewhere`, like `remote`, says nothing about the extension to any reader.
- **A remote site holds operators only** (`--site`): no clock, no backends, no extension domains.
- **The mesh tests take two hubs** (`test/mesh.test.mjs`, `test/leadership.test.mjs`, `test/clock-election.test.mjs`): run them after touching the router, persistence, the clock, the catalog or the host's lifecycle.

## Extensions

- **Use only the public contract:** env, keys, KV and the SDK `ctx`. Manifests are read only by `manifest.rs` (an agent's installed folders) and `sdk/node/describe.js` (a node describing itself on `<id>/@info|@manifest|@ui`); stations read the resolved manifest from the catalog (`catalog/<id>`) and load UI files through the gateway (`/n/<id>/…`).
- **Panels reach backends over Zenoh**, never through the hub's HTTP port. Extension HTTP mounts exist only for external HTTP standards (the OGraf Server API).
- **Contribution points** are the general mechanism between extensions. A new kind of thing one extension offers another is a new point, not a core change.
- **The presenter kit** (`sdk/node/presenter.js`, `public/presenter.js`) is the pattern for anything that puts a live record on screen. Reuse it instead of reimplementing it.
- **A backend outlives its agent.** It holds `run/<agent>/<id>/<pid>` from its start and stops only when a put on `ext/<id>/@shutdown` names it (or on SIGTERM); stdin is not a lifeline. Its activated instance writes everything it owns again when a new agent appears; a standby writes nothing.
- **Policy belongs in the hub, never only in a panel** (for example which files others may rename or delete).

## Code rules

- **No build step, no `.ts`, no dependency that needs one** outside the core (with its release tool and `core/spike`) and the native engines (`ext/gst/engine`, `ext/dmx/engine`). `node --check` is the only "compiler" for JS.
- **Vendored code stays unmodified.** VanJS is vendored in `public/vendor/`, three.js in `ext/dmx/vendor/` (the Stage panel's, loaded only by it), RtMidi's prebuilt binaries in `ext/midi/vendor/`. The Zenoh client in `public/zenoh-native` is ours and speaks the Zenoh 1.10 wire protocol. On a Zenoh update, run `test/native-zenoh.test.mjs` against the new router.
- **One implementation per concept, per language.** Key expressions exist twice, kept identical: `public/keyexpr.js` and `core/src/keyexpr.rs`. The link grammar is `public/link.js`. Extend these instead of copying them.
- **Do not add a hub-specific protocol or a translating gateway.** If a client needs something, it is a key, a queryable, a KV key, or (for bootstrapping only) `/api/info`. Keep `public/bus-client.js`'s public API stable.
- **No migrations or compatibility shims (for now).** When a key, format, id or URL changes, change it everywhere and delete the old one; reset `data/state/` instead of converting. The one exception is `ext/rundown/address.js`: rundown files are user content.
- **No partial authentication.** The hub assumes a trusted LAN. If auth is needed, it is designed for the whole hub.
- **Panels keep no module-level state:** two instances can be mounted at once. The channel is per panel (`ctx.state`); the selection is per layout (`ctx.selection`), never in KV.
- **Release resources on unmount.** `ctx.bus` and `ctx.kv` are scoped; use `ctx.addDisposer` for the rest.

## UI rules

- **Header controls, not toolbar rows** (`ctx.header.add…`). Left to right: context selects, back, filters/search, readouts, view toggles, a spacer, transport (prev/next, play/GO), off-air (blank/stop/clear), utilities, destructive last.
- **Live-state colours:** red is on air, green is next, blue is selection. In dense lists the state is a bar and tint on the row, with no text badges. A status light shows health only.
- **Destructive controls hold** (`hold: true`, `holdable()`). BLANK-type panic controls stay instant. Never `confirm()`, `prompt()` or modal dialogs: edit in place (`inlineEdit`, `promptPopover`).
- **Panels call commands** (`ctx.commands.run(id, arg)`) and never execute them. Every capability an operator might want is a command, declared in the manifest.
- **Visual language:** square controls, 1px gaps and hairlines, no shadows or gradients. One blue accent plus the live colours on a graphite ramp. Icons only from `public/icons.js`.
- **Space must be earned.** Permanent panel space pays for itself in live operation. Setup detail hides behind a menu, tooltip or toggle. Panel names are one word.
- **Accessibility:** menus are native popovers, secondary actions are context menus (`contextMenu`), and everything is keyboard operable.
- **i18n:** every user-visible string goes through `t()` and exists in both `en` and `sk`. Titles of declarations are their manifest path (`commands.<id>`, `panels.<id>`) in the extension's own catalog.
- **Prefer native web platform APIs** (popover, anchor positioning, `moveBefore`, view transitions), with a fallback where support is not baseline.

`test/ui-conventions.test.mjs` checks the rules a reader can check without a browser.

## Docs

- `README.md` is the user guide. `docs/extensions.md` is the extension author's guide. `ext/<id>/README.md` holds an extension's design and operator detail.
- `docs/reference/<id>.md` is generated by `node docs/reference.mjs` and checked by a test. Never write key, command or event tables by hand.
- This file holds rules and their reasons, not feature lists or mechanisms. A mechanism is documented in its module's header comment.
- Update the docs and both locale catalogs in the same change as the behaviour.

## Working in this repo

```bash
cargo hub                                                # the hub from this checkout (dev mode) → http://localhost:8080
cargo dist                                               # dist/studio-agent, which the Node tests start
cargo test --release --workspace --manifest-path core/Cargo.toml   # core and release tool (always --release: a debug build fills core/target with a second set of dependencies)
node --test test ext/*/test                              # UI and extension tests (after cargo dist; HUB_BIN overrides)
node docs/reference.mjs                                  # regenerate docs/reference (--check verifies)
cargo rel --targets host --smoke                         # release build + smoke test
```

- **Verify in the real UI:** drive headless Brave or Chrome over CDP, assert on DOM and KV state, and expect zero console errors. Any Zenoh client (`z_get`, `z_sub`, REST) can assert on the bus and KV directly.
- **After a core change,** rebuild and restart (`cargo dist`), then run the core's tests (above). UI and extension files hot-reload in dev mode.
- **Don't commit** `data/`, `dist/`, `node_modules/`, `core/payload/app.tar.gz`, built engine binaries, user uploads under `files/`, or secrets.
