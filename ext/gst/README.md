# gst — the GStreamer engine

The GStreamer engine of the playout server. It runs five kinds of unit, each one or more isolated `gst::Pipeline`s, all but
the captures on one shared `SystemClock`, base time and GL display/context:

| key | unit | runs |
| --- | --- | --- |
| `gst/producer/<id>` | a **Producer** (`producer.rs`) | one source pipeline from a `gst-launch` string, normalized to `prod=<id>=v` / `=a` |
| `gst/channel/<id>` | a **Channel** (`channel.rs`) | one fixed `glvideomixer`/`audiomixer` backbone with hot-plugged layer branches, normalized to `ch=<id>=v` / `=a` |
| `gst/consumer/<id>` | a **Consumer** (`consumer.rs`) | one output chain reading a channel (`ch=<id>=v\|a`), or a screen window (`screen.rs`) |
| `gst/capture/<id>` | a **Capture** (`capture.rs`) | an audio device on its own clock: its waveform, and a file per track while it records |
| `gst/sampler/<id>` | a **Sampler** (`sampler.rs`) | the average colors of areas of a channel's or a producer's picture, a few bytes a frame |

Each has its status at `<key>/status`. The fields of the specs are in
[docs/reference/gst.md](../../docs/reference/gst.md). A Channel without a format is 1920×1080 at 50/1 with 48 kHz stereo on
black, and its `background` can be `none` (transparent). A Consumer reads its channel's mix, or what `source` and
`audio_source` name instead (`prod=…` or `ch=…`).

## Install

The extension is off by default, so a machine without GStreamer stays untouched until an operator enables it in the
Extensions panel (or writes `config/ext/gst` = `{ "enabled": true }`). The macOS release for Apple Silicon already carries the engine, built against Homebrew's GStreamer: a
show Mac needs only `brew install gstreamer`, no Rust. On other machines, install the tools and build it.

GStreamer ≥ 1.24 comes from the platform's package manager. The Rust plugins (`gst-plugin-inter`, `-livesync`,
`-fallbackswitch`, `gst-plugin-stromdsp`) are linked into `gst-host`, so only the GStreamer runtime and development files
are needed system-wide.

| OS | Install |
| --- | --- |
| macOS | `brew install gstreamer pkgconf rustup` and `rustup default stable` (Apple Silicon) |
| Linux (Debian/Ubuntu) | `apt install build-essential libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-tools gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice mesa-vulkan-drivers`, plus rustup |
| Windows | GStreamer MSVC runtime + devel MSI; `PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\pkgconfig`; rustup (MSVC toolchain); `winget install ezwinports.make`, and run `make` in Git Bash |

- **Rust 1.92 or newer** (`rust-version` in `engine/Cargo.toml`: gst-plugin-stromdsp and gstreamer-rs 0.25 need it).
  cargo names the version it needs when `rustc` is older: `rustup update stable`.
- On macOS the Homebrew rustup is keg-only; the Makefile looks for cargo in `/opt/homebrew/opt/rustup/bin` and
  `~/.cargo/bin` too, so no shell setup is needed.
- The mixer wants a GL context. Without one it runs on per-pipeline contexts and pays the copy.

```bash
make -C ext/gst/engine         # checks, builds and installs (cargo engines gst does the same)
make -C ext/gst/engine check   # only checks: GStreamer 1.24+ with its development files, and the common elements
make -C ext/gst/engine test    # clippy and the Rust tests
```

The first runs `cargo build --release` in `engine/` (build output in `engine/.target/`, gitignored) and installs
`ext/gst/bin/<goos>-<goarch>/gst-host[.exe]` (`darwin`, `linux` or `windows`; `arm64` or `amd64`), the path the manifest's
per-platform `backend.command` names. The copy lands as a `*.tmp` file first and is renamed into place, so the hub's
extension watcher never restarts the backend on a half-copied executable; a finished binary does restart it. A build that
changed nothing leaves the installed binary, and so the running engine, alone. Started by hand without the variables the
hub passes to every backend (`STUDIO_ZENOH_URL` and the rest), `gst-host` fails at once.

**Web pages** (OGraf graphics as inputs, the multiview's overlay) need one more install: see [Web pages](#web-pages).

**NDI and DeckLink** are optional and not bundled. `probe.rs` reports their eight factories in `gst/status#elements`, and
playout marks a record that needs a missing one `unavailable`, with an `event/playout/error` (`ndi-runtime`,
`decklink-runtime`).

| Runtime | Factories | Install |
| --- | --- | --- |
| NDI | `ndisrc`, `ndisrcdemux`, `ndisinkcombiner`, `ndisink` | the NDI runtime from Vizrt (NDI Tools or the NDI SDK) and a GStreamer (gst-plugins-bad) built with gst-plugin-ndi; macOS Homebrew's 1.28 includes it, Linux distribution packages often omit NDI |
| DeckLink | `decklinkvideosrc`, `decklinkvideosink`, `decklinkaudiosrc`, `decklinkaudiosink` | Blackmagic Desktop Video (the driver) and a GStreamer (gst-plugins-bad) built with the DeckLink SDK |

`gst-inspect-1.0 ndisrc` / `gst-inspect-1.0 decklinkvideosrc` confirms each. The engine's device monitor also lists
DeckLink cards as `Video/Source`/`Audio/Source` when the plugin's device provider sees them.

## Nodes

Each running engine is one node of the show, with a name: `main` unless `STUDIO_GST_NODE` or the manifest's `config.node`
names another (one key chunk). Its keys are `gst/<node>/…` on the bus. This document, like the engine's code and playout's,
writes them node-relative: `gst/producer/<id>` is `gst/main/producer/<id>` on node `main`, `gst/status` is
`gst/main/status`, `set/gst/<key>` is `set/gst/main/<key>`, and the WHEP queryables are `gst/<node>/@webrtc/offer|close`.
Playout drives the node named in `config/playout/node`.

Two machines run two engines under two names: each machine's launch list names its engine (`config/agent/video-b` =
`{ "launch": ["gst"], "config": { "gst": { "node": "video-b" } } }`, over the manifest's `config`; the agent restarts the
engine when it changes). An engine holds its name with the liveliness token `lead/gst/<node>/<rank>/<zid>` (`STUDIO_RANK`,
its agent's rank, 100 when unset): one that finds the name held stays inert until it is stopped, also when the
first one goes (why: docs/MESH.md "Controller leadership"), and of two that start together, the lower rank, then the lower
zid, runs.

`gst/status` says what a node can do: its capabilities, GPU, clock, and `httpUrl`, its agent's address on this machine
(`STUDIO_HTTP_URL`), which a controller resolves relative page URLs against. `gst/devices` lists its capture devices.
The service token `svc/gst/<session zid>` (its ready signal) is declared once the initial replay of all four namespaces is
in the engine.

### Running as a service

On a dedicated video machine the engine runs as an operating-system service instead of being started by the
agent (docs/MESH.md "Local launch"). `studio-gst.service` (systemd, one instance per node name:
`systemctl enable --now studio-gst@video-a`) and `studio.gst.plist` (a launchd user agent, so screen
outputs can open windows) start `gst-host` with:

| variable | value |
| --- | --- |
| `STUDIO_ZENOH_URL` | the agent on the same machine, `tcp/127.0.0.1:7447` |
| `STUDIO_GST_NODE` | the node name, e.g. `video-a` |
| `STUDIO_HTTP_URL` | the same agent's HTTP address, `http://127.0.0.1:8080` (relative page URLs load from it) |
| `STUDIO_NAMESPACE` | the show's namespace, when the agents use one |
| `STUDIO_FILES_DIR` | the same agent's files folder: `studio-file:` references resolve there, and the copies the engine mirrors are served by that agent too |
| `STUDIO_FILES_RESERVE_MB` | free space the copies leave on that disk, 1024 when unset |
| `STUDIO_FILES_CACHE_MB` | the most the copies may take together; unset, only the free space limits them |

No agent needs the `gst` folder installed: the engine carries its manifest, panels and locales in its binary (`build.rs`
runs `sdk/node/describe-bundle.mjs`; `src/describe.rs` answers `gst/@info`, `gst/@manifest` and `gst/@ui/**`), and an
operator admits it (docs/MESH.md "Self-description"). An agent that does have the folder installed publishes the record from
its folder instead: keep the extension disabled there, so it does not start a second engine.

The engine writes its keys again when it is admitted (`kv::follow_admission`; what it wrote before was not stored) and when
an agent's storage comes back (`kv::follow_hub`): every key it holds, the specs it only read at start included, and it
deletes the stored keys of its node that it no longer holds. Its service manager stops it: a put to `ext/gst/@shutdown`
names the pid and agent of the engine it stops (`{ pid, agent }`), and a service has no agent.

## Writes

Only the engine writes `gst/**` (docs/MESH.md "Rule 1"). A client (playout, a panel, a script) asks with a `set/gst/<key>`
request, and the engine answers `{ ok, value, revision }` after writing it (a new revision every time, for the same value
too).

- **Parameters:** `startAt` (show ms, at most 60 s ahead: the request is held until then), `delete`, `merge` (a merge patch
  of the value it holds), `create`, `check` (validated, nothing is written or built), `lead` and `settle`. Any other is
  refused (`unsupported`).
- **Refused:** `invalid` for a bad key or JSON, or a spec that does not parse or validate (the checks the engine runs before
  it builds anything: its fields, its id against its key, its `studio-file:` references); `read-only` for a status record or
  a key outside `producer`, `channel`, `consumer`, `capture`, `sampler` and `prefetch`; `exists` for a `create` of a key that holds a
  value; `not-leader` for a controller that does not lead. That is fencing (`fence.rs`): while the spec's `owner` has leader
  tokens `lead/<owner>/<rank>/<zid>`, the request must carry `lead=<zid>` of the elected one, which the Node SDK adds for its
  leader.
- **A valid spec that cannot be built** (an unknown element, a device that is gone) is reported in its status record. A
  request that wants that in its reply adds `settle=<ms>` (at most 30000; `kv.put(key, spec, { settle })`): the reply waits
  until the unit's status for this write is `playing`, `paused`, `idle` or `error`, and adds `status` (that record) and
  `settled` (false when the wait ran out, with the last status of the write so far, such as `loading`, or null). Other
  requests are not held up meanwhile. Each unit status names the spec revision it describes (`revision`), and a write of the
  same spec again gets a status with its revision too.
- **Below a spec** a client may write `/transport` and `/volume` (producers) and the runtime records
  `gst/channel/<c>/layer/<n>` and `gst/channel/<c>/master`; see [Layer runtime and tweens](#layer-runtime-and-tweens).
  Everything else below a unit is the engine's own status and is ignored.

## Files

A spec names a file as `studio-file:<ns>/<path>` (segments percent-encoded), e.g.
`uridecodebin3 uri="studio-file:ograf/media/clip%20a.mp4"` or `filesink location="studio-file:recordings/main.ts"`.
The engine resolves it under its own files folder (`STUDIO_FILES_DIR`, else `files` in its working folder): to a path for a
`location` property, to a `file://` URI for any other (`mirror.rs`). How agents hold and serve files is in docs/MESH.md
"Files".

- **Producers read** what they name. Before a Producer is built, its status is `loading` with the `files` it names, and
  each file is brought up to date from the agents' `@files/<agent>` service: the agent with the newest copy answers, and a
  local file of another size or time is replaced by it (copied by ranges, checked against the source's SHA-256, then
  given the source's time, which for an upload is on the show clock).
  - With no agent answering, the local copy is used.
  - A file no agent has is an error in the unit's status, retried after 2, 5, then 10 s.
- **Consumers write** what they name: the engine makes the folder.
- **Prefetch.** `gst/<node>/prefetch` = `{ "folders": ["ograf/media", …] }` (set like a spec; `<ns>/<path>` folders, at
  most 32) names folders the engine keeps copied ahead (`prefetch.rs`): every file under them on any agent, subfolders to
  8 levels, again when an agent announces a change in them (`event/<ns>/file`) and once a minute. A clip taken to
  program from there plays at once instead of waiting in `loading`. `gst/<node>/prefetch/status` is
  `{ state: copying | current | error, folders, files, bytes, copied, failed, since }`.
- **The copies are a cache** (`mirror.rs`), listed in `.studio-mirror.json` in the files folder. A file that is not on that
  list is never evicted or removed.
  - A copy follows its source: an agent's `event/<ns>/file` for it (or a check every 10 minutes) asks the agent it
    came from, and a new version is copied again. A copy is removed only when that agent answers that the file is gone
    and no other agent has that version. An agent that does not answer removes nothing, so a split never deletes media.
  - Before a copy, the disk keeps `STUDIO_FILES_RESERVE_MB` (1024) free, and the copies stay within
    `STUDIO_FILES_CACHE_MB` when it is set. The copies used longest ago are evicted
    first, never one a unit names, one in a prefetched folder, or the last copy of its version. When nothing can go,
    the unit's error is `not enough disk space: …`.

## How units run

**A changed Producer or Consumer is replaced** (NULL, drop, spawn). **A Channel hot-plugs** only the layer branches
whose source changed, and both sides of a layer stay attached, so a TAKE is a front-swap/alpha/wipe runtime
update, never a relink.

**The engine queue never waits for a pipeline to stop.** Every input (KV changes, bus messages, retries, ticks)
is applied in order on one queue, so a slow step there delays every take on every channel. A unit that is torn
down (replaced, removed, failed, idled) therefore hands its pipeline to a retire thread that takes it to NULL;
an SRT sink, caller or listener, needs about a second for that (measured with `gst-launch-1.0` on GStreamer
1.28.9). A new build of the **same key** waits for its old pipeline (`Input::Retired`), because it reuses the
old one's inter names (`intersink` refuses a second active producer of one name), ports and devices; other
keys are not held up. It waits 5 s at most: a pipeline that hangs in its plugin (`vtenc_h264_hw` can lock itself out when it
is closed with pictures on their way) is left behind with its thread, logged as `a pipeline does not stop`. Only the shutdown stops pipelines inline. An input that holds the queue for 40 ms or
more (two frames at 50p) is logged as `an input held the engine queue`, with what it was.

**A branch comes off without the mixer's help.** What it still sends is dropped from
the moment it goes until it has stopped, so a late picture is no error of the Channel. A branch that waits for room in a mixer that stands still is flushed after 1 s.
Both mixers start at the present: the pipelines share the base time of the engine's start, and from running time 0 a Channel
made hours later would first mix all those hours, with its inputs full. The engine sets that start itself at a mixer's
first buffer: GStreamer 1.28's own `start-time-selection=now` locks the mixer out for good when a buffer comes before the
mixer's thread has looked at the clock, as on a busy machine, and the Channel then never reports `playing`.

**When a Producer is replaced,** a Channel that reads it re-plugs the branches of that producer: a branch left waiting at the
old producer's hold or EOS is not reliably re-attached to the new `intersink`, which would freeze the channel after a media
file change. The inter plugin keeps the consumers of a released producer pending and attaches them to the next producer with
the same name, so replacing an input's Producer rewrites neither the Channel nor its consumers.

**Nothing waits for a missing stream.** A Producer whose spec says `has_audio: false` or `has_video: false` gets live silence
or a live black filler, so every `intersrc` a channel holds has a producer on the other end; without the field the engine
waits for the real pad. A Consumer's chain is linked at its entry elements `in_v` and `in_a`; one with a `mount` is served by
the engine's RTSP server instead of running.

**Idle owners.** A unit whose `owner` does not run is taken to NULL (a mount is unmounted) and reports `idle`; a spec written
meanwhile is kept and reported `idle` too. An owner is idle when every live agent that runs it says `disabled` or `stopped`
(its `ext/<id>/<agent>` records) and no instance of it leads. A `remote` or `elsewhere` record and those of departed agents
count for nothing, and any other status, or no record at all, runs the units. The records are replayed before the four spec
watches, so a unit of an already idle owner never starts.

**Failures.** A failed unit goes to NULL and is retried after 2, 5, then every 10 s while the others run. A spec that cannot
be parsed or validated is reported once and not retried: only a new value can fix it.

## Delay

A camera shown in the room it films must not lag, so its picture never waits for the clock on the way:

- **A live capture source paces itself** (a camera, DeckLink, NDI), so its Producer passes each picture on as it
  arrives. Every other Producer waits for the clock: a file has nothing else to pace it, and the latency of a
  network source (`rtspsrc`, `fallbacksrc`) is there to even out the network. The engine reads which it is from
  the sources of the pipeline (`captures_live`, `producer.rs`): one source that is not a live capture source
  is enough to wait.
- **A Channel's mixer paces its picture**, so the output passes each one on at once. Sound always waits for the clock.
- **Every mixer and sink waits as long as its latest source takes.** A source that joins a running pipeline (a clip put on
  a layer while the channel is on air) announces its latency, and the engine's bus watch has the pipeline calculate it again.
  Without that the audio mixers wait as long as they did for an empty channel, get every buffer too late and drop it: the
  picture shows, the sound is silent.
- **Outputs keep lip-sync by timestamps.** A sink that follows the clock holds each picture until the sound beside
  it, or a card's own buffer, is due. A Consumer's video queue holds a second for that; a sink that does not wait
  leaves it empty.

How long a camera's frame is held, medians of 25 cuts over several runs (Apple silicon, camera out of phase with
the mixer; without the camera, its capture card and the display, and with about 4 ms of the test's own):

| | 1080p60 | 1080p30 |
|---|---|---|
| through a Channel | 6 to 14 ms (95 when every link waited) | 8 to 28 ms (75) |
| straight from the Producer (`source` on the Consumer) | 4 ms (65) | 5 ms (66) |

**A network source in the same Channel holds the camera too.** The mixer lines its layers up by time, so it waits
for the latest one, also when that layer is covered: beside a `fallbacksrc` a camera took 66 ms at 1080p60, beside a
clip 13 ms, and beside an animated web page no more than alone. A clip that has ended costs nothing, but a paused one is
waited for (53 ms). Give the screens in the room a Channel, or a Consumer
`source`, without network inputs. `ext/gst/test/gst-latency.test.mjs` measures the delay in both formats and fails when it
passes its budget.

## Captures

A Capture opens one audio device and records it by track ([ext/playout](../playout/README.md), "Recording by track"):

```jsonc
"gst/capture/tracks": {
  "id": "tracks", "owner": "playout",
  "source": "osxaudiosrc unique-id=\"…\"",     // a gst-launch description with one free pad of raw audio
  "channels": 48,                              // what the device is opened with; absent: what it offers first
  "waveform": "playout/@waveform",             // the bus key the waveform goes out on
  "recording": {                               // null: only listened to
    "folder": "ograf/media/recordings/2026-12-24 10-00-00",   // under the files folder
    "tracks": [{ "channels": [1], "file": "01 Kick.flac", "name": "Kick",
                 "encode": "audioconvert dithering=none ! audio/x-raw,format=S24LE ! flacenc" }]
  }
}
```

- **Its own clock.** The other units share one clock, and a sound card would be held to it by leaving samples out or
  repeating them. A Capture runs on the clock of its device, so its files have every sample as it came.
- **`recording` changes while the device runs on.** The files are a pipeline of their own, with a chain per track. Any
  other change of the spec opens the device again.
- **Nothing is written over.** When the folder exists the recording goes to `<folder> (2)`: so it does when the device
  failed or the engine was restarted while it recorded. `recording.json` in the folder (`"format": "studio-tracks"`) has the
  rate, the tracks and `startedAt` in show time (ms), and at the end `endedAt`, `frames` and `lost`.
- **A WAV that ends below 4 GB is a plain one.** `wavenc ! audio/x-rf64` writes RF64, which has no such limit; when the
  files are closed the engine gives the shorter ones the header every program reads (`plain_wav`).
- **What is lost is silence of the same length** (`lost`, in samples), so the tracks stay in step: when the device's own
  buffer of a second ran over, or the disk was more than 20 s behind.
- **It ends by itself** when an encoder or the disk fails, or less than `STUDIO_FILES_RESERVE_MB` is free: `state`
  `failed` with the `error`, while the waveform goes on. It is not tried again until the spec changes.
- **Status:** `capture` = `{ epoch, channels, rate, lost, recording: { state, folder, startedAt, from, to, error? } }`;
  `state` is `recording`, `done` or `failed`, `from` and `to` are its columns in the waveform.
- **The waveform** is the loudest sample of every 100 ms and channel, as a byte: how far below full scale in half dB,
  255 for silence. A frame has `epoch` (another one each time the device is opened), `first` (the number of its first
  column) and `step` (columns per bar, 1 in the stream) as u32, the number of channels and of bars as u16, all
  little-endian, and then for each bar a byte per channel. Two columns go out at once, five times a second.
- **What was before:** a request on `gst/<node>/@waveform` with `{ id, bars, span? }` is answered with one frame of at most
  `bars` bars, each the loudest of `step` columns: the last `span` columns, or everything since the recording began. The
  engine keeps at least the last 12 hours, 1.7 MB an hour for 48 channels.

`src/tests/capture.rs` records test tones and reads the files back; what it costs is in ext/playout's README.

## Samplers

A Sampler turns a picture into colors, for lights that follow it ([ext/dmx](../dmx/README.md#pixels); playout writes the spec):

```jsonc
"gst/sampler/px=dmx=effect=1": {
  "id": "px=dmx=effect=1", "owner": "playout",
  "source": "ch=main",                         // ch=<channel> or prod=<producer>, without the =v
  "frames": "dmx/effect/1/@rgb",               // the bus key the colors go out on
  "rate": 30,                                  // the most frames a second
  "fade": 0,                                   // seconds a color takes to become the next one
  "areas": [{ "x": 0, "y": 0.4, "width": 0.5, "height": 0.2, "columns": 8, "rows": 1 }]   // fractions of the picture
}
```

- **A frame** is R, G and B as a byte each for every cell, area after area, row by row, with no header. At most 4096 cells.
- **`colors`** in an area, 1 to 16, asks for its palette instead of its cells: that many of its most common tones, four bytes
  each (R, G, B and the share of the area, 255 being all of it). `columns` and `rows` do not matter then.
- **It reads the picture where it is.** Nothing is copied, scaled or converted, and a frame that is not due is dropped
  unread. A cell is the average of a grid of its pixels, 16 to 1024 of them and about 65 000 in a frame, so 4K costs what
  720p does. A cell of one pixel or less is the pixel it lies on.
- **Only what changed is sent,** and the last frame again once a second for a reader that has just come.
- **Areas, `rate`, `fade` and `frames` change while it runs.** Another `source` starts it again.

A palette (`palette.rs`) counts up to 4096 pixels of its area in boxes of similar colors and groups those by k-medians in
Oklab, where a distance is what an eye sees. The groups go on from the frame before, so a tone keeps its place in the list, and a new
scene sorts them again by share. What is nearly black does not count, unless there is nothing else. Where there are fewer tones than
`colors`, the most common ones come again with a share of 0. 8 tones take about 0.5 ms a frame (`cargo test --release palette_cost --
--ignored --nocapture` measures it).

`cargo test sampler` reads test pictures of every format the mixer and the sources deliver.

## Layer runtime and tweens

One write per layer, applied as one value:

```json
"gst/channel/<c>/layer/<n>": {
  "front": "a",
  "pads": { "mix": { "sink_<k>": {
    "identity": { "values": { "layer": 1, "side": "a" } },
    "transform": { "values": {…}, "tween": {…} },
    "look": { "values": {…} },
    "visibility": { "values": {…} },
    "transition": { "values": {…} } } } },
  "elements": {
    "wipe_<n>_<side>": { "wipe": { "values": {…} } },
    "vol_<n>_<side>": { "audio": { "values": {…} } },
    "gate_<n>_<side>": { "gate": { "values": {…} } },
    "comp_<n>_<side>": { "comp": { "values": {…} } },
    "eq_<n>_<side>": { "eq": { "values": {…} } } } }
```

`gst/channel/<c>/master` has the same `elements` map with `master` (`audio`), `vfx` (`fx`) and `mfx`
(`audio`). The engine expands a record into its internal groups and applies it: a group that replaces an older
one on the same target keeps the old value for a tween's start; targets a record no longer names are removed.
Playout rewrites the whole record when any part of it changes (a T-bar move, a fader), so only the groups that
are news are applied: an unchanged group keeps its revision and its tween's start, and is not set again (its
EQ and compressor values, its wipe latch). The mixer pads of the layers whose pad groups changed are planned
again, both sides of each, and a pad whose placement (pixels, transform tween) is unchanged is not placed again,
because a transform tween applied again mid-flight would restart from the pad's current value. A
new record therefore replaces the layer's runtime as a whole, whether or not its branch or a pad exists yet, and
a branch a Channel hot-plugs gets the current record when it appears. RTSP mounts do not take one.
`gst/producer/<id>/volume` is a producer's linear fader (`0..10`, 1 when deleted). Pad `sink_<k>` is `2·n` for side `a` and
`2·n+1` for side `b`; the `front` side carries identity `a`.

- **Values** go through the property's GParamSpec (`props.rs`). Without `tween`, or with a tween that has run
  out (`startedAt + duration` before now), the values are set now. With a tween, numeric values animate and the
  other values are set at once (when the group is applied, also for a `startedAt` in the future). Without a
  hub clock sample a tween cannot be placed, and its final values apply.
- **Every element or pad** gets a GstController `InterpolationControlSource` bound with
  `DirectControlBinding::new_absolute`: linear mode for `linear`, cubic otherwise, with control points at
  `start` and `start + duration` in running time (`hub_ms_to_running_time` on the shared base time). For a
  non-linear easing the points also sample the easing in between: every 10 ms (16 to 1000 segments), halved
  down to 50 µs where the curve leaves its chord by more than 1e-3 of the span. GStreamer's cubic mode falls
  back to linear interpolation with fewer than three points, so two points alone would make every easing
  linear (`tween::tests::two_points_alone_would_make_cubic_linear`). Over a 500 ms tween the bound source stays
  within 1.7e-3 of the easing for all 41 names, with at most 117 points (measured by `cargo test tween::tests --
  --nocapture`). Points are clamped to the property's
  range. The element applies them when it syncs its values on a buffer, with the buffer's stream time, which is
  its running time on the engine's live pipelines (a non-live source with its own segment would differ). A
  direct value removes the property's binding first, so an older tween stops; a property that is not
  controllable gets its final value.

## Transport following

`gst/producer/<id>/transport` has the shape and meaning of `public/media-channel.js` (`{ paused, position,
startedAt, speed, loop, start, end, duration? }`, `startedAt` in hub ms). `transport.rs` ports `mediaElapsed`,
`mediaLimit` and `mediaEnded` with JavaScript's `Number()` and truthiness rules, tested against the 52 cases of
`ext/playout/test/transport.json` within 1e-9. The target is `mediaElapsed(record, hub now, loaded duration)`; the
loaded duration (the pipeline's duration query) is the fallback duration, as for a loaded media element. The
engine's own "at the limit" is `mediaEnded` without its `file` check (a transport has no file).

- **Hub time on the pipeline.** The pipelines share one base time with `start-time = NONE`, so a flushing seek
  would start the new segment at running time 0, long past. Instead every sink's sink pads get an offset: the
  running time (`Timeline`, the tween mapping above) of the hub instant the seek target belongs to. A seek aims 100 ms
  ahead (`LEAD_MS`), so the target frame is decoded and prerolled before its instant. The offset is kept and
  given again to sinks a later rebuild adds.
- **Seeks** are `FLUSH | ACCURATE` at the record's rate (`speed` clamped to 0.25–4), with the limit as the
  segment stop, on a first record and on any change of `paused`, `position`, `startedAt` or `speed`. A change
  of `loop`, `start`, `end` or `duration` is kept for the drift check and the limit, and does not seek by
  itself. A seek the Producer cannot take yet (no pipeline, a state change under way, no hub clock sample, spec
  state `null`, a Producer still `loading` its files, a source that has not delivered) is pending: it runs when the
  pipeline settles in PAUSED or PLAYING, when the source delivers, or on the next tick. A seek the pipeline refuses is
  retried every 20 ms, up to 10 times, then on each tick: a live source refuses every seek.
- **Building with a transport.** A Producer whose transport exists when it is built starts at PAUSED; once its source has
  delivered the first data of its streams it seeks, then plays. PAUSED alone does not say that: the silence beside a clip is
  live, so its pipeline is PAUSED before the file is open, and a seek while `uridecodebin3` adds its decoders may leave
  the clip without a picture. A stream that stays away for 500 ms after the other one, and a live source, are not waited for.
  The PAUSED of that preroll is not reported. A transport written before its Producer (the replay order) is kept, like a
  runtime record.
- **Paused** (or `blank`, which freezes `mediaElapsed` too) runs a playing spec at PAUSED, on the committed
  frame. The status then says `paused`. A replaced spec keeps that rule (the target state uses the same
  effective state).
- **Drift check (opt-in).** With `transportDrift: true` in the extension's manifest `config`, every 500 ms
  after the last seek (`Input::Tick`; a new seek starts a new chain, and ticks of an older chain are dropped),
  on a pipeline that has settled: past 0.25 s between the position query and the target it logs
  `transport drift; seeking again` and re-seeks. It is off by default, so a position query that lands late
  never makes a playing show jump backwards; the ticks still report the status position. A loop compares the
  phase across its boundary (the `mediaSync` rule) when the check is on.
- **Limit.** A seek target at or past the limit without `loop` lands 1 ms before the limit (the last frame)
  and pauses there. At end of stream, `loop` seeks to the wrapped target (`start` plus the overshoot), and the status shows
  no `eos`. Without `loop`, the Producer goes to PAUSED on its last frame and its status says `eos`. A Producer held at its
  limit seeks again once the record no longer puts it there (a loop or a later out point written since).
- **What readers see of the end.** Never an end of stream: the flush of the next seek does not cross the inter link, so a
  reader that got one would stand still for good. The picture's readers get the event `studio-clip-end` behind the last
  frame (`CLIP_END`), and more frames may follow. A Channel keeps that frame on the layer until the clip loops, is rewound or
  gives way to another, and does not wait for it (`hold_the_last_frame` in `channel.rs`). A loop pauses on it for a moment:
  the seek aims 100 ms ahead.
- **Deleting the key** forgets the transport and leaves the Producer as it is: no seek, no change of state,
  and later statuses carry no `position`. The key is `persist:false` (the manifest); the engine stores the
  record only in memory (`Engine::transports`, one `Follow` per Producer).
- **Status.** A Producer with a transport carries `position` and `duration` (seconds, to the ms, read from the
  pipeline) in each playing or paused status, plus `eos: true` while it holds at its limit. A tick also writes the status,
  with `since` = the time of the reading,
  only when it is news: the first tick after each seek, a position 0.25 s or more from the one last written,
  or a changed duration. A clip playing at speed 1 is written twice a second; a paused one is written once.
  A Producer with no transport key never gets a `position`.

The tests in `src/transport/` also cover the seek plan, the loop wrap and the held limit
(`a_plan_aims_ahead_wraps_a_loop_and_stops_short_of_the_limit`, `a_loop_compares_the_phase_across_its_boundary`,
`a_held_transport_pauses_a_playing_graph_only`).

## Meters, status and delivery

- **Meter** (`meter`, the bus key of the packed frame on a Channel spec; playout names it `playout/<c>/@meter`): every
  element the engine lists must be a `level`; the
  builder sets `post-messages=true` and `interval=40 ms`. The channel's bus watch keeps each element's last
  levels and publishes one frame every 40 ms while any of them has posted in the last 120 ms (then one silent
  frame): `[peakL, peakR, rmsL, rmsR]` per element, in order, each `round(clamp((dB + 60) / 60, 0, 1) × 255)`,
  silence and NaN as 0, mono reading channel 0 for both sides. `Channel::meter_spec` lists one `lv_<layer>` per
  layer, then `master_level`. Meters of a mounted Consumer are not collected (the RTSP server owns that
  pipeline's bus).
- **Loudness** (`loudness`, a bus key on a Channel spec; playout names it `playout/<c>/@loudness`): twice a second the
  channel's `stromdsp-meter` (`mmeter`), when the element exists, posts its message on the channel's bus, and the engine
  publishes it as JSON: `momentary`, `shortTerm`, `integrated`, `range`, `truePeak`, `samplePeak`, `rms`, `correlation`,
  `channels` and `time` on the hub clock. Silence stays −200.
- **The frame gauge.** A running Channel publishes `gst/channel/<id>/@stats` once a second (an `@` key, never stored):
  `{ frames, fps, intervalMs, worstMs, window, since }`. The probe sits on the picture that
  leaves the channel, after the master FX pass, so `intervalMs` is the average interval between programme frames
  over the last `window` (60) frames, and `worstMs` is the worst such average since the channel started (null
  until a window is full). The average, not a single raw gap, is the measurement: a scheduler wake-up is a few
  milliseconds late or early with nothing wrong, while a real stall owes its time to every later frame in the
  window. A station watches this key to tell a healthy channel from a stalling one without reading logs.
- **Status:** a unit's `/status` is the whole story: its state, the error message, and `eos: true` once a
  source has ended (playout takes the auto `next` from that edge). Errors and warnings from a pipeline's bus are
  logged (`unit error` / `unit warning`, with the element), not published. `event/gst/error` is the engine's own failures;
  today that is an RTSP port that cannot be bound, with `code: "rtsp-port"`. An event's `address` names the node it came
  from: a key of that node (`gst/<node>/consumer/<id>`), or the node itself (`gst/<node>`).
- **Delivery:** the engine's KV writes and its messages (`event/gst/error`) go through one ordered
  writer (`kv::write_all`); meter and loudness frames use a bounded queue of 64 beside it and are dropped when
  it is full, never queued for a slow connection.

## Screen windows

A Consumer of kind `screen` shows a channel on one of the monitors of the engine's machine. GStreamer draws the picture:
the engine writes the chain itself, `glimagesink name=in_v` (with audio, `audioconvert ! audioresample !
autoaudiosink` on `in_a`), and links the channel to it like any other consumer. What the engine adds is the
window the sink draws into (`src/screen.rs`), so the picture lands on the chosen monitor.

```json
{ "type": "screen", "mode": "fullscreen", "display": 0, "title": "Program" }
```

- **Fields.** `mode` is `fullscreen` (the default: a borderless window covering the whole monitor, above the
  menu bar and on every Space) or `window` (a titled `width`×`height` window, default 1280×720, centred on the
  monitor); `display` indexes `gst/status#display.screens`; `title` names the window. A size from 16 to 7680 and
  a title of up to 200 characters are accepted; anything else is a spec error. `stream` is `video` or
  `audio_video` (a screen without video is a spec error).
- **Only macOS places the window.** On Linux and Windows the sink opens its own (`gst/status#display.placement` is
  `sink`), the list of monitors is empty, and `display` and `mode` are not applied yet.
- **The window (macOS).** AppKit windows and the `glimagesink` Cocoa view live on the main thread, so `main`
  runs the NSApplication event loop there (an accessory app: no Dock icon) and the engine on a thread of its
  own, which ends the process when the engine is done. The Consumer creates an NSWindow on the main thread
  (`dispatch2::run_on_main`) and hands its content view to the sink (`GstVideoOverlay::set_window_handle`)
  before the pipeline starts. Dropping the Consumer stops the pipeline first and then closes the window, so a
  replaced Consumer or a changed `display` closes the old window before the new one draws. A titled window's
  close button only hides it; the Consumer keeps playing.
- **Clock.** Without audio the sink is not clock-synced: it shows each frame as the channel mixes it, and its
  queue holds two frames, so a slow display drops pictures instead of falling behind. With audio both sinks are
  synced for lip-sync ([Delay](#delay)).
- **Status.** `gst/status#display` is `{ available, placement, screens: [{ index, name, x, y, width, height,
  scale, primary }] }`, the monitors in points, top-left origin, ordered left to right then top to bottom, read
  again every 5 s (a monitor plugged in shows up). Without a window server `available` is false, a screen
  Consumer fails with "no window server", and playout reports the output `unavailable` with code
  `window-server` instead of writing it.

## Web pages

A web page (an OGraf renderer, the Multiview's overlay, any URL) is a live source with alpha and sound:

```
pagesrc url="http://127.0.0.1:8080/n/ograf/renderer.html?renderer=main&bg=transparent" width=1920 height=1080 framerate=50/1
```

`pagesrc` is the engine's own element (`engine/src/page.rs`). It draws nothing itself: each page runs in a process of
its own, **`gst-page`** (`engine/page/`), which is Chromium (CEF) without a window. The two talk over pipes; the
header of `engine/page/src/main.rs` has the protocol.

- **A browser that crashes takes no output with it.** The last picture stays on air, and the engine starts the page
  again after a second; so it does with a page that stops answering for 5 s (30 s before its first answer, since Chromium
  starts from disk). An engine that dies leaves no browser behind, because the end of the pipe ends the page.
- **The show's clock draws the page:** the browser is asked for each frame, so an animation moves by exactly one step
  per frame. A page that does not change costs almost nothing.
- **Only a page that loaded is on air.** An unreachable address or a 5xx answer (a hub that is starting) is tried again
  every second, and shows nothing, or the last good picture. A 404 page is a page. An empty picture is held back for up
  to a second after a load, so a graphic does not blink off while its page starts again.
- **Nobody is there to click:** dialogs (`alert`) are dismissed, pop-ups do not open, and sound plays without a
  gesture. Each page has an empty profile of its own, deleted when it ends, so logins do not last.

**Install** once per engine machine, as an extension of its own, `gst-page`: with Chromium it takes 350 to 470 MB, several
times the size of everything else. Unpack `gst-page-<version>-<target>` from the release that the hub is from into the
folder `ext/` beside the show's `data/` (for the Mac app `~/Library/Application Support/Studio Hub/ext`), then restart the
engine (turn the extension off and on). The hub takes only the package of its own version, so an update of the hub needs a new one;
the Extensions panel shows **Version** at an old one:

```bash
mkdir -p ext && curl -fL https://github.com/filiphanes/studio/releases/download/v1.0.0/gst-page-1.0.0-macos-arm64.tar.xz | tar -xJ -C ext
```

On Windows it is a `.zip`. On a Mac use the command: macOS refuses to start programs from an archive that a browser downloaded,
unless you clear its mark first (`xattr -dr com.apple.quarantine ext/gst-page`). Linux also needs the libraries (`lib…`) in
the table below. To take it away, delete `ext/gst-page`.

**In a checkout** build it instead; what is built here comes before the package:

```bash
make -C ext/gst/engine/page     # builds and installs; `make -C … test` runs its lint and unit tests
cargo rel page                  # the package for this machine → dist/release/
```

| OS | Needs, besides rustup |
| --- | --- |
| macOS | `xcode-select --install`, `brew install cmake ninja` |
| Linux (Debian/Ubuntu) | `apt install build-essential cmake ninja-build libnss3 libatk-bridge2.0-0 libcups2 libgbm1 libxkbcommon0 libasound2t64 libxdamage1 libxrandr2 libxcomposite1 libxfixes3 libpango-1.0-0 libcairo2` |
| Windows | Visual Studio C++ build tools, `winget install Kitware.CMake Ninja-build.Ninja ezwinports.make`; run it in Git Bash |

It downloads Chromium once (about 150 MB, kept in `engine/page/.cef/`) and installs into `bin/page/<goos>-<goarch>/`.
`STUDIO_GST_PAGE` names a `gst-page` elsewhere. Without any, `gst/status#browser` is `null` and page inputs answer
`no-browser`; everything else works.

**Limits:**

- **No H.264, HEVC or AAC in pages**: the public CEF builds leave them out for their licences. WebM (VP8, VP9, AV1, Opus)
  plays. Play an MP4 as a media layer, not inside a page.
- **Chromium's sandbox is off**, as in OBS: a page has the rights of the engine's user. Show pages you trust.
- Each page is a browser of its own, with several processes. Put graphics that share a screen on one page (an OGraf
  renderer has layers) instead of one page each.

## RTSP mounts

The engine runs a `gstreamer-rtsp-server` `RTSPServer` on `config.rtspPort` (default 8554, all
interfaces), with its GLib main loop on a thread of its own and a main context of its own. If the port is
taken, the engine keeps running without it: Consumers with a mount report the error, and `event/gst/error` (`rtsp-port`)
says so once. Pick another port in the manifest's `config` when 8554 is used by another RTSP server.

A Consumer with `mount` (a path that starts with `/`, such as `/main/pgm`) is not run by the engine: it becomes a shared
(`shared = true`) media factory at that path. Its payloaders are the elements named `pay0`, `pay1`, …
Removing the key unmounts the path and closes the clients watching it; a changed spec unmounts and mounts
again. Its status is `null` while no client watches and follows the media's state (`paused`, `playing`) while one does.
**Give each Consumer a path of its own:** nothing checks for a second one on the same path, which takes it over.

**Why a factory subclass.** The factory is an `RTSPMediaFactory` subclass. Its `create_element` returns the output's
Consumer chain as a bin, with an `intersrc ! queue` into its `in_v`/`in_a` entry elements, and its `create_pipeline`
the pipeline the server runs that bin in, on the engine's shared clock, base time and GL context like every other
Consumer. Both matter: `intersrc` hands on the engine's timestamps, so in the server's own pipeline, whose time starts
with the first client, they would lie in the future and clients would get little or nothing. The media is built again
for the first client after the last one left. The spec is built once and thrown away when it is mounted, so a broken chain
is an error at once rather than a failure for the first client.

Check: `gst-launch-1.0 rtspsrc location=rtsp://127.0.0.1:8554/<mount> ! fakesink num-buffers=100`
ends with `Got EOS` once 100 buffers arrived.

## The channel mixer mapping

The channel uses `glvideomixer`; playout writes semantic layer groups in the layer runtime record
(`gst/channel/<c>/layer/<n>#pads.mix.sink_<p>`), and the engine translates them to the element's own pad
properties (`src/mixer/props.rs`, applied by `Holds::apply_mixer`). The element's pads do not
understand `x`, `opacity`, `transition-style` or a crop in fractions; the engine does, and it has what
the mapping needs: the output size (the mixer's src caps) and each source's size (the sink pad's caps).

| group | Element property |
| --- | --- |
| `identity` `{ layer, side }` | `zorder` = `layer · 4` for side `a`, `layer · 4 + 2` for side `b` |
| `transform` `x`, `y`, `width`, `height`, `anchor-*` | `xpos`, `ypos`, `width`, `height` in output pixels |
| `transform` `crop-*` (fractions of the source) | `crop-left\|top\|right\|bottom` in source pixels, with the visible part kept in place |
| `look` `opacity` × `visibility` × the side's share of `transition-position` | `alpha` |
| `look` `blend` | `blend-function-src-rgb`, `blend-function-dst-rgb` |
| `wipe` (the `glshader` element, not a pad) | its `uniforms` structure; see "The wipe pass" |

- **Two sides, two zorders.** `b` (the incoming side) draws above `a` (the outgoing one), so `mix` is a
  real cross-dissolve rather than two stacked opacities; the gap of two keeps another layer from falling
  between them.
- **Alpha is a curve, not a number.** `cut` steps at the end, `dip` is piecewise, and a layer's opacity
  and visibility may tween at their own times. The engine samples the composed alpha every 1 to 10 ms (200 points or more)
  into a GstController control source (`tween::bind_curve`) on the pad's `alpha`, so every easing and style
  animate exactly; a static change is set directly.
- **Geometry waits for the caps.** The mapping runs when a group arrives, and again when the channel
  reports `playing`/`paused`: a box needs the output size and a crop needs the source size. A group that
  arrives before them is held and applied at preroll.
- **`dip`** fades `a` out and then `b` in over the layers below; the channel color shows through
  (a separate transition-color pad is not built yet). **`push` and `slide`** move the pads sideways on the same
  progress curve: `slide` moves `b` over a still `a`, `push` moves both by the output width;
  `transition-reverse` swaps the direction. **`wipe`** leaves both alphas at their own opacity and masks
  `b` in its shader (below), so `p = 0` is `a` and `p = 1` is `b`.
- **Blends.** `normal` and `add` are exact at any opacity; `multiply` and `screen` are exact at full
  opacity; below it they need a premultiplied pass that is still missing.
- **Not applied yet:** rotation, perspective, clip, `levels` and the keys, which the engine ignores. An unknown blend falls
  back to `normal`, an unknown transition style to a cut, and a transform that cannot be used leaves the pad in its place,
  each with a warning in the log; the rest of the group applies.

### The wipe pass

Every layer side with a picture has a `glshader` in front of its mixer pad:

```
intersrc/color → queue → glupload → glcolorconvert → glshader (wipe) → glvideomixer.sink_<p>
```

The pass is on **both** sides, not only the channel's `b`: a take's incoming side is whichever side the
layer machine is not showing, and `front` flips after every take, so the other side is the back on
the next take. Each side carries a `wipe` group (element `wipe_<n>_<side>`) in the layer runtime on every sync (`layers.js`,
`wipeGroup`): the back
gets the take's pattern and timing, the front the identity. `channel.rs` builds the shader with the fragment
from `src/mixer/wipe.glsl` (one source of truth, no GLSL in KV) and the identity uniforms. `glupload` before
the shader is required: a `glshader` reading system memory builds its own GL context and its GLMemory cannot
link to the mixer's shared-context pads. There is no CPU `videoconvert` in the branch; the Producer's tail
already publishes RGBA/BGRA/NV12/I420 and `glcolorconvert` does the rest on the GPU.

The group's values are the shader's uniforms (`Holds::apply_wipe` → `mixer::wipe::apply`):

| Value | Type | Meaning |
| --- | --- | --- |
| `u_pattern` | int | the mask: SMPTE 1–8, 21–24, or 101–116 for the Strom masks (table below); any other is 1, with a warning |
| `u_softness` | float | the soft band of the edge, in ordering units (0 is a hard edge) |
| `u_border` | float | the width of a border line **at** the moving edge, in ordering units; `max(mask, band)` with the source's alpha, not a second mask |
| `u_border_color` | float | `0xRRGGBB / 2^24` (a float carries the 24 bits exactly); the line is opaque |
| `u_start` | float | where the run started on the branch's PTS, in seconds; the engine parks it and latches the first buffer's PTS (`u_start = pts − elapsed`) |
| `u_duration` | float | the run length in seconds; 0 means a static wipe at `u_position` (a fader) |
| `u_invert` | float | `transition-reverse`: 1 reverses progress (and the warp's drag) |
| `u_position` | float | the static position when `u_duration` is 0 |

`glshader` sets `time` from the buffer PTS on every frame and the shader computes
`p = clamp((time − u_start) / u_duration)` itself: no per-frame KV, timer or GstController. The PTS is the
branch's own timebase (a preloaded media producer starts at 0 whenever it starts, not at the channel's running
time), which is why the start is latched from the first buffer rather than converted from the hub clock; the
elapsed hub time is subtracted so a channel rebuilt mid-take resumes at its position. An animated wipe uses
upstream's smoothstep progress; the transition record's `easing` does not apply to wipes. A static 0 or 1
draws no border (there is no edge inside the frame).

**The patterns.** 1–8 and 21–24 follow the numbers of SMPTE 258M-1993 and the descriptions in GStreamer's
`smpte` element. Where Strom has the same mask, its GLSL is ported (the last column names Strom's function); the boxes 3–8
and 22–24 are implemented from the SMPTE definitions, since Strom has only the linear and the vertical barn-door masks.

| `u_pattern` | Mask | From |
| --- | --- | --- |
| 1 | bar wipe, left to right | `wipe_linear` |
| 2 | bar wipe, top to bottom | `wipe_linear` |
| 3, 4, 5, 6 | box from the top-left, top-right, bottom-right, bottom-left corner | SMPTE definition |
| 7 | four boxes, from the corners to the centre | SMPTE definition |
| 8 | four boxes, from each quadrant centre to its corners | SMPTE definition |
| 21 | barn doors, vertical seam opening left/right | `wipe_barn_doors` |
| 22 | barn doors, horizontal seam opening top/bottom | SMPTE definition |
| 23, 24 | box from the midpoint of the top, the right edge | SMPTE definition |

The remaining Strom masks have no SMPTE code; `wipe.pattern` selects them above 100:

| `u_pattern` | Mask | From |
| --- | --- | --- |
| 101 | bar wipe, right to left | `wipe_linear` |
| 102 | bar wipe, bottom to top | `wipe_linear` |
| 103 | venetian blinds, 12 | `wipe_blinds` |
| 104 | checkerboard, staggered local reveal, 20×11 cells | `wipe_checker` |
| 105 | clock, from 12 o'clock clockwise | `wipe_clock` |
| 106 | iris open, centre out | `wipe_iris` |
| 107 | iris close, outside in | `wipe_iris` |
| 108 | luma, darkest first | `wipe_luma` |
| 109 | melt, column-staggered top-down reveal (the dripping inverted branch is not ported) | `wipe_melt` |
| 110 | noise dissolve, 90 px cells | `wipe_noise` |
| 111 | heart iris | `wipe_heart` |
| 112 | star iris | `wipe_star` |
| 113 | pinwheel, six blades | `wipe_pinwheel` |
| 114 | crosshatch dissolve | `wipe_crosshatch` |
| 115 | hexagon dissolve, 48 px cells | `wipe_hex` |
| 116 | directional warp (drag on the sweep) | `wipe_warp` |

**Tests.** `mixer::wipe` is the CPU reference for every pattern: endpoints (`p = 0` is 0, `p = 1` is 1 at
every sampled pixel), monotonicity along `p`, a reference frame at `p = 0.5`, the border line, the SMPTE
table and the uniforms (`mixer::wipe::tests`). The channel's plumbing is covered by
`channel::tests::a_channel_hot_plugs_and_releases_color_branches` (the wipe shader exists on every branch and
the resting pass is a passthrough), `a_take_updates_the_same_branches_and_pads` (a take changes the same pads)
and `every_producer_pixel_format_reaches_the_mixer_without_a_cpu_convert`. The mapping of the other groups is
`mixer::props::tests`: the box and crop in pixels, the zorder, the five transition styles, the alpha product, a transition
curve sampled from its style, push and slide with reverse.

## The master FX pass

A post-mix `glshader` for full-frame takes: the channel backbone is

```
glvideomixer → glshader (vfx) → gldownload → capsfilter (RGBA) → queue → intersink ch=<c>=v
```

`channel.rs` builds the shader with `src/mixer/master_fx.glsl` and its identity uniforms, so the GLSL stays
one source of truth. The `gldownload` is required because a standalone `glshader` emits GLMemory and the
channel's capsfilter intersink takes system memory (every Consumer can read that today).

The group is `gst/channel/<c>/master#elements.vfx.fx` (the element is `vfx`):

| Value | Type | Meaning |
| --- | --- | --- |
| `master-fx` | string | `none`, `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative`, `ripple`; any other is `none`, with a warning |
| `master-fx-progress` | 0..1 | the manual (T-bar) progress, when the group has no duration |
| `master-fx-start` | hub ms | the take's start; the engine latches the branch's first buffer PTS and subtracts the elapsed time |
| `master-fx-duration` | ms | the run length; 0 is the manual fader |
| `master-fx-intensity` | 0..1 | the effect's depth (default 1) |

`none` maps to `u_fx = 0` and is an exact identity pass. The engine sets the `glshader` to
`BaseTransform` passthrough while the group is `none` (and the resting wipe likewise), so an idle pass
forwards its GLMemory without binding an FBO or running the fragment; it switches back on the first
effect. The shader keeps Strom's timing: `fx_linear_p()` clamps the manual progress or the PTS-relative
run, and `envelope()` is `4·p·(1−p)` (exactly 0 at both ends), so a finished take returns the picture
untouched. The ten upstream bodies are combined into one
fragment with a `u_fx` switch; a mode change is a uniform write, never a shader recompile. The hashed
effects keep a **take-relative** frame counter (`fx_frame`), the reason upstream documents: absolute PTS
grows too large for float32 after a day of runtime. The engine ignores an `fx` group on a channel whose `vfx`
element does not exist. Which pad transition playout runs underneath each effect is in
[ext/playout](../playout/README.md), "Master FX".

**Tests.** `mixer::master_fx` parses every name, checks the uniforms and the endpoints and peak of a CPU reference
(`src/tests/mixer_master_fx.rs`), and `channel::tests` builds the real `glshader` and checks the passthrough switches
(`a_channel_hot_plugs_and_releases_color_branches`). The effects themselves are not read back from the GPU.

**Measurement.** Eight live 1080p50 layers through the mixer and the pass (Apple M5 Pro,
GStreamer 1.28.9, GL 4.1 Metal). 10 s, after a 2 s warm-up and before the last second: **350/350 frames at
50.0 fps for both `none` and `glitch` at the peak, worst PTS gap 20.0 ms** (one frame). No software GL path
is measured: the engine requires hardware GL.

## Strom DSP elements

The engine links [Strom's audio DSP plugin](https://github.com/Eyevinn/strom-dsp) as a **dependency**,
pinned to a git revision in `engine/Cargo.toml` (the crate is `publish = false` upstream, so a branch would not be
reproducible). The plugin pulls in the `strom-dsp` library itself, so no second dependency names it. `main.rs`
registers it with `gststromdsp::plugin_register_static()` after `gst::init()`, next to `gstrsinter`,
`gstlivesync` and `gstfallbackswitch`; a failure is fatal at startup, like theirs. There is no
`GST_PLUGIN_PATH`, no dynamic plugin install and no vendored copy, so `gst-inspect-1.0 stromdsp-meter` finds nothing outside
the engine. Its twelve elements work on interleaved `F32LE`; a channel converts at the edges with `audioconvert` /
`audioresample` and explicit caps, which the master chain and the per-layer strip do.

All twelve are in `engine/src/probe.rs`, so `gst/status#elements` reports them:

`stromdsp-gate`, `stromdsp-compressor`, `stromdsp-equalizer`, `stromdsp-limiter`, `stromdsp-ducker`,
`stromdsp-deesser`, `stromdsp-delay`, `stromdsp-stereo`, `stromdsp-cleanup`, `stromdsp-declipper`,
`stromdsp-meter`, `stromdsp-broadcastprocessor`.

`cargo test` registers the plugin (`tests::the_stromdsp_plugin_registers_its_meter`) and checks the probe list
(`probe::tests::the_stromdsp_elements_are_all_probed`).

- **`stromdsp-meter`:** its `interval` property must be set at construction (`channel.rs` sets it when it makes `mmeter`);
  setting it again after the element is created deadlocks in the plugin.
- **`stromdsp-broadcastprocessor`** adds 269 frames in `standard` mode at 48 kHz (5.60 ms, 257 at
  44.1 kHz, 133 in `low` mode); the channel budget is one frame at the channel rate (20 ms at 50p).
- **License:** `MIT OR Apache-2.0`, copyright © 2026 Eyevinn Technology. Both license texts are in
  [`third_party/`](third_party/); the upstream URL, revision, crate list and licensed
  elements are recorded in [`THIRD_PARTY.md`](THIRD_PARTY.md).
- **Cost** (Apple M5 Pro, Rust 1.100.1, GStreamer 1.28.9): a clean release build takes 32.4 s with the plugin against
  31.0 s without, and the binary is 16,753,744 B against 15,335,808 B (+1.35 MiB, +9.2 %).

## WebRTC (WHEP)

The engine answers WHEP on Consumers that end in the tees it is asked for; playout's `/playout/whep` mount writes a
`gst/consumer/wr=<target>` Consumer, keeps the session table and removes the Consumer 10 s after its last viewer
([ext/playout](../playout/README.md), "WHEP"). No glass-to-glass latency is claimed for the service.

**Service.** `src/webrtc.rs` declares two queryables (on the node's own address, `gst/<node>/@webrtc/…`):

- `gst/@webrtc/offer` `{ graph, video: "t", audio?: "ta", sdp }` → `{ session, sdp }`: `graph` is the Consumer's id, `video`
  and `audio` name its tees;
- `gst/@webrtc/close` `{ session }` → `{ released }` (idempotent; playout turns an unknown id into 404).

The engine publishes each running Consumer's pipeline and element map to a shared `Registry` after a
build, and forgets it when the Consumer is torn down, rebuilt, idled or fails. A request finds the
named tees in that map; a graph that does not run yet is `not-found`, so playout waits for its status before it asks.
Sessions belong to one build: a rebuilt pipeline (or a rebuilt tee)
closes them, and the viewers reconnect; an unrelated element change in the same graph keeps them. The registry also drops
sessions when ICE fails or the peer connection closes; the signal runs
on a GStreamer thread, so it only sends the session id to the service task, which does the teardown.

**Handshake** (the order that works):

1. `set-remote-description` first; then `get-transceiver(mline)`, `sendonly`, codec preferences
   (`payload=<offer pt>`, `packetization-mode=(string)1` for H.264; OPUS for audio).
2. Request `sink_<mline>` on webrtcbin and link the queue's src; answer; `set-local-description` (this is
   what wires the ghost sink pad); only then bring the queue up and link the tee into it.
3. Each session is one `webrtcbin` (`bundle-policy=max-bundle`) with one leaky queue per tee (200 RTP
   buffers, about 250 ms at 720p50 — 5 buffers dropped most of the stream).
4. Host candidates only (no STUN/TURN server is set), gathered before the answer, at most 2 s. The
   candidates go into the **first** m-section, not the end of the SDP: `a=candidate` is media-level, and
   a bundled answer has one m-line, so appending at the end is wrong for a video+audio answer.
5. The answer goes out, then an upstream `GstForceKeyUnit` is sent from the video tee, so the viewer
   decodes a keyframe rather than waiting for `key-int-max` (60 frames, one second at 60 fps). Chrome's initial PLI
   also reaches x264enc.

**Payload type.** webrtcbin does not rewrite RTP payload types, so the packets must carry a PT the offer
lists. The first viewer of a fresh graph sets the payloader's `pt` to its offer's value (102 for Chrome's
first H.264 format; 111 for Opus). A later offer that wants a different PT is refused (`invalid`), so
playout gives such a viewer its own Consumer (`wr=main_102` beside `wr=main`) instead.

**Tests.** `src/webrtc.rs` has a real SDP round trip without a browser: a peer `webrtcbin` creates an
offer (H.264 + Opus), the engine answers, the peer applies the answer, and RTP buffers arrive on both
m-lines; `close` releases the session. It skips when `webrtcbin`/x264enc/the RTP elements are missing.
`playout-whep-browser.test.mjs` plays the seeded 1080p60 channel in a headless browser: `currentTime` advances,
`framesDecoded` grows, `DELETE` answers 200 then 404, and the Consumer is gone after the grace period.

## Tests

`make -C ext/gst/engine test` runs the engine's own. Those in `ext/gst/test/` start a scratch hub (`dist/studio-agent`, a free
port, a temporary home; `HUB_BIN` names another) and are skipped when `bin/<goos>-<goarch>/gst-host` is missing.
`GST_HOST_BIN` overrides the path checked, while the hub always starts the manifest's binary. The engine binds
`config.rtspPort` (8554) as usual; when another RTSP server holds it the tests are unaffected.

- **`gst-workflow`** enables `gst`, writes a Producer (live SMPTE bars), a Channel that reads it and a Consumer that writes the
  picture to a JPEG file, waits for `playing`, hides the layer with its `look` group and sees the file's growth drop. Then
  `gst-host` gets SIGKILL: `ext/gst/<agent>` comes back to `running` with a new pid, the units and the layer runtime are
  replayed from KV (the test writes nothing after the kill), and frames flow again. It also opens a 640×360 window and then a
  full-screen one and checks them on screen with `test/windows.swift` (macOS; skipped without a window server). A run
  takes about 12 s.
- **`gst-mirror`** runs two agents: a file only one of them has, a newer upload, a missing file, the first agent gone, a merged
  listing, a prefetched folder kept copied through an upload, a copy evicted to make room, and a copy removed after its source
  was deleted.
- **`gst-survive`**: an engine that outlives its agent writes what it holds into the next agent's storage.
- **`gst-health`**: the frame gauge, and frames that keep coming when every input is gone.
- **`gst-latency`**: see [Delay](#delay).
- **`gst-page`** drives `gst-page` over its pipes, which needs no GStreamer, and then a page in a Channel whose browser is
  killed on air.
- **`gst-soak`** encodes a four-layer channel to a file (20 s, or `GST_SOAK_SECONDS`) and looks for gaps with ffprobe.

## Debugging a pipeline

The specs are `gst-launch` strings, so a pipeline is debugged directly:

- a Producer's `pipeline` pasted into `gst-launch-1.0 -v <string> ! fakesink`, or a Consumer's with `in_v`/`in_a` replaced by
  a test source (the engine adds the tails itself);
- the running engine with `GST_DEBUG=…` (the hub logs its stderr);
- `gst-inspect-1.0 <factory>` for an element's properties, and `gst/status#elements` for what this build has.

Nothing in the hub executes an arbitrary pipeline: a spec is data, and the engine (a supervised process of its
own) is the only thing that builds and runs it, in that Producer's or Consumer's isolated `gst::Pipeline`.
