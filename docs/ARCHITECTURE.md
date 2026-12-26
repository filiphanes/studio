# Architecture

The parts of Studio Hub, how they connect, and where their code is. Goals and rules are in [AGENTS.md](../AGENTS.md), the bus contract in [MESH.md](MESH.md), the extension and panel APIs in [extensions.md](extensions.md), each extension's keys in [reference/](reference/README.md).

```
 browsers (panels, output pages) ──Zenoh/WebSocket :10000─┐                  ┌─ Node backends (sdk/node/host.js, Zenoh/TCP)
 Zenoh tools, devices ─────────────Zenoh/TCP :7447────────┤  embedded        ├─ gst-host (Rust), dmx-host (C)
 other hubs (routers) ─────────────Zenoh/TCP :7447────────┘  Zenoh router    └─ any executable
                                                             + KV storages
 browsers ──HTTP :8080── UI files · /api/info · /files · /n/<id>/ (extensions' UI) · extension HTTP mounts
 curl, REST clients ──HTTP :8000── the Zenoh REST plugin (GET reads, POST queries such as set/<key>)
```

One hub process (`studio-agent`) holds the router, the state, the web server and the extension supervisor. It knows nothing about lyrics, graphics or video: all of that is extensions. It does not translate messages either, so every client talks Zenoh directly.

## Core: `core/src` (Rust)

The only part that is built, besides the two native engines.

| Files | What |
| --- | --- |
| `main.rs`, `config.rs`, `hub.rs` | flags and environment; wiring, start and shutdown |
| `router.rs`, `kv.rs`, `keyexpr.rs`, `payload.rs` | the embedded Zenoh router, one in-memory KV storage per state domain (the core's and each extension's), the hub's own handle on it |
| `persist.rs`, `cbor.rs`, `show.rs` | state saved to `data/state/` and restored; the show file |
| `ext.rs`, `manifest.rs`, `runtime.rs`, `supervisor.rs`, `launch.rs`, `watch.rs` | extensions: discovery, how a backend starts, restart with backoff, this machine's launch list, hot reload in dev mode |
| `catalog.rs`, `ui.rs` | the manifests and UI that stations load, from this hub or any other (`/n/<id>/…`) |
| `http.rs`, `files.rs`, `gone.rs`, `home.rs` | the web server; file storage at `/files` and between hubs; what was deleted from it; the app a release executable carries |
| `clock.rs`, `mdns.rs` | the show clock; `<name>.local`, on the hub that serves it |
| `services.rs`, `control.rs`, `events.rs`, `log.rs` | the hub's own services (`hub/…`), events, log |

`core/dev` holds the developer's commands (`cargo doctor`, `cargo engines`, `cargo ci`), and `core/release` is the release tool (`cargo rel`), which also gathers what a release is made of (Node.js in `node.rs`, the third-party notices in `licenses.rs`).

Every backend is started detached and outlives a crash of the hub, whose next run adopts it (MESH.md "Local launch"). State is written to disk within 20 ms and synced every 2 s, so a hub that crashes under the on-air engines leaves state that matches what they run.

## Extensions: `ext/<id>`

One folder each, described by a `manifest.json`. An extension can have a backend (Node or any executable), panels (`panels/*.js`), Inspector editors (`inspect-*.js`), output pages for OBS and vMix, commands, a schema for its keys, events, translations (`locales/`), factory layouts (`layouts/`, seeded once per show), HTTP mounts, and `contributes` entries that plug into other extensions. A JS backend gets its `ctx` from `sdk/node/host.js`: parameters, channels, commands, files and the presenter kit are each a module beside it.

[README.md](../README.md#extensions) lists the extensions. The hub reads a second folder too, `ext/` in its working folder, for [the user's own](extensions.md#your-own-extensions): an update replaces the bundled ones and leaves these alone.

## UI: `public/`

Plain ES2024 with [VanJS](https://vanjs.org), no build step. [importmap.json](../public/importmap.json) maps `@studio/*` to these modules, for backends too ([sdk/node/names.js](../sdk/node/names.js)).

| Files | What |
| --- | --- |
| `shell.js`, `layout-engine.js`, `problems.js`, `presence.js` | system bar, layouts and their URLs; tiling and docking on a split tree; the ⚠ list; who is connected |
| `panel-ctx.js`, `panel-page.js` (`panel.html`) | the `ctx` each panel receives; one panel as a page |
| `bus-client.js`, `kv.js`, `services.js`, `keyexpr.js`, `codes.js`, `revision.js`, `payload.js`, `qos.js` | the bus and KV client, shared with the Node SDK |
| `other-hubs.js` | a page whose hub is gone opens on another one |
| `zenoh-native/` | our Zenoh client: the wire protocol in plain JavaScript |
| `extensions.js`, `commands.js`, `undo.js`, `i18n.js`, `schemas.js` | the catalog of what extensions offer; the command registry and keys; what a page can undo; translations |
| `ui-kit.js`, `table.js`, `schema-form.js`, `color-picker.js`, `icons.js`, `styles.css` | controls, tables and forms built from schemas |
| `presenter.js`, `media-*.js`, `sequence.js`, `m3u.js`, `rundown-format.js`, `param-links.js`, `link.js` | pieces that extensions share |

## How extensions connect

- **Through state.** Any client can watch any key and ask its owner to change it. The Rundown replays parameters and commands of every extension, so a new parameter can be used in a cue as soon as it exists.
- **Contribution points** are declared in manifests, never registered at runtime: `rundown.cue` (items in the cue editor's Add menu), `rundown.import` (whole lists), `rundown.check` (what to check before a show), `shell.inspector` (editors for kinds of selection), `shell.inUse` (who uses a record).
- **Links.** A field of an OGraf source can follow any KV key (`"media/program/live#file"`), so whoever owns a value never needs to know about OGraf. Any other parameter follows a value through a Logic rule.
- **Host panels.** The Inspector edits the current selection, with a contributed editor or a form built from the schema. All Channels lists every channel of every extension.
- **Shared kits.** Lyrics and Bible are presenters: they share `sdk/node/presenter.js` and `public/presenter.js`.

## Live video

**playout** (Node) holds what operators set: inputs, layers, takes, transitions, tally, audio, outputs. From that it derives records for one engine node (`<node>` is `main` unless `config/playout/node` names another):

- `gst/<node>/producer/*`: a pipeline per source;
- `gst/<node>/channel/*`: a mixer per channel, whose layer branches come and go while it runs;
- `gst/<node>/consumer/*`: a pipeline per output, or a screen window;
- `gst/<node>/capture/*`: audio devices recorded by track.
- `gst/<node>/sampler/*`: the colors of areas of a picture, sent straight to the lights that follow it.

**gst** is the Rust engine ([ext/gst/engine/](../ext/gst/engine/)) that makes each record a GStreamer pipeline of its own and reports back: status, meters, loudness, WHEP previews and RTSP mounts. It can run on another machine, also as an operating-system service. Playout never controls GStreamer directly, and a take changes one runtime record.

**dmx** works the same way for light, in one process: panels and cues set its parameters, and the C engine renders them to Art-Net and sACN.
