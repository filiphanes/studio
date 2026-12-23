# Architecture summary

A one-page overview of Studio Hub. [AGENTS.md](../AGENTS.md) holds the rules and their reasons, [extensions.md](extensions.md) the extension and panel APIs, [README.md](../README.md) the user guide and flags, and [reference/](reference/README.md) every extension's keys.

## What it is

Studio Hub is a show-control hub for live productions on a local network, such as church services, small studios and event rooms. One hub process runs on the LAN. Several operators open its web UI at the same time, and each arranges their own panels. All the show logic lives in **extensions**. The core knows nothing about lyrics, graphics or video.

## The three layers

```
 browsers (panels, output pages) ──Zenoh/WebSocket :10000────────────────┐                  ┌─ Node backends (sdk/node/host.js, Zenoh/TCP)
 Zenoh tools, devices, other tools ──Zenoh/TCP :7447─────────────────────┤  embedded        ├─ Rust gst-host engine
 other hubs (routers) ──────────────Zenoh/TCP :7447──────────────────────┘  Zenoh router    └─ any executable
                                                              + KV storage
 browsers ──HTTP :8080── Rust hub: UI files · /api/info · /files · extension HTTP mounts · process supervisor
 curl, REST clients ──HTTP :8000── the Zenoh REST plugin (GET reads, POST queries such as set/<key>)
```

1. **Core** ([core/src/](../core/src/), Rust): small and stable, and the only part that gets built (`cargo dist`). It contains:
   - an embedded Zenoh router, with in-memory KV storages (one per state domain: the core's, and one per extension added when it is discovered) and an optional REST API;
   - the HTTP server for UI files, `/api/info` and `/files`;
   - the extension manager, which discovers manifests, hot-reloads changes in dev mode and supervises backends with backoff (every backend is started detached and outlives an agent crash; the agent's next run adopts it by its run token `run/<agent>/<id>/<pid>`);
   - the show file (`hub/show/export`, `hub/show/import`): the saved key space as one JSON document;
   - the catalog (`catalog/<id>`): the resolved manifest and UI fingerprint of every installed extension and every admitted node, which stations load panels from through the gateway (`/n/<id>/…`); a node discovered on the mesh waits as pending until an operator admits it;
   - persistence to `data/state/` (one CBOR file per extension plus `core.cbor`; each entry with its write's timestamp, deletions as tombstones for the retention window).

   The core does not translate messages. Every client talks Zenoh directly.
2. **Extensions** ([ext/](../ext/)): one folder each, described by a `manifest.json`. An extension can have:
   - a backend: a supervised process, either Node or any executable;
   - panels in `panels/*.js`, which are plain ES modules;
   - output pages, used as OBS/vMix browser sources;
   - commands, a schema for its KV properties, events, translations in `locales/`, factory layouts in `layouts/` (the shell seeds them into `layout/<id>` once per show), HTTP mounts, and `contributes` entries that plug into other extensions.
3. **UI** ([public/](../public/)): plain ES2024 with no build step. [importmap.json](../public/importmap.json) maps `@studio/*` and VanJS. The main pieces:
   - [layout-engine.js](../public/layout-engine.js): a tiling and docking window manager built on a split tree;
   - [shell.js](../public/shell.js): the system bar (its problem counter is [problems.js](../public/problems.js)) and layout URLs;
   - [panel-ctx.js](../public/panel-ctx.js): builds the `ctx` object each panel receives;
   - [bus-client.js](../public/bus-client.js): the bus client, shared with the Node SDK.

## State model

Everything that affects a show is **state in KV**, and every station draws from the same state.

| Concept | Where | Example |
| --- | --- | --- |
| **Parameter** | KV key `<ext>/<…>` that only its owner writes; any client asks with a `set/<key>` request, and each applied request is a "take" | `lyrics/index`, `bible/ref` |
| **Read-only output** | KV key that only the owning backend writes | `lyrics/live`, `media/<ch>/live` |
| **Channel** | `channel/<ext>/<id>` record, created by an operator | media channels, OGraf renderers, playout channels, mixing desks |
| **Command** | Zenoh query `<ext>/@command/<id>` for relative or compound changes | NEXT, BLANK |
| **Event** | `event/<origin>/<name>` `{ level, message, address, … }`; the shell shows warnings and errors as toasts and in the list of problems | `event/bible/error` |
| **Stream** | a key with a verbatim `@` chunk, never stored | `playout/<c>/@meter` |
| **Service** | queryable endpoint `<ext>/@<op>` that panels call; its session is named by the liveliness token `svc/<name>/<zid>` | `lyrics/@search` |

The manifest schema declares each key. Every key has one writer, its owner (docs/MESH.md "Rule 1"): another client sends a `set/<key>` request, and the owner's SDK ([sdk/node/](../sdk/node/)) checks it against the schema, clamps it, refuses it (`invalid`, `read-only`, `exists` for a `create` of a key that holds a value) or applies and writes it, then replies; a `merge` is applied to the value the owner holds. Nothing refused reaches KV, and the hub writes nothing on a client's behalf. Documents (`layout`, `keymap`, `config`, `timer`, `palette`, `ext`, `catalog`) have no owner and are put directly. A key is state unless it has a verbatim `@` chunk (services, commands, streams: only a key that names the chunk matches it, so no watch or storage of `<ext>/**` sees them; docs/MESH.md "Rule 2") or sits under a bus root (`set/`, `event/`, `svc/`, `hub/`…); state is stored under its own key, by its domain's storage. Persistence is a single mechanism: chosen KV prefixes are written to `data/state/` (one CBOR file per extension plus `core.cbor`), with the changes appended within 20 ms (synced to the disk every 2 s), so a hub that crashes under the on-air engines leaves state that matches what they run.

## How extensions connect

- **Contribution points**, declared in manifests rather than registered at runtime:
  - `rundown.cue`: items in the cue editor's Add menu;
  - `rundown.import`: whole lists the Rundown can import;
  - `rundown.check`: what an extension checks before a show;
  - `shell.inspector`: editors for selection kinds.
- **Host panels:** the shell's **Inspector** edits the current selection, using a contributed editor or a form built from the schema. **All Channels** lists every channel of every extension.
- **Selection** is per layout and is never stored in KV.
- **Cue addresses:** the Rundown replays any parameter, `$command.…` or `$bus.…`. Any new parameter can be used in a cue as soon as it exists.
- **Links:** an OGraf source field links to any KV key (`"media/main/live#file"`), so whoever owns a value never needs to know about OGraf.
- **One leader per show:** when several hubs of a show have the same extension, one instance runs it (the lowest `--rank`) and the others stand by with a replica of its keys, taking over when it goes. Output nodes such as gst accept changes only from the current leader.

## Extensions

- **shell**: Inspector, All Channels, Clock, Bus Monitor, KV Browser, Extensions, Web, Commands.
- **lyrics**, **bible**: presenters. They share a presenter kit in `sdk/node/presenter.js` and [public/presenter.js](../public/presenter.js).
- **ograf**: an EBU OGraf server with layered renderer pages and the bundled graphics in [files/ograf/](../files/ograf/).
- **media**: timed media channels, synced across machines through the show clock (`clock/time`, served by the elected hub).
- **rundown**: cue lists that record and replay state.
- **recorder**: generic capture of KV and bus traffic.
- **logic**: rules built without code: values that follow others, converted on the way, and actions when conditions become true.
- **osc**: Open Sound Control in and out over UDP (one instance per agent). It carries messages and maps nothing: Logic converts, cues send.
- **midi**: MIDI in and out (one instance per agent), through RtMidi's prebuilt binaries. Logic converts, cues send, and a device's timecode goes straight to the lighting engine.
- **browser-windows**: browser windows on the monitors of the show's machines (one instance per agent), controlled over CDP.
- **playout** and **gst**: live video, described below.

## Live video: playout and gst

- **playout** (Node) holds the operator state: inputs, layers, takes, transitions, tally and audio. From that state it derives three kinds of record for one engine node (`<node>` is `main` unless `config/playout/node` names another):
  - `gst/<node>/producer/*`: source pipelines;
  - `gst/<node>/channel/*`: a `glvideomixer` stage whose layer branches can be added and removed while it runs;
  - `gst/<node>/consumer/*`: output pipelines or screen windows.
- **gst** is a Rust engine ([ext/gst/engine/](../ext/gst/engine/)). It turns each record into its own GStreamer pipeline. It also:
  - reports status in `<key>/status`;
  - publishes meters and loudness;
  - serves RTSP mounts and WHEP previews;
  - links in the `stromdsp-*` audio elements statically;
  - can run on another machine, as an operating-system service under its own node name ([ext/gst/service/](../ext/gst/service/)).

  A take changes a runtime record. Playout never controls GStreamer directly.

Playout also records by track: one record, `gst/<node>/capture/tracks`, opens an audio device, writes a file per channel into the media store and sends the waveform the Tracks panel draws.

## Shipping

The release tool (`core/release`, Rust; `cargo rel`) packs the app into one executable per platform: a `cargo build --features payload` of the core with the app embedded. GitHub Actions builds every target on its native runner and smoke-tests it. JavaScript extensions need Node 22+ on the show machine.

## Guiding rules

- No build step outside the core.
- Each backend runs in its own process, so one crash doesn't take down the others.
- Zenoh is the only protocol.
- State is the source of truth; commands only change it.
- High-rate data is never written to disk.
- The hub assumes a trusted LAN and has no authentication.
- No migrations: when a key or format changes, it changes everywhere. A state file of another format is moved aside and the hub starts without it.
