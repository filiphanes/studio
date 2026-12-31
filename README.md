# Studio Hub: broadcast & show-control

Studio can run a whole live venue by itself: sound, screens, stream and light, from one shared state and one cue list.

Each part also works beside what a venue already has: graphics as a source in OBS or vMix, cues from QLab over OSC, any mixing desk, any Art-Net or sACN light. A venue can start with one part and add the rest.

What the audience sees is a function of state and show time.

One hub runs on the venue's network, in a church, a small studio or an event room, and every operator opens its web UI, each with their own panels. Everything that affects the show is state in a shared key-value store, so a station that connects late sees what everyone else sees. Each feature is an **extension** in its own process, so a crash in one never takes another off air. Underneath is a small Rust core with an embedded [Zenoh](https://zenoh.io) router.

- **To run it:** [Install](#install), [Using the UI](#using-the-ui) and [Running a show](#running-a-show).
- **To write extensions:** [docs/extensions.md](docs/extensions.md).
- **To change Studio itself:** [AGENTS.md](AGENTS.md) (goals, rules and commands) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (the parts).

## Install

**A release** has everything in it, Node.js too, so there is nothing to install first. None is published yet: they start with the first `v*` tag, and until then the ways below find nothing to download.

- **Mac:** open the `.dmg` from the GitHub releases (macOS 13.5 or newer) and drag `Studio Hub.app` to Applications. It runs in the menu bar and keeps the show in `~/Library/Application Support/Studio Hub` (`STUDIO_APP_HOME`), its log in `~/Library/Logs/Studio Hub/studio-agent.log`. It is ad-hoc signed, so on first open go to *System Settings → Privacy & Security → Open Anyway*.
- **Windows, Linux, or a Mac without the app:** download `studio-agent-<version>-<target>` (`.tar.xz` for macOS and Linux, `.zip` for Windows), unpack it and run `studio-agent`. Keep the `node` beside it. The show (`data/`, `files/`) goes into the folder you start it from, and the app itself into the system's cache folder (`STUDIO_CACHE`). On a Linux without glibc 2.28 (Alpine) the hub uses the Node.js on `PATH` instead.
- **Homebrew** (macOS, Linux). This repository is its own tap:

  ```bash
  brew tap filiphanes/studio https://github.com/filiphanes/studio
  brew trust filiphanes/studio
  brew install studio-agent              # also installs Node.js
  brew services start studio-agent       # optional: run it in the background (data in $(brew --prefix)/var/studio-agent)
  ```

Lighting and live video run on native engines, which only the macOS releases carry; elsewhere, run a checkout for them. Live video needs GStreamer as well: [ext/gst](ext/gst/README.md).

**More extensions** go into the folder `ext/` beside `data/` and `files/`, each in a folder of its own; then press **Rescan** in the Extensions panel, which restarts every backend, or restart the hub. Updates leave them alone. An extension runs programs with your rights, so add only those you trust. The first one is **`gst-page`**, Chromium for web pages in live video: about 110 MB to download, so it is not in the main one ([how to install it](ext/gst/README.md#web-pages)).

**Ready-made graphics** (titles, lower thirds, media players, live video, scripture; 21 of them) are a download of their own, `graphics-<version>.zip` of the same release: unpack it into the folder `files/`, and they appear in the Library. Without it Studio has only the graphics you add yourself ([ext/ograf](ext/ograf/README.md#graphics)).

**From a checkout** (Rust 1.92+, Node.js 22.15+):

```bash
cargo doctor     # what this machine lacks, and how to get it
cargo engines    # the native engines, for lighting and live video. Optional: the rest runs without them
mkdir -p files && cp -R ograf files/    # the ready-made graphics
cargo hub        # the hub in dev mode: saved files hot-reload. Not for a show
cargo dist       # for a show: builds dist/studio-agent, which you then run
```

Then open **http://localhost:8080** (or `http://studio.local:8080` from another machine).

| Port | What |
| --- | --- |
| 8080 | Web UI, `/api/info`, `/files` |
| 7447 | Zenoh TCP: extension backends, devices, other hubs, Zenoh tools |
| 10000 | Zenoh WebSocket: browsers |
| 8000 | Zenoh REST API (`curl` on keys) |

## Extensions

Turn them on and off in the **Extensions** panel. Those marked "off" stay off until you do. Each has its own README with its setup and limits; its parameters, commands and events are generated into [docs/reference/](docs/reference/README.md).

| Extension | What it does | At first |
| --- | --- | --- |
| [lyrics](ext/lyrics/README.md) | Songs from the show's library, output pages, a stage screen for the musicians, setlist import | on |
| [bible](ext/bible/README.md) | Verses from the show's translations, with full-text search and paging | on |
| [ograf](ext/ograf/README.md) | An EBU OGraf graphics server: layered renderer pages, the OGraf Server API | on |
| [media](ext/media/README.md) | Images, video and audio, in step on every screen; a library, playlists, and YouTube/Pexels downloads for offline playout | on |
| [rundown](ext/rundown/README.md) | The show's cue list: a cue sets values and runs commands of any extension, by GO, by itself or at a planned time | on |
| [recorder](ext/recorder/README.md) | A journal of every song, verse and scripture shown | on |
| [logic](ext/logic/README.md) | Rules without code: values that follow others, and commands when conditions become true | on |
| [chat](ext/chat/README.md) | Messages between operators | on |
| [mcp](ext/mcp/README.md) | Lets AI agents find, read and control the show, on `/mcp` | on |
| [browser-windows](ext/browser-windows/README.md) | Full-screen browser windows on the monitors of the show's machines | on |
| [playout](ext/playout/README.md) + [gst](ext/gst/README.md) | Live video: switcher, layers, inputs, outputs, streams, multiview, recording by track. Needs GStreamer 1.24+ | off |
| [dmx](ext/dmx/README.md) + [dmx-files](ext/dmx-files/README.md) | Lighting over Art-Net and sACN: fixtures, cues, effects, lights as pixels of a video, a 3D stage; show files and GDTF import | off |
| [audio](ext/audio/README.md) | Mixing desks, several at once: Behringer WING, X32 and X-Air, Midas M32 and M-Air, Allen & Heath SQ, or a mix of Playout | off |
| [osc](ext/osc/README.md) | Open Sound Control in and out: QLab, TouchOSC and other control software | off |
| [midi](ext/midi/README.md) | MIDI in and out: keyboards, pads, control surfaces, timecode | off |
| [xtouch](ext/xtouch/README.md) | Behringer X-Touch over Ethernet (Xctl): faders, dials and buttons bound to values and commands, with motor faders, scribble strips, LEDs and rings | off |
| [novastar](ext/novastar/README.md) | NovaStar LED processors (VX400, VX600, VX1000, …) over Ethernet or USB: arranging, wiring and testing the screen without SmartLCT | off |

The **shell** extension holds the general panels: Inspector, All Channels, Clock, Commands, Extensions, Web, Tree (all state, down to a single value) and Bus Monitor.

## Using the UI

What is worth knowing before a show:

- **Layouts belong to everyone.** Each has its own URL: `/td-desk` (Director), `/worship`, `/graphics`, `/audio`, `/playout-audio`, `/lighting`, `/engineering`, `/led`, `/xtouch`. Renaming, reordering or closing something changes it on every station; Undo puts it back. The channel a panel shows is part of its layout too, so two operators on two channels need two layouts.
- **Factory layouts** come with their extension, the first time the show has it. A layout's context menu resets it to the factory one.
- **Undo is for edits, not for the show.** Ctrl/Cmd+Z takes back what was edited in this browser tab: cues, fixtures, inputs, rules, layouts. It never touches a take, a fader or BLANK, nor what another station changed since, and what was made here and is in use since stays: a channel that plays, an input on a layer, a fixture in somebody's group. An edit of what is on air goes back on air at once, as it came. Up to 100 steps, gone when the page is reloaded. Songs (saved, added, renamed, deleted) and renamed or deleted media files are undone too; what is deleted is kept for a day, or less when the disk is nearly full. Uploaded media, OGraf presets and a loaded show file cannot be undone.
- **The padlock and the language** (English, Slovak) are this station's own. So is the **selection**: clicking a source, layer or cue selects it for the layout, and the Inspector edits it.
- **Red is on air, green is next, blue is selected.** Destructive controls need a second click: the first one turns them red. BLANK acts at once on purpose: it is the panic control.
- **Keys go to the panel you used last,** the one with the blue frame, when several panels share them (Space, arrows, `H` to blank). A held key runs its command once. Ctrl/Cmd+K finds any command, and the Commands panel reassigns keys, for every station. Digits work on a Slovak keyboard without Shift.
- **Faders and knobs take the keyboard:** Tab to one, then arrows, Page Up/Down, Home/End, and Shift for fine steps. After a drag with the mouse these keys stay the shortcuts' (NEXT, a presenter). A knob turns by a drag up or right. A double-click sets the default.
- **⚠ in the system bar** lists what is wrong now. **Clear messages** removes reported messages, but a backend that is down stays until it runs again.
- **Any panel is also a page,** for a phone, a spare monitor or a kiosk: `/panel.html?panel=lyrics/operator` (other parameters become the panel's state). With `&kiosk=true` nothing on it leads to another panel. That guides people; it is no access control.
- **Output pages** for OBS and vMix browser sources are in the Web panel's ★ menu. Browser Windows opens them on the hub machines' own monitors.
- **Phones and tablets** get controls of at least 44 px, and on a phone the panes stack top to bottom. A computer with a mouse keeps the dense sizes, even with a touch screen.

## Running a show

- **Turn dev mode off** with the **Dev** toggle in the Extensions panel, or a saved file restarts a backend. It is stored with the show: once `cargo hub` (or `--dev`) has turned it on, it stays on for every hub and every later start until you turn it off.
- **What survives what:** each backend is its own process, restarted with backoff if it crashes. Every backend also survives a crash of the hub (the video engine, the lighting output, the display windows and the controllers): the hub's next run adopts them, so a crash costs control for a few seconds, not the programme.
- **State is saved within 20 ms** to `data/state/`, one file per extension plus `core.cbor`. Delete one extension's file to reset only that extension, or the whole folder to reset everything. Each entry keeps the time it was written; deletions are kept for the retention window (`--retention`). The format can change between versions: a file of another format is moved aside (`*.cbor.v3`), not converted.
- **To back up a show** or move it to another machine, copy `data/state/`, `files/` (songs, Bibles, graphics, media, lighting shows) and `ext/` (extensions you added). Or use the **show file:** `hub/show/export` returns the saved keys as one JSON document (layouts, settings, channels, every domain's saved keys; nothing derived), and `hub/show/import` puts one back, into a fresh hub or a spare machine. `data/state/` may be reset between versions; a show file may not.
- **Nothing needs the internet** at show time.
- **There is no authentication.** The hub assumes a trusted network: any device that can reach its ports can drive the show. `--zenoh-host` and `HOST` limit where it listens, and `--rest-port 0` turns the REST API off.

## Several machines

Hubs with the same `--namespace` are one show. They find and link each other, replicate the state, and the show keeps it while any one of them runs. How it works, and what is still open, is in [docs/MESH.md](docs/MESH.md).

- **Linking:** scouting needs multicast; where a network filters it, `--connect tcp/<other-hub>:7447` links them. A hub without a namespace links only where it is told to.
- **Which machine leads:** the lowest `--rank` runs each controller and serves the clock; the others stand by and take over.
- **Which backends a machine runs** is its launch list, the document `config/agent/<name>` (`--name`): `{ "launch": ["gst"] }` runs only those, `{ "skip": ["gst"] }` all but those, and no record runs every enabled one. Its `config` sets an extension's configuration on that machine: `{ "config": { "gst": { "node": "video-b" } } }` makes the engine there a node of its own, so two video machines are two engines. The **This machine** switch in the Extensions panel edits the list of the hub the station is connected to; an extension left out says `elsewhere` there.
- **Files:** every machine keeps a copy of the songs, setlists, Bibles, graphics, media and lighting shows of the extensions it runs or stands by for. An upload is on the others within seconds, a file copied in by hand within about a minute; a deletion also reaches a machine that was off. The document `config/files` = `{ "pull": [{ "folder": "ograf/media", "avoid": ["tablet-*"] }] }` keeps a folder off some machines, or adds one, such as `shared/recordings`. A machine with a library of its own that joins adds it to the show's; of a file both have, the newer one stays.
- **When the leading machine is lost,** another one leads: at once after its hub was stopped, after about 10 s without power. Open pages, outputs included, move to a running hub by themselves, 5 to 20 s after the loss. Use `http://studio.local:8080` in bookmarks, OBS and vMix: that name is always the hub that leads. The lights hold their last look for that long, and then the other machine runs them, if DMX Lighting is on there too and it reaches the same Art-Net or sACN network. The video outputs of the lost machine do not move.
- **An operator at home** runs a hub with `--site <name>`: it serves the UI and reads the venue's state, but runs no backends and stores no extension's domain.

## Control from outside

The bus is a Zenoh router, so standard tools reach every key:

```bash
curl -d 3 http://studio.local:8000/set/lyrics/index          # take the third verse (asks the owner: a set is a take)
curl http://studio.local:8000/lyrics/live                    # read a key
z_get -s set/lyrics/index -p 3                               # the same with the Zenoh tools
z_get -s 'rundown/@command/go'                               # run a command (commands are queries)
z_sub -k 'event/**'                                          # everything that happens, in one event shape
```

- **State of your own:** a device or script that keeps state gets a domain with `--domain <id>`. Anything else it puts is a message, not stored.
- **Devices:** zenoh-pico clients join over TCP. Zenoh clients find the hub by multicast scouting; the UI is advertised over mDNS as `studio.local` (`STUDIO_MDNS_NAME`), by the hub that leads.
- **Router tuning:** `--zenoh-config file.json5` merges Zenoh settings (compression, timeouts, access control) over the generated config. The hub's ports, plugins and KV are kept.

## Flags

| Flag / env var | Action |
| --- | --- |
| `--port` / `PORT`, `HOST` | HTTP port (default 8080) and address (default `0.0.0.0`) |
| `--zenoh-port` / `ZENOH_PORT` | Zenoh TCP port (default 7447; `0` = random) |
| `--zenoh-host` / `ZENOH_HOST` | Zenoh listen address (default `0.0.0.0`) |
| `--ws-port` / `ZENOH_WS_PORT` | Zenoh WebSocket for browsers (default 10000; `0` = random) |
| `--rest-port` / `ZENOH_REST_PORT` | Zenoh REST API (default 8000; `0` = off) |
| `--connect` / `ZENOH_CONNECT` | link to another hub's router, e.g. `tcp/10.0.0.5:7447` (repeatable) |
| `--zenoh-config` / `ZENOH_CONFIG` | JSON5 Zenoh settings merged over the generated config |
| `--namespace` / `STUDIO_NAMESPACE` | the show: hubs with the same one share their state (default none) |
| `--name` / `STUDIO_NAME` | this agent's name, for the catalog, its launch list and `config/files` (default: the host name) |
| `--rank <n>` / `STUDIO_RANK` | this hub's place in the show's elections (default 100; the lowest leads) |
| `--site <site>` / `STUDIO_SITE` | this hub's site (default `venue`); a hub at another site serves operators only |
| `--no-replicate` / `STUDIO_KV_REPLICATE=0` | do not align the KV with other hubs in the same namespace (on by default) |
| `--retention <days>` / `STUDIO_RETENTION_DAYS` | how long deletions are remembered (default 7); a hub stopped longer than this starts without its saved state when another hub is up |
| `--domain <id>` / `STUDIO_DOMAINS=a,b` | also store `<id>/**` (see "State of your own") |
| `--no-scouting` / `ZENOH_SCOUTING=0` | no Zenoh multicast scouting |
| `--no-mdns` / `STUDIO_MDNS=0`, `STUDIO_MDNS_NAME=booth` | no mDNS, or advertise `booth.local` |
| `--data`, `--files`, `--ext` (`STUDIO_DATA_DIR`, `STUDIO_FILES_DIR`, `STUDIO_EXT_DIR`) | override `./data`, `./files` and the bundled extensions |
| `--export-ext <dir>` | copy the bundled extensions to `<dir>`, to read or to start your own from (`--ext <dir>` runs that folder instead of the bundled one) |
| `--dev` / `STUDIO_DEV=1` | dev mode on at start (hot reload) |
| `STUDIO_HOME` | the working folder; relative paths resolve against it |
| `STUDIO_NODE` | the Node.js (22.15+) for extensions, instead of the one beside the executable or on `PATH` |
| `STUDIO_ROOT`, `STUDIO_CACHE` | where the app's own files are, and where a release executable unpacks them |
| `STUDIO_SAVE_MS`, `STUDIO_WATCH_MS`, `STUDIO_FILES_MAX_MB` | state save delay (20), dev-mode poll interval (2000), upload limit (2048) |
| `STUDIO_DEPARTED_MS` | how long an agent is gone before the others delete its status records (60000) |
| `STUDIO_FILES_RESERVE_MB` | free space that copies from other machines leave on the files disk (1024) |

## Performance

On an Apple M5 Pro, with a real hub and real clients ([docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the method and full tables):

| | |
| --- | --- |
| 400k deliveries/s to browsers' connections (20,000 pub/s × 20 clients) | p50 1.09 ms, p99 3.45 ms, 34 % of one core in the hub |
| A changed value, back at the station that changed it | p50 0.33–0.49 ms |
| A Logic rule end to end, up to 16 sources or 8 targets | p50 0.80–1.00 ms |
| 100 Logic rules on one source, until the last target is seen | p50 2.5 ms |

## Releases

`cargo rel` builds one executable per platform (macOS arm64/amd64, Windows amd64, Linux amd64/arm64 static musl), each with the app embedded and the official Node.js build for it beside it (pinned by checksum in `core/release/node.sha256`; `cargo rel node <version>` moves to another). macOS releases also carry the native engines (`dmx-host`, and `gst-host` on Apple Silicon, which needs `brew install gstreamer`) and a `.dmg` with `Studio Hub.app`. `cargo rel page` packages the browser source (`gst-page`) for the machine it runs on, and `cargo rel graphics` the graphics pack, for all of them. GitHub Actions tests, builds and smoke-tests every target except macOS amd64 and Linux amd64. A `v<version>` tag matching `core/Cargo.toml` publishes a release and refreshes `Formula/studio-agent.rb`.

## Licence

Studio Hub is free software under the [GNU GPL, version 3](LICENSE).

It contains the work of others under licences that allow this. [REUSE.toml](REUSE.toml) says whose each file is, in the [REUSE](https://reuse.software) format, and every release carries a `THIRD_PARTY_NOTICES.txt` with all parts and their licences: the files here, the Rust crates, the C libraries and Node.js.
