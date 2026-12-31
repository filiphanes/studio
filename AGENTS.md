# AGENTS.md

What Studio is for, and the rules that keep it coherent. Read this before changing anything. Where it disagrees with the code about *what exists*, trust the code.

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the parts, how they connect, and where their code is.
- [docs/MESH.md](docs/MESH.md): the bus contract, and several machines as one show.
- [docs/extensions.md](docs/extensions.md): the extension and panel APIs.
- `ext/<id>/README.md`: one extension. Its keys, commands and events: [docs/reference/](docs/reference/README.md).
- A module's header comment: its mechanism in detail.

## The goal

Studio can run a whole live venue by itself: sound, screens, stream and light, from one shared state and one cue list. Each part also works beside what a venue already has: graphics as a source in OBS or vMix, cues from QLab over OSC, any mixing desk, any Art-Net or sACN light. A venue can start with one part and add the rest.

**What the audience sees is a function of state and show time.**

**Decided.** Don't reopen these without a new reason:

- **Playout and gst** are the switcher, compositor and player for live video. They can do the work of OBS, vMix and CasparCG, on macOS, Windows and Linux. Cameras go to screens in the room as well as to streams, so judge a change by the delay from camera to screen.
- **OGraf in a browser** stays: the light version of graphics, and a source for OBS, vMix, CasparCG or playout.
- **Audio** is one extension with a driver for each desk, never an extension for one make. It does the work of Mixing Station.
- **Lighting** has one owner of the show's keys. An ESP32 will run the whole engine for its own 1 to 4 universes, since Wi-Fi drops, so the engine stays in C and reads no show files; `dmx-files` stays an extension of its own.
- **The Rundown** is the show's one list, modelled on QLab. Whatever has an order becomes cues and groups there, not a new panel.
- **Logic** is a visual builder that converts values, not a place to write code.
- **The recorder** keeps a journal of how people switch lyrics, so that a program can do it later. It will have to listen: musicians don't play to a click.
- **Chat** is for operators without an intercom, so its messages pop up.
- **A show has** several operators, some far away, and several output nodes. The mesh gets smaller only when something else gives the same redundancy.

**Wanted, not built:** [access control](docs/MESH.md#isolation-and-access), a [spare video machine](docs/MESH.md#11-output-nodes), [remote operators](docs/MESH.md#remote-operators), [lighting on an ESP32](docs/MESH.md#output-nodes), [mixer v2](ext/playout/README.md#not-yet), cameras recorded by track, automatic lyrics.

## Principles

1. **A small, stable core; no build anywhere else.** The Rust core changes rarely and ships as one binary. What people edit at a show (`public/`, `ext/`, `sdk/`) is plain ES2024 and Node ESM that runs as written: no toolchain may break on Sunday morning.
2. **Crash isolation, in any language.** Each backend is its own supervised process, so a crashing video engine cannot take the lyrics off screen. Panels have error boundaries for the same reason.
3. **Zenoh is the only protocol, and everyone speaks it directly.** The hub translates nothing.
4. **Layouts are data.** Panels compose into `layout/<id>` records with their own URLs, shared by every station.
5. **Extensions are the unit of everything,** declared by a manifest. The core knows nothing about lyrics, graphics or video.
6. **Don't hurt a live show.** Nothing depends on the internet at show time. What is on air outlives the control plane. Fast ephemeral data never touches disk, and a publish a slow link cannot take is dropped, not queued. Nothing restarts because a file was saved: hot reload is dev mode, off by default.

## State

| It is… | Use | Example |
| --- | --- | --- |
| a change of state | a **parameter**: a key only its owner writes. Any client asks with a `set/<key>` request (`kv.put`), and every applied request is a take | `lyrics/index` |
| a value for as long as something lasts | a **playback**: it covers what is there, and that comes back ([docs/MESH.md](docs/MESH.md#held-values)) | a cue that takes the music down |
| a value the owner derives | a **read-only property** (`readOnly` in the schema) | `lyrics/live` |
| a unit operators create | a **channel** record `channel/<ext>/<id>` | media channels, OGraf renderers, desks |
| a relative or compound change | a **command**: a query on `<ext>/@command/<id>`, declared in the manifest, served by the backend | NEXT, BLACKOUT |
| something that happened | an **event** `event/<origin>/<name>` | `event/playout/input` |
| a high-rate stream nobody needs later | a bus key with an `@` chunk, never stored | `playout/<c>/@meter` |
| a read or an owner's operation for a panel | a queryable `<ext>/@<op>` | `lyrics/@search` |
| something offered to another extension | a `"contributes"` entry in the manifest | `rundown.cue` items |

- **State is the source of truth; commands only change it.** Whatever changes what the audience sees ends in KV, so a station that connects later sees the same. Panels render from KV, never from a mirror of their own. `ctx.state` holds only how a panel looks at the show (its channel, its view). It is part of the layout, so every station shares it, and that is meant.
- **The key is the unit of atomic change.** Values that change together are one record; everything else has its own key. Edit part of a record with `kv.put(…, { merge: true })`, part of a document with `kv.edit`; there is no compare-and-set.
- **One writer per key.** Only the owner writes `<ext>/…` and `channel/<ext>/…`. It validates each request, applies it, writes and replies, or refuses with a code of `public/codes.js` and writes nothing. `held/<key>` belongs to the owner of `<key>`, `playback/<ext>/…` to who starts it. Documents (`layout`, `keymap`, `config`, `timer`, `palette`, `ext`) are put directly, and the last write wins. Never write another node's key with `kv.write`.
- **A failed read is not an empty one.** `kv.fetch` rejects when the hub does not answer. Never catch that and go on as if nothing were there: what is written next goes over what is.
- **What is meant to go back is held, not set and set again.** `"hold"` in the manifest lets cues and rules do it, and the SDK does the rest. Never keep an "old value" to restore in an extension.
- **A fault is found before GO.** A parameter that can name something missing (a file, a channel, a graphic) refuses it in the `check` of `ctx.params.on`; a fault of a machine or device is a `rundown.check` contribution. The Rundown's show check asks for both.
- **A key is state** unless it has an `@` chunk or a bus root (`set/`, `event/`, `svc/`, `hub/`…). Watch a domain (`lyrics/**`), never `**`.
- **The manifest schema is the declaration.** Requests are checked against it, a key it does not have is refused, and forms, the Inspector and the cue editor are built from it. Never hard-code a record's shape in a panel when the extension can declare it.
- **Nothing declared is copied into KV.** Panels, commands, outputs and contributions come from the manifest, and what runs comes from liveliness tokens, so a crash or a disable leaves nothing stale.
- **The hub persists; extensions write no state files.** Every key of an extension is saved unless its schema says `"persist": false`. Never persist high-rate data: faders use `kv.put(…, { latest: true })` (the latest wins), meters are streams.
- **An edit can be undone, operating cannot.** A property that people prepare (a cue, a fixture, a rule) has `"undo": true` in the manifest, and panels do nothing else for it; a request that edits a file replies with its `undo`; what goes on air never has either ([docs/extensions.md](docs/extensions.md#undo)).
- **Revisions are strings:** compare them with `newerRevision`, never with `<`.
- **Bus messages and KV changes have no order between them:** await your own write before a reply that depends on it.
- **Times are show time** (`bus.now()`), never a machine's own clock.

## Several machines

Hubs (agents) with the same `--namespace` are one show, and every domain is replicated between them.

- **One instance of a Node extension leads, the others stand by.** Never write state from code that runs before `activate`. What belongs to each machine (browser windows, OSC, MIDI) declares `"instances": "agent"` and owns only `<id>/<agent>/…`.
- **Output nodes have addresses,** `gst/<node>/…`, and obey only the owner's leader. Code names keys node-relative and maps them at its edge (`ext/playout/node.js`, the engine's `kv::Bus`).
- **A liveliness token is the only sign that something runs.** Keep no pid files. A twin that finds the token held never writes.
- **A backend outlives its agent.** Only `ext/<id>/@shutdown` with its pid and agent, or SIGTERM, stops it; stdin is no lifeline. When a new agent appears, the active instance writes all it owns again.
- **A message for one process names it,** since every machine hears every put.
- **A status record is one agent's word,** and counts only while that agent is up: read them merged, with `extensionStatus` or `public/agent-records.js`.
- **Where a backend runs is the machine's launch list** (`config/agent/<name>`), never a check in the extension.
- **A file the next leader needs is in `files.library`** (the manifest), and is written, renamed and deleted through `ctx.files`, never with `node:fs`: the other machines hear of it only that way.
- **A browser storage key starts with `studio.`:** those go along when a page moves to another hub.
- **A remote site (`--site`) holds operators only:** no clock, no backends, no extension domains.
- After touching the router, persistence, the clock, the catalog or the host's lifecycle, run the two-hub tests: `test/mesh.test.mjs`, `leadership`, `takeover`, `clock-election`.

## Extensions

- **Use only the public contract:** env, keys, KV and the SDK `ctx`. Stations read manifests from the catalog (`catalog/<id>`) and load UI through `/n/<id>/…`; nothing reads an extension's folder over HTTP.
- **Panels reach backends over Zenoh.** An HTTP mount is only for an outside HTTP standard: the OGraf Server API, WHEP, MCP.
- **A new kind of thing one extension offers another is a contribution point,** not a core change.
- **Whatever puts a live record on screen uses the presenter kit** (`sdk/node/presenter.js`, `public/presenter.js`).
- **Policy belongs in the hub,** never only in a panel (for example which files others may rename).

## Code

- **No build step, no `.ts`, no dependency that needs one** outside the core and the native engines (`ext/gst/engine`, `ext/dmx/engine`). `node --check` is the only "compiler" for JS.
- **Vendored code stays unmodified:** VanJS in `public/vendor/`, three.js in `ext/dmx/vendor/`, RtMidi's binaries in `ext/midi/vendor/`. `public/zenoh-native` is ours and speaks the Zenoh 1.10 wire protocol: on a Zenoh update, run `test/native-zenoh.test.mjs` against the new router.
- **Whatever comes from others has an entry in `REUSE.toml`,** in the same change, under a licence that GPL-3.0 code may contain (`ALLOWED` in `core/release/src/licenses.rs`). What a build only needs is downloaded against a pinned checksum into a `.deps/` folder that git ignores (zenoh-pico, yyjson, Node.js), never committed. What may not be passed on stays out of git, and git-ignored files never ship. A test and the release build check this.
- **One implementation per concept, per language.** Key expressions exist twice, kept identical: `public/keyexpr.js` and `core/src/keyexpr.rs`. The link grammar is `public/link.js`. Extend these, never copy them.
- **No hub-specific protocol, no translating gateway.** What a client needs is a key, a queryable or, for bootstrapping only, `/api/info`. Keep the public API of `public/bus-client.js` stable.
- **No migrations or compatibility shims, for now.** A changed key, format, id or URL changes everywhere; reset `data/state/` instead of converting it. The exception is `ext/rundown/address.js`, because rundown files are user content.
- **No partial authentication.** The hub assumes a trusted LAN until access control is built for all of it.
- **Panels keep no module-level state:** one panel can be mounted twice. The channel is per panel (`ctx.state`), the selection per layout (`ctx.selection`), kept by the browser tab over a reload, never in KV.
- **Release resources on unmount.** `ctx.bus` and `ctx.kv` are scoped; use `ctx.addDisposer` for the rest.

## UI

- **Controls go in the pane header** (`ctx.header.add…`), not in toolbar rows. Left to right: context selects, back, filters and search, readouts, view toggles, a spacer, transport (prev, next, GO), off-air (blank, stop, clear), utilities, destructive last.
- **One header control per choice.** Don't put several choices under one menu while the bar has room.
- **Red is on air, green is next, blue is selection.** In dense lists the state is a bar and tint on the row, without text badges. A status light shows health only.
- **Destructive controls ask for a second click** (`confirm: true`, `confirmable()`). BLANK and other panic controls act at once. Never `confirm()`, `prompt()` or a modal dialog (the command palette is the only one): edit in place (`inlineEdit`, `promptPopover`).
- **Panels call commands** (`ctx.commands.run(id, arg)`), never carry them out. Whatever an operator might want is a declared command.
- **Look:** square controls, 1px gaps and hairlines, no shadows or gradients, one blue accent and the live colors on a graphite ramp. Icons only from `public/icons.js`.
- **Space must be earned** in live operation. Setup hides behind a menu, tooltip or toggle. A panel's name is one word where one is enough.
- **Everything works by keyboard.** Menus are native popovers, secondary actions are context menus (`contextMenu`).
- **Every visible string goes through `t()`** and exists in `en` and `sk`. A declaration's title is its manifest path (`commands.<id>`, `panels.<id>`) in the extension's own catalog.
- **Prefer native web APIs** (popover, anchor positioning, `moveBefore`, view transitions), with a fallback where support is not baseline.

`test/ui-conventions.test.mjs` checks what can be checked without a browser.

## Docs

- **Write what is, not what was;** git keeps the history. Replace a sentence rather than adding another beside it.
- **Every fact has one home,** and other places link to it: README.md for installing and running, the files at the top of this page for the rest.
- **Operator text is for whoever sets the show up:** setup, limits, and behaviour that surprises. Don't describe buttons; a panel explains itself.
- `docs/reference/` is generated: run `node docs/reference.mjs` after changing a manifest, and never write tables of keys or commands by hand.
- Code comments cite sections of `docs/MESH.md` by name, so rename them together.
- Update the docs and both catalogs in the same change as the behaviour.

## Working here

```bash
cargo doctor                                             # what this machine has and lacks
cargo engines                                            # the native engines (dmx, gst; gst/page only when named)
cargo hub                                                # the hub from this checkout (dev mode) → http://localhost:8080
cargo dist                                               # dist/studio-agent, which the Node tests start
cargo ci                                                 # every check below, except the release build
cargo test --release --workspace --manifest-path core/Cargo.toml   # core and release tool (a debug build fills core/target twice)
node test/run.mjs                                        # UI and extensions (after cargo dist; HUB_BIN overrides)
node docs/reference.mjs                                  # regenerate docs/reference (--check verifies)
cargo rel --targets host --smoke                         # release build + smoke test
```

- **Verify in the real UI:** drive headless Brave or Chrome over CDP, assert on the DOM and KV, and expect no console errors. Any Zenoh client (`z_get`, `z_sub`, REST) can check the bus.
- **After a core change,** run `cargo dist`, restart, and run the core's tests. UI and extension files hot-reload in dev mode.
- **`data/` is a running show's state:** edit it only when asked.
- **Don't commit** `data/`, `dist/`, `node_modules/`, `core/payload/app.tar.gz`, built engines, downloads (`.deps/`), uploads under `files/`, or secrets.
