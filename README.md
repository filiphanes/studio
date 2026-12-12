# Studio Hub: broadcast & show-control

A small, stable **Rust core** runs the studio: an embedded **Zenoh** router (the bus, with an in-memory storage for the KV state), the web UI, file storage and the extension process manager. **Everything talks to Zenoh directly**: browsers over WebTransport (or WebSocket), Node backends over TCP or UDP, extensions in other languages and devices over TCP, other tools and hubs as ordinary Zenoh clients. The **UI** stays zero-build: vanilla ES2024, no TypeScript, JSX or bundler, every file runs as written. The shell uses [VanJS](https://vanjs.org) (1 KB gzipped, vendored in `public/vendor/`, MIT); each extension can use VanJS from the shared scope, plain DOM, or anything else.

```bash
cargo hub                    # the hub from this checkout → http://localhost:8080 (and http://studio.local:8080), Zenoh on :7447 (WebSocket :10000, WebTransport udp :10001, REST :8000)
cargo dist                   # build it → dist/studio-hub
cargo test --workspace --manifest-path core/Cargo.toml   # the core's tests
node --test test ext/*/test  # the Node tests of the UI and the extensions (they start dist/studio-hub)
```

The commands are cargo aliases (`.cargo/config.toml`); npm is not used. `package.json` only marks the JavaScript as ES modules (`"type": "module"`); the version is in `core/Cargo.toml`.

Rust (the version in `core/Cargo.toml`, 1.92 or newer) builds the core. Node.js 22+ runs the bundled (JavaScript) extensions. A release executable carries the whole app (see [Single executable](#single-executable)).

| Flag / env var | Action |
| --- | --- |
| `--port` / `PORT=9000` | HTTP port for the UI, `/api/info` and `/files` (default 8080) |
| `--zenoh-port` / `ZENOH_PORT` | Zenoh router TCP port for backends, devices and other hubs (default 7447; `0` = random) |
| `--zenoh-host` / `ZENOH_HOST` | Zenoh listen address (default `0.0.0.0`) |
| `--zenoh-udp-port` / `ZENOH_UDP_PORT` | Zenoh router UDP listener for native clients and hub-to-hub links (default 0 = off) |
| `--ws-port` / `ZENOH_WS_PORT` | Zenoh WebSocket (native protocol), where browsers without WebTransport connect, and Node backends with `STUDIO_BUS_LINK=ws` (default 10000; `0` = random) |
| `--wt-port` / `ZENOH_WT_PORT` | WebTransport (HTTP/3 on UDP) for browsers: native Zenoh, piped byte for byte into the router's TCP listener (default 10001; `0` = off; a busy port turns it off with a warning, browsers then use the WebSocket) |
| `--rest-port` / `ZENOH_REST_PORT` | Zenoh REST API: `curl` GET/PUT/DELETE on keys (default 8000; `0` = off) |
| `--connect` / `ZENOH_CONNECT` | link to another hub's router, e.g. `tcp/10.0.0.5:7447` (repeatable; see [Zenoh](#zenoh)) |
| `--zenoh-config` / `ZENOH_CONFIG` | a JSON5 file of Zenoh router settings merged over the generated config (transport compression, scouting, timeouts, access control…); the hub keeps its ports, plugins and KV |
| `--namespace` / `STUDIO_NAMESPACE` | Zenoh session namespace (default none): keys are prefixed with it on the wire; hubs with the same namespace share one key space (and one KV with `--kv-replicate`) |
| `--kv-replicate` / `STUDIO_KV_REPLICATE=1` | align the KV with the storages of other hubs with the same prefix |
| `--no-scouting` / `ZENOH_SCOUTING=0` | no Zenoh multicast scouting |
| `--no-mdns` / `STUDIO_MDNS=0`, `STUDIO_MDNS_NAME=booth` | disable mDNS / advertise `booth.local` |
| `--data`, `--files`, `--ext` (`STUDIO_DATA_DIR`, `STUDIO_FILES_DIR`, `STUDIO_EXT_DIR`) | override `./data`, `./files` and `./ext` (relative to `STUDIO_HOME`: the project folder, or the folder a release executable runs from) |
| `STUDIO_NODE` | the Node used for extensions (default: next to the executable, then `PATH`) |
| `--dev` / `STUDIO_DEV=1` | dev mode on at start: saving an extension's files hot-reloads it (`cargo hub` passes it). Otherwise the saved `config/hub/dev` decides, which the Extensions panel's **Dev** toggle writes; off, the default, is what a show runs with |
| `STUDIO_SAVE_MS`, `STUDIO_WATCH_MS`, `STUDIO_FILES_MAX_MB` | how long a state change may wait to be written to disk (20), dev mode's hot-reload poll interval (2000, 0 = never), upload limit (2048) |

## Layout

```
core/
  src/                the core (Rust, binary `studio-hub`)
    router.rs         the embedded Zenoh router: TCP, UDP and WebSocket listeners, storage_manager (the KV), rest (optional)
    webtransport.rs   WebTransport for browsers: a self-signed certificate (trusted by hash), each stream piped to the router's TCP port
    kv.rs             the hub's handle on the KV storage: writes, compare-and-set, revisions
    control.rs        the service studio-hub (hub/ext/*, hub/layout/reset|builtins, hub/kv/put|delete, hub/time)
    services.rs       service names: the svc/<name>/<zid> liveliness token per session (endpoints are plain queryables)
    keyexpr.rs        key expression rules (the same rules as public/keyexpr.js)
    ext.rs            orchestration: discovery, enable/disable, ext/<id>, operations, hot reload
    manifest.rs       reading and checking manifest.json
    runtime.rs        how a backend starts: Node or any executable (per platform)
    supervisor.rs     process supervisor (backoff, stable-after reset, graceful stop → TERM → KILL)
    http.rs           routing, static files, /api/info, extension HTTP mounts (ext/<id>/http)
    ui.rs             UI delivery: the import map in every page, layout URLs
    files.rs          file storage over HTTP (/files)
    persist.rs        data/state/<owner>.cbor (format 3)
    cbor.rs           the state files' CBOR subset
    events.rs         the event shape for the hub's own events (crashed backends, file changes)
    payload.rs        bus payloads: JSON, raw bytes / text marked by their encoding
    mdns.rs           <name>.local for the UI (_http._tcp); Zenoh clients find the router by Zenoh scouting
    watch.rs          polling hot-reload watcher (batched, debounced)
    default-layouts.json  seed layouts, written to KV only when absent; `hub/layout/reset` writes one back
    hub.rs, config.rs, home.rs, log.rs, main.rs
  payload/            the app embedded in a release executable
  studio-hub/         the hub executable: flags/env, finding the app, unpacking a release payload
  release/            the release tool (Rust): payload, per-target builds, packaging, smoke test, Homebrew formula
sdk/
  node/               host.js (runs a JS backend on public/bus-client.js) + params, channels, commands, presenter,
                      files (via /files)
  node/zenoh/         the native Zenoh client for backends: public/zenoh-native over UDP, TCP or WebSocket
public/
  index.html          the shell page
  importmap.json      the import map: @studio/*, vanjs-core; the hub inserts it into every HTML page it serves
  vendor/van-1.6.1.js VanJS, vendored unmodified (works offline on a LAN)
  shell.js            VanJS system bar (layout tabs, tiling/docking toggle, language, extensions, bus icon), URL routing
  layout-engine.js    recursive split tree, splitters, Blender headers, tab docking, error boundaries
  bus-client.js       the bus: a Zenoh session with the panel API (in browsers the native client over WebTransport,
                      else the same client over WebSocket; the native client in Node backends; the shell-wide singleton),
                      composed of kv.js, services.js, hub-info.js and payload.js (JSON payloads)
  zenoh-native/       the native Zenoh client, for Node and browsers: codec.js (the 1.x wire protocol), session.js
                      (the session API over any link), matcher.js, webtransport.js (the browser link), websocket.js (the WebSocket link), types.js (the value types)
  events.js           the event shape (event/<origin>/<name>): emit, parse, subscribe
  commands.js         the command registry (@studio/commands): handlers, run(), shortcuts and their keymap/ overrides
  i18n.js             t(), ownText(), plural rules, catalogs (@studio/i18n)
  extensions.js       extension status (KV) merged with the resolved manifest (/ext/<id>/manifest.json, once per rev):
                      the one catalog of panels, outputs, commands and contributions(point) (@studio/extensions)
  keyexpr.js          key expression rules (the Rust core has the same rules in core/src/keyexpr.rs)
  revision.js         KV revisions: newerRevision (revisions are timestamps, compared with this, not with < or -)
  presenter.js        presenter kit for live-output extensions (stage core, output page, monitor, transport)
  media-channel.js    timed media transport contract (live record, playhead from the clock, sync rule; also Node)
  media-follower.js   MediaFollower: a renderer element's seek/nudge/pause decisions
  media-play.js       playMedia(): autoplay after a refresh with no user gesture
  m3u.js              Extended M3U playlists: parse/write (also Node)
  rundown-format.js   the rundown file format (.rundown.json): parse/write; the Rundown writes these files, others read them
  sequence.js         a rundown file or M3U as a timeline: the items a graphic shows, item lengths, the position on a shared clock (also Node)
  presence.js         client names and presence per layout (liveliness tokens: a tab is present while it is connected)
  station.js          the browser profile's station id/name, shared by its tabs (ctx.station)
  ui-kit.js           h(), Btn/IconBtn/Field/Row/Card/Grid/Select, holdable, inlineEdit, promptPopover, <sc-fader>, <sc-meter>, <sc-toggle>, <sc-led> (shared singleton "uiKit")
  icons.js            the shared monochrome line-icon set: icon(name), iconEl(value), legacy glyph fallback
  table.js            createTable(): sortable columns, column show/hide menu, expandable and inline-editable cells,
                      inline row actions (shared by the Bus Monitor, KV Browser, Extensions and Commands panels)
files/
  ograf/graphics/     the bundled OGraf graphics (tracked); uploads and media land in files/<extension>/ (ignored by git)
  ograf/paper-shaders/  the bundled Paper Shaders graphics (tracked, with the vendored shader library)
ext/
  shell/              the shell's own tools as panels: Inspector, Channels, Clock & on-air timer, Bus Monitor,
                      KV Browser, Extensions (with the Services view), Web, Commands (no backend; always enabled)
  lyrics/             LenVerse songs: Verses and Songs panels + output pages (the Rundown imports setlists)
  bible/              Bible verse presenter on web-overlays data (VanJS UI) + OBS output page
  ograf/              EBU OGraf server (/ograf/v1) with renderer pages; the server modules are in server/ (README.md there)
  media/              media channels: switch images/videos into linked OGraf sources (the transport contract
                      and renderer helpers live in public/media-*.js)
  recorder/           universal KV recorder: configurable key expression patterns, a live event table and the
                      recorder/events read endpoint (no domain knowledge)
  logic/              reactive JavaScript rules over KV/bus values (one folding panel; declared inputs and
                      outputs, the engine straight on the backend's Zenoh session, run/test commands)
  chat/               operator chat: one shared, persistent message history in KV, a panel with a composer
                      and a held clear (the backend owns the read-only messages and trims the old ones)
  displays/           the Displays panel, and the backend that detects the hub machine's displays (OS level) and
                      launches and supervises the browser windows; plan.js is shared by both
  playout/            playout server (Node): channels, layers, takes, transitions, tally, audio and outputs;
                      derives gst/producer/*, gst/channel/* and gst/consumer/* from its KV state (server/*.js), has the layers/switcher/multiview/
                      audio/inputs/outputs/channels/inspector panels and WHEP previews, and serves /playout/whep
                      (server/whep.js, view.html) and the grid overlay (multiview.js, overlay.html)
  gst/                GStreamer engine (Rust gst-host, ext/gst/engine): reconciles gst/producer/*, gst/channel/* and
                      gst/consumer/*, GL mixer with hot-plugged layers, meters/loudness, RTSP mounts, the
                      gst/webrtc/offer and gst/webrtc/close queryables and the statically linked stromdsp-* audio elements
  dmx/                lighting (C backend dmx-host on zenoh-pico, ext/dmx/engine, built by `node ext/dmx/install.mjs`):
                      one KV record per show object under dmx/, Art-Net/sACN output, GDTF import, and the playback/
                      programmer/keypad/color/cues/fixtures/groups/presets/effects/types/outputs/monitor panels
                      with a WASM engine mirror
```

## Bible (web-overlays)

The `bible` extension reads `../web-overlays/static/bible/`: the translation indexes (`{t}.json.js`), the per-book chapter files and the prebuilt full-text index (`search/{t}.binverted.bin` + `addr.bin`, decoded with web-overlays' own `binverted.mjs`). Only translations with local text are listed: ampc, bot, csp, kjv, roh, seb, sep and ssv. Book files and indexes load lazily. Change the location with `config.webOverlaysRoot` or `BIBLE_ROOT=/path`. It only reads from web-overlays and never writes there.

- **Bible Operator** panel:
  - Type a reference (`Jn 3,16-18`, `jn 3:16`, `1 Kor 13`, `ž 23 1-3`, `1kor13,4`) and press Enter to go live, or click verses. Shift+click sends a range.
  - Chapter chips let you browse, and a second dropdown adds a parallel translation (book abbreviations are shared across translations).
  - The **WORDS** tab searches full text, with prefix matching and diacritics ignored. Click a hit to open its chapter, or double-click to go live.
  - **Preparing scripture:** Shift+Enter (or the header's **+**) adds what is typed to the Rundown as Bible Verse cues instead of going live: several references separated by `;` or new lines become one cue each, and a chapter alone (`1 Kor 13`) is the whole chapter. With nothing typed, it adds the selected verses: Alt+click selects a verse without going live, Alt+Shift+click extends the selection. The header's **per page** select (All, 1–5) sets `bible/per`.
  - **Paging a passage:** a taken passage longer than `bible/per` verses shows one page at a time; NEXT/PREV move through its pages (the tally shows `Jn 3,16-21 · 2/3`). NEXT after the last page goes to the next Rundown cue when the passage came from the cue on air; otherwise it pages on past the passage as before.
  - With the panel focused: `→`/`Space` next (pages by the current range size and crosses chapters), `←` previous, `B` blank, `Esc` clear, `/` focuses the input. All of these are commands whose shortcuts can be reassigned in the Commands panel.
- **Outputs** (lower third, full screen, transparent): in the Web panel's ★ Outputs menu, or as OBS sources: `/ext/bible/output.html` with optional `?mode=full`, `?bg=transparent`, `?numbers=0`, `?font=…` and `?accent=%23dc2626`.
- **State is the interface.** The backend applies these parameters (KV; any client writes them: the panel, a rundown cue, `curl -X PUT -d '"Jn 3,16"' http://studio.local:8000/kv/bible/ref`), and every write is a take. Every parameter, command and event: [docs/reference/bible.md](docs/reference/bible.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `bible/ref`: a reference (`"Jn 3,16-18"`, or a book id `"jn 3,16"`). A write by a client unblanks; NEXT/PREV keep the blank state.
  - `bible/translation`: re-shows the live passage. An unknown id is refused (the previous one is restored).
  - `bible/blank`: `true` hides the output and keeps the passage.
  - `bible/per`: re-pages from the verse on screen.

  The output is `bible/live` (read-only: `{ t, t2, book, chapter, verse, vcount, ref, verses, ref2, verses2, text, text2, visible, blank, page, pages, passage }`; `page`/`pages` count the pages of the taken `passage`), which the output pages and OGraf source links read. The commands `bible.next` / `prev` (the next/previous range; NEXT writes `bible/ref`), `blank` (`true`/`false`, none toggles) and `clear` are requests the backend answers. A reference that does not resolve is reported as `event/bible/error` (with `address: "bible/ref"`), which every station shows as a toast.

## Lyrics (LenVerse)

The `lyrics` extension reuses LenVerse's `modules/song/format.mjs` to read the song library (txt / md / OpenLyrics / OpenSong / ProPresenter) and the setlists in `var/list/*.txt`. By default it reads from `../lenverse`, relative to this project. Change that with `config.lenverseRoot` or `LYRICS_ROOT=/path`.

- **Lyrics Verses:** the loaded song as a plain top-down list. Click a verse to send it live.
  - The header has a **song search** (title, folder or lyric line; diacritics ignored), ¶ (show section labels such as VERSE 1 or CHORUS in the top-right corner of each verse; off by default and remembered per panel), then the presenter transport the Bible shares: previous verse, **NEXT** and **BLANK** (the promoted controls), clear (press and hold). The loaded song's title is a heading above the verse list (folder, format and verse count in its tooltip).
  - Click a search result to load that song ad hoc, without building a cue. The same search backs the Rundown cue editor's song field (`lyrics/suggest`, declared as the field's `x-ui.suggest`).
  - **`H` hides/shows the lyrics from anywhere** (except while typing in a field). With the panel focused: `→`/`Space` next, `←` previous, `Esc` clear, `/` focuses the song search. Clicking a verse sends it live. All of these are commands whose shortcuts can be reassigned in the Commands panel.
- **Songs** (the Songs panel): the whole song collection, searched by title, folder or lyric line (diacritics ignored), or browsed one folder level at a time (each level lists its folders, then its songs; inside a folder, breadcrumbs under the search lead back up). Search results name the folder each song lives in. Click loads a song, double-click loads it and goes live, drag (or the row's +) puts it into the Rundown as a song cue. Song files dropped on the list (or picked with the upload button of an empty folder) add .txt, .md, .xml or .json songs to the open folder (a file of the same name is replaced; a file that reads as no verses is refused; non-UTF-8 text is read as Windows-1250). A song's or folder's context menu also has **Rename…** (a song's title: the file keeps its format and folder; a name is never reused) and **Delete** (hold; a folder goes with its songs), both refused outside the songs folder (`lyrics/rename { path, name }`, `lyrics/delete { path }`). Rundown cues that load a renamed song, or a song in a renamed folder, follow it, and so does the loaded song.
  - Click a song to load it; double-click to load it and go live.
  - The Songs panel is for ad-hoc songs; there is no setlist target, because song order lives in the Rundown (the + appends to it).
- **Song order:** the Rundown drives the service. Its header imports a LenVerse setlist as song cues (a one-time copy; later list edits do not change the rundown); edit and run those cues in the Rundown. Setlists in `var/list` are still read by the import (LenVerse's own tools use the same files), but the hub no longer has a Setlist panel.
- **Outputs:** full screen, lower third, and transparent lower third. All three appear in the Web panel's ★ Outputs menu and work as OBS/vMix browser sources (`/ext/lyrics/output.html?mode=lower&bg=transparent`).
- **External control** is state: write the parameters `lyrics/song` (a song path: loads it into the Verses panel; the output does not change), `lyrics/index` (takes that verse of the loaded song, `-1` clears; a repeated write takes it again, e.g. after loading another song) and `lyrics/blank` (`true` hides the output). Run the commands `lyrics.next|prev|blank|clear` as requests. The output is the read-only record `lyrics/live`; the loaded song is `lyrics/current`. `curl -X PUT -d 2 http://studio.local:8000/kv/lyrics/index` takes the third verse.
- **Mirroring:** with `config.mirrorToLenverse: true` the live verse is also written to LenVerse's `var/song/verse.txt`.

## OGraf graphics

The `ograf` extension is an [EBU OGraf](https://ograf.ebu.io) graphics server. It comes with 100 graphics: 59 copied from SPX-GC, the nine official example packages from the [EBU OGraf repository](https://github.com/ebu/ograf/tree/main/v1/examples) under `ebu-ograf/` (minimal, logo, lower third, responsive lower third, headline, bar chart, scoreboard, weather, renderer test; MIT, copied unmodified), four transparent CSS-effect text graphics (neon text, metallic text, morphing text, stacked text), **Media from URL** for direct image, video and audio addresses, **Playlist** (an M3U playlist of images and videos, see below), and 26 [Paper Shaders](https://github.com/paper-design/shaders) background and image-filter graphics under `paper-shaders/`. They are ordinary stored files in `files/ograf/graphics/` and `files/ograf/paper-shaders/`, served under `/files/ograf/`: lower thirds, lyrics and Bible cards, clocks, tickers, backgrounds and more. The bundled graphics library is grouped by category (`broadcast/`, `media/`, `time/`, `interaction/`, `background/`, `utility/`, `scripture/`), with the `church-bg/` collection, the `ebu-ograf/` examples and the `paper-shaders/` collection kept as their own folders. Manifests follow the EBU graphics schema; Studio's own vendor fields use the required `v_` prefix (`v_unlisted`, `v_category`), and bundled graphics that lack an image thumbnail get a generated 640×360 `thumbnails/<id>.webp`. The **Graphics** layout has the panels (Graphics, Sources, Inspector, Compositor, Preview). A retired alias carries `"v_unlisted": true` in its manifest, so the Graphics panel does not show it as a card, while an id already used in a saved composition still loads. The Paper Shaders come with their 90 official looks as factory presets; their shader parameters are data fields, while positioning, scaling and rotation stay in the OGraf source transform (the shader's internal sizing is fixed by the graphic). The runtime `DELETE /ograf/v1/graphics/{id}` hides a graphic completely (unlisted and unloadable) and stores that in KV `config/ograf/hidden`. A graphic card's context menu has **Rename…** (in place; KV `config/ograf/names` maps an id to the operator's name, shown in every list, the source picker, presets and the Server API's graphics list, while `GET /graphics/{id}` still returns the manifest as its file has it; an empty name brings the manifest's back) and **Delete** (hold; the same hiding as the Server API's DELETE). Neither touches the graphic's files, so a bundled graphic is not seeded again and a shared module stays; sources and cues name graphics by id, so a rename breaks nothing (`ograf/graphicRename { graphicId, name }`, `ograf/graphicDelete { graphicId }`).

- **Renderers and sources:**
  - A renderer is an output page: `/ext/ograf/renderer.html?renderer=main`. Use it as an OBS or vMix browser source at 1920×1080; it is also in the Web panel's ★ Outputs menu and the Displays panel's output menu. The background is black.
  - Each renderer has sources: a **stable key** (the source name slugified, e.g. `lyrics`) and a **layer number** (draw order; higher on top). The key is what parameter keys and source links use, so external apps keep working when a source changes layer. The standard OGraf Server API still calls them RenderTargets `{ "layer": n }`; when several sources share a number, a numeric target selects the active source and keyed selectors address one variant.
  - The composition is **one KV key per thing an operator changes** (see **Parameters** below), which the hub saves in `data/state/` (every `ograf/*` key persists by default), so it survives restarts and a renderer page that opens later rebuilds it.
  - Renderers are **channels**, managed live: the Sources header's `⋯` menu adds (with a resolution), renames inline, removes (only when the channel has no sources) and copies the browser-source URL. Each channel is an instance, KV `channel/ograf/<id>` = `{ name, width, height, frameRate, renderType, description?, order? }`; any client adds, edits or removes one by writing or deleting that key (a channel that still has sources is put back, with a warning event). The manifest's `config.renderers` seeds `main` on first start. The Sources/Compositor/Preview selectors follow changes immediately — no restart — and **each panel keeps its own channel** (saved in the layout), so two Sources or two Previews can watch Program and Stage at once; only the *selected source* is shared across panels (Inspector/Compositor follow it). A stage screen is just another channel; its output page for OBS is `renderer.html?renderer=stage`, and lyrics reach it through its own target row (Inspector → ⇠ on the stage source's text field).
  - Each channel is **Realtime** (default) or **Non-realtime** (`⋯ → Rendering`). `renderType` is passed to every graphic's `load()`; a non-realtime channel does not autoplay, and the Inspector's **Time (ms) → Go** sends `goToTime()` to graphics that declare `supportsNonRealTime`. A source whose graphic does not support the channel's mode, or whose `renderRequirements` (resolution, frame rate, internet, engine) are not met, shows a **⚠** in its row with the reason.
  - A source row's background shows the static `actionDurations` progress of the last play/update/stop/custom action, so operators can see a 1 s lower-third animation or a 2.8 s custom action without watching the output.
- **Graphics:**
  - Every graphic appears as a card with a thumbnail: the manifest's `thumbnails` image, or else a live render with the graphic's default data, loaded only for cards near the viewport. A graphic that plays media declares `"mediaKind": "image" | "video" | "audio" | "any" | "external"` in its manifest; media-linked sources match the channel's item kind from that declaration (default `any`), so the media extension holds no graphic-id list.
  - **Presets** are their own cards with their own thumbnails (an explicit image, or a live render with the preset's data). A graphic can ship read-only presets in its manifest as `v_presets: [{ id?, name, data?, thumbnail?, description? }]`; operators save a source's params as user presets in KV `ograf/presets/<id>` (`{ name, graphic, data, thumbnail?, updated }`). Every card has a context menu (right-click, a long press on touch, or the menu key): a new source and Add to the Rundown, plus, on a user preset, rename, update from the selected source and change/remove its thumbnail (its trash button deletes it); a factory preset's menu copies it into user presets. Presets cover the schema-declared fields that are not driven by a source link; applying one restores the unlinked params and leaves lyrics/Bible/media links in charge.
  - Double-click loads a graphic or preset on a new source; **＋** adds another source. Cards can be dragged onto the Sources panel or the Compositor: drop one on a source/box to replace it, or on empty space for a new source. The Inspector's **★** menu applies a preset to the selected source or saves the current source as one (with an optional thumbnail upload).
  - **Upload** takes a graphic's `.ograf.json`, `.mjs` and asset files together and stores them in `files/ograf/graphics/`. Files copied into `graphics/` or `paper-shaders/` by hand are picked up too (both folders are watched), and ⟳ rescans on demand.
- **Steps on the hub clock:** a multi-step graphic (`stepCount` > 1, or -1 for an open count) steps with `playAction` `goto`/`delta`; the server keeps the step and stamps its origin, `stepAt` in `ograf/<r>/<s>/state`, which reaches the graphic as the vendor field `v_timing.atEpoch` (hub ms). The renderer gives every instance the hub clock (`el.clock()`), so a graphic that times itself from the step origin shows the same moment in every window and in a page opened late. A custom action with an integer `v_step` (`-1`, `1`) is a step, not an action: it runs as `playAction({ delta })`, so the server's step stays right. `ograf.nextStep` and `ograf.prevStep` step the panel's selection.
- **Playlist** (`media/playlist`): plays a **rundown file** (`/files/rundown/<id>.rundown.json`; type in the field to pick a rundown, `x-ui.suggest: "rundown/suggest"`) or an Extended M3U file (`#EXTINF:<seconds>,<title>` before each path; paths relative to the playlist), images and videos one after another. From a rundown it plays the cues whose `media` is an image or video file, skipping the rest (the Rundown writes each cue's `media` into the file, from what the cue items declare: `"duration": "media"` on an address, such as a Media channel's file; nothing is guessed from the actions): a cue that continues **at its end** plays for its duration, a **follow** cue for its wait, and a cue that **waits for GO** holds until the next step; each comes in with its own transition, else the rundown's, else the graphic's, and the rundown's **Loop** wins over the field. Fields: the file, **Image length** for items without one (5 s), **Loop** (wrap, or hold the last item), **Transition** (cut, fade, dip to black, slide, zoom) and its length, **Fit** and **Volume**. Items are steps: Play starts at the first item (or `goto`), **‹** / **›** (the `prev`/`next` custom actions) and `nextStep`/`prevStep` move, and the position is computed from the step origin and the item lengths (videos without a length are probed), so outputs agree and a late page joins mid-item, mid-transition. A video on screen follows that timeline like a media channel does (`MediaFollower`: one seek on a jump, then small `playbackRate` nudges), so drift never restarts the decoder. Every take re-reads the file, so playlist edits apply on the next take.
- **OGraf Sources:** each row shows its layer number and has separate icon-only **Play** and **Stop** buttons plus clear; multi-step progress is shown in the subtitle as `1/5` (current/total). Double-click the number to change the layer, or the name to rename it. The Inspector's **Layer number** field sets the same value. Sources with the same layer number form an **exclusive slot**: playing one hides and stops the others, and stopping it leaves the slot empty (no automatic fallback). Drag a source onto another to put it in the same layer number. Rows are ordered by layer (top first), then by name, so going on air never reshuffles the list. The backend keeps this invariant. The header has Stop all, Clear all and the output page.
- **OGraf Inspector:**
  - The selected source's data, as a form built from the manifest schema. It understands OGraf GDD types, SPX field types and plain JSON-schema types, including a file picker that uploads to `files/ograf/media/`.
  - **Media from URL** shows a direct image, video or audio address without uploading anything. **Auto** takes the type from the address's extension; **Type** overrides it for extensionless URLs. Image, Video, Audio and Lower clip sources also accept a pasted URL in their media field, but the URL cue makes it explicit and auto-detects the element.
  - Data fields use compact label + control rows like the cue editor. The label is the short schema title, and its native tooltip holds the full schema explanation (title and description) plus whether the field is required, so long field explanations do not take permanent space.
  - Edits are applied live. The header has icon-only **Play** and **Stop** and one button per custom action (no action menu); an action with a `schema` opens a parameter form and sends the payload to `customAction()`. An action can declare an optional `v_icon` vendor field for its header icon; without one the button is label-only. A custom action (and `playAction`) may return updated state in `ReturnPayload.result`; schema-declared fields are adopted into the source's `data`, or an explicit `result.v_data` patch is used, so counter actions such as the scoreboard's Goal buttons update the Inspector and every station. Graphics that support non-realtime rendering get a **Time (ms) → Go** row (`goToTime()`) when the channel is non-realtime. Below the form are numeric transform fields.
  - **Every field is a parameter key**, e.g. `ograf/main/lyrics/data/line_one` (the ⌁ menu copies it). Anything that writes a value there updates the field, including `curl -X PUT -d '"Hello"' http://studio.local:8000/kv/ograf/main/lyrics/data/line_one`.
  - **⇠** links a field to a lyrics, Bible or media-channel value (text, song title, section, reference, translation, file, loop, volume, speed, start/end or position). A `$visible` link (`ograf/<r>/<s>/link/=24visible`, e.g. `"lyrics/live#visible"`, written to KV) plays the source when that presenter goes on air and stops it when it is blanked or cleared. The link is stored on the source; moving it to another layer or renaming it does not rewrite anything, and clearing/reloading the same source key reattaches it.
  - **Media channels** appear under **Media · <channel>** in the same menu. Link a media source's media field (`file` or `url`) to the channel's **file** value: that is the whole connection. Play/stop and the source-kind choice (image source for images, video source for videos) are automatic; link loop, volume, speed, start/end or position too if the source supports them.
  - **Exclusive layer numbers:** to let lyrics and the Bible share one output, give each presenter its own source and set both sources to the same **Layer number**. Their normal ⇠ field links and `$visible` links do the rest; the backend switches the slot, so only one source is on air at a time. Stopping the active source leaves the slot empty until another source is played.
- **OGraf Compositor:** a live preview of the renderer with OBS-style transform editing of the sources:
  - drag to move, snapping to the canvas edges, centre lines and other sources (hold Ctrl to override);
  - drag the 8 handles to resize; corners keep the aspect ratio unless you hold Shift;
  - Alt+drag a handle to crop;
  - drag the top handle to rotate (Shift: 15° steps);
  - arrow keys nudge (Shift: 10 px);
  - right-click: fit, center, reset rotation or crop, bring forward or send backward (exchange the whole slot with the nearest one above/below, so they never merge);
  - the header toggles snapping and the safe-area guides (90% title-safe, 95% action-safe).
- **OGraf Preview:** the selected renderer at full resolution, scaled to the panel, with a checkerboard or black backdrop. Its sound starts **muted** (the output page is unaffected); the header's mute toggle unmutes only this preview, and the choice is saved per panel.
- **OGraf Server API** (the standard REST API for OGraf Controllers) is at `http://<hub>:8080/ograf/v1`. It supports:
  - graphics: `GET /graphics`, `GET` and `DELETE /graphics/{id}`, `GET /graphics/{id}/thumbnail?file=` (returns the image bytes with a 200, not a redirect);
  - renderers: `GET /renderers`, `GET /renderers/{id}`, `GET /renderers/{id}/target?renderTarget={"layer":1}` (or `?key=lyrics`; a numeric target selects the active source in that layer slot), and the renderer custom actions `stopAll` and `clearAll`;
  - graphic instances: `PUT …/target/graphicInstance/clear`, and `POST …/target/graphicInstance/load`, `updateAction`, `playAction` (with `currentStep` following the spec's step model), `stopAction` and `customActions/{id}`.

  Errors are RFC 7807 problem documents, and `550` means the graphic itself threw. Without a renderer page open, commands still update the state and answer straight away (with a status message saying so); the page catches up when it opens.
- **Parameters** (KV; `<r>` is the renderer id, `<s>` the source key). Any client changes the composition by writing these keys — a panel, a rundown cue, a control surface, a `curl -X PUT` to the REST API — and the backend applies each write (a write is a take); the manifest's `properties` declares them, and an invalid value is corrected or rejected with an `event/ograf/error` naming the key.

  Every parameter, command and event: [docs/reference/ograf.md](docs/reference/ograf.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `ograf/<r>/<s>/graphic`: writing the key again reloads a fresh instance.
  - `ograf/<r>/<s>/playing`: a take (`true` plays from the first step).
  - `ograf/<r>/<s>/visible`: show / hide without stopping.
  - `ograf/<r>/<s>/label`: a rename that changes the key is the panel API's `rename`.
  - `ograf/<r>/<s>/transform`: `{ x, y, w, h, rotation, opacity, crop: { l, t, r, b } }`; `null` fits the frame.
  - `ograf/<r>/<s>/data/<field>`: writes that arrive together become one `updateAction`.
  - `ograf/<r>/<s>/link/<field>`: the key that feeds the field is described in **Source links**; `$visible` is written `=24visible`.
  - `ograf/<r>/<s>/state`: the read-only record `{ graphicId, instanceId, name, step, action, loadedAt, activeAt }`.

  A field name with characters outside `[A-Za-z0-9_-]` is encoded in its key as `=` + the UTF-8 bytes in hex. A take from a rundown cue is a few writes, e.g. `ograf/main/welcome/graphic` = `"lower-third"`, `ograf/main/welcome/data/name` = `"Ann"`, `ograf/main/welcome/playing` = `true`; `ograf/main/welcome/playing` = `false` stops it.
- **Commands** (requests; the shell toasts a failure): `ograf.stopAll` and `ograf.clearAll` (an optional renderer id, or none for every renderer), `ograf.playSelected` (play/stop), `ograf.nextStep` and `ograf.prevStep` with the panel's selection `{ renderer, key }`. **Events:** `event/ograf/graphics` (the graphics list changed), `event/ograf/presets`, `event/ograf/error`.
- **Requests:** structural edits run as owner operations, queries on `ograf/<op>` (`load`, `rename`, `move` with swap, `clear`, `custom`, `presetSave`/`presetApply`/`presetDelete`, `graphics`, `graphic`, `presets`, `rescan`, `schema` for the Cue editor's dynamic fields, …; selectors take `key`, or `layer`/`renderTarget`) and write the same keys; plain value changes (data, transform, layer, playing, links) are parameter writes from the panels. Renderer pages answer `ograf/renderer/<id>/exec` and build their view from the keys (`ext/ograf/state.js`).

## Media

The `media` extension puts a friendly switcher in front of the existing OGraf media graphics. It owns **media channels**, not sources: you create the output sources in OGraf, connect their media fields once, and the panel switches what they play.

- **Channels:** user-named players with a kind (**Image**, **Video**, **Audio** or **Mixed**) — for example **Program** and **Background**, or one per screen. Add, rename, change the kind and remove them from the panel header. Each channel is an instance, KV `channel/media/<channel>` = `{ name, kind, order? }` (persisted; any client can add or remove one by writing or deleting the key), so every station sees the same list. A channel's state is its read-only live record `media/<channel>/live`, derived by the backend from the channel's parameters.
- **Control is independent of sources:** the panel only drives the channel; it never reads OGraf state and never cares whether a source is connected. In OGraf → Inspector, the user separately links a source made with an existing media graphic (Image, Video, Audio, Lower clip, Media from URL, the URL variants…) to **Media · <channel> · File**; link **Loop**, **Volume**, **Speed**, **Start**, **End** and **Position** too if those controls are wanted. The existing media graphics expose them (the file-based video/audio/lower clip gained `currentTime`, `speed`, `start`, `end`; lower-clip also gained `loop`).
  - On the OGraf side, play/pause/stop is automatic: when a source is linked, the channel shows the compatible sources (image → image sources, video → video sources) and hides the others. Several sources can follow one channel (Program and Stage, or an image/video alternative); they share the file and transport. Sources on different layers stay independent, so a Background channel and a Program channel can run together; the normal exclusive layer numbers still apply inside a layer. Pause is part of the channel's state (`paused` in its live record), not a linkable value: every source linked to the channel's file freezes and resumes with it.
- **Library:** images, videos and audio from the shared media store `files/ograf/media/` (`/files/ograf/media/…`), the folder the Inspector's media picker also uses. Using that content folder is not OGraf state: the panel never reads renderer/source state. Folders, search, upload, drag-and-drop and card thumbnails (images directly, video posters decoded lazily in the browser, audio lengths probed from metadata; no ffmpeg). Click a card to take it on the selected channel. The live card is red; a loaded-but-stopped item is outlined. On the OGraf side, whatever source is linked to the channel simply receives that `/files/ograf/media/…` URL in its media field. A file's or folder's menu has **Rename…** (the name only: a file keeps its extension and its folder) and **Delete** (hold); the panel offers them only for paths inside `media/`, and the hub keeps a rename in its folder. Cues and playlists that name a renamed file follow it (see Rundown).
- **Playlists** (slideshows of images, videos or both) are **rundowns**: each cue a Media cue on the channel that goes on **at its end**, the list looping. They head the library's top level as cards: the playlist service an extension declares (`media.playlists`; the bundled Rundown) lists them (`list`, every enabled cue shows an image or video) with their files, and says when they change (its `event`); the panel never reads or writes rundown records. Deleting a playlist (hold) asks that service (`remove`). A folder's menu **Make a playlist** makes one of its images and videos in name order (`create`); the header's playlist button does the same for the files in view, and a file's menu adds it to a playlist (or a new one). Drop library files on a playlist card to append them (`append`). The Media panel has no playlist editor: a playlist's cues (order, lengths, transitions, loop) are edited like any rundown's, in the Rundown panel, the cue editor and Rundown settings. Making or adding to a playlist never changes the show's active rundown. A playlist's menu **Add to the Rundown** (or Enter, or a drag) makes a Playlist cue (the OGraf **Playlist** graphic playing the rundown file). An `.m3u` file in the library is a card that **imports as a playlist** (click), or plays as it is from a Playlist cue (drag); the hub serves `.m3u` with an M3U type.
- **Transport:** play/pause and stop, a full-width timeline with draggable **Start** and **End** trim markers and a playhead, loop, mute/volume and speed (0.25–4×). Click or drag anywhere on the timeline to seek inside the trimmed range; drag a marker to trim (arrow keys move it by 0.1 s, Shift by 1 s, Home/End jump to the edges), and its time is shown beside it. The playhead is not reported by the players: the live record stores the moment playback began (`startedAt`, hub clock ms) and the base `position`, and the panel, every renderer and even a freshly opened output page compute elapsed as `position + (now − startedAt) × speed`. There is no feedback stream, so two windows stay together and a refresh lands at the same frame; each renderer page aligns its media elements to that shared clock on every animation frame (a one-shot seek when the channel's playhead is moved — a parameter write, a fresh page, a re-shown source — and a small `playbackRate` nudge for the remaining drift, so the decoder is never restarted every frame), so several output windows stay within about one source frame of each other once converged. **Pause** freezes the item while it stays on air (the origin is re-anchored to the frozen position); **Stop** takes it off air and captures the current position, so Play resumes where it stopped. The playhead holds at the trim out point or the file's duration, and a looped item wraps there; a finished item shows Play as **restart** and Play starts it again from **Start**. Only an explicit `position` write moves the playhead.
- **No transcoding:** the browser decides which files play; MP4/H.264 and WebM are the safe choices. The channel's volume starts at 100%; the browser's autoplay policy can block unmuted playback in a normal tab, so use the volume/mute button (OBS browser sources normally allow it). A renderer page refreshed without user activation starts a blocked element muted and restores its previous mute state as soon as playback is running, so an on-air clip keeps playing instead of holding a frozen frame; a Preview that was muted stays muted.
- **External control is state:** any client (a rundown cue, a control surface, `curl -X PUT -d '"/files/ograf/media/clip.mp4"' http://studio.local:8000/kv/media/program/file`) writes the channel's parameters, KV `media/<channel>/<param>`; the backend applies every write (a write is a take: writing the same file again restarts it) and keeps `media/<channel>/live` consistent. A parameter is the last write; the live record is the state.

  Every parameter, command and event: [docs/reference/media.md](docs/reference/media.md) (generated from the manifest). Behaviour the manifest does not describe:

  - `file`: take it: play from the beginning, unblank, unpause, reset the trim (title and kind come from the file name).
  - `paused`: pause commits the position; resume re-anchors `startedAt` (at the out point: restart from the in point).
  - `blank`: `true` stops (off air, position kept); `false` plays.
  - `speed`: a change keeps the visible playhead.

  Values are checked against the manifest schema: out-of-range numbers are clamped (the corrected value is written back), and an invalid write is rejected with `event/media/error` naming the key. **Commands** (requests, argument `{ channel }` or the channel id): `media.playPause`, `media.stop`, `media.restart` (seek to the in point and play). The Rundown's **Media** cue item writes `media/program/file`.
  - Playback has no feedback stream. `media/<channel>/live` carries `position` (the base at the last re-anchor) and `startedAt` (hub ms when that base began); every consumer derives elapsed from those and the shared clock.
- **Commands and rundown:** the Commands panel lists **Play / pause the media channel** (`K` by default), **Stop the media channel** (`Shift+K`) and **Restart the media item**; the backend serves them, and a Media panel supplies the channel it is showing, so the effect is the same for every station. Everything else is a parameter write, which a rundown cue records directly, e.g. `media/program/file` with a file URL.
- **State:** channel names/kinds and the live records (including `position` and `startedAt`) persist in `data/state/`; the source links are OGraf parameters, `ograf/<renderer>/<source>/link/<field>` (`"media/<channel>/live#file"`). The panel keeps only its channel and folder as panel view state.

## Playout and GStreamer

`playout` is a CasparCG-style playout and mixing server; `gst` is its GStreamer engine. They are two extensions, both
off by default (`config/ext/gst` = `{ "enabled": true }`, then `config/ext/playout` = `{ "enabled": true }`), because
they need GStreamer 1.24+ on the machine. The engine is a Rust binary, `ext/gst/bin/<target>/gst-host`; playout is a
Node backend. The full contract is in [ext/playout/README.md](ext/playout/README.md) and [ext/gst/README.md](ext/gst/README.md);
this section is the operator's view.

- **Install:** macOS `brew install gstreamer rustup`, then `rustup-init`; Debian/Ubuntu
  `apt install libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-tools gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice mesa-vulkan-drivers`
  and rustup; Windows the GStreamer MSVC runtime + devel MSI, `PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\pkgconfig`
  and the MSVC rustup toolchain. Build the engine with `node ext/gst/install.mjs` (Rust 1.92+; it links Strom's
  `stromdsp-*` DSP elements statically, see [ext/gst/README.md](ext/gst/README.md)).
- **Channels and layers:** `channel/playout/<c>` (the seeded `main` is 1920×1080@50, 48 kHz stereo, tally), and
  `playout/<c>/layer/<n>/*` for layers by z-order. A layer plays a **producer** — a colour, a media file (under
  `files/`), a browser page, a live input, a media-channel `live` transport, another channel or layer, or a range
  of layers (`route`, video only) — plus `next` preloaded behind it. Writing `producer` is a take: it cuts or runs
  the layer's `transition` (style, duration, easing, wipe, swap); the wipes are SMPTE 1–8/21–24 and Strom's 101–116 masks in a `glshader` pass, and the master FX styles (`glitch`, `flash`, `whipLeft`/`whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative`, `ripple`) run a post-mix `glshader` over the effect's base transition (ST07); `playout.play|cut|stop|pause|clear` are
  the relative operations, and the switcher's T-bar writes `…/layer/<n>/mix` (0…1). A layer also has `on`/`fade`,
  `transform` (normalized position/size, crop, rotation), `blend`, `key`, `levels`, `volume` and the audio strip
  records (`gate`, `comp`, `eq`), and its read-only `live` record.
- **Routes and clean feeds:** a `route` producer shows `channel:<c2>` whole (background included), one `layer` of
  it, or a `[min, max]` range of its layers (the CasparCG-way clean feed); a range is video only. A cycle is refused at the write (`event/playout/error`, `code: cycle`). An output with `layers: [min, max]`
  uses the sub-mix as its video and keeps the channel's audio (a clean feed). The tally resolves routes, so a PiP
  composition channel's inputs are on program of the channel that routes it.
- **Stingers:** `playout/<c>/stinger` = `{ file, layout, cutPoint, mix, layer, beneath }` and
  `playout.stinger` play the clip on reserved layer 2000 and take the program beneath it at the analyzed cut
  point; a track-matte clip is cropped and played as classic until T34's matte pass.
- **Audio:** the channel's `master` dB and `masterProcessor` (`ebu-r128`, `atsc-a85`, `streaming`, `speech`) drive a
  master `volume` → `stromdsp-broadcastprocessor` → `stromdsp-meter` → `level` chain. Each layer side has gate →
  compressor → EQ → fader; a neutral record (all disabled) changes no sound. Meter frames arrive at 25 Hz on
  `playout/<c>/meter` (four bytes per layer in layer order, then the master); loudness JSON arrives at 2 Hz on
  `playout/<c>/loudness` (`momentary`, `shortTerm`, `integrated`, `range`, `truePeak`, `samplePeak`, `rms`,
  `correlation`, `channels`, `time`; silence is −200). The broadcast processor adds 5.60 ms in `standard` mode at
  48 kHz, inside the one-frame budget at 50p.
- **Inputs and outputs:** `playout/input/<i>` is a shared live source (SRT/RTSP/URI/device/NDI/DeckLink, a browser page, a media channel, a text card, or a solid colour). An input
  runs while a layer references it or its record says `always` (a listener or WHIP input defaults to always). The
  Inputs panel's **Add input** menu also lists the other extensions' output pages under **From output page**, so
  an OGraf renderer (or any output page) becomes a page input in one click, and the media channels under **From
  media channel**, so a clip or still in the Media panel becomes a switcher/multiview source that follows the
  channel's playhead and holds its last frame (or loops) at the end. An
  output is `playout/<c>/output/<o>` = `{ kind: srt|rtsp|rtmp|record|ndi|screen|decklink, url, mode, … }`, running
  while its `on` field is true; its `status` is `starting` → `live` → `retry`/`error`, or `unavailable` when an
  optional runtime is missing. `layers: [min, max]` makes a clean feed: the sub-mix as video, the channel's full
  audio. The engine builds SRT, RTSP (serve/push), RTMP, NDI, DeckLink and a native `screen` output: the
  playout picture in a window or full screen on a chosen monitor of the hub machine, with local audio, no
  browser in the path. A media file is probed once so a silent clip gets a video-only graph. NDI needs the NDI
  runtime, DeckLink Blackmagic Desktop Video; neither is bundled, and a missing plugin (or no window server for a
  screen output) leaves the rest of the channel running (`ext/playout/README.md`).
- **Previews and multiview:** the `switcher` panel shows two WHEP previews, the channel mix and the bus layer's
  back side; the Layers panel is a control table (no preview), and a layer's transform is edited in the Inspector. `playout.grid`
  writes layers 1…n as the cells of `2x2`…`2+8` and adds `overlay.html` on layer 17 (labels, tally, meters, clock;
  without an engine browser source the panel draws the labels and tally borders over the WHEP instead).
  The `multiview` panel opens on its **Inputs** view: one live WHEP preview per input, arranged in the selected
  layout's cells for switching (a click stages the target layer's `next`, a double-click cuts); **Compose** runs
  `playout.multiview` to build all inputs as one real GStreamer channel (grid layers + `overlay.html`,
  created/reused as `mv`/`multiview`, layout auto-fitted when needed) and switches to its **Composed** view. That
  channel is then watchable in the panel, through its `view.html` page, or as a screen/SRT/NDI/… output added in
  Outputs. The Composed view also runs Build, which fills empty cells from the inputs and asks before building
  under a channel's program layers. The Inputs table lists state and tally only.
- **Panels:** `layers`, `switcher`, `multiview`, `audio`, `inputs`, `outputs` and `channels` are the operator
  views; drops from the Media library and output pages write `next`/`producer`. Channels adds and removes the mix
  channels; Inputs, Channels, Outputs, Layers and Audio select an item, and the shell's **Inspector** edits it with
  playout's contributed editor (`inspect/item.js`: a channel's format/order/tally, the input/output record, a
  layer's transform/key/levels/transition/audio strip, or the master processor); the selection is the layout's and
  carries its channel. The `view` output page is a WHEP
  player (`/playout/whep/<channel>`, with `whep-client.js`).
- **Where the state lives:** KV under `playout/**` and `channel/playout/*`, the derived engine primitives
  (`gst/producer/*`, `gst/channel/*`, `gst/consumer/*`, all `"persist": false`), and streams/events
  (`playout/<c>/meter`, `/loudness`, `event/playout/*`); input and output state is
  `playout/input/<i>/status` and `playout/<c>/output/<o>/status`, derived from the engine's `gst/*/status`. The engine replays the three primitive
  namespaces after a restart; playout re-derives its keys from the KV state after a crash, and a hub restart
  restores the persisted playout keys. The engine offers no arbitrary graph runner: a custom source or output is a
  Producer/Consumer pipeline string, validated and executed by the engine.

## Rundown

The `rundown` extension is the show's spine: a QLab/CasparCG-style cue list where **each cue is a flat list of actions**, and an action is one **Zenoh operation** on one **wire key**: `{ op: "put"|"delete"|"get", key, value }`. The key is the address every extension shares: a key under `kv/` **writes that parameter** (a KV write: `kv/lyrics/song`, `kv/media/main/file`, `kv/ograf/main/lower/playing`), `command/<ext>/<id>` **runs a command** (a get; the value is its argument: `command/lyrics/next`), and any other key **publishes** a message (`playout/main/meter`). A rundown therefore records and replays state, and any extension's new parameter is cue-able the moment it exists. Cue lists are **files**, `files/rundown/<id>.rundown.json` (the record with a `{ "format": "studio.rundown", "version": 1 }` header; `RUNDOWN_FORMAT` in `public/rundown-format.js`), mirrored in KV (`rundown/list/<id>`) so every station sees the same rundown and late joiners get it at once: the backend loads the files at start (the file wins; a list found only in KV is written out), writes every change back, and loads a file uploaded or written through the hub. The same file plays on the server (the engine, GO) or in a graphic (the OGraf **Playlist** graphic plays its image and video cues, frame-accurate in every output window, with transitions). The backend is the engine: it owns the playhead (KV `rundown/live`) and fires cues on GO and when `rundown/cue` is written.

Every parameter, command and event: [docs/reference/rundown.md](docs/reference/rundown.md) (generated from the manifest). Behaviour the manifest does not describe:

- `rundown/active`: the list id GO drives (the Rundown panel's picker, shared by every station).
- `rundown/cue`: a write is a take: the same id again fires it again.
- `rundown/live`: while an auto-continue waits, `followAt` is the hub time (ms) it fires and `followDuration` its wait (both `0` when none).
- `rundown/list/<id>`: `title` may be absent (the row derives a name from the actions). `loop`: after the last cue GO and auto-continue start again from the first. `transition` (cut, fade, dip, slide, zoom; ms in `transitionDuration`): on the list the default, on a cue the way into it, used when a graphic plays the rundown (the server cuts).
- `go` / `back` / `reset` (requests): `go` fires the next enabled cue and advances (it replies once the cue fired, and fails with a reason, e.g. no rundown selected); `back` moves the playhead back without firing; `reset` moves it to the top.
- `event/rundown/error`: an action failed (`address` names it); firing continues.

- **Rundown panel:** the cue list with the **GO transport**.
  - The header picks the active rundown (`rundown/active`) and manages the lists (new, rename, delete, and import what extensions offer as `rundown.import`: Lyrics offers its LenVerse setlists); the **Add cue** row after the last cue adds an empty cue at the end. A neighbouring station's change never makes the auto-activation race overwrite the shared active list. An imported setlist becomes song cues `[lyrics/song = path, lyrics/index = 0]`. Songs, Bible verses and passages, graphics and media files can be dragged in from their panels.
  - Rows are numbered and show what each cue actually does — the song path, Bible reference, graphic name — not the addresses (consecutive actions of one cue item, such as a song's two writes, are named once); the tooltip keeps the technical detail. A cue with no title shows a name derived from its content (the song's file name, the reference, the graphic id), so cues can stay untitled. Click selects (the Inspector edits it), Enter, double-click or ▶ fires that cue now (a write of `rundown/cue`); the row's context menu (right-click, a long press on touch, or the menu key) fires, renames in place, enables/disables, duplicates, toggles "continue automatically" and removes. The ▶ button stays visible (no hover needed). The second line shows the content and the cue's duration (its own, or dimmed its media file's length, in the shared `1h2m3s` notation). Drag above/below a row or Alt+↑/↓ reorders, Delete removes, also the cue on air (one write; the next cue takes over). **Red bar = playhead, green = next, blue = selection.** A cue with an incomplete action shows **⚠**; an auto-continue cue shows **⟶ 2s**, and while its wait runs the on-air row carries a countdown sweep (every station, offset from the hub-clock schedule). The list scrolls to keep the next cue in view as the show moves.
  - The header **GO** button carries the next cue's title in its tooltip; ◂ steps the playhead back without playing it and ⤒ resets it to the top (press and hold). If the engine is not running, the cue list stays visible, a banner explains it, and GO is disabled until it answers again.
- **Cue editor** (the Rundown's contribution to the shell **Inspector**, `inspect/cue.js`): the structured editor of the selected cue — the flat model with a face on it.
  - The header has the enabled switch, **Fire** and **Add**, which opens a menu of the cue items extensions register (Lyrics Song, Bible Verse, OGraf Graphic, …) plus the generic Address item, and inserts that item's actions with their editors open — an item may insert several (a song is `kv/lyrics/song` + `kv/lyrics/index`). An empty cue shows the same items as one-click buttons.
  - Every parameter is edited with the form its extension's manifest schema declares (the song path searched in the lyrics library, the verse number…). A dynamic schema (`x-ui.remote`) is fetched from its owner through `<ext>/schema { address, actions }`: an OGraf graphic action selects from the graphic library and adds one `ograf/<r>/<source>/data/<field>` action per default field, each edited with the graphic manifest's field schema (selects, colours, checkboxes). The **Address** editor covers everything else: its autocomplete offers the registered items, every declared parameter, every backend command (`command/…`) and the keys this rundown already writes, and the value is the parameter's form when it has a schema, else plain text or JSON.
  - Timing per cue: wait for GO, **continue automatically** after a wait in ms, or go on **at its end** (after the cue's own duration: a slide, a clip) — the ⟶ toggle in the rundown row switches automatic on and off, and the cue editor picks among the three and edits the wait. A chain keeps time: each wait counts from when the cue was due, not from when its actions finished. A manual GO, take or reset cancels the pending chain.
  - **Rundown settings…** (the manage menu) opens the rundown's own settings in the Inspector: name, **Loop** (also a toggle in the menu) and the default transition with its length.
- **Running cues:** actions run in order, each awaited — a parameter write, a command's reply (up to 4 s) — so a song is loaded before its verse is taken. A failed action (an invalid address, a command nobody serves, its error) is an `event/rundown/error` event that every station toasts, and does not stop the show: the next action runs and the playhead still advances. GO skips disabled cues; a take of `rundown/cue` fires a disabled cue too. The engine's own commands (`command/rundown/go` in a cue) are sent without waiting, so a cue can GO on.
- **Cue items are contributions:** an extension declares what the Add menu offers in its manifest, `"contributes": { "rundown.cue": { "<id>": { icon?, address, value? | actions: [{ address, value, show?, required?, duration? }], match?, order? } } }`, with the title in its own catalog as `contributes.rundown.cue.<id>`. `show` (`value`, `file`, `leaf`, `percent`) is how a row names the action's value `required` marks the cue incomplete (⚠) while it is empty, and `duration: "media"` makes the length of the media file in the value the cue's duration (shown as 10h11m12s; the Inspector can set its own). `{channel}` in an address is the extension's first channel (`ograf/{channel}/cue/graphic` → `ograf/main/cue/graphic`); `match` (default: the first address) is the address pattern the item represents in existing cues (its icon and title). Items follow the extension: disabling it removes them from the menu. An action with no contributed item still works through the Address editor. OGraf contributes **Playlist** (`ograf/{channel}/playlist/*`: graphic, playlist file, playing), whose duration is the playlist's total length.
- **Adding from other panels:** `rundown/add { item, value?, title?, actions?, channel?, list?, at? }` builds the cue a contributed item names (the payload panels drag) and appends it to the active rundown (or inserts it at `at` in `list`), replying `{ id, list, rundown, title }`. A panel's **Add to the Rundown** uses it when no Rundown panel is open (the `shell.cueTarget` contribution), so preparing scripture or a playlist needs only the Bible or Media panel.
- **Making and finding rundowns:** `rundown/create { name, cues: [payload], loop?, transition?, transitionDuration? }` makes a new rundown of cue payloads (its file is written before the reply `{ id, name, url, n }`; it does not become the active one; the Media panel makes its playlists this way). `rundown/suggest { q }` lists rundown files by name (`{ items: [{ value: url, label, hint }] }`) for fields that take one. `rundown/lists { media? }` → `{ items: [{ id, name, url, cues, loop }] }` lists the rundowns with their files (`media: true`: only playlists, whose every enabled cue shows an image or video); `event/rundown/lists` says they changed. `rundown/delete { id }` removes a list and its file (the show's active rundown is refused). In a file every cue that shows a file carries `media` (its URL, from the cue items' `duration: "media"` declaration), computed on each write and never stored in KV; files written before are given it when the Rundown starts.
- **Renames follow into the cues:** a stored file renamed anywhere (`event/<ns>/file` with `op: rename`, e.g. the Media panel's Rename…) rewrites every cue value that is its `/files/…` address (or one inside a renamed folder; with or without an origin, keeping a query); a library item renamed by its owner (`event/<ext>/renamed { address, from, to, folder? }`, e.g. a song) rewrites the values of actions on that address. A cue or playlist named after what was renamed takes the new name. A renamed rundown file is the same list under its new id. A Playlist graphic already playing reads its file again when an item fails to load, so it picks up the new addresses without a new take.
- **Presenters hand on to the show:** a presenter that runs out of content asks `rundown/continue { address, value }`; the Rundown GOes only if the cue on air wrote that value to that address (so a hand-taken passage never moves the show), and answers `{ advanced }`. The Bible uses it: NEXT after the last page of a passage taken by a cue goes to the next cue.
- **External control:** run the command with a request (`curl http://studio.local:8000/command/rundown/go`), or write the parameter (`curl -X PUT -d '"cue-id"' http://studio.local:8000/kv/rundown/cue`).
- The playhead is restored after a restart; auto-continue chains are not resumed.

## Recorder

The `recorder` extension is a universal KV recorder: it captures every change under one or more key expression patterns and keeps the take in memory for the Recorder table. It knows nothing about lyrics, graphics or timelines; a feature that needs a take reads the event log and decides what to do with it.

- **Patterns** are ordinary KV state, `recorder/patterns` (an array of key expressions such as `lyrics/**`, `media/**`, `channel/**` or `**`). `*` matches one chunk and `**` any number of chunks. The Recorder panel's Patterns toggle opens the list, where the array is edited in place; the backend validates it and restores the previous list on an invalid write. Patterns can change while recording: the watchers restart and the current values of newly matched keys join the take at that point. The defaults are `lyrics/**`, `media/**`, `ograf/**` and `rundown/**`; the recorder never records its own `recorder/` keys.
- **Recording** is commands, not a parameter: `recorder.start` starts a new take (discarding the previous one), `recorder.stop` freezes it and `recorder.clear` discards it while stopped. With a `{ query }` argument, `recorder.clear` removes only the events whose key/value text contains that query; without it, it clears the whole take. Each matching key is recorded at start as its current value (`initial: true`), then every revision after it, including a write that repeats the same value. An event is `{ seq, at, key, value, op, revision, initial }`: `at` is milliseconds since the take started, `op` is `put` or `del`, and deletion carries `value: null`.
- **Playback** is `recorder.play`; it replays the take from the beginning by writing the recorded KV puts and deletes at their recorded offsets. `recorder/state#status` is `playing` while it runs, and `recorder.stopPlayback` stops it. Recording, playback and clearing are mutually exclusive; a manual stop waits for already-queued writes before returning to idle.
- **The take is in memory**, not in KV: a backend restart loses it. `config.maxEvents` (default 20000) bounds it; at the cap the backend stops with `event/recorder/error` (`code: "overflow"`) and keeps what it captured. The event log is read through the queryable `recorder/events` `{ since?, limit? }` → `{ epoch, seq, first, reset, events, state }`; `since` is the last sequence the caller saw, `reset` says the caller's window is too old and should clear. **Save** (`recorder.save`) writes the full take as JSON to `files/recorder/recordings/` and returns `{ file, url, count }`, so it can outlive the backend or be consumed by another tool.
- **Panel:** Record/Stop and Play/Stop playback are the transport; the header also has a key/value filter, follow-new-events, a Patterns toggle, Save and a held Clear. There is no event counter. The table shows time, key and value (click a value for pretty JSON; the revision column is hidden by default) and keeps the latest 5000 rows; `recorder/events` can be paged by `since` for more. The row's crosshair filters the table to that key. With a filter active, the held clear removes every matching event (not only the loaded rows); with no filter it clears the take. Save always writes the full take; the filter only affects the table and Clear. The Patterns toggle folds the watched-key list into the panel: click a pattern to rename it inline, add from the strip's header and remove from the row. `recorder/state` is the read-only live status `{ status, startedAt, endedAt, duration, count, epoch, error, playStartedAt, playEndedAt, playDuration }` and is ephemeral (`persist: false`).

## Logic

The `logic` extension is a small reactive layer: a rule declares the values it reads and writes, and its code computes the outputs from the inputs. All rules live in one folding panel; a collapsed row is its name, status and Run button. [ext/logic/README.md](ext/logic/README.md) has the details.

```js
{
  name: 'Duck the music while lyrics are up',
  enabled: true,
  in: { lyrics: ['lyrics/live', null] },
  out: { volume: 'media/music/volume' },
  code: 'out.volume = inp.lyrics?.visible ? 30 : 80;'
}
```

- **Inputs and outputs are declared.** `in` maps an alias to a key, or to `[key, default]`; `out` maps an alias to a key. A plain key is a KV key, `bus:<key>` a bus key. An input without a default must have a value before the rule runs; one with a default runs with it until a value arrives.
- **The code** is the body of `function (inp, out, state, now)`: it reads `inp.<alias>`, assigns `out.<alias>` (`undefined` writes nothing, an unchanged value is not written again) and may keep values in `state`. `now` is hub time in ms. It is compiled once per record revision and runs as plain JavaScript in the Logic backend: no sandbox and no time limit.
- **Reactive runs:** an enabled rule runs once when ready, then whenever an input changes. Changes are batched per event-loop turn (`config.debounceMs` waits longer), and a rule fed by another rule's output runs in the same batch. More than `config.maxRunsPerSecond` (100) runs a second pauses a rule as a possible loop until it is edited. The engine runs straight on the backend's Zenoh session (`ext/logic/transport.js`).
- **The panel** shows the open rule's inputs and outputs (alias, key, default) and a code editor (line numbers, Tab indentation, Ctrl/Cmd+Enter to run, Ctrl/Cmd+S to save), with Test results. The backend status is in memory (`logic/status`), never in KV; the panel polls it once a second. A conflict from another station offers Reload or Overwrite.
- **External API:** the commands `logic.run` (evaluate and write, even when disabled) and `logic.test` (the same without writing) take `{ id }` and return `{ ok, outputs: [{ alias, key, value }], ms }`. The queryable `logic/status` returns readiness, run counts and errors; `logic/eval/<id>` is the rule as a callable service: a dry run with the given `{ <alias or key>: value }` overrides, returning the outputs by alias. `logic/rule/<id>` is the record `{ name, enabled, in, out, code }` and persists with the extension's other keys.
- **Old records** (`input[...]` and `return { ... }`) are not run: a parameter link converts itself, any other shows "old format" until it is edited.

## Chat

The `chat` extension is the operators' shared chat: every station on the hub reads and writes the same history.

- **One history, one owner.** Each message is its own KV record, `chat/message/<id>` = `{ text, author, station, time }` (`time` is hub time), written by the backend as a read-only property. The panel only reads them, so two stations sending at once never overwrite each other. The newest `config.maxMessages` (default 500) are kept and the rest are deleted; the history persists in `data/state/` like any extension state.
- **Commands:** `chat.send { text, author?, station? }` posts a message and returns its key (the panel fills the author and station from the station's own name and id); `chat.clear` deletes the history and returns `{ deleted }`.
- **Panel:** the log fills the panel, the composer sits at the bottom (Enter sends, Shift+Enter is a newline), and a jump-to-latest control appears when the log is scrolled up. The header's held Clear empties the history. While the backend is offline the history stays readable and the composer is disabled.

## Shell

- **Built-in layouts by role:** Director (`/td-desk`: rundown, media, multiview, switcher, Inspector), Worship, Graphics, Audio and Engineering (channels, inputs/outputs, extensions, logic, bus and KV). Each has an Inspector; Reset to factory layout restores one.
- **Panels by role:** the panel picker groups panels by what the operator does with them — Operate, Browse, Sequence, Monitor, Inspect, Configure, System — with the extension as each entry's hint, so the same job is in the same place whatever extension offers it.
- **One selection per layout:** clicking a source, layer, cue or channel selects it for the whole layout, and the **Inspector** edits it (the extension's contributed editor, else the record's declared schema). The **Songs** and **Graphics** panels browse what can be put on air, and **Channels** lists every channel in the studio by owner.
- **Layouts have URLs:** `http://studio.local:8080/worship`, `/td-desk`, … The layout tabs are links, so middle-click opens a layout in another browser tab, and back/forward work. Bare `/` opens the last used layout.
- **Reorder layouts:** drag a tab, or focus it and press `Alt+Shift+←`/`→`. The order is shared by every station in KV (the `order` field of `layout/<id>`).
- **Lock the layout:** the padlock in the system bar (`shell.lockLayout`, saved per station as `localStorage` `studio.locked`) hides the add control and blocks splitter dragging, tab docking, pane split/close/panel switches and layout edits, while tab switching, cycling and Solo keep working. Right-click a layout tab for **Rename**, **Duplicate**, **Restore deleted built-in layouts** and **Delete** (hold; it deletes the layout for every station, and the toast that follows has **Undo**); a built-in layout also offers **Reset to factory layout**, which calls `hub/layout/reset` and restores `core/src/default-layouts.json` for every station. A deleted built-in layout has no tab left, so the restore item (also the command `shell.restoreLayouts`) asks the hub for its built-ins (`hub/layout/builtins`) and resets the missing ones.
- **A panel whose extension is off:** its pane says so by the panel's name ("Multiview (unavailable)") and offers **Turn on <extension>** (a `config/ext/<id>` write, allowed while the layout is locked since it edits no layout) and **Open Extensions**; **Choose another panel**, which edits the shared layout, comes last.
- **Who is here:** click your name chip in the system bar to set a name (stored in this browser's `localStorage`). The chips list everyone connected to the current layout. Presence is a liveliness token `presence/<layout>/<client>/~<name>`: it exists while the tab is connected, goes away when the tab closes or switches layout, and is never stored in KV or `data/state/`.
- **One accent vocabulary everywhere:** red = on air, green = next up, blue = selection. In lists the state is a strong bar and tint on the row, no text badges; a status light shows health only.
- **Destructive controls are held, not clicked:** `hold: true` on a header button (or `holdable()` from the UI kit) makes it fire only after a press-and-hold sweep — blackout-adjacent buttons, kill, clear and timer reset. BLANK stays instant on purpose: it is the panic control.
- **Pane header:** in tiling mode it reads `[panel selector][the panel's own header items]`, and the selector's menu holds split ◫ ⊟, maximize ⛶ and close × above the panel list. In docking mode the tab already names the panel, so there is no selector: clicking another tab switches to it, and clicking the active tab or right-clicking any tab (or the menu key) opens the same menu for that tab, the tab row ends with `+` (add tab), and the header underneath holds only the panel's own items. It is hidden when the panel adds none. Only the active tab shows its ×; closing a pane's last tab closes the pane. In tiling mode a pane holding several panels shows `n/N` next to the selector: it lists them by name (the `shell.nextTab`/`prevTab` commands step through them by key). Header items keep a readable width; what does not fit scrolls sideways (the mouse wheel scrolls it), with a fade on the side that has more.
- **Extensions:** the header icon opens a regular **Extensions** panel. It shows one value per column — status, name, description, id, version, pid, uptime, restarts, panels, outputs — and the enable/disable switch (it writes `config/ext/<id>`) plus reload/restart/kill actions. Its **Services** toggle switches to every service endpoint in the studio (`bus.services()`), with the service, the endpoint key and the session (short zid). Its **Dev** toggle is dev mode (`config/hub/dev`): while it is on, saving an extension's files hot-reloads it (panels remount, the backend restarts); leave it off during a show.
- **Web panel:** any URL in an iframe, with an address bar in its header (`host:port/path` and `/path` work), reload, a 16:9 frame toggle, open in a new window, and a ★ Outputs menu listing every output page extensions register.

### Header API (for panels)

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
```

Panels build controls from `ctx.ui.Btn`, `IconBtn`, `Field`, `Card`, `Grid` and `Select`; those emit the shared `sc-*` classes. A panel that switches an extension-owned channel uses `ctx.ui.channelPicker(ctx, { ext, value, onChange, … })`: it builds the header select, the optional add/rename/remove menu and the order-then-name sort, while the panel keeps its own KV watch and per-panel `ctx.state`. Extension CSS should add only domain modifiers on top, never a second button/card/field implementation.

Panels open no modal dialogs (the shell's command palette is the only one). A single value is asked for in place: `ctx.ui.inlineEdit(host, { value, onCommit })` renames inline, `ctx.ui.promptPopover(anchor, { label, value })` returns a promise for one field in a popover (Enter submits, Escape or a light dismiss cancels), and a destructive control holds: `holdable(el, { onConfirm })` or `hold: true` on a button or a menu item fills red while pressed. Never call `window.prompt`/`window.confirm` in a show, because they block the tab.

Icons are semantic names from the shared monochrome set in `public/icons.js` (re-exported by `@studio/ui-kit`): `clock`, `sources`, `play`, `trash`, `star`, … Legacy single-character glyphs still render, but new panels and manifests should use names so every surface shares one icon language; `uiKit.icon(name)` / `uiKit.iconEl(value)` render the same SVG.

Prefer the header over a toolbar row inside the panel body: it costs no vertical space. When the items don't fit the pane width, buttons that have an icon drop their text label automatically (it stays in the tooltip), and whatever still doesn't fit scrolls sideways. Items with the `hidden` attribute are removed from the header layout.

What the bundled panels put there:

- **Bus Monitor:** key pattern, msg/s, pause, clear.
- **KV Browser:** key filter, key count, expand all / collapse all; double-click a writable value to edit it with its schema control (read-only values stay view-only).
- **Bible Operator:** translation, parallel translation, reference/search input, REFERENCE/WORDS switch, then the transport.
- **Lyrics Verses:** song search, ¶ labels and the transport in the header; the loaded song's title is a heading above the verses (folder, format and verse count in its tooltip).
- **Songs:** search, with the open folder as breadcrumbs below it (each segment opens that folder).

### Data tables (for panels)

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
- **Column widths:** drag a header's right edge to make it a fixed pixel width; the `1fr`/`minmax()` columns reflow around it. Dragging cannot go below the header label's own width (or `minWidth`; `minmax(90px, …)` is a declared minimum too), and the full name is on the header's hover title — a tight column crops instead of showing an ellipsis. Double-click the edge (or press Home on it) to shrink the column to its minimum width; arrow keys resize by 8px (Shift: 24px). `width: 'auto'` sizes a column to its content.
- **Column order:** drag a column name onto another header to move it before or after that column; the actions column stays pinned last. A pinned column (the row actions, or any column with `pinned: true`) also sticks to the right edge while a wide table scrolls sideways.
- **Narrow panels:** header labels crop rather than ellipsize, and hovering one shows its full name; header text itself never forces the table to overflow.
- **Expandable cells:** `expand(row)` returning text or a Node adds a caret; clicking the cell (or Enter/Space with it focused) shows the content in a full-width detail row. String content is shown in a `<pre>`. Add `expandable(row)` when producing that content is expensive: it decides the caret cheaply and the content is built only when opened.
- **Inline editing:** `edit(row)` returns `{ value, onCommit, placeholder? }`; double-click or F2 opens a plain input in place. Enter/blur commit, Escape cancels.
- **Schema editing:** `edit(row)` may instead return `{ schema, root?, value, t?, filePicker?, widgets?, onCommit }`. The table renders the JSON-schema control for the field and refuses to edit when `isReadOnly(schema)` is true. Text, number, enum select, checkbox and color edit inline; textarea, file, object and array values open a small popover (objects and arrays use `recordForm()`, so nested groups and repeaters work) where Save/click-outside commits and Escape/Cancel discards. The owner's `onCommit(value)` writes the value; the KV Browser and the playout Channels, Inputs and Outputs tables use this.
- **Row selection:** `onRowClick(row)` makes the row a pick target (click, Enter/Space) without stealing clicks from buttons, links and form controls; `rowSelected(row)` marks the picked row with the shared blue selection background and `aria-current`. The row's own data is unchanged — a panel keeps the selection in KV or in the layout's selection (`ctx.selection`).
- **Inline row actions:** `actions.cell(row)` returns `{ icon|label, title, onClick, danger?, disabled?, hold? }` buttons in the last column (`hold: true` makes the button press-and-hold, for destructive actions).
- **Row hooks:** `rowClass(row)` adds classes (on-air, selected) and `rowAttrs(row)` adds row attributes such as `data-layer` for a panel's drag/drop delegate.
- **Saved setup:** pass the panel's `state` and a unique `store` key. Column order, widths, hidden columns and the sort are written to the tab's state (so they travel in `layout/<id>` in KV) and restored when the panel remounts or the layout is opened again.
- **Efficiency:** rows are only re-rendered when `rowVersion(row)` (or a column's `version(row)`) changes, and `addRows(..., { at: 'start' })` prepends a batch without rebuilding the list. Without a version function the row object itself is the version, so pass new row objects when content changes (the Bus Monitor appends immutable rows).

### Output pages

Extensions declare pages meant for OBS/vMix or monitors in their manifest. They show up as shortcuts in the Web panel, the Extensions panel and the Displays panel:

```json
"outputs": [{ "id": "lower", "url": "output.html?mode=lower" }]
```

The title is `outputs.lower` in the extension's catalogs (`"outputs.lower": "Lyrics – lower third"`). An output marked `"channel": true` repeats for every channel of the extension (`channel/<ext>/<id>`), with `{channel}` in its URL standing for the channel id and the channel's `name` as its title: OGraf declares `{ "id": "renderer", "channel": true, "url": "renderer.html?renderer={channel}" }`, so every renderer an operator adds is an output page at once. Nothing is written to KV: stations derive the list (`extensionOutputs()` in `@studio/extensions`).

### Panel page

`/panel.html` shows **any panel as a page** — the URL names the panel and carries its state:

```
http://studio.local:8080/panel.html?panel=lyrics/operator
http://studio.local:8080/panel.html?panel=shell/web&url=/ext/lyrics/output.html&aspect=true
```

Every query parameter besides `panel` becomes panel state (parsed as JSON when it parses, else a string), and the URL follows the panel shown — switching in the pane's panel menu rewrites it — so the address is shareable and reloadable: kiosk screens, spare monitors, phone controllers. The panel runs with the same `ctx` as in the shell (bus, kv, header, commands, files …), so every panel works there unchanged, hot reload included.

### Displays (multi-screen output windows)

The **Displays** panel turns the hub machine's monitors into show outputs without OBS: it launches and supervises one full-screen browser window per configured output (usually one per monitor; several windows can share a display). The plan is shared, so the panel can be opened from any station:

```
http://<hub>:8080/panel.html?panel=displays/displays
```

The backend detects the hub machine's **real displays automatically** and publishes them in `displays/status#screens`. A Chromium output browser reports them over CDP (`Emulation.getScreenInfos`); when Safari/Firefox is selected, the backend uses an installed Chromium browser just for detection, or the OS probe (NSScreen on macOS, the Screen API on Windows, xrandr on Linux). The panel asks for a fresh read when it opens and when it becomes visible again — there is no Detect button — and shows the displays as a compact select in each window card (no layout map). No Web API permission is needed, so the panel works from any station. If the backend is not running, the panel falls back to the Window Management API on a secure local page (`127.0.0.1`/`localhost`). Relative output URLs resolve against the hub's local `http://127.0.0.1:<port>` (`STUDIO_HTTP_URL`), so the output pages are local and secure too.

- **Add window** → a new window defaults to the first **OGraf renderer output**, **Kiosk** mode, and an unused external monitor (not the hub machine's built-in screen). Change the output, display, mode (**Full screen**, **Kiosk**, **Window**) or browser in its card, or enter a custom URL, then press ▶. Browser lives on the window because not every window type will be a browser; placement is automatic. The card layout follows the Rundown Cue inspector: labelled fields, open/close/remove in the header. Registered output pages are the clean choice: they have no shell chrome. `/panel.html?panel=…` also works for a confidence/operator screen (the pane header is included), and a layout URL such as `/worship` opens the whole shell in that window.
- A window with **Auto** checked opens when the hub starts — zero clicks on show day. There is no global switch: uncheck Auto on the windows that should wait. The panel only configures; it can be closed. Start the hub from a login item/autostart in the user's GUI session, not from a system service/daemon (a daemon cannot open windows).
- Each window is a channel record `channel/displays/<id>` (`{ name, order, url, screen, mode, browser, auto }`, persisted in `data/state/`), so operators editing different windows never overwrite each other; the delay between windows at start is the manifest's `config.startDelayMs`. Live state is `displays/status` (`"persist": false`). The schema is declared by the extension, so the KV Browser can inspect it.
- **Placement is automatic.** Chromium windows use CDP: one browser per selected executable over `--remote-debugging-pipe`, each window created through CDP and placed with `Browser.setWindowBounds` — exact placement, and the same connection reports the display list. If CDP placement fails, that window falls back to command-line flags for its current config: one browser per window with `--app=URL --start-fullscreen` + `--window-position`/`--window-size`. **Kiosk** always uses flags (`--kiosk URL`), and non-Chromium browsers use OS placement. No debugging port is opened in either path.
- **Browser:** Chrome, Edge, Chromium and Brave give exact placement. **Firefox** is supported with a disposable profile; **Safari** uses the normal Safari session. Both open a normal window, and placement is best-effort: on macOS the backend moves and fullscreens it with AppleScript/System Events (macOS asks for Automation and Accessibility permission the first time), and **Kiosk** becomes fullscreen. On Windows/Linux the OS window manager decides where the window appears. Set `STUDIO_BROWSER=/path/to/browser` when auto-detection picks the wrong one; the panel's `browser` choice (`auto`, `chrome`, `edge`, `chromium`, `brave`, `firefox`, `safari`) selects among them, and if a window's chosen one is not installed the backend falls back to the first installed browser and the panel warns.
- **First-run chrome:** Brave's P3A notice is acknowledged in the disposable profile (`brave.p3a.notice_acknowledged`), and Firefox's disposable profile disables its welcome/import wizard. Brave has no command-line switch for P3A; the profile seed is the same as pressing OK once. This only dismisses the bar — to opt out of P3A itself, use Brave's settings or the `BraveP3AEnabled` policy.
- **Commands:** `displays.start`, `displays.stop`, `displays.restart`, `displays.reload`, `displays.detect` (re-read the hub's displays; the panel calls it automatically), plus `displays.open` / `displays.close` with a window id (the panel supplies it). They are listed in the Commands panel; none has a default shortcut.
- **Platform notes:** macOS needs “Displays have separate Spaces” for several full-screen windows; Windows window bounds are in DIP (negative coordinates for displays left/above the primary); on Wayland the compositor may ignore programmatic placement, so use an X11 session/XWayland or compositor rules. After a hard kill, stale browser windows are cleaned up on POSIX and, via PowerShell, on Windows (if that is unavailable, close them manually); stale Safari windows are closed by window id on startup, and Firefox windows by process.
- If no supported browser is found, the backend stays up and reports the error in `displays/status`; the rest of the hub is unaffected.

## Languages (i18n)

The UI ships in **English** and **Slovak**. The `EN`/`SK` button in the header switches the language live for this browser (stored in localStorage). The initial language follows the browser: Slovak for `sk` and `cs`, English otherwise. On a switch the header re-renders reactively and every panel is remounted. Panel state lives in the layout and KV, so nothing is lost.

- `public/i18n.js` is the shared runtime (one instance per page, import-mapped as `@studio/i18n`). It provides `t(key, params)` with `{name}` interpolation and plural forms via `Intl.PluralRules` (`key.one`, `key.few`, `key.other`), plus `localized(record, field)` and `formatDate`.
- Catalogs are flat JSON files: `public/locales/<lang>.json` for the shell and `ext/<id>/locales/<lang>.json` for extensions. Nothing is declared: the hub lists the files in `ext/<id>/locales/` and adds the languages to the manifest it serves (`locales`). Every page loads an extension's catalogs together with its manifest, and editing them hot-reloads like any UI file.
- In panels, `ctx.t('key', params)` looks up the extension's catalog first, then the shell's (shared strings such as `common.backendDown`), then English, then returns the key itself.
- **Titles of declarations** (panels, commands, outputs, contributions) are their path in the manifest: `panels.<id>`, `commands.<id>`, `outputs.<id>`, `contributes.<point>.<id>`, plus `.description` (see [Writing an extension](#writing-an-extension)). `ownText(key, ns)` reads them from the extension's own catalog only and returns `null` when missing, so a title never falls back to a shell string with the same key; the caller shows the id instead.
- The extension's own name and description are translated in its manifest: `"i18n": { "sk": { "name": "…", "description": "…" } }`. Layouts work the same way (`i18n.sk.name`). Renaming a layout replaces its translations with your custom name.
- To add a language, add it to `LANGUAGES` in `public/i18n.js` and drop a `<lang>.json` next to each `en.json`.

Not translated on purpose: data coming from drivers (file titles, channel names), log output, and established broadcast terms such as BLACKOUT, MASTER, TALLY and PROGRAM.

## Performance

Measured on an Apple M5 Pro with a real hub and real WebSocket clients (`node test/fanout.bench.mjs`,
`node ext/logic/test/logic.hub.bench.mjs`). [docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the full tables, the
frozen NATS baseline and how they compare.

| | |
| --- | --- |
| Steady 60k deliveries/s (3000 pub/s × 20 clients) | p50 0.97 / p99 2.60 ms at 16 % hub CPU |
| Steady 400k deliveries/s (20000 pub/s × 20 clients) | p50 0.88 / p99 2.41 ms at 60 % hub CPU |
| Flood, 2 publishers × 10 clients | 2.66M msg/s delivered, all of it, at 3.2 cores |
| One KV hop (write → another client's watch) | p50 0.18–0.36 ms |
| Logic rule end to end (station write → rule → station) | p50 0.4–0.6 ms (1–10 rules), 2.0 ms (100 rules) |

- **Fan-out** is the Zenoh router's. Browsers connect straight to its WebSocket listener (or WebTransport), Node backends to its
  TCP or UDP listener, and each link writes its own batches. Before the native client, the hub linked a patched remote-API plugin for the browsers' WebSocket: upstream made one syscall per delivery, which was most of the hub's CPU.
- **KV writes** are stamped by the client (a hybrid logical clock on the hub's clock), so a put is one message
  with no round trip first.
- **Browser:** the Bus Monitor renders incrementally (new rows only, stable striping, `content-visibility`), the Inspector applies values once per animation frame, faders and meters don't rewrite static ARIA attributes, and panel roots use CSS containment. A suspended (hidden) panel gets no bus or KV dispatch at all: its samples are dropped before they are decoded, so per-message work scales with the visible panels, not the mounted ones.
- A single publishing client topped out at about 130k msg/s on zenoh-ts (before the native client), which wrote one WebSocket frame per message. Node backends use the SDK's native client (TCP or UDP, one batch per event-loop turn): 1.5–2.2M msg/s per publisher, about half the hub CPU per delivery (`docs/BENCHMARKS.md`).
- Search paths are fast on their own: lyrics full-text 1.5 ms p50, Bible search 0.4 ms, lookups 0.2 ms.

## Zenoh

The bus **is** a Zenoh router: the hub embeds one (Zenoh 1.10.2) with a storage manager for the KV and an optional REST API on port 8000, and listens on TCP port 7447 for backends in any language, devices and other hubs, and on WebSocket port 10000 for browsers without WebTransport and for Node backends with `STUDIO_BUS_LINK=ws`. Nothing translates messages: browsers, extension backends, the Zenoh tools and devices are all plain Zenoh clients:

```bash
z_put -k kv/lyrics/index -p 2                            # state is KV: any Zenoh client can drive the studio
curl -X PUT -d 2 http://studio.local:8000/kv/lyrics/index # the same write through the REST API
curl http://studio.local:8000/kv/lyrics/index             # read a key
z_get -s 'kv/**'                                          # every KV key and its value
z_get -s 'command/lyrics/next'                            # commands are queries (the reply confirms)
z_sub -k 'event/**'                                       # what happens (one event shape)
z_sub -k 'lyrics/**'                                      # all lyrics traffic (payloads are JSON)
```

- **Browsers** (`public/bus-client.js`: a Zenoh session with the panel API) read `/api/info` on every connect, for the hub's details, the session namespace and where to connect. They prefer **WebTransport** (`https://<hub>:10001/zenoh`): the native Zenoh protocol (`public/zenoh-native`, the same client as Node backends) on one HTTP/3 stream, which the hub pipes byte for byte into the router's TCP listener, so nothing translates messages on the way (`core/src/webtransport.rs`). The hub's certificate is self-signed (ECDSA, 13 days, renewed every 5) and trusted by the SHA-256 `/api/info` hands out (`serverCertificateHashes`). WebTransport exists only in secure contexts: an `https://` page or `http://localhost`/`127.0.0.1`. A page on `http://<lan-address>` (or a browser without WebTransport, a blocked UDP port, `--wt-port 0`) uses the same native client over the **WebSocket** (`ws://<hub>:10000`), as does a page whose WebTransport attempt failed once; `new BusClient(null, { transport: 'websocket' })` never tries it, and `bus.transport` tells which one is in use. Third-party zenoh-ts clients cannot connect to the hub: it no longer runs the remote-API plugin. Any native Zenoh client can, over TCP, UDP or the WebSocket.
- **Node backends** run the same `bus-client.js` on the SDK's native Zenoh client (`sdk/node/zenoh`), straight to the router over loopback UDP (`--zenoh-udp-port`, `STUDIO_ZENOH_UDP_URL`) or TCP (`STUDIO_ZENOH_URL`); the default is UDP when offered, else TCP. `STUDIO_BUS_LINK=udp|tcp|ws` picks the link; `ws` is the same native client over the WebSocket (`STUDIO_ZENOH_WS_URL`), like a browser.
- **Devices and tools:** zenoh-pico clients join the router over TCP, and the Zenoh tools (`z_put`, `z_get`, `z_sub`) and the REST API (`curl`) can read and write any key.
- **KV** is a Zenoh storage: an in-memory `storage_manager` storage on `kv/**`, so `lyrics/index` is stored at `kv/lyrics/index`. It is complete, so it answers for every key under `kv/**` (stored state has its own subtree; a storage on `**` would answer queries meant for queryables such as `lyrics/search`).
- **Linking hubs (routers).** Start the other hubs with `--connect tcp/<that-host>:7447` (repeatable, or `ZENOH_CONNECT`): their routers form one network, so pub/sub and queries cross the link. Hubs with the same session namespace share one key space (and one KV, with `--kv-replicate`); with a different namespace they never see each other's traffic. Routers never join each other on their own: linking is a deliberate choice. Run each driver extension on one hub only.
- **mDNS** advertises the web UI as `<name>.local` (`_http._tcp`). Zenoh clients find the router with Zenoh's own multicast scouting (`ZENOH_SCOUTING=0` turns it off), so no second discovery record is advertised.
- **Tuning the router:** `--zenoh-config zenoh.json5` (or `ZENOH_CONFIG`) deep-merges a JSON5 overlay over the generated configuration: transport options (e.g. `transport.unicast.compression.enabled` for a WAN link between hubs), scouting, query timeouts, `access_control`, and so on. The hub re-applies `mode`, `listen`, `connect` and `plugins` after the merge, so the overlay cannot remove the bus, its ports or the KV storage.
- **Admin space:** the router's own state is in Zenoh's admin space (`@/…`). The Bus Monitor hides `@` keys unless its pattern starts with `@`.
- **No authentication**, like the rest of the hub: it is for a trusted LAN.

## Single executable

The release tool (`core/release`, Rust) builds one executable per platform: the Rust core with its Zenoh router, and the app (UI, bundled extensions, the Node SDK runtime, the bundled OGraf graphics) in one file of about 40 MB (26 MB zipped).

```bash
cargo rel                           # every target → dist/release/studio-hub-<version>-<target>.zip|.tar.gz + .sha256
cargo rel --targets host --smoke    # this machine only, then the smoke test
cargo rel --targets macos-arm64,macos-amd64   # on a Mac also Studio Hub.app in a .dmg per target (--no-dmg: not)
cargo rel smoke dist/release/studio-hub-1.0.0-macos-arm64/studio-hub

./studio-hub --help
./studio-hub --port 8080 --data ./data
./studio-hub --export-ext ./my-extensions    # copy the bundled extensions to customise them
./studio-hub --ext ./my-extensions
```

(`cargo rel` is `cargo run --manifest-path core/Cargo.toml -p studio-release --release --`. The version is `[workspace.package] version` in `core/Cargo.toml`; a `v*` tag must match it.)

- **Targets:** `macos-arm64`, `macos-amd64`, `windows-amd64`, `linux-amd64`, `linux-arm64` (static musl executables, no glibc requirement). Each is a `cargo build --release --features payload --target <triple>` of the core. A Mac builds both macOS targets; Linux builds need `musl-tools` and Windows builds the MSVC toolchain, so CI builds them on their own runners. macOS builds are ad-hoc signed by the linker and Windows builds unsigned, so recipients see one Gatekeeper/SmartScreen prompt (the bundled `QUICKSTART.txt` explains it) unless you sign and notarize them yourself.
- **Native engines (macOS):** a macOS release carries the lighting engine (`dmx-host`, both architectures) and, on Apple Silicon, the video engine (`gst-host`), built by each extension's `install.mjs --target <platform>` for macOS 12+, so the show Mac needs no compilers. `gst-host` links Homebrew's GStreamer: run `brew install gstreamer` once on the show machine. `cargo rel --no-engines` leaves them out. Linux and Windows releases carry no engines: build them on the machine with `node ext/<id>/install.mjs`.
- **macOS app:** on a Mac, each macOS target is also wrapped in `Studio Hub.app` inside `studio-hub-<version>-macos-<arch>.dmg` (with a link to /Applications and a read-me). The app is a menu bar item (`core/release/macos/Launcher.swift`, compiled with `swiftc`; no Dock icon) that runs the bundled `studio-hub` with its working folder in `~/Library/Application Support/Studio Hub` (log in `~/Library/Logs/Studio Hub`), finds Node.js the way a terminal would (login shell `PATH`, Homebrew, nvm, Volta…), opens `http://localhost:8080` once the hub answers, and stops the hub when it quits. It is ad-hoc signed, not notarized: on first open, *System Settings → Privacy & Security → Open Anyway*. `PORT`, `STUDIO_APP_HOME` and `STUDIO_APP_HEADLESS=1` (no browser, no dialogs) are for the smoke test and scripts. The icon is `core/release/macos/AppIcon.icns` (`swift core/release/macos/make-icon.swift core/release/macos/AppIcon.icns` redraws it).
- **How it works:** the release tool packs the app into `core/payload/app.tar.gz` (reproducible: sorted, fixed times; build folders and dot-files left out) and builds with `--features payload`, which embeds it (`STUDIO_VERSION` sets the version). On first start the executable unpacks it into a per-version cache (`~/Library/Caches/studio-hub`, `~/.cache/studio-hub` or `%LOCALAPPDATA%\studio-hub`; `STUDIO_CACHE` overrides) and runs from there. Without the feature, the hub runs from the checkout around the working folder (or `STUDIO_ROOT`).
- **Runtimes for extensions:** the bundled extensions are JavaScript, so the target machine needs Node.js 22+ on `PATH`, or a `node` executable placed next to `studio-hub` (or `STUDIO_NODE`). The core itself needs nothing.
- **Paths:** everything the hub writes goes next to where you start it: `./data` (`state/`: layouts, settings, saved extension state, one CBOR file per extension plus `core.cbor`), `./files` (uploads, plus the bundled OGraf graphics, copied there on first start and again after an upgrade, never overwriting files you changed). Override with `--data` and `--files`. Relative extension paths (`../lenverse`, `../web-overlays`) resolve against the working directory too (override with `STUDIO_HOME`).
- **Smoke test:** starts the executable in an empty folder on random ports and checks the UI, the unpacked app, seeded files, the WebSocket listener browsers use, the bundled backends (when Node is present), the OGraf API, pub/sub, the `hub/time` queryable and the KV storage through its Zenoh router, and a clean stop. On a Mac it then starts `Studio Hub.app` headless and checks that it runs the hub in its working folder and that SIGTERM (as at logout) stops both.
- **GitHub Actions** (`.github/workflows/build.yml`): every push to `main` and every pull request runs `cargo test` for the core and the release tool, then builds all five targets (macOS arm64 + amd64 on one Mac runner, Linux x64 and arm64 on their own runners, Windows x64) and smoke-tests each runner's own executable (and, on the Mac runner, its app), keeping the built folders and the macOS `.dmg`s as workflow artifacts. Pushing a tag `v<version>` that matches the version in `core/Cargo.toml` packs the downloaded folders, publishes a GitHub release with every archive and `.dmg` and its checksum, and commits the refreshed Homebrew formula ([Homebrew](#homebrew)) to `main`.

## Homebrew

On macOS and Linux the release executable installs with Homebrew. This repository is its own tap (`Formula/studio-hub.rb`):

```bash
brew tap filiphanes/studio https://github.com/filiphanes/studio
brew trust filiphanes/studio
brew install studio-hub
brew services start studio-hub     # optional: keep the hub running in the background
```

`brew install` also installs Node.js, since the bundled extensions are JavaScript. Started with `brew services`, the hub runs from `$(brew --prefix)/var/studio-hub`, so its `data/` and `files/` folders live there; started by hand, they stay in the current folder. The repository and its release archives must be public: `brew` does not sign in to GitHub for downloads.

## Bus & KV

- **The wire** is the Zenoh protocol everywhere. Browsers speak it over WebTransport through the native client (or over WebSocket through the same client), Node backends over UDP or TCP through the SDK's native client. Each subscription is its own Zenoh subscriber. A publish is fire-and-forget: a sample that a congested link cannot take is dropped, not queued.
- **QoS classes** map what a key carries to Zenoh's priority and congestion control (`public/qos.js`): `control` (a request whose reply an operator waits for: commands, hub control, compare-and-set writes), `state` (KV writes, never dropped), `event` (facts about a moment), `stream` (meters, taps, telemetry: high rate, each sample worthless alone, so the newest wins). A publish defaults to `event`, a request to `control`; `bus.publish(key, data, { qos: 'stream' })` picks another. A class only decides what a congested link drops or queues first.
- **Request/reply** is a Zenoh get: `await bus.request('my/key', { q })` is answered by the queryable on that key, and the first reply wins. A request nobody serves fails at once ("no responders", code 503) instead of timing out; a timeout is code 504. It is how panels reach their backends (`<ext>/<op>` endpoints, see **Requests** in [Writing an extension](#writing-an-extension)), how commands run (`command/<ext>/<id>`), and the hub's own `studio-hub` control service.
- **Services** are names for queryables: `bus.serve(key, fn)` adds an endpoint to the client's service, which is named after the extension for backends (`studio-hub` for the hub's own control, `ograf-renderer` for renderer pages, `studio-browser` for other pages). Each endpoint is a plain queryable. The service is only the liveliness token `svc/<name>/<zid>` of the client session (its Zenoh ID), held while it serves something. `bus.services()` joins those tokens with the router's admin space, which lists every queryable with the session that declared it, so the Extensions panel's Services view shows each endpoint with its session. No request counts, errors or timings are kept. Several servers on one key all receive each request (two renderer pages for one renderer both execute) and the first reply wins.
- **Errors** are error replies: a handler that throws (an `Error` whose `code` is a number sets the code, default 500) answers with `{ message, code }`, and `bus.request()` rejects with an `Error` carrying `message` and `code`.
- **Liveliness:** `bus.token(key)` holds a liveliness token while the client is connected, and `bus.alive(pattern, fn)` reports tokens appearing and vanishing. Presence uses this, so nothing heartbeats.
- **State is KV; the bus carries what is not state.** The studio is stateful, in one model for every extension (audio, video, graphics alike):
  - **Parameters** are KV keys under the owner's id — `<ext>/<param>`, or `<ext>/<channel>/<param>` for channels — that **any client writes** (a panel, a rundown cue, a control surface, a Zenoh put or a REST PUT). The owning backend applies every write (a write is a *take*: writing the same value again applies it again) and corrects or rejects it against the manifest schema (an invalid write is reverted and an `event/<ext>/error` names the key). Fast parameters (faders) use `kv.set(key, value)`: latest-wins, one write per key in flight.
  - **Read-only properties** are KV keys the backend derives and clients only read (`readOnly` in the schema): `lyrics/live`, `media/<channel>/live`. (An *output* is something else: a browser-source page.)
  - **Channels** are the named units operators create — media channels, OGraf renderers, playout channels — as records `channel/<ext>/<id>`; writing or deleting the key adds or removes one. The manifest's `channel/<ext>/*` property schema checks each record the same way it checks a parameter: a bad record is reverted (with `event/<ext>/error`) instead of leaving a half-applied channel.
  - **Commands** are named relative changes (NEXT, BLACKOUT, STOP ALL): a request on `command/<ext>/<id>`, served by the backend; the reply confirms it and a failure is toasted.
  - **Events** are what happened, in one shape: `event/<origin>/<name>` with `{ level: info|warn|error, message?, code?, address?, data?, time }`. Every station toasts warn/error events; the hub emits `event/<ext>/crashed` when a backend dies and `event/<namespace>/file` when files change.
  - **Plain keys** carry streams nobody needs later: meters, waveforms, telemetry (raw bytes are fine: a `Uint8Array` travels as `application/octet-stream`).

  | Extension | Parameters (clients write) | Read-only properties | Commands (requests) | Events |
  | --- | --- | --- | --- | --- |
  | Lyrics | `lyrics/song` path · `lyrics/index` verse (−1 clears) · `lyrics/blank` | `lyrics/current`, `lyrics/live` | `next`, `prev`, `blank` (arg true/false, none toggles), `clear` | `lists` (setlists changed), `error` |
  | Bible | `bible/ref` reference (a take; `""` clears) · `bible/translation` id · `bible/translation2` id or null · `bible/blank` | `bible/live` | `next`, `prev`, `blank`, `clear` | `error` |
  | OGraf (per renderer `channel/ograf/<r>` = `{ name, width, height, frameRate, renderType }`; per source key `<s>`) | `ograf/<r>/<s>/graphic` (a new key creates the source) · `.../layer` · `.../playing` · `.../visible` · `.../label` · `.../transform` · `.../data/<field>` · `.../link/<field>` `"<kv key>[#<path>]"` | `ograf/<r>/<s>/state` (instance, step, stepAt, action) | `stopAll`, `clearAll` (arg renderer id), `playSelected`, `nextStep`, `prevStep` (arg `{ renderer, key }`) | `graphics`, `presets` (refetch), `error` |
  | Rundown | `rundown/active` list id (what GO drives) · `rundown/cue` cue id (a take: fire that cue now, even a disabled one) · lists `rundown/list/<id>` | `rundown/live` playhead `{ list, cue, index, followAt, followDuration }` | `go`, `back`, `reset` | `error` (a cue action failed; `address` names it) |
  | Media (per channel `channel/media/<ch>` = `{ name, kind, order? }`) | `media/<ch>/file` URL (a take: plays from the start) · `.../paused` · `.../blank` (true stops) · `.../position` s (seek) · `.../loop` · `.../volume` 0–100 · `.../speed` 0.25–4 · `.../in` / `.../out` s (0 = none) · `.../duration` s | `media/<ch>/live` (transport record: `startedAt` on the hub clock) | `playPause`, `stop`, `restart` (arg `{ channel }`) | `error` |
  | Recorder | `recorder/patterns` array of key expression patterns | `recorder/state` live take status `{ status, startedAt, endedAt, duration, count, epoch, error, playStartedAt, playEndedAt, playDuration }` | `start`, `stop`, `play`, `stopPlayback`, `save`, `clear` (optional `{ query }` removes only matching events) | `error` (overflow or an invalid pattern) |
  | Logic | `logic/rule/<id>` one rule record `{ name, enabled, in, out, code }` | queryable `logic/status` (in-memory readiness, runs and errors; not KV), `logic/eval/<id>` (a dry run) | `run`, `test` (arg `{ id }`) | `error` (compile/run/write failure; `address` is the rule key) |

  Backends answer reads as service endpoints (`bus.request(key, data)`). Lyrics: `lyrics/search` `{ q, limit? }`, `lyrics/lists`, `lyrics/folders`, `lyrics/folder` `"folder"`, `lyrics/upload` `{ folder, name, text }` (writes one song file into the library), `lyrics/rename` `{ path, name }`, `lyrics/delete` `{ path }` (the Rundown imports a setlist through `lyrics/lists`). Bible: `bible/translations`, `bible/lookup` `{ q, t }` or `{ t, book, chapter }`, `bible/search` `{ q, t, limit? }`. OGraf: `ograf/<op>` (see OGraf above).
- **KV** holds all state late joiners need: the parameters and read-only properties above, `channel/<ext>/<id>`, `keymap/<command id>` (shortcut overrides), `ext/<id>` (live status only — the static manifest is `/ext/<id>/manifest.json`), `layout/<preset>`, `timer/onair`, `ograf/presets/<id>` (operator presets for graphic params). Presence is not in KV: it is a liveliness token (`presence/<layout>/<client>/~<name>`). A manifest's `properties` declare the parameters and read-only properties (see "The interface is declared"); they are static manifest data, never KV keys. `watch(pattern)` first replays the current entries and then streams changes. After a reconnect, only keys that changed in the meantime are delivered again (as live writes), and keys deleted meanwhile are reported as deletions. **The key is the unit of atomic change:** values that must change together are one record; everything else is its own key, so writes stay small and two operators editing different things never collide (`kv.put(key, value, { expect })` protects a record several clients edit). KV keys are `/`-separated chunks of letters, digits and `- _ = .`. Bus messages and KV changes are separate samples and are not ordered with each other, so a backend that replies to a request after changing KV, and wants the requester to see the change, should `await kv.put(…)` before replying.
- **Revisions** are the writes' Zenoh timestamps (NTP64) as decimal strings. A client stamps its own plain puts from a hybrid logical clock on the hub's clock, so a write made after seeing a value is always newer than it; the hub stamps its own writes and those it serializes. They identify a value for compare-and-set and order changes, but they are strings: compare them with `newerRevision` from `public/revision.js`, never with `<` or arithmetic. `kv.put(key, value, { expect })` goes through the hub's `hub/kv/put`, and an `expect` of `"0"` means the key must not exist; a deletion with `expect` goes through `hub/kv/delete`. A mismatch is a 409.
- **Slow consumers:** a publish that a congested link cannot take is dropped (Zenoh's drop congestion control), while a KV put waits until it is sent. After a reconnect, a browser reads its KV watches again and resyncs.
- `layout/*`, `config/*`, `channel/*`, `timer/*` and `keymap/*` are persisted to `data/state/` (`core.cbor`, and an extension's `config/<ext>/…` and `channel/<ext>/…` in its own `<ext>.cbor`). Delete the folder to reset everything, or one extension's file to reset only that extension.
- **Payloads are JSON**, like KV values: `z_put -k lyrics/index -p 3`, or `curl -X PUT -d 3 http://studio.local:8000/kv/lyrics/index`. Binary streams are the exception: raw bytes marked with the Zenoh encoding `application/octet-stream` (a `Uint8Array` in JavaScript is sent that way; a playout meter frame is one), and `text/*` marks a string. A payload without an encoding is read leniently (JSON, else text, else bytes), so `z_get -s 'hub/ext/restart' -p lyrics` works as typed. No value is an empty payload.
- **The hub clock:** `hub/time` answers the hub's wall clock in ms; every client samples it on connect (a burst of 4) and every 15 s and keeps the lowest-round-trip estimate, so `bus.now()` is the same instant on every machine to about a millisecond on a LAN. Every time origin stored in KV (a media item's `startedAt`, the on-air timer) is hub time.
- **An extension's own KV keys persist by default:** every key under `<its id>/` is saved in `data/state/` and restored before the backend starts, so the extension just reads them back with `kv.get` — no manifest entry needed. To opt a momentary key out, declare it with `"persist": false` in its property schema (e.g. `"my-ext/*/meter": { "type": "number", "persist": false }`; wildcards allowed, only the extension's own keys). Read-only outputs stay persisted unless marked: presenters resume from their saved `*/live` record after a restart, so what is on air comes back. A change is written within 20 ms (so a hub crash loses next to nothing; see **Surviving the hub**), and a key changed many times in that window is written once; keep high-rate data on bus keys anyway. Saved keys of a disabled extension are in KV too (so cues, links and the KV Browser still see its state) and stay in the file; a missing extension's keys stay in the file.

## Writing an extension

```
ext/my-ext/
  manifest.json      { id, name, version, backend?: "backend.js", properties?, commands?, events?, contributes? }
  backend.js         export async function activate(ctx) { …; return cleanup }   // runs in its own process
  panels/faders.js   export const icon = 'faders'; export function mount(container, ctx) { …; return cleanup }
  locales/en.json    { "panels.faders": "Faders", "panels.faders.description": "…", "commands.next": "Next" }
```

**The manifest** is the extension's whole declaration; browsers read it from `/ext/<id>/manifest.json` and the hub warns about entries that cannot work, without refusing the extension.

| Key | What it declares |
| --- | --- |
| `id`, `name`, `version`, `description`, `author` | Identity. The id is the folder name and the extension's namespace (see **Id** below) |
| `i18n` | `{ "<lang>": { "name", "description" } }`: the extension's own name and description in other languages |
| `backend` | How to start its process (see the table below); omit it for a UI-only extension |
| `enabled` | Default enable state (absent = `true`); `false` keeps the extension off until an operator enables it in `config/ext/<id>` (the shell is always enabled) |
| `survivesHub` | `true`: the backend is on air (video, light, display windows) and keeps running when the hub process dies; the next hub adopts it (see **Surviving the hub** below). `gst`, `dmx` and `displays` set it |
| `config` | Defaults passed to the backend (`ctx.config`) |
| `properties` | Its KV keys with JSON Schemas: parameters, read-only properties (`readOnly`), keys kept out of `data/state/` (`"persist": false`) |
| `commands` | What an operator can run: `{ "<id>": { input?, output?, keys?, scope?, safe?, idempotent? } }` (see [Commands](#commands-and-keyboard-shortcuts)) |
| `events` | What it announces: `{ "<name>": { data? } }`, or a stream `{ "key": "<id>/…" }` |
| `contributes` | What it offers another extension: `{ "<owner>.<point>": { "<id>": { … } } }` (see **Contributions** below) |
| `outputs` | Browser-source pages: `[{ "id", "url" }]`, listed in the Web panel's ★ menu and the Displays panel |
| `panels` | Only for a panel module outside `panels/` or to override an icon: `[{ "id", "module", "icon" }]` |
| `http` | Path prefixes the hub forwards to the backend, only for external HTTP standards (see **HTTP endpoints**) |

The interface reference (`docs/reference/<id>.md`, with the parameters, channels, commands and events) is generated from `properties`, `commands` and `events` by `node docs/reference.mjs`, so run that after changing them: `test/docs-reference.test.mjs` fails until the files are regenerated.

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

**Panels are files:** every `panels/<id>.js` is the panel `<my-ext>/<id>`, with no manifest entry. Its title and description are the locale keys `panels.<id>[.description]`, and its icon is the literal `export const icon = '…'` at the top of the module, which the hub reads without running it (the module can use the same export). A manifest `"panels": [{ id, module, icon }]` entry is only needed for a module elsewhere or to override the icon. Panels are plain ES modules: the shell imports `<baseUrl><module>` directly (cache-busted with the extension's `rev`), and everything a panel shares with the shell — the bus, VanJS, the UI kit — resolves through the import map the hub injects into every page, so every panel gets the same instances. No manifest format, build step or bundler in between.

**Backends in any language.** Each backend is its own process, supervised by the hub (crash → restart with backoff), and a plain Zenoh client of the hub. The manifest's `backend` says how to start it:

| `backend` | Runs |
| --- | --- |
| `"backend.js"` (`.mjs`, `.cjs`) | Node 22+ through `sdk/node/host.js`, with the `ctx` below |
| `"bin/driver"` | that executable, from the extension folder |
| `{ "command": "bin/driver", "args": ["--fast"] }` | the same, with arguments; a bare name (`"deno"`, `"bun"`) is looked up on `PATH`, `"entry": "main.ts"` adds a script |
| `{ "command": { "darwin-arm64": "bin/drv-mac", "windows-amd64": "bin/drv.exe", "linux": "bin/drv-linux" } }` | one binary per platform (`<os>-<arch>`, then `<os>`, then `"*"`; `macos` works as an alias of `darwin`) |

The contract is the same for every language:

- **Environment:** `STUDIO_ZENOH_URL` (connect here: `tcp/127.0.0.1:7447`, a native client's TCP link; the Node SDK prefers `STUDIO_ZENOH_UDP_URL` when it is set; `STUDIO_ZENOH_WS_URL`, the same router over WebSocket, is used only with `STUDIO_BUS_LINK=ws`), `STUDIO_ZENOH_UDP_URL` (`udp/127.0.0.1:<port>`, only when the hub runs a UDP listener: a native client that supports the UDP link may use it), `STUDIO_NAMESPACE` (the Zenoh session namespace; empty when the hub runs without one), `STUDIO_EXTENSION` (JSON: `id`, `name`, `version`, `dir`, `backendPath`, `config`), `STUDIO_FILES_DIR` (your files are in `<that>/<id>`), `STUDIO_HTTP_URL`, `STUDIO_HOME`. The working directory is `STUDIO_HOME`.
- **Ready:** declare the liveliness token `svc/<id>/<session zid>` (your service name) once you are up (the Node SDK does this after `activate` returns); until then the hub shows the extension as starting and its HTTP mounts answer 503. The token is the backend's online state: browsers and stations derive it from the token, which goes with the session (at once over the default TCP link, within the 10 s lease over the opt-in UDP link).
- **Stop:** the hub puts to `ext/<id>/shutdown` and closes your stdin at the same time; then SIGTERM after 1.5 s and SIGKILL after 3 s (Windows: kill). Exit when stdin reaches EOF: that is also how you learn the hub itself died. With `STUDIO_SURVIVE_HUB=1` (below) stdin EOF means only that: keep running.
- **Surviving the hub** (`"survivesHub": true`): the hub sets `STUDIO_SURVIVE_HUB=1`, writes your stdout/stderr to `data/run/<id>.out.log` / `.err.log` (it follows them into its log, so they outlive a pipe) and records your pid in `data/run/<id>.json`. When the hub process dies, keep going: your Zenoh client reconnects to the next hub on the same port (Zenoh clients do this on their own), and that hub adopts you (same pid, command line checked) instead of starting a second copy; a backend that has not reconnected within 20 s is replaced. The new hub restores the state it saved (a change is written within 20 ms, so a take or a cue made just before the crash is in it and the restore does not roll it back), but its KV holds only what was saved: write your read-only outputs again when a new hub's service token `svc/studio-hub/<zid>` appears (a new zid: a new hub process, declared once its storage is up). The Node host does this for every read-only property the backend wrote through `ctx.params` (`params.set`, the presenter); `gst-host` and `dmx-host` do it for the keys they wrote. A stop the hub asks for (shutdown, disable, restart, reload) still ends the backend: a clean hub shutdown stops it like any other. Under systemd, use `KillMode=process` so a hub crash does not take the backends' cgroup with it.
- **Logs:** stdout goes to the hub's log, stderr too (as errors, ✖); a stderr line starting with `⚠ ` is logged as a warning (⚠) instead, which is what the Node host's `console.warn`/`ctx.warn` write. The last stderr lines become `lastError` when the process crashes.
- **HTTP mounts** (`"http"` in the manifest) arrive as queries on `ext/<id>/http` (see below).
- **Id:** the extension id is its namespace (`<id>/…` keys, `event/<id>/…`, `files/<id>`), so the core's namespaces are reserved: `bus`, `channel`, `command`, `config`, `event`, `ext`, `files`, `hub`, `keymap`, `kv`, `layout`, `panel`, `presence`, `shared`, `studio`, `svc`, `timer`. The id is the folder name, which must be one key chunk (letters, digits, `-`, `_`; no dots, spaces or wildcards) — a folder that isn't is skipped with a log message, since its keys could never exist.

The **Node** SDK wraps this (`sdk/node/host.js`, automatic for `.js` backends, on the same `public/bus-client.js` as the browser). Any other language uses a Zenoh client and the contract above.

**Backend `ctx`** (JavaScript) has these members:

- `params`: the extension's state. `params.on(pattern, (value, meta) => …)` applies every write of matching keys (`meta`: `key`, `initial` for values replayed at start, `own` for the backend's own writes, `previous`), in KV order and one at a time; `params.set(key, value, { latest })` (`latest` writes a fast-changing value latest-wins), and `params.get(key)` for the last value of any key under the extension's id (not only keys with a handler). Writes are checked against the manifest schema first (`sdk/node/params.js`); an invalid write, or a handler that throws, puts the previous value back with an `event.<id>.error`, and a client write to a `readOnly` property is reverted to the owner's last value (`code: "read-only"`).
- `channels`: `channel/<id>/<name>` records: `watch(fn)` (listeners run one change at a time; `off.ready` once it has seen the current channels), `get`, `list`, `put`, `delete`, `seed(defaults)` (writes the defaults when no channel exists and returns the channels known afterwards, `[[id, config]]`). Records are checked against the manifest's `channel/<id>/*` schema by the same pipeline as `params`; an invalid record or a listener that throws restores the previous one (or removes it) silently, with an `event.<id>.error`. Deleting a channel also deletes its parameters `<id>/<name>/…`, unless a listener keeps it by writing the record back; a rejected deletion keeps them.
- `commands.register({ id, run })`: serves an operator command declared in the manifest's `"commands"`; `run(arg)` changes parameters and its result is the reply when the manifest declares an `output` for the command (otherwise the reply is `null`). Rundown cue items are declared in the manifest's `"contributes"`, not registered.
- `events.emit(name, fields)` / `events.warn|error(name, message | Error, fields)`.
- `bus.publish/subscribe/serve/request/now`, `kv.put/set/get/delete/watch`, `files` (see File storage below), `log`, `config` (manifest `config`), `env` and `createPresenter(…)`.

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
  "lyrics/index":    { "type": "integer", "minimum": -1, "titleKey": "schemas.index" },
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
  "meter":  { "key": "playout/*/meter", "data": { "type": "string", "contentMediaType": "application/octet-stream" } }
}
```

- **Properties** are KV keys by key expression (`*`, `**`): a parameter clients write, or with `readOnly: true` a read-only property the backend derives. An extension may only describe its own keys (`<id>/…`, `config/<id>/…`, `channel/<id>/…`).
- **Commands** are what the backend serves on `command/<ext>/<id>`: `input` is the argument's schema (coerced, and an invalid argument fails with code 400 before the handler runs; the Rundown Cue editor renders it as the form for a `command/…` action), `output` the reply's (no `output` means the reply is `null`), `keys`/`scope` the default shortcut, `safe`/`idempotent` what running it twice does. The backend only supplies the code: `ctx.commands.registerAll({ next: () => …, playPause: (arg) => … })`.
- **Events** are `event/<ext>/<name>` notifications whose `data` the schema describes, or, with a `key` (under `<id>/`), a stream published there.

The hub warns about entries that cannot work at load. The supported subset is `type`, `enum`, `const`, `default`, `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`, `items`, `minItems`/`maxItems`, `properties`, `required`, `additionalProperties`, `$defs`/`$ref` (at the manifest's top level or inside one schema) and `readOnly`, plus `persist` (`false` keeps one of the extension's own keys out of `data/state/`); `x-ui` adds `widget` (`duration` shows a number of ms or s as its non-zero units, `1h2m3s` or `500ms`, and nothing for zero; `segmented` forces a toggle, which an enum of 2–4 short options gets anyway), `order`, `readOnly`, `labels` (locale keys), pairs shown as one row (`rangeEnd: "<key>"` on the low end of a range, `xy: "<key>"` on the x of a point, `pairTitleKey`), `meter: true` (a live level drawn under a threshold where the form has one: the playout layer gate and compressor), number display hints (`unit`, else a known unit the title ends with in parentheses such as `(ms)` or `(dB)`; `scale: "log"` for a positive range such as frequency; `origin`, the value a parameter bar fills from, by default 0 when the range holds it, so −24…24 fills from the centre; `factor`, so a 0…1 value with `factor: 100` and `unit: "%"` shows as 50%; `step`), `remote` (the owner answers `<ext>.schema` for this dynamic address), and, on a read-only record, `link` (a field another extension may follow) and `visibility` (the value a `$visible` link reads), and `titleKey`/`descriptionKey` resolve in the extension's catalog (literal `title`/`description` stay for third-party GDD graphics); a property that leaves them out gets `schemas.<base>.<property>` (the base is the address without the extension and wildcards, or the `$defs` name) and `.description` after it, and an enum value's label is `<titleKey>.<value>`. `x-ui.visibleWhen`, `block` and `expanded` are described in AGENTS.md. The KV Browser's expanded value renders the form with a `Form`/`JSON` switch and a per-field ⌁ menu that copies the record's key or the field's `"<key>#<path>"` link — the reference a source link, a cue action or a REST write uses; the Rundown Cue editor uses the same schemas for its parameter writes, command arguments and stream payloads. Generated writes are revision-checked (`kv.put(key, value, { expect })`): a competing edit is merged onto the fresh record, and a field that breaks a type/range/enum/pattern rule is not written. A widget named in `x-ui.widget` is supplied by the panel; an unknown widget falls back to its JSON type. `x-ui.suggest: "<ext>/<op>"` makes a text field autocomplete from its owner (`{ q, limit }` → `{ items: [{ value, label?, hint? }] }`; the song field uses `lyrics/suggest`).

**File storage.** Every extension gets its own folder, `files/<extension id>/` (next to `data/`), served over HTTP at `/files/<extension id>/…`. There is also `shared` for files that several extensions use. Use it for media and assets people upload: backgrounds, logos, videos, fonts, imports. An extension may declare `"files": { "managed": ["media"] }` in its manifest: then any client may rename and delete only inside those folders of its namespace (403 elsewhere), while its own backend may change any of its files (the hub gives it a `STUDIO_FILES_TOKEN`, which `ctx.files` sends). OGraf manages `media`, so graphics cannot be renamed or deleted through `/files`; uploading (PUT) is not limited. Stored files can be used directly in `<img>`, `<video>` (seeking works through Range requests), CSS or output pages.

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

**HTTP endpoints.** For an external HTTP standard (the OGraf Server API), an extension can serve HTTP on the hub's own port; panels use requests instead. List path prefixes in the manifest, e.g. `"http": ["/ograf/v1"]`. The hub forwards each request under a prefix to the backend as a bus request on `ext/<id>/http` with `{ method, path, query, headers, body }`, where `body` is parsed JSON when the request's content type is JSON, text for text types, otherwise raw bytes (sent as `bodyBase64`, since the request is JSON; `handle(routes)` turns it into a `Uint8Array`). The backend answers with `bus.serve(\`ext/${ctx.extension.id}/http\`, …)` (or `handle(routes)` from `ext/ograf/server/ext-http.js`), returning `{ status, headers, body }` or `{ redirect }`; a byte body travels as `bodyBase64` (`handle(routes)` converts a `Uint8Array` body), an object is written as JSON and a string as text unless a `content-type` header says otherwise. A handler that throws becomes a problem response with its code. If the backend isn't running the hub answers 503, and after 15 s it answers 504.

**Source links.** OGraf source inputs are owned by the source, not by the presenter. Each linked field is one parameter key of the source, `ograf/<renderer>/<source>/link/<field>`, whose value is the KV key that feeds it: `"<key>"` for the whole value, or `"<key>#<path>"` for a dot path into a record:

```
ograf/main/program-video/link/file          "media/program/live#file"
ograf/main/program-video/link/currentTime   "media/program/live#position"
ograf/main/lower/link/text                  "lyrics/live#text"
ograf/main/lower/link/=24visible            "lyrics/live#visible"      ($visible, key-encoded)
ograf/main/meter/link/level                 "media/program/live#volume"  (any key works)
```

The Inspector's ⇠ menu suggests the fields every extension marks `x-ui.link` on a read-only record (the lyrics, Bible and media-channel live records) and has **Other KV key…** for anything else; deleting a key unlinks the field. A link names a KV key, not a bus address, so moving a source to another layer or renaming it does nothing to the link; a rename moves the keys with the source key, and clearing/reloading the same key reattaches it. A `$visible` link plays and stops the source with the truthiness of its value. The OGraf backend is the linker: it watches each linked key once and applies the values to the linked fields, so an owner only keeps its own state and never a consumer list. Presenters put the linkable values in the live record and declare them in the manifest (`lyrics/live`: `text`, `title`, `name`; `bible/live`: `text`, `text2`, `ref`, `ref2`, `translation`; `media/<ch>/live`: `file`, `loop`, `volume`, `speed`, `start`, `end`, `position`) plus the `visible` value a `$visible` link reads; a record whose `visible` is false clears linked text unless the source has a `$visible` link. A link to `media/<ch>/live#file` also brings the media behaviour (kind matching, the channel's visibility and pause, playback from `startedAt` on the hub clock).

**Requests: how a panel reaches its backend.** Reads and owner operations that are not a plain parameter write (search the song library, look up a Bible chapter, load an OGraf graphic) are queryable endpoints named `<ext>/<op>`, never HTTP:

```js
// backend
const requests = { search: (d) => find(d?.q, d?.limit), lists: () => readLists() };
const stops = Object.entries(requests).map(([op, fn]) => ctx.bus.serve(`lyrics/${op}`, fn));
// panel
const res = await ctx.bus.request('lyrics/search', { q: 'grace', limit: 20 });
```

- `bus.serve(key, async (data, key) => result)` adds an endpoint to the client's service; `stop.ready` resolves once it is registered. It is the same API in backends and in the browser.
- To fail, throw: `Object.assign(new Error('…'), { code: 404 })` sets the code (default 500), and the requester's promise rejects with that message and `.code`. A rejection **without** `.code` means nobody answered (the backend is down, or the bus is offline): requests to a key nobody serves fail at once ("no responders"), not after a timeout.
- Whether a backend is up is its service token `svc/<id>/<zid>`, not a probe: panels read `ctx.backend.online`, and other clients watch `svc/<id>/*`. The status record `ext/<id>` says how the process is doing (`status`, `restarts`, `lastError`).
- A request does not replace state: an operation that changes what the audience sees must end in KV (it writes parameters), so every station sees the result. Commands are the named, keyboard-bindable subset of these operations (see [Commands](#commands-and-keyboard-shortcuts)).
- Name endpoints after the operation (`lyrics/search`, `bible/lookup`, `ograf/load`). They share the `<ext>/` key space with your streams (`playout/<c>/meter`), so keep channel ids and operation names apart.

**Contributions: what one extension offers another.** An extension can add entries to a *contribution point* that another extension owns, by declaring them in its manifest. The Rundown's cue editor builds its Add menu this way: Lyrics contributes a Song item, Bible a Verse, OGraf a Graphic, and the Rundown knows none of them.

```json
"contributes": {
  "rundown.cue": {
    "graphic": {
      "icon": "grid",
      "actions": [
        { "address": "ograf/{channel}/cue/graphic", "value": "" },
        { "address": "ograf/{channel}/cue/playing", "value": true }
      ],
      "match": "ograf/**",
      "order": 30
    }
  }
}
```

- **The point's name is `<owner>.<name>`**: the extension that gives the entries their meaning, then a name (`rundown.cue`). The entries are keyed by an id unique within the contributing extension; the title is `contributes.<point>.<id>` in the contributor's own catalog.
- **Nothing is registered at runtime and nothing is written to KV.** Browsers already load every manifest, so the owner reads the entries from there, and an entry follows its extension: disabling the extension removes it, a manifest edit updates it on the next `rev`.
- **Reading a point** (in the owner's panels): `contributions(point)` from `@studio/extensions` returns `[{ ...entry, extension, id }]` for every enabled extension; re-read it on `onExtensionsChange(fn)`. Titles: ``ownText(`contributes.${point}.${id}`, extension)`` from `@studio/i18n` (every page loads an extension's catalogs with its manifest).
  ```js
  import { contributions, onExtensionsChange } from '@studio/extensions';
  import { ownText } from '@studio/i18n';
  const items = () => contributions('my-ext.widget').map((e) => ({ ...e, title: ownText(`contributes.my-ext.widget.${e.id}`, e.extension) ?? e.id }));
  ctx.addDisposer(onExtensionsChange(render));
  ```
- **Defining your own point** needs no core change: pick the name `<your id>.<name>`, document the entry fields in your README, and validate entries when you read them (the hub only checks the shape: an object of objects with valid ids).
- **`rundown.cue`** (the bundled point): `{ icon?, address, value? | actions: [{ address, value? }], match?, order? }`. `address`/`actions` are what the item inserts into a cue (see [Rundown](#rundown)); `{channel}` in an address is the contributor's first channel (`channel/<ext>/*` by `order`, then id), and an item whose extension has no channel yet is left out; `match` (default: the first address) is the address pattern the item represents in existing cues, for their icon and title; `order` sorts the menu (default 100).
- **`rundown.import`**: `{ icon?, request }`. The Rundown's manage menu lists it; choosing it requests `<request>` and expects `[{ id, name, cues: [{ item, value?, title? }] }]` (cue-drop payloads), each list becoming a rundown. Lyrics offers its LenVerse setlists this way.
- **`media.playlists`**: `{ list, create, append, remove, event, ready }`. The playlist service the Media panel uses: the request keys that list playlist rundowns, make one, append a cue and remove one, the `event` bus key saying they changed, and the `ready` liveliness pattern of the provider. The Rundown offers it.
- **`shell.inspector`**: `{ kinds: ["<ext>.<kind>", …], module }`. The Inspector mounts `module` (`ext/<id>/inspect/*.js`, `export function mount(el, ctx)`) while the layout's selection is one of those kinds. Without an editor, an item with an `address` gets that record's schema form.
- **`shell.cueTarget`**: `{ request }`. A panel's "add to the rundown" (`ctx.ui.addCue(payload)`, the payload it drags) goes to a mounted Rundown panel when the page has one, else the shell requests `<request>` with the payload. The Rundown declares `rundown/add`, so songs, verses, graphics and media are added with no Rundown panel open.
- A contributed `module` runs as a nested view of its own extension (`ctx.mountView`): its own catalog, scoped bus/kv and backend state, the layout's selection, header items in the host's header. It exports only `mount`, no `icon`/`role`.

**Presenter kit** (anything that puts a "live" record on screen, like lyrics or the Bible):

- **Backend:** `const p = await ctx.createPresenter({ id, idle })` gives you:
  - the read-only output `<id>/live` (restored after crashes) and `p.update(patch)` — derive it from your parameters (`ctx.params.on`);
  - the parameter `<id>/blank` (any client writes it; `p.setBlank(v)`, `p.toggleBlank()`), `p.take()` (an explicit take unblanks), and `p.clear()`;
  - with `step(delta)` and `clear()` it registers the shared `blank`/`clear`/`next`/`prev` commands, so an extension supplies only what moves or empties its content (NEXT/PREV keep blank; an explicit take does not);
- **Browser:** `ctx.presenter` provides:
  - `transport(ctx, id)` for the header's previous, **NEXT** (promoted), **BLANK** (instant) and clear (held) buttons (they call the `<id>.*` backend commands), the same in Lyrics and the Bible;
  - `createStageCore(...)` for crossfade, shrink-to-fit and full/lower modes;
  - `outputPage({ kvKey, createStage })` in an `output.html`, which is a whole OBS browser source.
- Lyrics and the Bible are built entirely from these. Shared texts use `common.*` catalog keys, and an extension can override one by defining the same key.

**Panel `ctx`** has these members (plus `van`, the shared VanJS instance, and `presenter`):

- `bus` / `kv`: a scoped view of the shared bus. Every subscription is released on unmount, and an exception in a callback shows an error strip instead of breaking the shell. `kv.write(key, value, { latest })` is the way a panel changes a parameter: it toasts a failed write instead of leaving it silent (`latest` coalesces a fast control, and `undefined` deletes the key).
- `suspended` / `onSuspend(fn)`: a hidden tab (or a pane hidden by Solo) is suspended — its bus subscriptions and KV watches go quiet and resume with a replay of what changed (a KV watch's listener also accepts `{ active }` and its `off.refresh()` triggers the replay by hand). Ephemeral bus streams are not replayed: a resumed panel takes the next frame. Use the hook to stop a panel's own timers or animations while it cannot be seen.
- `backend`: the owning backend's live state, `{ online, status }` (`online` is its ready token, `status` the hub's record), with `onChange(fn)` for a panel that has to re-enable controls when its process comes back; the shared offline message is `common.backendDown`.
- `ui`: the shared uiKit.
- `header.addButton/addToggle/addInput/addSelect/addMenu/addText(…)`: controls in the pane header (see Header API). `addButton({ variant: 'go' })` is the promoted forward step, `variant: 'danger'` the panic control, `hold: true` a destructive action.
- `selection`: the layout's selection (`get(ext?)`, `set(item)`, `clear(ext?)`, `on(fn)`); items are `{ kind: '<ext>.<kind>', channel?, id?, ids?, address? }`. Shared by every panel of the layout and edited by the Inspector.
- `mountView(el, { extension, module }, arg)`: mount another extension's contributed module as a nested view (how the Inspector hosts editors); returns `{ ready, dispose() }`.
- `state.get/set`: per-instance state, saved inside the layout.
- `station`: this browser profile's identity (`{ id, name }`, public/station.js): the id is shared by the browser's tabs and survives reloads; `name` is the operator name presence already uses.
- `toast`. A panel's title is its catalog title (`panels.<id>`): it never changes with the content or the selection.
- `files`: the extension's file storage (see File storage above).
- `commands`: the narrow panel registry — `run`, `request` (run a backend command and get its reply), `keysFor`, `format`, `titleFor`, `onChange`, and `handle`/`define` scoped to this panel and released on unmount (see [Commands and keyboard shortcuts](#commands-and-keyboard-shortcuts) for the API).
- `t(key, params)`: the extension's catalog (then the shell's, then English); `addDisposer(fn)` for anything else to release on unmount. A panel's `mount()` may also return a cleanup function; that and `addDisposer` are the only release hooks.

Panels must not keep module-level state: two instances of the same panel can be mounted at once. What panels share is `ctx.selection`.

**Panel files.** `panels/<id>.js` exports `mount(el, ctx)` plus two literals the hub reads without running it: `export const icon = '<name>'` (from `public/icons.js`) and `export const role = '<role>'` — `operate`, `browse`, `sequence`, `monitor`, `inspect`, `configure` or `system` — which groups it in the panel picker. Bodies use the shared kit (`.sc-view`, `.sc-scroll`, `ctx.ui.Section`, `ctx.ui.Empty`, `ctx.ui.Banner`, `.sc-list`/`.sc-row` with `is-sel`/`is-live`/`is-next`, `ctx.ui.healthLevel` for status lights); `test/ui-conventions.test.mjs` checks the rules that can be checked statically.

**Hot reload** (dev mode only: the Extensions panel's **Dev** toggle, `config/hub/dev` = `{ "enabled": true }`, or `--dev`). Saving a UI file (a panel `module`, locales, CSS, images) bumps the extension's `rev`, and every open instance remounts with a cache-busted import. Saving any other file restarts the backend. Dev mode is off by default, so a file saved during a show never restarts a backend on air; turning it on picks up files saved from then on. In any mode you can request `hub/ext/reload` (the Extensions panel's Reload).

**Panels from elsewhere.** Panels, outputs and commands are derived from manifests, never from records in KV, so an extension that only offers a remote UI is a folder with a `manifest.json` whose panel `module` is an absolute URL (`"panels": [{ "id": "console", "module": "http://device.local/ui.js", "icon": "panel" }]`) and its catalogs; the shell imports the module from there like any other panel.

## Control and HTTP

Controlling the hub is the service `studio-hub` (listed under `svc/studio-hub/<zid>`): `bus.request('hub/ext/restart', 'lyrics')`, or `z_get -s 'hub/ext/restart' -p lyrics` from a Zenoh tool. Replies are `{ "ok": true }`; failures are error replies with a code (400 for a bad payload, 404 for an unknown built-in layout, 409 for a revision mismatch, 500 otherwise). State is in KV (`ext/<id>`).

| Key (request) | Payload |
| --- | --- |
| `hub/ext/reload` | extension id, or `null` to rescan the extensions folder |
| `hub/ext/restart`, `hub/ext/kill` | extension id (kill = SIGKILL, to test crash recovery) |
| `hub/layout/reset` | `{ "id": "<built-in layout id>" }` → the embedded factory record, written back to `layout/<id>` (400 when the id is not one key chunk) |
| `hub/layout/builtins` | → `[{ "id", "name", "i18n", "order" }]`: the embedded built-in layouts in tab order, without their trees (what can be reset, deleted ones included) |
| `hub/time` | none → the hub's wall clock in ms (µs precision) |
| `hub/kv/put` | `{ "key", "value", "expect"? }` → `{ "ok", "revision" }`; `expect` is the revision the key must have now (`"0"`: it must not exist); a mismatch is a 409 |
| `hub/kv/delete` | `{ "key", "expect"? }` → `{ "ok", "deleted" }` |

Enabling and disabling an extension is a parameter write, not a request: put `config/ext/<id>` = `{ …, "enabled": true }` (or `false`). The hub watches `config/ext/*`, starts or stops the extension at once, resets its restart backoff, and refuses to disable `shell`. The Extensions panel writes that key.

HTTP is for what a browser needs before it reaches Zenoh, and for what has to be HTTP:

| Method | Path | Body |
| --- | --- | --- |
| GET | `/api/info` | hub details (`zenoh: { version, zid, port, websocketPort, webtransport: { port, path, certificateHash } \| null, restPort, kv }`), the clock |
| GET | `/files/<ns>/<path>` | a stored file (ETag, Range) |
| GET | `/files/<ns>/<dir>/` | JSON listing `{ path, entries }` (empty if the folder doesn't exist) |
| PUT | `/files/<ns>/<path>` | raw file body → `{ path, size, sha256, url }` |
| DELETE | `/files/<ns>/<path>` | file or folder |
| PATCH | `/files/<ns>/<path>` | `{ "name": "<new name>" }` renames a file or folder in place → `{ path, from, url }`: the name may not contain `/`, `\`, control characters or start with a dot (400), and an existing name is never replaced (409) |

## Commands and keyboard shortcuts

**Commands registry** (`@studio/commands`, `ctx.commands` in panels). A *command* is something an operator can do: "Hide / show lyrics", "Next verse", "Rundown GO", "Maximize area", "Open panel: KV Browser". **Shortcuts are key bindings of commands**, so keys can be assigned, changed or removed without touching code.

A command is a named change of state. The current value of everything it changes lives in KV — the parameters and read-only properties, blackout, timer — so a station that connects later sees the result instead of a missed command. Absolute changes (take verse 3, blackout on) are parameter writes; commands are for relative or compound ones (next, toggle, stop all).

- **Declare** commands in the manifest's `"commands"` (input schema, default keys, scope) and **serve** them from the backend: `ctx.commands.registerAll({ id: run })` or `ctx.commands.register({ id, run })`. Nothing is written to KV: every station lists an extension's declared commands while its backend is online (it holds its service token `svc/<id>/<zid>`), so a crashed or disabled backend's commands disappear by themselves. The command id is `<ext>.<id>`; the title and description are locale keys `commands.<id>` and `commands.<id>.description` in `ext/<id>/locales/<lang>.json`.
  ```js
  // manifest: "commands": { "blank": { "keys": ["h"], "input": { "type": ["boolean", "null"] } }, "next": {} }
  await ctx.commands.registerAll({ blank: (v) => p.setBlank(v ?? !p.live.blank), next: () => params.set('lyrics.index', next()) });
  // stations now list lyrics.blank (key h) and lyrics.next; running one is a request on command/lyrics/blank / command/lyrics/next
  ```
- **The backend executes its command.** Running a command is a request on its key (`command/<ext>/<id>`), served by the backend: the shell sends it when the command runs and no panel handles it, so it works from any station, with or without a panel open, and a failure (no backend, a timeout, the command's own error) is toasted. A panel-scoped key press falls back to that backend handler when no element handler matches, provided focus is in a panel of the command's extension. One implementation serves the panel, the shortcut, the Commands panel and `curl http://studio.local:8000/command/lyrics/next`.
- **Panel buttons call commands, never execute them.** Buttons use `ctx.commands.run('<ext>.<id>', arg)`; the backend is the single owner of the effect, so two panels or two stations cannot diverge. A panel that needs context (the selected media channel, the selected OGraf source) registers it once; a panel-scoped key then reaches the extension's backend handler with that argument:
  ```js
  ctx.commands.context(() => ({ channel: channelId }));
  ```
- **Panel-only commands** (focus a search box, toggle a view) are defined by the panel with `ctx.commands.define`/`handle`; they run only while a panel that handles them is mounted (the Commands panel lists them as inactive otherwise) and are not in KV. `run(id)` performs a command from code, whatever its scope. Titles for panel commands use the same `commands.<id>` locale keys in the extension's catalog.
- **Scopes (for key presses):** `panel` commands run only while focus is inside the panel that handles them. `global` commands run anywhere except while typing in a field (chords with Ctrl/Alt/Meta still work there). If several panels handle the same command, the focused one wins, then the most recently clicked one. When two different commands share a combo, the more specific binding wins: the focused panel's, then the last-used panel's while focus is on shell chrome, then a global one. Running a command from the Commands panel ignores scope.
- **Combos** are lowercase with modifiers first (`h`, `shift+k`, `ctrl+space`, `alt+1`). Letters and digits come from the physical key (`KeyboardEvent.code`), so they work on Slovak/QWERTZ layouts and with Alt held.
- **Command palette:** `Ctrl+K` / `Cmd+K` (`shell.palette`) opens a searchable list of every active command with its group, title and shortcut. Type to rank matches, use ↑/↓ and Enter (or click) to run one; the palette closes first, so a panel or prompt it opens is visible. It is a view over `commands.list()`, not a second registry.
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
