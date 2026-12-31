# DMX (`ext/dmx`)

Lighting control: a DMX show engine (fixtures, groups, presets, cuelists, effects, a tempo, timecode) that sends Art-Net and sACN. The engine comes from the `dmx-engine` project (the C/ESP32 upstream).

- **Backend:** `dmx-host`, a C executable (`engine/`) on [zenoh-pico](https://github.com/eclipse-zenoh/zenoh-pico) 1.10.2 and a native client of the hub's router. Build it with `make -C ext/dmx/engine`, which writes `bin/<os>-<arch>/dmx-host` (gitignored); it needs clang, make and Node, and the first time cmake, curl and tar (macOS: `xcode-select --install`, `brew install cmake node`). The extension is off until an operator enables it.
- **One engine per show:** of the agents with dmx enabled, the one with the lowest rank runs it. The others stand by, with no output and no keys, and one of them takes over by itself when it goes ([docs/MESH.md](../../docs/MESH.md#controller-leadership)). `dmx-host` exits with 3 when it steps down for a better one; a service manager must start it again.
- **Configuration** (`config` in the manifest, or the machine's launch list): `tickHz` (44 frames a second), `artnet` and `sacn` (both on), `compileMs` (50).
- **Engine only:** dmx-host reads no show files, so that the same C core can run on a microcontroller. Show files and GDTF import are the DMX show files extension's ([ext/dmx-files](../dmx-files/README.md), a Node backend), which writes through the same set requests as any client. What is left is small: the show's lists grow as they are used (an empty show is about 9 KB; the `CAP_*` limits stay), sACN is a sender of its own (`src/sacn.c`), and threads, locks and sleeps go through zenoh-pico's platform layer.
- **Panels** render live DMX from a **local WASM copy of the engine** (`lib/show.wasm`, built from `engine/src` with `engine/build_wasm.sh`, which needs zig ≥ 0.14). The mirror is fed by the same KV records as the backend, so no 512-channel frames ever cross the network.

**Without an agent of its own** (an ESP32), it runs on the manifest built into it: set `STUDIO_ZENOH_URL` (default `tcp/127.0.0.1:7447`) and `STUDIO_NAMESPACE`. An agent with this folder installed stores its keys and serves the panels.

## Show data

The show is **one record per object**, and its live controls are small keys of their own next to the record. Every key with its fields, ranges and defaults is in [docs/reference/dmx.md](../../docs/reference/dmx.md). What it does not say:

- **`dmx/scenery/<id>`** is what stands on the [Stage](#stage) beside the lights. It is part of the show and its files, and nothing to the engine.
- **`dmx/fixture/<id>`:** `position` is in metres and `rotation` in degrees, see [Stage](#stage). A **universe** is a number (`1..16`), without a record of its own; `dmx/interface/<id>` is one Art-Net or sACN route of it.
- **`dmx/cuelist/<id>/current`** is the active cue (`0` = off). A write is a take: it crossfades to that cue. In `live`, `next` and `previous` are the cues GO and BACK take (wrapping; `null` without cues), and `startedAt` is the last take in show time (ms).
- **`dmx/cue/<cuelist>/<cue>`:** the cue id is a decimal (`1`, `1.5`). In its `values`, `-1` releases that attribute, which is the same as leaving it out (see [Cuelists over each other](#cuelists-over-each-other)).
- **`dmx/effect/<id>/level`:** `0` is stopped, and above it the effect runs and is mixed in that far. A cue that starts or stops the effect writes it too. In `live`, `cycles` counts from the start, at the moment `at`; a browser's engine joins there.
- **`dmx/effect/<id>/@follow/<field>`** (a plain key, not KV) is the value that a field of the effect [follows](#effects).
- **`dmx/programmer/<fixture>/<sub>/<channelType>`:** deleting the key releases it. The programmer is not persisted.
- **`dmx/blackout`** sends zero intensity without moving the grand master `dmx/gm`.
- **Held values** ([docs/MESH.md](../../docs/MESH.md#held-values)): a cue of the Rundown or a rule can hold the grand master, the blackout, the levels of groups, cuelists and effects, and the current cue of a cuelist, at a value or by a formula (`under * 0.5`; a level is 0 to 1). A level fades with every DMX frame. Of a held cuelist GO, BACK and an automatic follow move on inside it; when it is let go, the list returns to the cue it was at, with that cue's own fade.
- **`dmx/timecode/position`:** a write seeks the clock. `running` is the manual free-run. `dmx/timecode/@qf` (a plain key, not KV) takes one MIDI Time Code quarter-frame byte per publish; the first one arms an `off` clock to `mtc`.

A **preset** names no fixture: it holds one value per channel type, and a recall writes them into the programmer for the selected fixtures, each taking the channel types it has on all its selected parts. Storing one takes what the Programmer's bars show (the first selected fixture counts where they differ). What differs between fixtures, such as movers aimed at one spot or a gradient over a bar, is a cue.

**Groups** are stored selections, and a selection has an order: waves and pixels run along it. Lines apply in order, and a fixture stands where it was added first. A range (`thru`) takes every id from its first end to its other one, so 8 thru 1 counts down, also when an end does not exist; a group line takes what the groups it names select, in their order and at any depth (a group that leads back to itself adds nothing there). Storing the selection keeps the order it was made in.

- **Parts of a fixture** (`subFrom`, `subTo`): a line takes only these subfixtures, such as cells 1 to 4 of an LED bar; 4 to 1 counts down, and `subTo` 0 is only the first one. Subfixture 0, what belongs to the whole fixture such as its dimmer, comes only with the whole fixture (`subFrom` 0). On a group line they filter what the groups select, in the groups' order.
- **Every nth** (`every`): 2 takes the first, the third and so on. It counts the parts of each fixture where the line names parts, else the fixtures.
- **What goes by the parts:** effects, pixels and the group master, and with the selection the Programmer, Color, presets and the command line (`6.1 Thru 6.4 At 50`, `1 Thru 9 Every 2`). A tile in Groups selects just the parts of its group. An area of a pixel map is of a whole fixture or of a group, so parts need a group.

**The demo show** (`demo.show.json`, loaded with `dmx-files.load` `{ "name": "demo" }` through the `dmx.showFiles` contribution; with DMX show files off the Playback menu's show items are disabled) ships its two Art-Net interfaces **disabled**, so loading it on a show network never drives real fixtures.

**Writes.** Clients ask with `set/dmx/<key>` requests (docs/MESH.md "Rule 1"). dmx-host validates each against the manifest schema and against the show: a fixture of a type that is missing is refused. Fixtures may share addresses; the panels only warn, and the fixture with the highest id drives the shared channels. Deleting an object deletes its live keys too, and a cuelist its cues. Structural writes (a changed patch, cue values, an effect's channels) are compiled on a debounce (`config.compileMs`, 50 ms). Live fields (levels, the [settings of an effect](#effects), programmer values, the grand master) reach the running engine at the next tick, with no recompile. The engine advances cuelists by itself (auto-follow, chasers, timecode) and writes `dmx/cuelist/<id>/current` itself. The output thread keeps sending frames while a request with `startAt` waits; a command's argument is checked when it runs.

**Many programmer values at once.** `dmx/@program` with `{ values: { "<fixture>/<sub>/<channelType>": 0..1 or null } }` (null releases) → `{ count }`: a preset recalled, a color on every cell of the rig. All of it is taken or none, and one refusal says why (`invalid`, or `too-large` past 8192 values). `lib/ui.js` `programmerWriter` is the panels' side.

**How much fits.** The programmer and a cue each hold every channel of a full show (16 universes × 512 = 8192 values). A list takes memory as it fills, so a small node pays only for its own show; one that runs out of memory refuses the write.

## Cuelists over each other

Cuelists are mixed in the order of their ids, each one over those before it and all of them over the defaults. **A cuelist has a channel only while it plays and its current cue has a value for it.** One that is off, or was never played, changes nothing.

- **Amount.** A cuelist has each channel to an amount between nothing and all of it. The amount grows over the fade of a take, shrinks over the off fade, and the cuelist's level scales it. What is under the cuelist stays live all the time.
- **What it does with the channel** is the channel type's `blend`: `ltp` goes from what is under it to the value of the cue, as far as the amount says, so a fader at half puts a light half way and one at zero gives it back. `htp` takes the higher of the two, with the value scaled by the amount. `min` takes the lower and `mult` multiplies, both with a factor that is 1 at no amount.
- **Released channels.** A channel that the cue releases (`-1`) or leaves out goes back, over the fade of that cue, to the cuelists before it, or to its default. The engine does not track yet: a cuelist's `tracking` is kept but changes nothing. With tracking, a channel left out would stay, and only `-1` would release it.
- **The order counts, not the time of the take:** a take in an earlier cuelist does not show on `ltp` channels that a later one has.

## Effects

An effect moves channel types of groups. A row (a channel in the Inspector) is one channel type of one group; it moves every part of the group that has the channel type (each cell of an LED bar). Every row goes through the same five steps, and the engine knows nothing else: it has no list of effects, so a new idea is other settings and not new engine code.

| Step | | Fields of a row |
|---|---|---|
| **Place** | where in the pattern each light is | `offset`, `wings`, `buddying`, `repeat`, `shuffle`, `whole` |
| **Time** | how far the pattern has come, and which way it runs | `rate`, `phase`, `direction`, `swing` |
| **Curve** | the level that is there, 0 to 1 | `curve`, `width`, `seed` |
| **Colors** | what that level looks like | `color`, with the `colors` of the effect |
| **Mix** | what it does to the channel | `mode`, `size`, `curveOrigin` |

- **Place.** The lights of a group, in its order, make blocks of `buddying` neighbors. `shuffle` puts the blocks in a mixed order, always the same one, `wings` cuts them into that many parts and mirrors every second one, and `repeat` begins the pattern again after so many places. `whole` gives a fixture one place; without it every part has its own. `offset` spreads the cycle over the places (1 = one whole wave, and no two of them together). Rows of one group share their places, so what they do moves together; those that show colors count their lights apart from the others.
- **Time.** One cycle takes `1 / speedHz` seconds, or with `tempo` one beat of `dmx/bpm`. A row's `rate` multiplies it and `phase` shifts it. `direction` turns the pattern round, sends it there and back, or keeps it `still`, where its phase puts it. A change of speed changes how fast it goes on, not where it is. Starting (`level` from 0) begins at the first cycle; a recompile keeps the place.
- **Curve.** `random` and `noise` give every place levels of its own, and `seed` other ones. The others repeat with every cycle.
- **Colors.** With `color` none the level goes to the channel as it is. Else the level points at a color in the list of the effect, the first one at 0 and the last one at 1, and the channel takes its part of it: `red`, `green`, `blue`, `white` (what the three have in common) or `level` (the strongest of them). See [Colors](#colors).
- **Mix**, with the level `c`, the channel's value `v` and the row's `size`: `absolute` sets `origin + (c − origin) × size`, `attracted` pulls `v` towards `c`, `relative` adds `(c − origin) × size`, `scale` (Dimmer) multiplies: `v × (1 − size + size × c)`.

What else there is to know:

- **Order.** Cuelists, then the absolute and attracted rows of one effect after another, then the programmer (which wins over them), then relative and Dimmer rows: they also move what is in the programmer.
- **In cues.** An effect named in a cue's `effects` runs while that cue is the current one of its cuelist. A take fades it in over the cue's fade and fades out the effects that only the cue before named; OFF fades them out over the cuelist's off fade. The level of the cuelist dims it, as it does the values. An effect that no current cue names is the operator's, and no cue touches it. Whoever writes last counts: an operator can stop an effect of a cue, and the next take of a cue that names it starts it again. Storing or updating a cue takes in the effects that the operator runs, along with the programmer. A restart does not start anything: every effect comes back at its `level`.
- **Tempo.** `dmx/bpm` is one value for the show, like the grand master: the effects with `tempo` run a cycle per beat (times the `rate` of a row), so one tap changes the speed of all of them. It is tapped, turned or typed in the header of the Effects panel. Tapping sets how long a beat is, not when it falls.
- **Following another value.** Speed, size, center, rate, phase, spread, swing, seed and width have the ⇠ menu in the Inspector: the field follows any other value of the studio, or a Logic rule that scales it. With **All** chosen the link drives every channel of the effect, else the chosen one, whose own link wins. The value goes to the engine as one small message a change on `dmx/effect/<id>/@follow/<field>`, or `…/<field>/<group>/<channelType>` for one channel (group 0: on the areas), at most 44 times a second; nothing is stored, answered or compiled, so it suits a player on wifi ([docs/extensions.md](../../docs/extensions.md#followed-fields)). `speedHz` is in cycles a second and the others in the units of the record (0–1, `rate` 0.25–16), and a value outside is clamped. The speed of an effect with `tempo` follows the tempo and nothing else. When Logic or the network is away the last value stays. Deleting an effect leaves no generated link behind: this manifest contributes `logic.cleanup` (`dmx/effect/{id}` → `dmx/effect/{id}/@follow/**`), and Logic prunes link rules whose effect is gone; hand-written rules are left alone. Undoing the deletion brings its links back, and a show file holds them.
- **What compiles.** Settings of a step reach the running engine at the next tick, and so do the colors, their frames and where the areas are. The show compiles again for other fixtures, groups or channel types (those of the areas too), for a row more or less, for one that starts or stops showing colors, and for a `mode` on the other side of the programmer (relative and Dimmer, or absolute and attracted).
- **Ready-made ones** (＋ in the Effects panel, `lib/effects.js`) are settings of these steps for the selected group or fixtures, or for all; adding one takes a few lines there and its name in both catalogs. Those of the level move the intensity; a fixture without an intensity channel has its colors dimmed instead, so a color has to be on.

| | Place | Time | Curve | Colors |
|---|---|---|---|---|
| Rainbow | spread 1 | | `ramp-down` | six colors, `ring` |
| Fire | | | `noise` | from dark red to pale yellow, `smooth` |
| Comets | spread 1, repeat 16 | | `ramp-down` | from black over blue to white, `smooth` |
| Police | spread 1, repeat 2 | | `ramp-down` | red and blue |
| Confetti | spread 1 | | `random` | any |
| Pixels | spread 1 | `still` | `ramp-down` | the cells of a video |
| Color palette | spread 1 | `still` | `ramp-down` | the tones of a video |

- **Every browser shows the same.** The panels run the engine themselves and follow `live`, which `dmx-host` writes at a start, a stop and a change of speed (once a second while the speed keeps changing), not on every frame.

## Colors

The `colors` of an effect are a list of up to 64, or with a `source` the picture of a playout channel or input. In the Inspector the switch “From the color list” makes every channel show its part of them.

- **`steps`** is how one goes over into the next: `even` in steps, each as much, `share` in steps as wide as its share of the picture, `smooth` from the first to the last, `ring` the same and from the last into the first again.
- **`tones`** above 0 takes the most common color tones of the picture, up to 16 (`DMX_TONES_MAX`), in place of its cells: a **palette**.
- **Areas** say which lights show which part of a picture. The rows without a group are theirs, and each area has the whole pattern to itself. A typed list can be on areas too; each of them shows all of it.
- **`gamma`** bends the levels (`level = byte ^ gamma`), the same for all three colors. **`fade`** is how long a color of a picture takes to become the next one, up to 10 s.
- **An effect that starts** changes nothing before its first frame. When the picture stops coming, the fixtures keep its last colors.
- **How the colors travel.** Playout reads the contribution `playout.sampler` of this manifest and has the gst engine sample the picture while `live.running` is true ([ext/gst](../gst/README.md#samplers)); a stopped effect costs nothing. The frames, three bytes a cell or four a tone, go from there straight to `dmx-host` on `dmx/effect/<id>/@rgb`, and to a browser only while it shows a panel that draws the rig or the map. Anything else may send them too, for a `source` that is no channel and no input: a frame has to be as long as the cells or tones of the areas, or without areas any number of colors.

### Pixels

An effect whose rows stand still over the cells of a picture shows that picture: each cell of a fixture gets the average color of one. It is started, dimmed, faded, named in cues and put into the Rundown like any effect. The Pixels panel draws the areas over the picture, the Inspector has them in a table whose first row sets them all at once (or those picked in the panel). It needs [Playout](../playout/README.md) and its engine.

- **An area** belongs to one fixture or to a group and is `columns` × `rows` cells, read row by row. That of a group spreads over all fixtures the group has at the moment, in its order: a fixture that comes into the group gets its share of the picture, with nothing written to the map. ＋ takes the selected group or fixtures, any group or one fixture, in the panel and in the Inspector; a group takes the place of the areas that its fixtures had of their own.
- **0 columns or rows** (“auto”, what a new area has along its longer side) are as many as give each place of the pattern a cell of its own: each light, or with blocks, wings or a repeat the fewer that are left. The engine counts them and says how many in `live.cells`, which the sampler follows. An area without a size is the one pixel it lies on.
- **The colors of a fixture** are its subfixtures (in a group, those the group selects) that have a channel of the rows, by number; subfixture 0 is left out where others have a color. With fewer or more of them than the cells of the area, each takes the cell in the middle of its part. A fixture that is in two areas shows the last one.
- **＋ makes rows for red, green and blue.** Intensity, white and the rest stay with cues and the programmer until the effect gets a row for them, so a fixture with a dimmer needs it up. Fixtures whose red is another channel type need rows of their own.
- **At most 4096 cells** an effect (`PIXELS_MAX`), or tones of all areas. Areas on auto share what the others leave of them.
- **Another picture.** The panel shows, and the Inspector lists, what the contribution point `dmx.picture` offers: `{ module }`, mounted under the areas with `{ follow, onSources, onAspect }` as its argument (ext/playout's `picture.js` describes them).

### Color palette

“Color palette” in ＋ of the Effects panel makes one for the selected group or fixtures, with 5 tones of the whole picture.

- **The tones** are found by the gst engine ([ext/gst](../gst/README.md#samplers)): each is the median of a group of similar colors, with its share of the picture. Black does not count, as a light has nothing to show for it. A tone keeps its place while the picture moves, so the lights don't swap colors; a new scene starts again with the most common one first. Where the picture has fewer tones, the most common ones are repeated.
- **Each area has a palette of its own,** of its part of the picture: two groups on the two halves of the picture get the colors of their halves.
- **How they go along the lights** is the steps again, tone 1 being the most common:

| Settings | Six lights, three tones: ⅔, ⅙ and ⅙ of the picture | |
|---|---|---|
| `steps: even` | 1 1 2 2 3 3 | as many lights for each |
| `steps: share` | 1 1 1 1 2 3 | as many as its share of the picture |
| `repeat: 3` | 1 2 3 1 2 3 | in turn |
| `steps: share`, `shuffle` | 1 2 1 3 1 1 | as many as its share, mixed |
| `wings: 2` | 1 2 3 3 2 1 | mirrored |
| `steps: smooth` | 1 → 2 → 3 | each light a step from one to the next |

- **It moves like any effect** with another `direction`, or sparkles with the `random` curve.
- **It costs the same for any rig.** A frame has four bytes a tone (red, green, blue, share), and `dmx-host` spreads them: 5 tones are 20 bytes for 10 lights and for 1000.

## Cue grid

The Cues panel has all cuelists under each other, each with a header of its own: BACK, GO, OFF, ＋ for a new cue, and how its cues show. They show as a grid for whoever runs the show, or as a table to program them (the list button); the layout keeps the choice for each cuelist. The arrow at the left of a header folds the cues of that cuelist away; its buttons stay and work. A click on a tile takes its cue; dragged into the Rundown (or by its menu) it becomes a cue there that takes it. The live tile has a red frame, the next one a green frame. Updating and deleting a cue are in the table's rows, deleting a cuelist is in the menu of its header (right click, or a long press).

A click on the name of a cuelist selects it: the Inspector has its times, mode and level. Space and ← run the cuelist that was selected or used last, whose header is blue.

A tile has the name and the number of the cue on its picture. The picture, in the Look column of the table too, is the first of these that there is:

1. The cue's own `image`: a symbol or an uploaded picture. Right-click the tile, double-click the picture in the table, or set it in the Inspector.
2. A picture of the stage, while the Stage button in the cuelist's header is on: the cue by itself in the 3D view of the [Stage](#stage) panel, drawn in the browser. The camera is the one saved there with **Set this view as Home**: in this layout, else in the first layout that has one. With none saved, it fits the whole rig, seen from the audience's side. Nothing is saved, so an edited cue, a moved fixture or a new Home gets new pictures.
3. The colors that the cue makes, side by side from the left of the stage to the right, each as wide as its share of the fixtures.
4. For a cue of effects alone, the image or the curves of its first effect.

Both kinds of pictures show what the cue itself stores. A fixture whose level the cue leaves alone counts as at full, because another cuelist or the programmer has its dimmer.

## Stage

The Stage panel draws the rig in 3D from the same local mirror as the DMX Output panel: what it shows is what goes to the wires, after the grand master and blackout. Nothing extra crosses the network.

- **Where fixtures hang.** `x` is to the right as the audience sees it, `y` upstage, `z` up; a rotation of 0, 0, 0 hangs the fixture with its beam straight down (a mover: at pan and tilt 50 %). A fixture without a `position` hangs on a grid in patch order. **Arrange** (the pencil in the header) turns dragging into moving: along the floor on a 10 cm grid, with Shift up and down, with Alt in 1 cm steps. A selected fixture takes the selection with it. The ring turns the selection about its middle in steps of 15°, with Alt 1°. Escape cancels. **Align** goes by the fixture that was selected first.
- **Selecting several.** Ctrl or ⌘ and a drag select the fixtures in a rectangle, beside those already selected.
- **Scenery** (`dmx/scenery/<id>`): platforms, walls, trusses, screens and people, added from the header while Arrange is on and edited in the Inspector. Its position is the middle of its underside. It can be picked only while Arrange is on, so nobody takes hold of a platform during a show. A box or a screen stops a beam that lands on it whole; a beam that partly misses goes on, and there are no shadows.
- **Aim** (the crosshair) points the selected moving heads at the spot that is clicked or dragged over, on the floor or on scenery. It writes pan and tilt into the programmer, so it moves the real lights. It is right only as far as the rig is: `position` and `rotation` as the fixtures really hang, and `panRange` and `tiltRange` of the fixture type as in its manual (GDTF import does not fill them in). With Arrange on, a fixture without pan and tilt is turned to the spot, which writes its `rotation`.
- **What a channel does** follows from its channel type's name (`viz/decode.js`: the names of the standard library and of GDTF import): intensity, color emitters, CMY, CTO, pan, tilt, zoom, iris, strobe, frost, prism, gobo and gobo rotation. Color wheels, shutters, focus and macros are not shown.
- **What the show does not hold is assumed** (`ASSUMED` in `viz/decode.js`): pan 540° and tilt 270° where the fixture type has no `panRange` and `tiltRange`, a 25° beam (zoom 5 to 50°), and brightness by the kind of fixture. Bodies are generic: a mover, a can, a bar or a panel, chosen by the channels. So the picture is right for color, timing and which fixture does what, not for photometry.
- **Quality** is Auto by default: it starts at High and steps down while the page's frames come late, so the view does not hold up the panels beside it. A browser with software rendering gets guide lines instead of light.
- **Origin.** `viz/` is adapted from [ASLS Studio](https://github.com/ASLS-org/studio): [THIRD_PARTY.md](THIRD_PARTY.md).

## Pictures

A fixture type, a group, a preset, an effect, a cue and each slot of a gobo wheel have an `image`. Its value is one of:

- `icon:<name>`: a line symbol of the collection (`lib/icons.js`: 131, in sets for fixtures, groups, presets and effects)
- `gobo:<name>`: one of the 67 gobo patterns in `gobos/`; in a gobo wheel the Stage projects it
- the URL of an uploaded file (`/files/dmx/media/…`, also what a GDTF import writes) or any other URL

A gobo wheel offers gobos and files only. A fixture type without a picture shows a symbol that follows from its channels.

A gobo of your own is an image whose light parts are white: black and transparent parts block the light. An image with a bright border is taken as drawn dark on light, and inverted on the Stage. To add to the collection, put the drawing in `lib/icons.js` or `gobos/`, the name in `SETS` and a label in both catalogs. Sources and licences: [THIRD_PARTY.md](THIRD_PARTY.md).

## Code map

- `engine/src/` is the C core (from dmx-engine `c/`, unchanged where possible):
  - `dmx_show.*`: the show model
  - `dmxe.*`: the compiled engine
  - `artnet.*`, `sacn.*`: transmitters (`artnet.c` sends the ArtDmx OpCode `0x5000`; `sacn.c` is an E1.31 sender of its own: change-driven sends with an 800 ms keep-alive, termination, universe discovery)
  - `tree.*`: the model and its compiled engine together: the compile policy, the masters, the timecode clock and its cue scheduler (`tc_clock.*`)
  - `test_core.c`: the core and the sACN encoder, without a network (`make test`, under AddressSanitizer)
  - `test_formula.c`: the formula language of `host/`, compared with `public/formula.js` over the cases of `../formula-cases.mjs` (`make test`)
- `engine/host/` is the zenoh-pico adapter, with yyjson for JSON (the Makefile downloads both, pinned, into `.deps/`):
  - `main.c`: env, session, the event queue (Zenoh callbacks only enqueue, or collect what a read brings; the main thread does the rest; zenoh-pico's mutex, condvar and task), the startup KV replay (read again until all of it has come), the `set/dmx/**` queryable, liveliness (the service token `svc/dmx/<zid>`), the keys that keep their id for the whole session (`known_key`; why: docs/MESH.md "Output nodes", the zenoh-pico profile), the tick loop, Art-Net/sACN output
  - `kv.c`: the KV cache, own timestamped writes (HLC on the hub clock), events, requests
  - `schema.c`: the manifest's property and command schemas, read at runtime (validation, SDK-style scalar coercion)
  - `records.c`: KV keys ↔ the show model (record diffs, list items, cascades), set requests (`rec_set`: validate, apply, write), the `live`/`status`/timecode outputs
  - `holds.c`: the playbacks of the show and what they make of the levels, `held/dmx/**`, and the values that their formulas read
  - `formula.c`: the formula language (`public/formula.js`) in C
  - `commands.c`: `dmx/@program`, `dmx/@command/*`
  - `../manifest-c.mjs`: puts manifest.json into the binary, for an engine that no agent started
- Build: `make -C ext/dmx/engine` does all of it: it downloads zenoh-pico 1.10.2 (pinned sha256) into `engine/.deps/` the first time, builds (objects in `engine/.build/`) and installs `bin/<os>-<arch>/dmx-host`. `TARGET=darwin-amd64` (or `darwin-arm64`) cross-compiles the other Mac architecture (`clang -arch`, with build folders of its own under `engine/.build/` and `engine/.deps/`, as for a `MACOSX_DEPLOYMENT_TARGET` build); the release tool builds both that way, so macOS releases carry dmx-host and a show Mac needs no compiler. `make -C ext/dmx/engine test` runs the core and the formula test under AddressSanitizer; `node test/run.mjs ext/dmx/test/host.test.mjs` runs the backend against `dist/studio-agent`.
- `lib/` holds the browser modules: `store.js` (records → the show model), `mirror.js` (show.wasm), `follow.js` (the fields of an effect that follow another value), `objects.js` (the one show-object view every object panel configures: tiles or table, add, menu, selection; `showTable` is the shared table of records, `@studio/record-table`, with references by name and pictures) with its pure view math in `views.js`, `pictures.js` (image fields and their picker) with the collection in `icons.js`, `ui.js` (selection, playback, the command line, references in forms, the extension's CSS), the command-line parser, the thumbnails, the patch math, `effects.js` (the ready-made effects), `pixels.js` (the areas of an effect: laid out, moved, stretched, hit), `pose.js` (where a fixture hangs on the stage, and lining fixtures up), `scenery.js` (what stands on it), `aim.js` (the pan and tilt that point at a spot) and `levels.js` (a level as percent, DMX value or 0–1: shown, typed, stepped).
- `inspect-*.js` are the Inspector's editors: `inspect-object.js` for every selected show object (the `shell.inspector` contribution; selection kinds are `dmx.<kind>` with `{ id, address }`), its live parameters above its form, both from the manifest, and the widgets a schema names in `x-ui.widget`: `inspect-values.js` (`dmxValues`, a cue's values as a sheet of fixtures and channel types), `inspect-effect.js` (`dmxEffect`, the channels of an effect in five steps) and `inspect-colors.js` (`dmxColors`, its color list or its picture and areas). Several things edited at once (selected fixtures, the channels of an effect, the areas of a map) are the form's own feature: `several` and `x-ui.all` in `public/schema-form.js`. A record field that names another object declares it with `"x-ui": { "ref": "<kind>" }`, for example `fixtureType` → `fixture-type`, and is a select of those records, labelled by name.
- `viz/` is the 3D view of the Stage panel and of the pictures in the cue grid (`lib/stage-pictures.js`): `visualizer.js` is its only entry, `decode.js` turns DMX bytes into light, `fixtures.js` builds the bodies and beams, `scenery.js` builds the platforms and the rest and stops the beams on them, `arrange.js` holds the gestures that act on the stage, `orbit.js` is the camera control. It imports three.js through `viz/three.js`, from `vendor/`.
