# DMX (`ext/dmx`)

Lighting control: a DMX show engine (fixtures, groups, presets, cuelists, effects, speed masters, timecode) that sends Art-Net and sACN. The engine comes from the `dmx-engine` project (the C/ESP32 upstream). This folder holds the subset studio runs: the compiled DAG engine, the show model, the Art-Net/sACN transmitters, GDTF import, and the operator panels.

- **Backend:** `dmx-host`, a C executable (`engine/`) on [zenoh-pico](https://github.com/eclipse-zenoh/zenoh-pico) 1.10.2. It is a native client of the hub's router, like `gst-host`, and the same C core can run on an ESP32 or RPi node. Build it with `make -C ext/dmx/engine`, which writes `bin/<os>-<arch>/dmx-host` (gitignored). The extension is off until an operator enables it.
- **One engine per show:** `dmx-host` holds the liveliness token `lead/dmx/<rank>/<zid>` (`STUDIO_RANK`, its agent's rank). A second one (another agent with dmx enabled) finds it taken, logs it and stays inert, with no output, keys or queryables, until it is stopped. It stops only on a put to `ext/dmx/@shutdown` that names its pid and agent (`STUDIO_NAME`).
- **Describing itself:** the binary carries this extension's info and manifest, not its UI, so an edit of a panel or a translation needs no build (the Makefile generates `.build/description.c` with `sdk/node/describe-bundle.mjs --c`), and `host/describe.c` answers `dmx/@info` and `dmx/@manifest` and holds `node/dmx/<zid>` once ready. Run as a service, with no agent starting it and no folder installed on any agent, it is listed as pending until an operator admits it (docs/MESH.md "Self-description"), and then writes its keys again. The panels come from an agent that has this folder installed; a show whose agents have none has the engine and no DMX panels. Without `STUDIO_EXTENSION` (set only by an agent) it reads its manifest from the copy it carries; `STUDIO_ZENOH_URL` and `STUDIO_NAMESPACE` are read as when an agent starts it.
- **Engine only:** dmx-host reads no files. Show files and GDTF import are the DMX show files extension's ([ext/dmx-files](../dmx-files/README.md), a Node backend), which writes through the same set requests as any client. The files stay in `files/dmx/` (`shows/`, `gdtf/`, `media/`). What is left is small enough for a microcontroller: the show's lists grow as they are used (an empty show is about 9 KB; the `CAP_*` limits stay), sACN is a sender of its own (`src/sacn.c`), and threads, locks and sleeps go through zenoh-pico's platform layer.
- **Panels:** plain ES modules in `panels/`. They render live DMX from a **local WASM copy of the engine** (`lib/show.wasm`, built from `engine/src` with `engine/build_wasm.sh`, which needs zig ≥ 0.14). The mirror is fed by the same KV records as the backend, so no 512-channel frames ever cross the network.

## State (KV, all under `dmx/`)

The show is **one record per object**. Live controls are their own small keys next to the record. Records are persisted (`data/state/dmx.cbor`). The programmer is not (`"persist": false`).

| Key | Value | Kind |
| --- | --- | --- |
| `dmx/family/<id>` | `{ name, blend, reactGm }` | record |
| `dmx/channel-type/<id>` | `{ name, family, blend, reactGm, defaultValue }` | record |
| `dmx/fixture-type/<id>` | `{ name, image, gobos: [{ name, image }], channels: [{ channelType, subId, dmxChannel, res, invert, defaultValue }] }` | record |
| `dmx/fixture/<id>` | `{ name, fixtureType, universe, address, position?, rotation? }` (1-based universe `1..16` and address; `position` `{ x, y, z }` in metres and `rotation` `{ x, y, z }` in degrees, see [Stage](#stage)) | record |
| `dmx/group/<id>` | `{ name, image?, lines: [{ plus, target, from, thru, to }] }` | record |
| `dmx/group/<id>/master` | `0..1` group master | fast parameter |
| `dmx/preset/<id>` | `{ name, image?, values: [{ channelType, value }] }` | record |
| `dmx/cuelist/<id>` | `{ name, mode, tracking, fadeSec, offFadeSec, tcEnabled, tcOffset }` | record |
| `dmx/cuelist/<id>/level` | `0..1` cuelist master | fast parameter |
| `dmx/cuelist/<id>/current` | the active cue id (`0` = off). A write is a take: it crossfades to that cue | parameter |
| `dmx/cuelist/<id>/live` | `{ current, next, previous, fading, startedAt }`: `next`/`previous` are the cues GO/BACK take (wrapping; `null` without cues), `startedAt` the last take in hub time (ms) | read-only |
| `dmx/cue/<cuelist>/<cue>` | `{ name, fadeSec, delaySec, autoFollowSec, timeSec, values: [value], effects?: [{ effect, level }] }`; the cue id is a decimal (`1`, `1.5`) | record |
| `dmx/effect/<id>` | `{ name, image?, master, speedHz, rows: [{ group, channelType, curve, width, seed, mode, size, curveOrigin, rate, phase, offset, direction, buddying, wings, swing }] }`, see [Effects](#effects) | record |
| `dmx/effect/<id>/level` | `0..1`: `0` = stopped, above it the effect runs and is mixed in that far. A cue that starts or stops the effect writes it too | fast parameter |
| `dmx/effect/<id>/live` | `{ running, cycles, at, speedHz }`: the cycles since the start at `at` (hub ms); a browser's engine joins there | read-only |
| `dmx/speed-master/<id>` | `{ name }` | record |
| `dmx/speed-master/<id>/bpm` | `0..1000` | fast parameter |
| `dmx/interface/<id>` | `{ name, enabled, protocol, host, port, net, subnet, artUniverse, universe }`: one Art-Net/sACN output route of a universe. A universe is a number (`1..16`), without a record of its own | record |
| `dmx/programmer/<fixture>/<sub>/<channelType>` | `0..1` programmer value; deleting the key releases it | fast parameter, not persisted |
| `dmx/gm` | `0..1` grand master | fast parameter |
| `dmx/blackout` | `true` sends zero intensity without moving the grand master | parameter (panic) |
| `dmx/timecode/source` | `off` \| `mtc` \| `manual` | parameter |
| `dmx/timecode/fps` | `1..120` | parameter |
| `dmx/timecode/running` | manual free-run | parameter |
| `dmx/timecode/position` | seconds; a write seeks the clock | parameter, not persisted |
| `dmx/timecode/live` | `{ source, time, h, m, s, f, fps, running }` | read-only |
| `dmx/status` | `{ compiled, error, revision, tickHz, universes, outputs }` | read-only |

A **value** of a cue is `{ fixtureId, subId, channelType, value }`; `-1` releases that attribute. A **preset** names no fixture: it holds one value per channel type, and a recall writes them into the programmer for the selected fixtures, each taking the channel types it has on all its subfixtures. Storing one takes what the Programmer's bars show (the first selected fixture counts where they differ). What differs between fixtures, such as movers aimed at one spot or a gradient over a bar, is a cue. A record field that names another object declares it with `"x-ui": { "ref": "<kind>" }` (for example `fixtureType` → `fixture-type`). The dmx inspector and sheets render it as a select of those records, labelled by name. The Inspector shows the values of a preset as a bar per channel type (`x-ui.widget: "dmxPreset"`, `inspect/level-list.js`), the effects of a cue as a bar each (`"dmxCueEffects"`, the same file) and the values of a cue as a sheet (`"dmxValues"`, `inspect/values.js`): a row per fixture, a column per channel type. A fixture with subfixtures is one row that shows the range of their values and sets the recorded ones; ×18 opens them. A fixture's or a channel's name is a menu that changes it to another one or removes it. The rows of an effect are one form (`"dmxEffect"`, `inspect/effect.js`): for all its channels at once, or for one.

The bundled demo show (`demo.show.json`, loaded with `dmx-files.load` `{ "name": "demo" }`, or written by the Playback panel itself when dmx-files is off) ships its two Art-Net interfaces **disabled**, so loading it on a show network never drives real fixtures.

Enums are lowercase strings:
- `blend`: `htp` `ltp` `min` `mult`
- `mode` (cuelist): `normal` `chaser` `solo` `override`
- `tracking`: `none` `cuelist` `call`
- `target`: `fixture` `group`
- `res`: `8bit` `16bit`
- `protocol`: `artnet` `sacn` `both`
- `curve`: `smooth` `sine` `triangle` `ramp` `square` `cosine` `ramp-down` `bounce` `random` `noise` `square-pwm`
- `mode` (effect row): `relative` `absolute` `attracted` `scale`
- `direction`: `forward` `backward` `bounce`

**Writes.** Only `dmx-host` writes `dmx/**`; a client asks with a `set/dmx/<key>` request (`kv.put`). A record request creates or replaces the object; `?merge` changes the fields it names; `?create` is refused (`exists`) when the object is there; `?startAt=<hub ms>` holds the request until that instant, as for a command ("Commands"); `?delete` deletes it, along with its live keys (and, for a cuelist, its cues); `?check` only validates. Any other parameter is refused (`unsupported`), and every accepted request is a write with a new revision. `dmx-host` validates every request against the manifest schema and against the show (a fixture that overlaps another one's addresses, or a missing fixture type, is refused) and answers `{ ok, value, revision }`, or a refusal: `invalid`, or `read-only` for an output (`live`, `status`). Nothing refused is written. Structural writes (a changed patch, cue values, an effect's rows) are compiled on a debounce (`config.compileMs`, 50 ms). Live fields (levels, sizes, rates, programmer values, the grand master) reach the running engine at the next tick, with no recompile. The engine advances cuelists by itself (auto-follow, chasers, timecode) and writes `dmx/cuelist/<id>/current` itself.

**Many programmer values at once.** `dmx/@program` with `{ values: { "<fixture>/<sub>/<channelType>": 0..1 or null } }` (null releases) → `{ count }`: a preset recalled, a colour on every cell of the rig. All of it is taken or none, and one refusal says why (`invalid`, or `too-large` past 8192 values). `lib/ui.js` `programmerWriter` is the panels' side.

**How much fits.** The programmer and a cue each hold every channel of a full show (16 universes × 512 = 8192 values). A list takes memory as it fills, so a small node pays only for its own show; one that runs out of memory refuses the write.

**Groups.** Lines apply in order. A range (`thru`) takes every id between its ends, also when an end does not exist; a group line takes what the groups it names select, at any depth (a group that leads back to itself adds nothing there).

**Bus.** `dmx/timecode/@qf` (a plain key, not KV) takes one MIDI Time Code quarter-frame byte per publish. The first one arms an `off` clock to `mtc`.

## Effects

An effect moves channel types of groups along a curve. A row is one channel type of one group; it moves every fixture of the group and every subfixture that has the channel type (each cell of an LED bar, by number).

- **Time.** One cycle takes `1 / speedHz` seconds, or one beat of the speed master in `master` (`0` = the effect's own speed). A row's `rate` multiplies it. A change of speed changes how fast it goes on, not where it is. Starting (`level` from 0) begins at the first cycle; a recompile keeps the place.
- **Wave.** `phase` shifts a row, `offset` spreads the cycle over the group (1 = one whole wave, and no two fixtures share a place). Rows of one group share their places, so its colours and intensities move together. `buddying` moves neighbours as one, `wings` mirrors the group in that many parts, `direction` turns the wave round or sends it there and back.
- **Mode**, with the curve's value `c`, the channel's value `v` and the row's `size`: `absolute` sets `origin + (c − origin) × size`, `attracted` pulls `v` towards `c`, `relative` adds `(c − origin) × size`, `scale` (Dimmer) multiplies: `v × (1 − size + size × c)`.
- **Order.** Cuelists, then absolute and attracted rows, then the programmer (which wins over them), then relative and Dimmer rows: they also move what is in the programmer.
- **In cues.** An effect named in a cue's `effects` runs while that cue is the current one of its cuelist. A take fades it in over the cue's fade and fades out the effects that only the cue before named; OFF fades them out over the cuelist's off fade. The level of the cuelist dims it, as it does the values. An effect that no current cue names is the operator's, and no cue touches it. Whoever writes last counts: an operator can stop an effect of a cue, and the next take of a cue that names it starts it again. ＋ in Cues and Update store the effects that the operator runs along with the programmer. A restart does not start anything: every effect comes back at its `level`.
- **Speed masters.** One tempo for several effects: those that name it as `master` run a cycle per beat (times the `rate` of a row), so one tap or one fader changes the speed of all of them. Tapping sets how long a beat is, not when it falls.
- **Ready-made ones.** ＋ in the Effects panel makes a pulse, wave, chase, strobe, twinkle, rainbow, circle or sweep (`lib/effects.js`) for the selected group or fixtures, or for all. Effects of the level move the intensity; a fixture without an intensity channel has its colours dimmed instead, so a colour has to be on.
- **Every browser shows the same.** The panels run the engine themselves and follow `live`, which `dmx-host` writes at a start, a stop and a change of speed, not on every frame.

## Commands

| Command | Argument | Action |
| --- | --- | --- |
| `dmx.go` | `{ cuelist? }` | next cue of the cuelist (default: the playback target) |
| `dmx.back` | `{ cuelist? }` | previous cue |
| `dmx.off` | `{ cuelist? }` | release the cuelist (`current` = 0) |
| `dmx.release` | none | clear the programmer |
| `dmx.blackout` | `true`/`false`, none toggles | `dmx/blackout` |

Any command can be scheduled: `startAt=<hub ms>` in the request's parameters runs it at that instant of the hub
clock, and the reply comes then. The output thread keeps sending frames meanwhile. A time already past runs at once;
one more than 60 s ahead is refused (`invalid`), and any other parameter too (`unsupported`). The argument is checked when the command runs;
with `check` it is checked at once and nothing runs.

Saving and loading shows (`dmx-files.save`, `dmx-files.load`), the list of saved shows and GDTF import are
[ext/dmx-files](../dmx-files/README.md)'.

## Panels

One panel per object, built from `lib/objects.js` (tiles operate, the table edits, the view toggles in the header):

| Panel | Role | Replaces (dmx-engine console) |
| --- | --- | --- |
| `playback` | operate | playback bar + grand master / blackout + show files |
| `programmer` | operate | programmer + grandMA command line (its bars are the Inspector's; a header toggle shows levels as 0–100 %, 0–255 or 0–1) |
| `keypad` | operate | input |
| `color` | operate | color-picker |
| `cues` | sequence | table-cuelists / table-cuelist |
| `fixtures` | operate | grid-fixtures + table-fixtures (tiles select, the table patches) |
| `groups` | operate | grid-groups + group masters |
| `presets` | operate | grid-presets + table-presets (recall needs a fixture selection) |
| `effects` | operate | grid-effects + table-effects; ＋ offers ready-made effects |
| `speed-masters` | operate | table-speed-masters (a click on a tile taps the tempo) |
| `types` | configure | table-fixture-types, table-channel-types, table-families (one at a time, chosen in the header) |
| `interfaces` | configure | table-interfaces (a universe is only its number, so table-universes is gone) |
| `output` | monitor | dmx / dmx-grid (one universe, a button for each with patched fixtures) |
| `stage` | monitor | none: the rig in 3D, adapted from [ASLS Studio](https://github.com/ASLS-org/studio) |

The Inspector edits a selected show object through the `shell.inspector` contribution (`inspect/object.js`, kinds `dmx.fixture`, `dmx.group`, …). Selection kinds are `dmx.<kind>` with `{ id, address }`. Golden-Layout workspaces became studio layouts (the factory `Lighting` layout), SlickGrid became `@studio/table`, and the OSC protocol is gone.

## Stage

The `stage` panel draws the rig in 3D from the same local mirror as the `output` panel: what it shows is what goes to the wires, after the grand master and blackout. Nothing extra crosses the network. `output` marks the channels of the selected fixtures, or of the selected group's.

- **Where fixtures hang.** `x` is to the right as the audience sees it, `y` upstage, `z` up; a rotation of 0, 0, 0 hangs the fixture with its beam straight down (a mover: at pan and tilt 50 %). A fixture without a `position` hangs on a grid in patch order. **Arrange** (the pencil in the header) turns dragging into moving: along the floor on a 10 cm grid, with Shift up and down, with Alt in 1 cm steps; a selected fixture takes the selection with it, and Escape cancels. The Inspector edits both fields as numbers.
- **What a channel does** follows from its channel type's name (`viz/decode.js`: the names of the standard library and of GDTF import): intensity, colour emitters, CMY, CTO, pan, tilt, zoom, iris, strobe, frost, prism, gobo and gobo rotation. Colour wheels, shutters, focus and macros are not shown.
- **What the show does not hold is assumed** (`ASSUMED` in `viz/decode.js`): pan 540°, tilt 270°, a 25° beam (zoom 5 to 50°), and brightness by the kind of fixture. Bodies are generic: a mover, a can, a bar or a panel, chosen by the channels. So the picture is right for colour, timing and which fixture does what, not for photometry.
- **Quality** is Auto by default: it starts at High and steps down while the page's frames come late, so the view does not hold up the panels beside it. A browser with software rendering gets guide lines instead of light. The camera, haze and exposure have their own buttons in the header; the choices are the panel's own state.
- **Licence.** `viz/` is adapted from GPL-3.0 code and stays under it: [THIRD_PARTY.md](THIRD_PARTY.md). Read that before distributing a build.

## Pictures

A fixture type, a group, a preset, an effect and each slot of a gobo wheel have an `image`. Its value is one of:

- `icon:<name>`: a line symbol of the collection (`lib/icons.js`: 131, in sets for fixtures, groups, presets and effects)
- `gobo:<name>`: one of the 67 gobo patterns in `gobos/`; in a gobo wheel the Stage projects it
- the URL of an uploaded file (`/files/dmx/media/…`, also what a GDTF import writes) or any other URL

One picker chooses it (`lib/pictures.js`): the image button in the Inspector, or a double-click or F2 on the image cell of a table. It has a search, upload and "no image", and lists the set that suits the record first. A gobo wheel offers gobos and files only. A tile shows the picture in place of its thumbnail. A fixture type without one shows a symbol that follows from its channels.

A gobo of your own is an image whose light parts are white: black and transparent parts block the light. An image with a bright border is taken as drawn dark on light, and inverted on the Stage. To add to the collection, put the drawing in `lib/icons.js` or `gobos/`, the name in `SETS` and a label in both catalogs. Sources and licences: [THIRD_PARTY.md](THIRD_PARTY.md).

## Code map

- `engine/src/` is the C core (from dmx-engine `c/`, unchanged where possible):
  - `dmx_show.*`: the show model
  - `dag/dmxe.*`: the compiled engine
  - `artnet.*`, `sacn.*`: transmitters (`artnet.c` sends the ArtDmx OpCode `0x5000`; upstream wrote `0x0000`; `sacn.c` is an E1.31 sender of its own: change-driven sends with an 800 ms keep-alive, termination, universe discovery)
  - `server/tree_*`: the path-addressed apply layer, formerly `osc_leaf`/`osc_addr`/`osc_enums`/`osc_proto` minus the OSC wire
  - `server/deps`: vendored yyjson
  - `test_core.c`: the core and the sACN encoder, without a network (`make test`, under AddressSanitizer)
- `engine/host/` is new, the zenoh-pico adapter:
  - `main.c`: env, session, the event queue (Zenoh callbacks only enqueue; the main thread does the rest; zenoh-pico's mutex, condvar and task), the startup KV replay, the `set/dmx/**` queryable, liveliness (the service token `svc/dmx/<zid>`), the tick loop, Art-Net/sACN output
  - `kv.c`: the KV cache, own timestamped writes (HLC on the hub clock), events, requests
  - `schema.c`: the manifest's property and command schemas, read at runtime (validation, SDK-style scalar coercion)
  - `records.c`: KV keys ↔ tree paths (record diffs, list items, cascades), set requests (`rec_set`: validate, apply, write), the `live`/`status`/timecode outputs
  - `commands.c`: `dmx/@program`, `dmx/@command/*`
  - `describe.c`, `description.h`: the self-description the build put in the binary (info and manifest), and `ext_file` (a file of the extension folder, when there is one)
- Build: `make -C ext/dmx/engine` does all of it: it downloads zenoh-pico 1.10.2 (pinned sha256) into `engine/.deps/` the first time, builds (objects in `engine/.build/`) and installs `bin/<os>-<arch>/dmx-host`. `TARGET=darwin-amd64` (or `darwin-arm64`) cross-compiles the other Mac architecture (`clang -arch`, with build folders of its own under `engine/.build/` and `engine/.deps/`, as for a `MACOSX_DEPLOYMENT_TARGET` build); the release tool builds both that way, so macOS releases carry dmx-host and a show Mac needs no compiler. `make -C ext/dmx/engine test` runs the core test under AddressSanitizer; `node --test ext/dmx/test/host.test.mjs` runs the backend against `dist/studio-agent`.
- `lib/` holds the browser modules: `store.js` (records → the show model), `mirror.js` (show.wasm), `objects.js` (the one show-object view every object panel configures: tiles or table, add, menu, selection) with its pure view math in `views.js`, `pictures.js` (image fields and their picker) with the collection in `icons.js`, `ui.js` (selection, playback, the command line, schema field helpers, the extension's CSS), the command-line parser, the thumbnails, the patch math, `pose.js` (where a fixture hangs on the stage), `levels.js` (a level as percent, DMX value or 0–1: shown, typed, stepped) and `bars.js` (the Inspector's value bars for live parameters, in the Programmer and the Inspector's live controls).
- `viz/` is the 3D view of the Stage panel (GPL-3.0, from ASLS Studio): `visualizer.js` is its only entry, `decode.js` turns DMX bytes into light, `fixtures.js` builds the bodies and beams, `orbit.js` is the camera control. It imports three.js through `viz/three.js`, from `vendor/`.
