# Studio Hub: broadcast & show-control

Studio Hub runs the show control of a live production on a local network: church services, small studios, event rooms. One hub runs on the LAN, and every operator opens its web UI at the same time, each with their own arrangement of panels: lyrics, Bible verses, graphics, media, a cue list, video playout, lighting.

Underneath it is a small Rust core with an embedded [Zenoh](https://zenoh.io) router. Everything that affects the show is state in a shared key-value store, so a station that connects late sees what everyone else sees. Each feature is an **extension** in its own process, so a crash in one never takes another off air.

- **Operators:** start with [Install](#install) and [Using the UI](#using-the-ui).
- **Extension authors:** [docs/extensions.md](docs/extensions.md).
- **Contributors:** [AGENTS.md](AGENTS.md) (the rules and why) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (one-page overview).

## Install

**Homebrew** (macOS, Linux). This repository is its own tap:

```bash
brew tap filiphanes/studio https://github.com/filiphanes/studio
brew trust filiphanes/studio
brew install studio-agent              # also installs Node.js, which the bundled extensions need
brew services start studio-agent       # optional: run it in the background (data in $(brew --prefix)/var/studio-agent)
```

**Release executable:** download `studio-agent-<version>-<target>` from the GitHub releases and run it. Everything it writes goes into the folder you start it from. The bundled extensions are JavaScript, so the machine needs **Node.js 22+** on `PATH` (or `node` next to the executable, or `STUDIO_NODE`). On a Mac, `Studio Hub.app` in the `.dmg` is a menu-bar launcher. It is ad-hoc signed, so on first open go to *System Settings → Privacy & Security → Open Anyway*.

**From a checkout** (Rust 1.92+, Node 22+):

```bash
cargo hub        # the hub from this checkout, in dev mode (saved files hot-reload)
```

Then open **http://localhost:8080** (or `http://<hub-name>.local:8080` from another machine).

| Port | What |
| --- | --- |
| 8080 | Web UI, `/api/info`, `/files` |
| 7447 | Zenoh TCP: extension backends, devices, other hubs, Zenoh tools |
| 10000 | Zenoh WebSocket: browsers |
| 8000 | Zenoh REST API (`curl` on keys) |

## Using the UI

- **Layouts by role:** Director (`/td-desk`), Worship, Graphics, Playout Audio, Audio (the mixing desks) and Engineering. Every layout has its own URL, so a tab or bookmark opens it directly. Drag tabs to reorder them for every station. Right-click a tab to rename, duplicate, delete (hold) or reset it to the factory layout. Each extension brings its own factory layouts (Lighting comes with dmx), added the first time the show has that extension.
- **Panels:** each pane picks a panel. The picker groups panels by extension, with the panel's role (Operate, Browse, Sequence, Monitor, Inspect, Configure, System) as its hint, and has a search field ready to type as it opens. Two modes share one layout: tiling (a panel selector in each pane header) and tabbed docking. The padlock in the system bar locks the layout for this station. Closing a pane or tab removes it for every station; **Undo** in the message puts it back. On a phone-sized screen, side-by-side splits stack top to bottom as full-height sections the workspace scrolls through, so every column keeps the full width.
- **Touch:** on a phone or tablet every control is at least 44 px. A computer with a mouse keeps the dense sizes, also with a touch screen. On a phone the system bar scrolls sideways as one row, so every layout tab and control stays reachable.
- **Selection and Inspector:** clicking a source, layer, cue or channel selects it for the whole layout, and the **Inspector** edits it. Selection is per station; it is never shared.
- **Colours mean one thing everywhere:** red is on air, green is next, blue is selection. Destructive controls fire only after a press-and-hold. BLANK is instant on purpose, because it is the panic control.
- **Current panel:** the blue frame is around the panel you used last. It gets the keys that several panels share (Space, arrows, `H` to blank). A held key runs its command once.
- **Commands and shortcuts:** everything an operator can do is a command. Ctrl/Cmd+K opens the palette, and the **Commands** panel reassigns keys (stored per command in `keymap/<id>`, shared by every station).
- **Problems:** the ⚠ in the system bar counts what is wrong now: the hub or a backend that is down, and the warnings and errors reported since the page opened. Hover over it for the list, or press it to keep the list open. **Clear messages** removes the reported ones; a backend stays on the list until it runs again.
- **Who is here:** the name chips in the system bar list everyone connected to the current layout. Click your own to set your name.
- **Any panel as a page:** `/panel.html?panel=lyrics/operator` (extra query parameters become panel state) for kiosk screens, spare monitors and phones. With `&kiosk=true` it has no header, menus or command keys, so there is no way from it to another panel. That guides people; it is no access control.
- **Outputs** for OBS/vMix browser sources, or for the hub's own monitors through **Displays**, are listed in the Web panel's ★ menu.
- **Language:** English and Slovak, switched live with the EN/SK button.

## Extensions

Each extension has its own README for operators and developers. Its parameters, commands and events are generated into [docs/reference/](docs/reference/README.md).

| Extension | What it does |
| --- | --- |
| shell | Inspector, All Channels, Clock and on-air timer, Bus Monitor, KV Browser, Extensions, Web, Commands |
| [lyrics](ext/lyrics/README.md) | Songs from the show's library (`files/lyrics`): Song and Songs panels, a song editor in the Inspector, output pages, a stage screen for the musicians, setlist import |
| [bible](ext/bible/README.md) | Bible verses from the show's translations (`files/bible`), with full-text search and paging |
| [ograf](ext/ograf/README.md) | An EBU OGraf graphics server with 100 bundled graphics, layered renderers, a compositor and the OGraf Server API |
| [media](ext/media/README.md) | Media channels: image/video/audio transport synced across windows on the hub clock, a library and playlists |
| [rundown](ext/rundown/README.md) | The cue list: each cue replays parameter writes and commands of any extension; ✓ checks the whole show before GO. A cue can go by itself at a planned time |
| [recorder](ext/recorder/README.md) | Records every song, verse and scripture shown; captures and replays KV changes |
| [logic](ext/logic/README.md) | Rules built without code: values that follow others (ranges, tables, formulas), and commands when conditions become true |
| [osc](ext/osc/README.md) | Open Sound Control over UDP: QLab, TouchOSC and other control software set values, run commands and feed Logic; cues and rules send messages to devices. Off by default |
| [midi](ext/midi/README.md) | MIDI in and out: keyboards, pads and control surfaces drive Logic rules, which light their buttons and move their faders; cues send messages, and MIDI timecode can run the lighting. Off by default |
| [chat](ext/chat/README.md) | Operator chat |
| [mcp](ext/mcp/README.md) | A Model Context Protocol endpoint on `/mcp`: agents discover the show's extensions, commands and keys, then read, write and request them |
| [browser-windows](ext/browser-windows/README.md) | Full-screen browser windows on the monitors of the show's machines |
| [playout](ext/playout/README.md) + [gst](ext/gst/README.md) | Video playout and mixing on GStreamer: layers, transitions, inputs, outputs, audio, multiview, recording by track. Off by default; needs GStreamer 1.24+ |
| [dmx](ext/dmx/README.md) | Lighting: fixtures, cues, effects, Art-Net/sACN output |
| [audio](ext/audio/README.md) | Mixing desks (Behringer WING, X32, X-Air, Midas M32, M-Air, Allen & Heath SQ, or a mix of Playout as if it were one), several at once: mixer, channel, effects, spectrum, routing and mute panels, graphic equalisers, tap tempo, own layers, VCAs and linked faders, monitor mixes, presets, scenes and mutes in cues. Off by default |

Turn extensions on and off in the **Extensions** panel. Its **Dev** toggle hot-reloads saved files; keep it off during a show.

## Running a show

- **What survives what:** each backend is its own process, restarted with backoff if it crashes. Every backend survives even a hub crash (the video engine, the lighting output, the display windows and the controllers): the hub's next run adopts them, so a crash costs control for a few seconds, not the programme.
- **State is saved within 20 ms** to `data/state/` (one file per extension plus `core.cbor`). Delete one extension's file to reset only that extension, or the whole folder to reset everything. A show is `data/state/` and `files/` (songs, Bibles, graphics, media, imported lighting shows): copy both to back it up or move it to another machine. Each entry keeps the time it was written, so a restored key keeps its revision; deletions are kept for the retention window (`--retention`). The file format can change between versions; an incompatible file is moved aside, not converted (state files from before this version, format 3, are moved aside as `*.cbor.v3`).
- **Files** (uploads, media, graphics) live in `files/` and are served at `/files/…`.
- **Nothing needs the internet** at show time.
- **Security:** there is no authentication. The hub assumes a trusted network, and any device that can reach its ports can drive the show (`--zenoh-host`, and `--rest-port 0` to turn the REST API off).

## Control from outside

The bus is a Zenoh router, and every key is reachable with standard tools:

```bash
curl -d 3 http://studio.local:8000/set/lyrics/index          # take the third verse (asks the owner: a set is a take)
curl http://studio.local:8000/lyrics/live                   # read a key
z_get -s set/lyrics/index -p 3                             # the same with the Zenoh tools
z_get -s 'rundown/@command/go'                             # run a command (commands are queries)
z_sub -k 'event/**'                                        # everything that happens, in one event shape
```

- **Linking hubs:** hubs of one show share a `--namespace`: they find and link each other (multicast and gossip scouting, router autoconnect) and replicate their KV, so the show keeps its state while any one of them runs. `--connect tcp/<other-hub>:7447` links where scouting cannot (a network that filters multicast). A hub without a namespace links only where told to. Placement (`config/domain/<id>` = `{ "hosts": ["lighting", "foh"] }` or `{ "avoid": ["tablet-*"] }`, by `--name`) keeps a large domain off machines that should not hold it. Which backends a machine runs is its launch list, `config/agent/<name>`: `{ "launch": ["gst"] }` runs only those, `{ "skip": ["gst"] }` all enabled ones but those, and no record runs every enabled one; `"config": { "gst": { "node": "video-b" } }` sets an extension's configuration on that machine (here the engine's node name, so two video machines are two engines). The Extensions panel's **This machine** switch edits the list of the agent the station is connected to; an extension left out says `elsewhere` there.
- **Show file:** `hub/show/export` returns the saved key space as one JSON document (layouts, settings, channels and every domain's saved keys; nothing derived), and `hub/show/import` puts one back, into a fresh hub or a spare machine. `data/state/` may be reset between versions; a show file may not.
- **State domains:** the hub stores its own domains (`layout/`, `config/`, `channel/`…) and one per extension. A device or script that keeps state of its own gets a domain with `--domain <id>` (`STUDIO_DOMAINS`); anything else it puts is a message, not stored.
- **Devices:** zenoh-pico clients join over TCP. Zenoh clients find the hub by multicast scouting; the UI is advertised over mDNS as `<name>.local`.
- **Router tuning:** `--zenoh-config file.json5` merges Zenoh settings (compression, timeouts, access control) over the generated config. The hub's ports, plugins and KV are kept.

## Flags

| Flag / env var | Action |
| --- | --- |
| `--port` / `PORT` | HTTP port (default 8080) |
| `--zenoh-port` / `ZENOH_PORT` | Zenoh TCP port (default 7447; `0` = random) |
| `--zenoh-host` / `ZENOH_HOST` | Zenoh listen address (default `0.0.0.0`) |
| `--ws-port` / `ZENOH_WS_PORT` | Zenoh WebSocket for browsers (default 10000; `0` = random) |
| `--rest-port` / `ZENOH_REST_PORT` | Zenoh REST API (default 8000; `0` = off) |
| `--connect` / `ZENOH_CONNECT` | link to another hub's router, e.g. `tcp/10.0.0.5:7447` (repeatable) |
| `--zenoh-config` / `ZENOH_CONFIG` | JSON5 Zenoh settings merged over the generated config |
| `--namespace` / `STUDIO_NAMESPACE` | Zenoh session namespace (default none) |
| `--name` / `STUDIO_NAME` | this agent's name, for the catalog and placement (default: the host name) |
| `--rank <n>` / `STUDIO_RANK` | this hub's place in the show's elections (default 100): the lowest rank serves `clock/time` and runs the leader of each controller, the others stand by |
| `--site <site>` / `STUDIO_SITE` | this hub's site (default `venue`). A hub at another site (an operator at home) serves the UI and reads the venue's state, but runs no backends, stores no extension's domain and takes no part in the clock election |
| `--no-replicate` / `STUDIO_KV_REPLICATE=0` | do not align the KV with other hubs in the same namespace (on by default) |
| `--retention <days>` / `STUDIO_RETENTION_DAYS` | how long deletions are remembered (default 7); a hub stopped longer than this starts without its saved state when another hub is up |
| `--domain <id>` / `STUDIO_DOMAINS=a,b` | also store `<id>/**` (see "State domains") |
| `--no-scouting` / `ZENOH_SCOUTING=0` | no Zenoh multicast scouting |
| `--no-mdns` / `STUDIO_MDNS=0`, `STUDIO_MDNS_NAME=booth` | no mDNS, or advertise `booth.local` |
| `--data`, `--files`, `--ext` (`STUDIO_DATA_DIR`, `STUDIO_FILES_DIR`, `STUDIO_EXT_DIR`) | override `./data`, `./files` and the extensions folder |
| `--export-ext <dir>` | copy the bundled extensions to `<dir>` to customise them (then run with `--ext <dir>`) |
| `--dev` / `STUDIO_DEV=1` | dev mode on at start (hot reload) |
| `STUDIO_HOME` | the working folder; relative paths resolve against it |
| `STUDIO_NODE` | the Node used for extensions |
| `STUDIO_SAVE_MS`, `STUDIO_WATCH_MS`, `STUDIO_FILES_MAX_MB` | state save delay (20), dev-mode poll interval (2000), upload limit (2048) |
| `STUDIO_DEPARTED_MS` | how long an agent is gone before the others delete its status records (60000) |
| `STUDIO_FILES_RESERVE_MB` | free space a pulled folder (`config/files`) leaves on the files disk (1024) |

## Performance

On an Apple M5 Pro, with a real hub and real clients ([docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the method and full tables):

| | |
| --- | --- |
| 400k deliveries/s (20000 pub/s × 20 clients) | p50 0.88 ms, p99 2.41 ms, 60 % of one core |
| One KV hop (write → another client's watch) | p50 0.18–0.36 ms |
| Logic rule end to end | p50 0.4–0.6 ms |

## Development

```bash
cargo hub                                                # run the hub from this checkout (dev mode)
cargo dist                                               # build dist/studio-agent (the Node tests start it)
cargo test --release --workspace --manifest-path core/Cargo.toml   # the core's tests
node --test test ext/*/test                              # the UI and extension tests
node docs/reference.mjs                                  # regenerate docs/reference/ from the manifests
cargo rel --targets host --smoke                         # release build for this machine + smoke test
```

npm is not used: the commands are cargo aliases (`.cargo/config.toml`), and the UI and extensions run without a build step.

**Releases:** `cargo rel` builds one executable per platform (macOS arm64/amd64, Windows amd64, Linux amd64/arm64 static musl), each with the app embedded. macOS releases also carry the native engines (`dmx-host`, and `gst-host` on Apple Silicon, which needs `brew install gstreamer`) and a `.dmg` with `Studio Hub.app`. GitHub Actions tests, builds and smoke-tests every target. A `v<version>` tag matching `core/Cargo.toml` publishes a release and refreshes `Formula/studio-agent.rb`.
