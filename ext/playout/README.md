# playout — the playout server

A playout and mixing server in the CasparCG mould, native to Studio Hub. Its state is KV keys under
`playout.*`; it derives the `gst.producer.*`, `gst.channel.*` and `gst.consumer.*` records the GStreamer engine
(`ext/gst`) runs (GST.md). Switchers are not a
separate extension: they are ways of operating playout layers. The contract is GSTREAMER.md §2.5–§2.6; this
file describes what is built.

The extension is off by default (`"enabled": false`). Turn it on with `config.ext.playout = { "enabled": true }`;
it needs `gst` enabled too for anything to reach the screen.

## Concepts

- **Channel** `channel.playout.<c>`: one mixed output with its format (`width`, `height`, `frameRate`,
  `sampleRate`, `audioChannels`), `background` and `tally`. Managed with `ctx.channels`; deleting one purges
  `playout.<c>.>`. `main` (Program, 1920×1080, 50 fps, 48 kHz stereo, tally) is seeded from `config.channels`.
  The `channels` panel adds one at a common format and removes one with a press-and-hold; a click selects the
  record for the Inspector, which edits its whole schema form (name, order, format, background, tally), and a
  double-click edits the writable cell in place (name, format numbers, sample rate, audio channels, tally). The
  channel pickers of the other panels only choose among the records.
- **Layer** `playout.<c>.layer.<n>.*`: `n` is the z-order, an integer ≥ 1. A layer exists while any of its keys does. Its picture and preloaded side live on two graph sides; the side the picture is on is in `…live.front`, so a backend restart rebuilds the same producers instead of re-plugging the layer.
- **Producer**: what a layer plays, one object with a `type` (`color`, `media`, `page`, `input`, `transport`,
  `route`) and an optional `transition`. A write to `…layer.<n>.producer` is a take; `…next` is preloaded.
- **Route**: a producer that shows another part of playout instead of opening a source: a whole channel (its
  background included), one layer's picture, or a `[min, max]` range through a sub-mix graph. Routes are video
  only; a route that closes a cycle is refused with `event.playout.error` (`code: cycle`).
- **Input** `playout.input.<i>`: a live source opened once and shared by every channel — a network stream, a
  capture device, NDI/DeckLink, a browser page (`kind: "page"`, `pageUrl`), which is how an OGraf renderer
  output becomes an input, a **media channel** (`kind: "media"`, `channel`), which follows the Media
  extension's `media.<channel>.live` record (file, playhead, pause, loop) so the multiview and the switcher
  show the same playhead as the Media panel, a **solid colour** (`kind: "color"`, `color`), a named
  colour source for slates and backgrounds, or a **custom Producer** (`kind: "custom"`, `pipeline`), a
  `gst-launch` bin description with `hasVideo`/`hasAudio` telling the engine which tails to fill. A device
  input can force a capture mode with `deviceMode`
  (`1920x1080@30`); the Inputs Inspector fills the choices from the device caps, and `aspect` is the source
  width÷height hint the grid uses to contain the picture (the capture mode and device caps are used when it is
  absent).
- **Output** `playout.<c>.output.<o>`: a stream of a channel (SRT, RTSP, RTMP, NDI, DeckLink, a native screen
  window, an MPEG-TS file recording, or a custom `gst-launch` chain), running while its `.on` is true.
- **Engine** `playout.engine`: a read-only mirror of `ext.gst` (the extension's status, as `state`) and `gst.status`.

## Keys

`…` is `playout.<c>`. RO = read-only (only the backend writes it); "not persisted" = `"persist": false`.

| Key | Shape |
| --- | --- |
| `channel.playout.<c>` | `{ name, order, width, height, frameRate, sampleRate, audioChannels: 2\|8\|16, background, tally }` |
| `…layer.<n>.producer` | Producer or null |
| `…layer.<n>.next` | Producer + `auto?`, or null |
| `…layer.<n>.transition` | `{ style, duration, easing, color?, wipe?, sting?, swap? }` |
| `…layer.<n>.mix` | 0..1, the T-bar (not persisted) |
| `…layer.<n>.paused` `position` `loop` `speed` `in` `out` | clip transport, as `media.<ch>.*` |
| `…layer.<n>.on` / `fade` | boolean / `{ duration, easing }` |
| `…layer.<n>.transform` | `{ x, y, width, height, anchorX, anchorY, rotation, perspective?, crop, clip?, opacity, tween? }`, fractions of the frame |
| `…layer.<n>.blend` `key` `levels` | blend mode, key, levels |
| `…layer.<n>.volume` / `…master` | dB, at most +12 (no lower limit: JSON has no −∞, a very low value is silence) |
| `…layer.<n>.label` | string |
| `…layer.<n>.live` | LayerLive (RO) |
| `…stinger` | `{ file, layout: auto\|classic\|matte, cutPoint?, mix?, layer?, beneath? }`: a compound-take preset |
| `…live` | `{ layers, onAir, next }` (RO) |
| `…output.<o>` / `.on` / `.status` | the output record / boolean / status (RO, not persisted) |
| `playout.input.<i>` / `.status` / `.tally` | the input record / status (RO, not persisted) / tally (RO, not persisted) |
| `playout.engine` | the engine mirror (RO, not persisted) |

Schemas: the manifest's `properties`. The schema subset has no `oneOf`: a producer is one object whose `type`
enum names it (`$defs.producer`, no JSON `type` so that null is allowed), and the backend checks the fields
each type needs. The transition is `$defs.transition`; commands take `$defs.layerArg` = `{ channel?, layer }`.

**Ids.** Channel ids `input` and `engine` are reserved by the SDK guard (`reservedChannelIds`). Input ids
`master` and `live` are refused (they would read as `playout.<c>.master|live`); input and output ids follow
`[a-z0-9][a-z0-9_-]*` (graph ids use `=` as their separator), and layer tokens are plain integers ≥ 1.

**Writes.** Every client write is checked against its schema with the manifest's `$defs` resolved, then for
what a schema cannot say (the reserved ids, the fields per producer type, `[min, max]` ranges, a route that would
close a cycle); a refused write is restored to its last good value with `event.playout.error`
(`code: invalid | reserved | invalid-id | cycle`, `address`: the key). See `server/interface.js`.

**`playout.schema`** (request): with `{ address, actions }` (the Rundown's `x-ui.remote`) it returns the
producer editor for a layer's `producer`/`next` (only the fields of the type in the cue's value, the input and
channel pickers filled) or the input record with the devices of `gst.devices`; with no address, the catalog
`{ inputs, channels: [{ id, name, layers }], devices, producers }`.

## Files

| File | What |
| --- | --- |
| `manifest.json` | the interface: properties, commands, events and streams, output, HTTP mount, cue items |
| `backend.js` | the wiring: channels, parameter checks, the layer machines, the derive step, tally, engine status/events, the media audio probe, commands and `playout.schema` |
| `server/interface.js` | pure: key parsing and id rules, producer checks, seeds, schema replies, the engine record |
| `server/templates.js` | pure: input, producer, channel, sub-mix and output ProducerSpec/ChannelSpec/ConsumerSpec builders; the encoder table |
| `server/routes.js` | pure: route source names, ranges and the cycle check (T32) |
| `server/layers.js` | pure: layer keys → mixer pad prop groups; audio groups |
| `server/transport.js` | pure: layer transport → `gst.producer.<id>.transport` |
| `server/derive.js` | pure/stateful: desired `gst.producer.*` / `gst.channel.*` / `gst.consumer.*` keys, status and event routing |
| `server/layer.js` | pure: one layer state machine (take, mix, next, auto, fade, transport) |
| `server/stinger.js` | pure: the stinger record, layout and cut-point resolution and the take plan (ST09) |
| `server/tally.js` | pure: `playout.<c>.live` and `playout.input.<i>.tally` |
| `server/whep.js` | pure/session: WHEP targets, the `playout=wr=<target>` graph, the session table and the `/playout/whep` routes |
| `whep-client.js` | the browser WHEP client: recvonly video + audio, DELETE, retry with backoff |
| `preview.js` | the shared WHEP preview surface of the `switcher` and `multiview` panels (T31) |
| `multiview.js` | pure: the `2x2`…`2+8` layouts, cell rects, labels and the overlay-page test (T33) |
| `overlay.html` | the transparent multiview overlay page: labels, tally borders, meters and the hub clock |
| `view.html` | the per-channel output page: a full-viewport muted autoplay video over WHEP |
| `easing.js`, `audio.js` | the 41 tween easings (T05) and the audio contract (ST02) |
| `selection.js` | the item selection shared by the panels: an input, a channel, an output, a layer or a channel's master |
| `panels/` | `layers`, `switcher` (T2C, T2D), `multiview` (T33), `audio` (ST05), `inputs` and `outputs` (T2B), `channels`, `inspector` |
| `locales/` | en and sk |

## Built

The playout MVP is wired end to end: a layer write runs the state machine, the derive step writes the channel,
producer and output graphs (and their prop groups), the engine plays them, and the read-only records follow.
The channel mixer is `glvideomixer`: the engine translates the layer groups into the element's own pads
(`xpos`, `ypos`, `width`, `height`, `crop-*`, `alpha`, the blend pair and the two sides' `zorder`), so a
layer's transform, opacity, visibility, blend and cut/mix/dip transition act on the picture, and a
transition's alpha follows the tween's easing (see `ext/gst/README.md`, "The channel mixer mapping").
Inputs run while a layer references them (or `always`/listener/WHIP, or a WHEP viewer watches `input/<i>`); tally and channel live are computed from
the layer live records; `play`/`cut`/`stop`/`pause`/`clear`/`stopOutputs` and `multiview` are served. The channel graph has
the master processor chain and per-layer strip when the engine reports the `stromdsp-*` elements (ST03/ST04):
`stromdsp-broadcastprocessor` → `stromdsp-meter` (the `playout.<c>.loudness` stream) → `level`, and gate →
compressor → EQ → fader on every audio side. Layer and master gains are volume prop groups; the meter frame
keeps four bytes per element, layer order then master. A media file is probed once with
`gst-discoverer-1.0`; a silent clip gets a video-only graph (an audio branch would never preroll), an
audio-bearing one gets both branches. Layer and master gains are volume prop groups; the meter frame
keeps four bytes per element, layer order then master. The broadcast processor adds 269 frames in `standard`
mode at 48 kHz (5.60 ms; 133 in `low`), inside the one-frame budget at 50p (20 ms).

**Inspector.** Inputs, Channels, Outputs, Layers and Audio operate; the `inspector` panel edits what they select.
A click on an input, channel or output row, a layer row or a layer/master strip writes the shared selection
(`selection.js`), and the Inspector replaces its forms at once: the input, channel or output record, a layer's
label, transform, key, levels, transition and audio strip (gate, compressor, EQ), or the master processor.
A double-click on a writable cell of the Channels, Inputs, Outputs or Layers table edits just that field in place
(the Layers table's Label column; the layer's transform, key, levels, transition and audio strip stay in the Inspector).
Selection carries the owner channel,
so the Inspector keeps editing a layer after the panel that picked it switches channels; a removed record clears
the selection in its list panel. A layer picked in Layers is the same item Audio's strip picks, so the picture and
sound of one layer are edited in one place. A layer picked in Audio opens on its sound sections (gate,
compressor, EQ) and the same layer picked in Layers opens on its picture sections.

**Previews (T31).** The `switcher` panel shows two WHEP previews through `preview.js`: the channel mix for
program (`<c>`) and the bus layer's back side for preview (`<c>/<n>/next`). A preview releases its session
when the tab is suspended, the backend is offline, the pane is too small or the panel is unmounted. The
`layers` panel has no preview: its table is the whole panel, and the large program picture comes from the
shell Web panel with the registered `view` output (or any WHEP target). A layer's `transform` is edited
numerically in the Inspector.

**Switcher AUTO/CUT.** The bus transition swaps: AUTO (`command.playout.play`) and CUT (`command.playout.cut`)
send the panel's transition explicitly with `swap: true`, and the panel seeds the bus layer with
`{ style: "mix", duration: 500, easing: "linear", swap: true }` when it has none. CUT still cuts, but the explicit
`swap` keeps the bus rule even when the staged producer carries an old take's transition. The picture a take
replaces therefore goes to preview, and its source keeps the green preview tally.

**Multiview (T33).** The `multiview` panel has two views, chosen in the header: **Inputs** (the default) and
**Composed**. The Inputs view is the switching multiview: one live WHEP preview per `playout.input.<i>`
(`input/<i>` is its own WHEP target), in operator order and arranged in the selected layout's cells
(`2x2`…`4x4`, `1+4`, `1+5`, `2+8`; the layout select works in both views). Each cell shows the input's status and
a red/green bar when it is the target layer's program/next; inputs beyond the layout's cells are counted in a
warning above the grid. A card click stages that input on the target layer and a double-click cuts it. A take
changes the producer, not the layer's `transform`: a layer reused after a grid build can still carry a cell's
scale, rotation or crop, so the Multiview options menu has **Reset target layer transform** (full frame) and
**Clear grid** (removes the selected channel's grid cells and its own overlay). A direct input viewer is a
reference: the backend brings the input up and keeps it running (`WHEP → requestInput`), so cameras stay warm
for switching even when no layer references them.

**Compose** runs `command.playout.multiview` and switches the panel to the Composed view. The command reuses
the dedicated channel (`mv`/`multiview`, created when missing), chooses a layout that fits every input when the
selected one is too small, and runs `grid` with all `playout.input.*` records in operator order plus the overlay
page. That channel is an ordinary GStreamer composition: the panel's one WHEP stream, `view.html?channel=<c>`,
a native screen output or any SRT/NDI/RTMP/RTSP/record output all carry the same composed picture. Add those in
the **Outputs** panel; the Web panel's ★ menu lists the channel's `view` page. The Composed view is the
composition view:
`command.playout.grid` writes layers 1…n of a channel as the cells of a layout (`2x2`, `3x3`, `4x4`, `1+4`,
`1+5`, `2+8`), with each cell's producer, `label` and normalized `transform`; a null cell clears its layer, and
`overlay: true` adds the transparent `overlay.html?channel=<c>` page on layer 17 (above the cells, below the
switcher's default keys and black, and below the stinger layer 2000). The overlay page draws a labelled box per
visible cell, red/green tally borders from `playout.input.*.tally`, the layer and master meters from
`playout.<c>.meter`, and the hub clock. The page needs an engine browser source (`gst.status.browser` is `cef` or
`wpe`); without one, Build/Compose omit the page and the panel draws the same labels and tally borders over the
WHEP picture itself (the meters and clock stay in `overlay.html` and need a browser source). The channel is shown over WHEP with hit regions from the same layout: a
click writes the target layer's `next`, a double-click runs `cut`, and Build runs `grid` for the selected layout.
Build takes the channel's existing cell layers first and fills the
empty cells with the unused `playout.input.*` records in their operator order, so a fresh multiview channel
shows every input that fits; if more inputs remain, the panel says to pick a larger layout. A cell layer is
turned on when it is built, and building into a channel whose program/key/black layers sit above the grid asks
for confirmation first — a multiview belongs in its own channel, and a fresh panel opens on the channel whose
id or name says multiview (`mv`, `multiview`) when one exists. A hub monitor gets the same picture through the
channel's `view` output (`view.html?channel=<c>`).

**Master FX (STROM.md ST07).** The channel graph carries the post-mix `glshader` `vfx` (after the mixer,
before `gldownload`/the queue) and every sync writes its complete `fx` group: `none`, or the take's effect,
`startedAt` and duration for a timed take, or the fader's progress for a manual one. The eleven effects are
`transition.style` values: `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`,
`spin`, `roll`, `negative` and `ripple`. The mixer pads run the effect's base transition underneath — a
`delayed-cut` for the cut-family (a cut at the envelope peak), a crossfade for `flash`/`negative`/`ripple`, a push for the whips — and the
shader (self-animating on the branch PTS, ST07) supplies the full-frame effect. `derive.js` picks the
highest live layer's FX; a finished effect resets the group to `none`. The engine's shader and its
reference frames are documented in `ext/gst/README.md`; the graph shape is tested in
`test/playout-templates.test.mjs`, the mapping in `test/playout-master-fx.test.mjs`.

**Stingers (ST09).** `playout.<c>.stinger` is a persisted preset: a clip, a layout (`auto`, `classic`,
`matte`), an optional cut point and mix, the program layer (10 by default) and the Producer the program cuts
to (`beneath`, or null for the layer's own `next`, taken with `play`). `command.playout.stinger` (channel optional, first by
order) analyzes the clip through `gst.stinger.analyze` (cached by path, size and mtime; the record write warms
it), plays it as a `media` producer on the reserved top layer 2000, stages `beneath` as the program layer's
`next` so its graph preloads, then schedules the take beneath at the clip's `startedAt + cutPoint` and the
clear at `startedAt + durationMs`. A `mix` is a `transition` tween with `startedAt` at the cut point, so the
engine plays it on the clip clock; a cut is applied on the next engine frame. `stop`/`clear` on the stinger or
program layer, or a producer take on either, cancels the pending cut and clears the clip; a new command
replaces the old. The outcome is `event.playout.stinger` (`played`, `cancelled` or `failed`) and the command
replies once the clip is on air. A missing record, file or analysis is a command error and a `failed` event;
the program is not touched.

The matte half is not composited yet: the mixer's per-pixel `sting` transition is T34. A side-by-side or
stacked clip is cropped to its graphic half (left or top) and played as the classic take it downgrades to,
cutting at `matteMidpointMs`; a mask-only clip is refused. A backend restart clears a stinger layer restored
by the startup replay after two seconds instead of resuming the cut. A cold analysis of a long clip can
outlast a command request's 5 s timeout; the record write starts the analysis in the background, so a take
normally finds it cached.

**WHEP (T30).** The hub mount `/playout/whep` is served from `ext.playout.http` (the same `sdk/node/ext-http.js`
router as the OGraf Server API): `POST /playout/whep/<target>` takes an SDP offer and answers 201 with the
answer and a `location`; `DELETE /playout/whep/session/<id>` releases it. The targets are the channel
(`<c>`, its id or its display name case-insensitively — so `view.html?channel=main` finds the channel named
Main), a layer's picture (`<c>/<n>`, the machine's front side), its back side (`<c>/<n>/next`) and an
input (`input/<i>`). A target ensures `gst.consumer.wr=<target>` — intersrc → videoconvert → H.264
(x264enc when installed, the platform table's encoder otherwise) → h264parse → constrained-baseline caps →
rtph264pay → `tee t`, plus Opus → rtpopuspay → `tee ta` — waits for the engine's consumer status, then calls
`gst.webrtc.offer`. The session table lives in the backend; the graph is removed 10 s after its last
session closes, and a stale `wr` graph of a previous run is swept at startup. The derive step does not
adopt or delete `wr` keys. `view.html?channel=<c>` plays the channel with `whep-client.js` (recvonly video
and audio, DELETE on close, retry with backoff; the client waits for ICE gathering so the offer carries its
host candidates). A layer target keeps the side it resolved when the session opened: a take swaps sides,
so that preview needs a reconnect to follow the new front; the channel target always follows the mix.

Tests: the pure suites, `test/playout-backend.test.mjs` (fake KV), `test/playout-workflow.test.mjs`
(scratch hub + engine: colour, groups, media take, loudness, meters, an SRT listener output, a PiP composition
routed into `main`, a media input following a clip, a JPEG/PNG still and an MP3), `test/playout-stinger.test.mjs` (record, layout and cut-point rules) and
`test/playout-stinger-workflow.test.mjs` (generated classic and track-matte clips through the real
`gst.stinger.analyze`, the cut on the clip clock, the matte crop and a cancellation), `test/playout-srt-workflow.test.mjs` (a caller output survives a listener restart, a bad URI is refused with
an event, passphrases, the RTMP retry), `test/playout-whep.test.mjs` (targets,
graph, sessions, routes) and `test/playout-whep-browser.test.mjs` (headless Chromium: `view.html` plays,
`framesDecoded` grows, a still media input has a picture at `input/<i>`, DELETE closes the session, the graph goes after 10 s; skipped without a browser).
`test/playout-preview.test.mjs` (the switcher preview targets, writes and session release), `test/playout-colours.test.mjs`
(a colour input added in the Inputs panel, recoloured in the Inspector and taken in the Switcher), `test/playout-multiview.test.mjs`
(layouts and the `grid` command) and `test/playout-multiview-panel.test.mjs` (cell hits, Build, overlay.html)
cover T31/T33; `test/playout-io-panels.test.mjs` covers the Inputs/Outputs panels, including an OGraf renderer
output added as a `page` input.
The NDI/DeckLink graph shapes, record checks and unavailable paths are in `test/playout-templates.test.mjs`;
`test/playout-io-hardware.test.mjs` runs real NDI/DeckLink pipelines only with `PLAYOUT_IO_HARDWARE=1` and
skips with the missing runtime/hardware otherwise (see the sections below).

## Routing and sub-mixes (T32)

A `route` producer makes a layer show another part of playout. It opens no pipeline of its own; the channel graph
reads an intersrc of the routed graph:

| Route fields | Source | Meaning |
| --- | --- | --- |
| `background: true`, or no `layer`/`layers` | `ch=<c2>=v` | the whole routed channel, background included; a `layer`/`layers` beside it is ignored |
| `layer` | `ly=<c2>=<n>=<front>=v` | the routed layer's picture on its front side (`a` when playout does not know the side yet) |
| `layers: [min, max]` | `sub=<c2>=<min>=<max>=v` | the channel's layers in the range through a second Channel |
| `layer` and `layers` | the intersection | `[max(min, layer), min(max, layer)]`; empty shows nothing |

A sub-mix is a second **Channel** (`gst.channel.sub=<c>=<min>=<max>`, GST.md §1) whose layers read the routed
front producers (`ly=<c>=<n>=<a|b>`), video only; its mixer and master pass are the ordinary channel backbone,
→ capsfilter → intersink `sub=<c>=<min>=<max>=v`. The background colour source is there only when `min ≤ 0`
(layer 0 is the background, so `layers: [0, <bus>]` is a clean feed); above 0 the channel is transparent where
no layer paints. Derive writes one per channel and range while a route range or an on output range reads it and
deletes it when neither does, so two routes to the same range share it. An output with `layers` uses the sub-mix
as its video and keeps the channel's audio (`ch=<c>=a`): the range changes the picture, not the sound.

Cycles are refused at the write (`event.playout.error`, `code: cycle`, the key as its address) when a route reads
its own channel output, its own layer, a range containing it, or closes a loop through other routes. Derive also
ships the graph builders' direct checks and cuts a cycle that reaches the store another way (an initial replay or
a raw KV write), reports it and keeps the rest of the channel. The tally resolves routes recursively, with the
same visited set, so a PiP composition channel of two input layers routed into `main` layer 10 puts both inputs on
program of `main`; only `tally: true` channels feed `playout.input.<i>.tally`.

Limitations: a route and a range sub-mix carry no audio (a routed clip is silent until its routing layer gets sound
another way), and a range reproduces the layers' transforms, blend, levels and visibility but not a running
transition on the routed channel (a whole-channel route does, since it reads `ch=`). A layer route reads a layer
producer graph, so a layer whose producer is a `color` (inside its channel's mixer), an `input` (`in=`, not `ly=`)
or another `route` must be routed as a whole channel or a range.

## SRT and RTMP (ST12)

SRT is the network output that has to survive a real LAN: a remote encoder restarted, a switch rebooted, a
listener that is not there yet. The output record's options map to `srtsink` (and to `srtsrc` through its URI
for inputs) as follows. Values equal to the element's default are left out of the URI, so the graph spec stays
small and a diff only carries what the operator changed.

| Record field | Element property / URI key | Default | Meaning |
| --- | --- | --- | --- |
| `url` | `srtsink.uri` | — | `srt://host:port[?key=value]`; validated before it reaches the element |
| `mode` | `?mode=` | `caller` | `caller`, `listener` or `rendezvous` (the element's enum) |
| `latency` | `?latency=` | 125 ms (an input 200, A10) | minimum latency in ms |
| `passphrase` | `?passphrase=` | none | SRT AES; libsrt takes 10–79 characters |
| `pbkeylen` | `?pbkeylen=` | none (`0`) | AES key length: 16, 24 or 32 bytes |
| `autoReconnect` | `auto-reconnect` | `true` | a calling sink reconnects by itself; off leaves a failure to the graph retry |
| `waitForConnection` | `wait-for-connection` | `false` for a listener, `true` for a caller | a listener drops while nobody calls; on, it blocks instead |
| — | `?streamid=`, `?mss=`, `?maxbw=`, `?localport=`, … | — | libsrt's socket options stay in the URI, validated |

**The URI.** `parseSrtUri` (`server/templates.js`) checks the scheme, the host and the port, then every query key
against the ones `gst_srt_object_set_uri` understands in GStreamer 1.28.9 and its value against the type the
key takes. A bare key (`?latency`) is refused: GStreamer's SRT elements crash the process on one (the upstream
bug `srt_uri_check.rs` guards). A `latency` with no value or a non-numeric one is refused too, as are an
unknown key, a passphrase outside 10–79 characters and a `pbkeylen` that is not 16, 24 or 32. A host is
required except for a listener, which may bind every interface (`srt://:9000?mode=listener`); a port is always
required. The record's fields win over the same option in the URI, and the four connection options (`mode`,
`latency`, `passphrase`, `pbkeylen`) are normalized back into the URI. They have to be: `srtsink`'s URI handler
resets every connection option the URI does not name, and the engine sets an element's properties
alphabetically, so a `passphrase` property would be wiped by the `uri` property that comes after it. The URI
is the one place the whole connection setting is read from; `auto-reconnect` and `wait-for-connection` are the
two properties that stay properties (the URI does not carry them).

**The queue.** A caller or rendezvous sink is linked through a bounded `queue` of its own:
`leaky=downstream`, `max-size-buffers=0`, `max-size-bytes=0`, `max-size-time=max(latency + 2 s, 3 s)`. While
it has no peer a calling `srtsink` blocks in `render` (it waits for its connection and retries), so the queue
gives the rest of that output's pipeline a thread of its own and drops the oldest media instead of growing.
The bound is time only on purpose: a buffer or byte cap that never binds while the sink is connected and
keeping up cannot be chosen for every bitrate. At the default 6 Mbit/s video plus 128 kbit/s audio, 3 s is
about 2.3 MB. A listener keeps the direct link: `wait-for-connection=false` keeps it from blocking.

**Reconnect.** A listener does not block the channel while no caller is connected (the default), and accepts a
new caller when one comes. A caller reconnects inside `srtsink` (`auto-reconnect`, default on), so a listener
that restarts is picked up again without rebuilding the graph; `wait-for-connection` stays at the element's
default `true` for a caller because from GStreamer 1.24 on a calling sink with it false spins at 100 % CPU
while it connects, and the queue above absorbs the wait. If the connection fails hard instead (an error the
sink cannot recover from), the engine reports the graph `error`, playout writes the output status `retry`, and
the engine rebuilds the graph after 2, 5, then 10 s. **RTMP** has no reconnect property in `rtmp2sink`:
`async=false` keeps an unreachable server from holding the pipeline in PAUSED, so it reports an error and the
same 2/5/10 s retry applies; each retry starts a new FLV stream, and a receiver sees the stream restart rather
than a continuous one. RTMP is documented but was not exercised against a local server here (see below).

**Inputs.** SRT, RTMP and other `uri` inputs run inside `fallbacksrc`: no data for 2 s plus the latency
switches to its dummy stream (black and silence), it restarts the source 2 s later and never gives up
(`retry-timeout` is about 104 days, effectively forever), so a sender that drops is waited for, not lost.
RTSP is `rtspsrc` plus a `decodebin` on each RTP stream, with no fallback picture (A10): the engine's retry
(2/5/10 s) reconnects it, and the channel mixer holds the last frame it had until then.

**Page inputs.** The Inputs panel's Add menu lists the other extensions' output pages under **From output
page**: picking an OGraf renderer writes a `kind: "page"` input with its `pageUrl` and the renderer channel's
`width`/`height`/`frameRate`, so the engine browser opens at the same viewport. The engine runs it through
`wpesrc` (Linux) or `cefsrc` + `cefdemux` (macOS/Windows), the same page source as a page producer. A page
carries no sound: the input supplies silence at `in=<i>=a`, which keeps a layer's audio source connected.

**Media inputs.** A `kind: "media"` input follows one media channel: its record names the channel (`channel`),
and the input reads that channel's `media.<channel>.live` record for the file, the playhead, pause and loop.
The Add menu's **From media channel** group lists the channels (the Media extension's `channel.media.<id>`
records); the Inspector repoints an input to another one. The graph is `uridecodebin3` → `in=<i>=v|a`; the live
record also becomes the input producer's transport (`gst.producer.in=<i>.transport`), so the engine seeks with
the channel, holds the last frame at EOS, or loops while the channel's `loop` is on. A **still image** has no
transport: `imagefreeze` turns its single decoded frame into a live stream, so a viewer that connects after the
decode (the Multiview's input cell, a WHEP page) still gets the picture; a blanked still shows black instead. An
**audio file** (MP3) decodes its sound into `in=<i>=a` and publishes a black picture on `in=<i>=v`, so a layer
and the Multiview still connect while the transport drives the playhead. A silent clip or still also publishes
silence at `in=<i>=a`, because a layer always looks for its audio branch.
A media input is an ordinary input in every other way — the Switcher lists it as a source and the Multiview Inputs
view previews it through `input/<i>`, so the operator sees the clip or still while switching. The input's audio
reaches the channel through the layer's strip and volume; the media channel's own `volume` is not applied.

**Colour inputs.** A `kind: "color"` input is a named solid colour (`color`, `#RRGGBB[AA]`), created from
the Inputs panel's Add menu and edited in the Inspector like any other input. It is an ordinary input in
every other way: the Switcher lists it as a source with a swatch, the Multiview previews it through
`input/<i>`, and a take writes the normal `{ type: "input", input: "<i>" }` producer. The graph is a live
`videotestsrc pattern=solid-color` in a 16:9 frame at the record's `frameRate` (50 by default), plus silence
at `in=<i>=a`; a colour input is therefore also a cheap way to fill a cell or a layer without a capture.

**Invalid options** throw `GraphError` code `invalid`. A client write to an output or input record is checked
by `writeProblem` (`server/interface.js`), so it is refused and restored with `event.playout.error`, `address`
the record's key and `code: "invalid"`; a record that is already stored (from an older build, or written by a
foreign client) still fails only its graph, and its status record carries the message and state `error`.

### Testing SRT against a local listener

Two `gst-launch-1.0` windows on one machine (any spare UDP port; here 9000):

```bash
# the receiver: an SRT listener that writes what it gets
gst-launch-1.0 -q srtsrc uri='srt://:9000?mode=listener&latency=200' ! filesink location=/tmp/out.ts

# the hub: an output with url srt://127.0.0.1:9000, mode caller, latency 200, then .on = true
```

The output status turns `live` and `/tmp/out.ts` grows. Kill the receiver with Ctrl-C and start it again:
the caller reconnects by itself, and the file grows again within 5 s (the sink retries its connect every
~3 s; measured 3.2 s in `test/playout-srt-workflow.test.mjs`). For a passphrase test add `passphrase` to the
record (10 or more characters) and `?passphrase=…` to the receiver's URI; a wrong passphrase on either side
never connects and never crashes the hub. `test/playout-srt-workflow.test.mjs` does this against a scratch hub.

RTMP was not tested against a local server in this change: with no server on the machine, the output reaches
`retry` and the graph is rebuilt every 2, 5, then 10 s. To test it, run a local server (MediaMTX or nginx with
`nginx-rtmp`) and point an output at `rtmp://127.0.0.1/live/stream`; the FLV header is written on each retry.

## NDI (ST10)

NDI is the LAN video/audio transport of the GStreamer NDI plugin (`gst-plugin-ndi`, part of gst-plugins-bad
when it is built against the NDI SDK): `ndisrc`, `ndisrcdemux`, `ndisinkcombiner` and `ndisink`. The recipe is
Strom's `blocks/builtin/ndi.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec`; no Strom code
or types are used.

**Runtime.** NDI is optional and never bundled. The machine needs the NDI runtime from Vizrt (NDI Tools or the
NDI SDK) **and** a GStreamer build with the plugin. Check the plugin with `gst-inspect-1.0 ndisrc`; a missing
factory is reported in `gst.status.elements` and a record that needs it becomes `unavailable` (below). The
extension itself starts and runs without NDI.

| Platform | Install |
| --- | --- |
| macOS | NDI Tools (runtime) and `brew install gstreamer`; Homebrew's 1.28 build includes `ndisrc` here. `gst-inspect-1.0 ndisrc` confirms it. |
| Windows | NDI Tools plus the GStreamer MSVC runtime/devel MSIs built with the NDI SDK; `gst-inspect-1.0 ndisrc`. |
| Linux | the NDI SDK for Linux, then a gst-plugins-bad built with it (distribution packages often omit NDI). |

NDI finds senders by mDNS on the LAN. A network that blocks multicast can name the sender's address instead of
its name (`url`, the element's `url-address`, e.g. `192.168.1.20:5961`). NDI bandwidth modes are `-10`
(metadata only), `10` (audio only) and `100` (highest); the record's `bandwidth` accepts any integer in that
range and defaults to 100.

| Record | Field | Meaning |
| --- | --- | --- |
| input | `ndiName` or `url` | the sender's NDI name, e.g. `HOST (Camera)`, or its address; one is required |
| input | `bandwidth` | receive bandwidth, −10..100 (default 100) |
| input, output | `stream` | `audio_video` (default), `video` or `audio`; the other branch is omitted |
| output | `ndiName` | the published NDI stream name; required |

`url` is input-only: `ndisink` publishes a name and has no `url-address` property. When an input names both, the
name is used.

**Graphs.** An input is `ndisrc` (name/address, bandwidth, `timeout` 5000 ms, `connect-timeout` 10000 ms) →
`ndisrcdemux`; its `video` and `audio` pads are converted into intersink `in=<i>=v|a`. An output is raw video
(`intersrc ch=<c>=v` → `videoconvert`) and F32LE interleaved audio (`audioconvert` → `audioresample` →
capsfilter) into `ndisinkcombiner`, then `ndisink` (`ndi-name`, `async=false`); no H.264 encoder. `video` and
`audio` skip the combiner and feed `ndisink` directly.

**Reconnect.** There is no fallback picture (as with RTSP): `ndisrc` reports its receive timeout, the engine
reports the graph error and rebuilds it after 2, 5, then 10 s, and the channel mixer holds its last frame
until the sender returns. A sender that restarts under the same name is picked up by the rebuilt graph.

**Unavailable.** When `gst.status.elements` does not report `ndisrc`/`ndisrcdemux` (input) or
`ndisink`/`ndisinkcombiner` (output), the builder refuses the graph with `GraphError` code `unavailable`,
the record's status becomes `unavailable` with `code: "ndi-runtime"`, and `event.playout.error` carries the
same code, the missing factory and what to install. No graph is written; the rest of the channel keeps running.
A plugin that is installed but cannot load the NDI SDK at runtime is the element's own error
(`Failed loading NDI SDK`): the status is `retry` with that message, the channel keeps running, and no graph
crashes. A record with an invalid field is refused at the write with `event.playout.error` (`code: "invalid"`).

**Test.** `test/playout-templates.test.mjs` checks the graphs, settings and unavailable paths without hardware.
`test/playout-io-hardware.test.mjs` runs a sender and receiver in one `gst-launch-1.0` pipeline when
`PLAYOUT_IO_HARDWARE=1` and `ndisrc` are present; otherwise it skips with the missing runtime named.

## DeckLink (ST11)

DeckLink is Blackmagic's SDI/HDMI facility I/O through gst-plugins-bad's `decklinkvideosrc`,
`decklinkvideosink`, `decklinkaudiosrc` and `decklinkaudiosink`. The recipe is Strom's
`blocks/builtin/decklink.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec` and
`ConsumerSpec`.

**Driver.** The card needs Blackmagic Desktop Video on macOS, Windows and Linux, and a GStreamer build with the
DeckLink plugin. Check it with `gst-inspect-1.0 decklinkvideosrc`; without the plugin the record becomes
`unavailable` (below). When `gst.devices` has entries but none is a DeckLink card matching `deviceNumber`, the
record is `unavailable` too (an empty list means the device monitor has not reported yet). A card that is present
at build time and then loses signal or disappears is the element's own error, so the graph goes to `retry` (the
engine rebuilds it after 2, 5, then 10 s) with the card's message instead of `unavailable`.

| Record | Field | Meaning |
| --- | --- | --- |
| input, output | `deviceNumber` | the card index, 0-based (default 0) |
| input, output | `decklinkMode` | a `GstDecklinkModes` nick (`auto`, `ntsc`, `pal`, `1080i50`, `1080p25`, `2160p5994`, …); default `auto` |
| input, output | `videoFormat` | `auto`, `8bit-yuv`, `10bit-yuv`, `8bit-argb`, `8bit-bgra` or `10bit-rgb` (default `auto`) |
| input | `connection` | video connector: `auto`, `sdi`, `hdmi`, `optical-sdi`, `component`, `composite`, `svideo`; audio uses embedded for SDI/HDMI/optical and auto otherwise |
| input, output | `audioChannels` | 2, 8 or 16 at 48 kHz (default 2) |
| output | `keyer` | `off`, `internal` or `external` → the sink's `keyer-mode` (fill+key) |
| output | `genlock` | accepted for compatibility; the stock sink has no genlock property, so the output is mode-matched to `decklinkMode` |

`connection` is a video-source property: an output record may carry it but `decklinkvideosink` has no connector
setting and ignores it. A keyer takes its alpha from the pixel format, so for fill+key set `videoFormat` to
`8bit-bgra` or `8bit-argb` (an `auto` format may negotiate an opaque YUV format and lose the key).

**Graphs.** `decklinkvideosrc` is always created, also for `audio` only, where its output is drained to a
`fakesink`: the plugin refuses `decklinkaudiosrc` without a video source on the same device. `stream: video`
has no audio source. An output always creates `decklinkvideosink`; `audio` only feeds it live black
1920×1080 UYVY 25p in `1080p25`/`8bit-yuv` so the pipeline reaches PLAYING, while the audio path
(`audioconvert` → `audioresample` → capsfilter S16LE 48 kHz with `audioChannels` channels) runs into
`decklinkaudiosink`. `video` skips the audio sink. Video is never encoded: `intersrc ch=<c>=v` →
`videoconvert` → capsfilter (the mode's pixel format, frame rate and interlace) → the video sink. Nothing
interlaces, deinterlaces or scales, so a picture must match an explicit mode's size and interlace; a mismatch
is a graph error, never a silent conversion.

**Status.** A DeckLink input/output status carries `device` and `mode` in addition to `state`, `since` and
`error`, so an operator sees which card and mode the graph runs on. An audio-only output reports the filler
mode `1080p25` it actually runs.

**Unavailable.** When the needed factories are not in `gst.status.elements`, the builder refuses the graph with
`GraphError` code `unavailable`, the status becomes `unavailable` with `code: "decklink-runtime"`, and
`event.playout.error` carries the same code with the missing factory and what to install. No graph is written;
the rest of the channel keeps running.

**Test.** `test/playout-templates.test.mjs` checks the graphs, mode/interlace mapping and unavailable paths.
`test/playout-io-hardware.test.mjs` runs video+audio out and capture in when `PLAYOUT_IO_HARDWARE=1`, the
factories are present and the device monitor sees a card; otherwise it skips with the missing piece named.

## Screen (T53)

A `screen` output puts the channel on a monitor of the hub machine without a browser: a window on the desktop,
or full screen on a chosen display. It is the local confidence/projection output; it never encodes.

| Field | Meaning |
| --- | --- |
| `display` | monitor index, 0-based in the Displays order (left to right, then top to bottom; 0 is the first) |
| `fullscreen` | `true` fills that monitor (the default); `false` opens a window |
| `width`, `height` | the windowed size in screen points (default 1280×720; a Retina display doubles the pixels); the picture is letterboxed into it |
| `stream` | `audio_video` (default), `video` or `audio`; the audio goes to the machine's default audio device |
| `name` | also the window title |

**Graph.** `intersrc ch=<c>=v` (or `sub=<c>=<min>=<max>=v` for a `layers` range) → `videoconvert` →
`video/x-raw,format=RGBA` → an `appsink` with the engine's `display` annotation. The engine opens a winit window
on the chosen monitor and presents the frames with wgpu, letterboxed on black. The appsink keeps only the newest
frame and is not clock-synced: the window's vsync paces the live picture, and a synchronized sink beside the
output's audio would accept one frame in ten. With audio, `intersrc
ch=<c>=a` → `audioconvert` → `audioresample` → `autoaudiosink`; a room monitor may feed back, so use `stream:
"video"` there.

**Runtime.** The window lives in the engine process, so it belongs to the hub machine, not to a station. The engine
reports `gst.status.display.available`; without a window server (a headless Linux host, or a session the hub cannot
reach) the record's status is `unavailable` with `code: "screen-runtime"`, no graph is written and the rest of the
channel keeps running. Closing the window hides it; the output stays on until it is stopped in the Outputs panel,
because that is where its state lives. A change to `display`, `fullscreen`, `width` or `height` remakes the display
element and reopens the window.

**Test.** `test/playout-templates.test.mjs` checks the graph and its window fields, and the unavailable path;
`test/playout-derive.test.mjs` checks that the engine's `display.available` reaches the record's status. The window
itself is native and not part of the browser tests.

## Recording and custom pipelines

A `record` output writes the encoded program to an MPEG-TS file: H.264 + AAC → `mpegtsmux alignment=7` →
`filesink`. Its `file` field is a path under the files root (`record-main.ts`, or `recordings/main.ts` in an
existing folder); an absolute path, `..` and an empty segment are refused at the write. The default path the
Outputs panel creates is `record-<output id>.ts`, so two recordings do not share a file.

A `custom` output is the operator's own chain, with the same `in_v` / `in_a` entry elements every Consumer
uses; the engine links the channel's video and audio into them. `stream` selects which inputs are linked.
A `custom` input is the same idea for a Producer: its `pipeline` is a `gst-launch` bin description without
the output tails, and `hasVideo`/`hasAudio` say whether the engine should attach its live black or silence
filler. Both kinds are validated at the write (a missing `pipeline` or an invalid `file` is refused) and a
broken chain is reported on the record's status like any other graph error.

## Not yet

GSTREAMER.md tasks that remain (they do not block the MVP above):

- T34 mixer v2 (keys, levels, perspective, clip, the full blend set and the `sting` transition). ST07's master
  FX pass is built (above). T31 previews and T33 `grid`/overlay/`multiview` are built (see above and
  `test/playout-preview.test.mjs`, `test/playout-multiview*.test.mjs`).
- T26 outputs: the SRT/RTSP/RTMP graphs, the MPEG-TS file recording and the `starting` → `live`/`retry` statuses exist; the SRT output is read
  end to end in `test/playout-workflow.test.mjs`, and ST12 adds the caller/listener/rendezvous options, the leaky
  queue and the URI checks (`test/playout-srt-workflow.test.mjs`). RTMP needs a local server (see "SRT and RTMP").
- T53's native `screen` output is built (above): the graph, the window fields and the `screen-runtime` unavailable
  path; the window needs a desktop session on the machine the engine runs on.
- ST10/ST11 NDI and DeckLink are built (graphs, fields, validation, `unavailable` paths, skipped hardware tests);
  the hardware acceptance runs on a machine with the NDI runtime / a DeckLink card (`PLAYOUT_IO_HARDWARE=1`).
- ST06 wipes are built: every layer side carries the self-animating `glshader`, and `transition.wipe` selects the
  SMPTE 1–8 and 21–24 masks or Strom's 101–116 set through the engine's `uniforms`. ST07 master FX is not started.
  ST08's analysis service is served by the engine (`gst.stinger.analyze`, `ext/gst/README.md`), and ST09's playback
  is wired through `command.playout.stinger` (see "Stingers"): classic clips, and track-matte clips played as
  classic at the matte midpoint, cut beneath on the clip clock. The per-pixel matte compositor and mask-only clips
  wait for T34's `sting` transition. The channel mixer mapping covers `cut`, `mix`, `dip` (dip through transparency),
  `push`, `slide` and `wipe`; rotation, perspective, clip, levels and keys wait for T34. ST07's master FX is a
  post-mix pass (see above), not a pad mapping.

