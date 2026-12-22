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
| `dmx/fixture/<id>` | `{ name, fixtureType, universe, address }` (1-based universe `1..16` and address) | record |
| `dmx/group/<id>` | `{ name, lines: [{ plus, target, from, thru, to }] }` | record |
| `dmx/group/<id>/master` | `0..1` group master | fast parameter |
| `dmx/preset/<id>` | `{ name, scope, values: [value] }` | record |
| `dmx/cuelist/<id>` | `{ name, mode, tracking, fadeSec, offFadeSec, tcEnabled, tcOffset }` | record |
| `dmx/cuelist/<id>/level` | `0..1` cuelist master | fast parameter |
| `dmx/cuelist/<id>/current` | the active cue id (`0` = off). A write is a take: it crossfades to that cue | parameter |
| `dmx/cuelist/<id>/live` | `{ current, next, previous, fading, startedAt }`: `next`/`previous` are the cues GO/BACK take (wrapping; `null` without cues), `startedAt` the last take in hub time (ms) | read-only |
| `dmx/cue/<cuelist>/<cue>` | `{ name, fadeSec, delaySec, autoFollowSec, timeSec, values: [value] }`; the cue id is a decimal (`1`, `1.5`) | record |
| `dmx/effect/<id>` | `{ name, speedHz, rows: [{ group, channelType, curve, curveOrigin, rateHz, size, mode, direction, buddying, wings, offset, swing, seed, width, master }] }` | record |
| `dmx/effect/<id>/size` | `0..1` effect amplitude (`0` = stopped) | fast parameter |
| `dmx/speed-master/<id>` | `{ name }` | record |
| `dmx/speed-master/<id>/bpm` | `0..1000` | fast parameter |
| `dmx/universe/<n>` | `{ name }` | record |
| `dmx/interface/<id>` | `{ name, enabled, protocol, host, port, net, subnet, artUniverse, universe }`: one Art-Net/sACN output route | record |
| `dmx/programmer/<fixture>/<sub>/<channelType>` | `0..1` programmer value; deleting the key releases it | fast parameter, not persisted |
| `dmx/gm` | `0..1` grand master | fast parameter |
| `dmx/blackout` | `true` sends zero intensity without moving the grand master | parameter (panic) |
| `dmx/timecode/source` | `off` \| `mtc` \| `manual` | parameter |
| `dmx/timecode/fps` | `1..120` | parameter |
| `dmx/timecode/running` | manual free-run | parameter |
| `dmx/timecode/position` | seconds; a write seeks the clock | parameter, not persisted |
| `dmx/timecode/live` | `{ source, time, h, m, s, f, fps, running }` | read-only |
| `dmx/status` | `{ compiled, error, revision, tickHz, universes, outputs }` | read-only |

A **value** (preset, cue) is `{ fixtureId, subId, channelType, value }`. A cue value of `-1` releases that attribute. A record field that names another object declares it with `"x-ui": { "ref": "<kind>" }` (for example `fixtureType` → `fixture-type`). The dmx inspector and sheets render it as a select of those records, labelled by name.

The bundled demo show (`demo.show.json`, loaded with `dmx-files.load` `{ "name": "demo" }`, or written by the Playback panel itself when dmx-files is off) ships its two Art-Net interfaces **disabled**, so loading it on a show network never drives real fixtures.

Enums are lowercase strings:
- `blend`: `htp` `ltp` `min` `mult`
- `scope`: `subfixture` `fixture-type` `same-channels`
- `mode` (cuelist): `normal` `chaser` `solo` `override`
- `tracking`: `none` `cuelist` `call`
- `target`: `fixture` `group`
- `res`: `8bit` `16bit`
- `protocol`: `artnet` `sacn` `both`
- `curve`: `linear` `smooth` `sine` `triangle` `ramp` `square` `cosine` `ramp-down` `ease` `bounce` `random` `noise` `square-pwm`
- `mode` (effect row): `relative` `absolute` `attracted`
- `direction`: `forward` `backward` `bounce`

**Writes.** Only `dmx-host` writes `dmx/**`; a client asks with a `set/dmx/<key>` request (`kv.put`). A record request creates or replaces the object; `?merge` changes the fields it names; `?create` is refused (`exists`) when the object is there; `?startAt=<hub ms>` holds the request until that instant, as for a command ("Commands"); `?delete` deletes it, along with its live keys (and, for a cuelist, its cues); `?check` only validates. Any other parameter is refused (`unsupported`), and every accepted request is a write with a new revision. `dmx-host` validates every request against the manifest schema and against the show (a fixture that overlaps another one's addresses, or a missing fixture type, is refused) and answers `{ ok, value, revision }`, or a refusal: `invalid`, or `read-only` for an output (`live`, `status`). Nothing refused is written. Structural writes (a changed patch, cue values, an effect's rows) are compiled on a debounce (`config.compileMs`, 50 ms). Live fields (levels, sizes, rates, programmer values, the grand master) reach the running engine at the next tick, with no recompile. The engine advances cuelists by itself (auto-follow, chasers, timecode) and writes `dmx/cuelist/<id>/current` itself.

**Bus.** `dmx/timecode/@qf` (a plain key, not KV) takes one MIDI Time Code quarter-frame byte per publish. The first one arms an `off` clock to `mtc`.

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
| `programmer` | operate | programmer + grandMA command line |
| `keypad` | operate | input |
| `color` | operate | color-picker |
| `cues` | sequence | table-cuelists / table-cuelist |
| `fixtures` | operate | grid-fixtures + table-fixtures (tiles select, the table patches) |
| `groups` | operate | grid-groups + group masters |
| `presets` | operate | grid-presets + table-presets |
| `effects` | operate | grid-effects + table-effects + speed masters |
| `types` | configure | table-fixture-types, table-channel-types, table-families |
| `outputs` | configure | table-interfaces + table-universes |
| `monitor` | monitor | dmx / dmx-grid |

The Inspector edits a selected show object through the `shell.inspector` contribution (`inspect/object.js`, kinds `dmx.fixture`, `dmx.group`, …). Selection kinds are `dmx.<kind>` with `{ id, address }`. Golden-Layout workspaces became studio layouts (the factory `Lighting` layout), SlickGrid became `@studio/table`, and the OSC protocol is gone.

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
  - `commands.c`: `dmx/@command/*`
  - `describe.c`, `description.h`: the self-description the build put in the binary (info and manifest), and `ext_file` (a file of the extension folder, when there is one)
- Build: `make -C ext/dmx/engine` does all of it: it downloads zenoh-pico 1.10.2 (pinned sha256) into `engine/.deps/` the first time, builds (objects in `engine/.build/`) and installs `bin/<os>-<arch>/dmx-host`. `TARGET=darwin-amd64` (or `darwin-arm64`) cross-compiles the other Mac architecture (`clang -arch`, with build folders of its own under `engine/.build/` and `engine/.deps/`, as for a `MACOSX_DEPLOYMENT_TARGET` build); the release tool builds both that way, so macOS releases carry dmx-host and a show Mac needs no compiler. `make -C ext/dmx/engine test` runs the core test under AddressSanitizer; `node --test ext/dmx/test/host.test.mjs` runs the backend against `dist/studio-agent`.
- `lib/` holds the browser modules: `store.js` (records → the show model), `mirror.js` (show.wasm), `objects.js` (the one show-object view every object panel configures: tiles or table, add, menu, selection) with its pure view math in `views.js`, `ui.js` (selection, playback, the command line, schema field helpers, the extension's CSS), the command-line parser, the thumbnails and the patch math.
