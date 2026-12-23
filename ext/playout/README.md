# playout — the playout server

A playout and mixing server in the CasparCG mould, native to Studio Hub. Its state is KV keys under
`playout/*`; it derives the `gst/producer/*`, `gst/channel/*` and `gst/consumer/*` records the GStreamer engine
(`ext/gst`) runs, and reads back only their `status` key. Switchers are not a separate extension: they are ways of
operating playout layers. This file is the contract and describes what is built.

**The engine node.** Playout drives one gst node, the one named by the `config/playout/node` document
(`"video-a"`, `main` unless set), read when the backend starts. The engine's keys are `gst/<node>/…` on
the bus; this document and the code name them node-relative (`gst/producer/<id>`, `gst/status`), and `node.js`
maps them at the backend's edge and in the panels. Targeting several nodes per channel (1+1 redundancy,
docs/MESH.md "Several instances") is not built yet.

The extension is off by default (`"enabled": false`). Turn it on with `config/ext/playout = { "enabled": true }`;
it needs `gst` enabled too for anything to reach the screen.

## Concepts

- **Channel** `channel/playout/<c>`: one mixed output with its format (`width`, `height`, `frameRate`,
  `sampleRate`, `audioChannels`), `background` and `tally`. Managed with `ctx.channels`; deleting one purges
  `playout/<c>/**`. `main` (Program, 1920×1080, 60 fps, 48 kHz stereo, tally) is seeded from `config.channels`.
  The `channels` panel adds one at a common format and removes one with a press-and-hold; a click selects the
  record for the Inspector, which edits its whole schema form (name, order, format, background, tally), and a
  double-click edits the writable cell in place (name, format numbers, sample rate, audio channels, tally). The
  channel pickers of the other panels only choose among the records.
- **Layer** `playout/<c>/layer/<n>/*`: `n` is the z-order, an integer ≥ 1. A layer exists while any of its keys does. Its picture and preloaded side live on two graph sides; the side the picture is on is in `…live.front`, so a backend restart rebuilds the same producers instead of re-plugging the layer. A restarted backend derives nothing before its saved keys are replayed (and, while the engine runs, before its `gst/status` is in): its first records are the ones the engine already runs, which it ignores, so a hub crash under a running engine changes nothing on air.
- **Producer**: what a layer plays, one object with a `type` (`color`, `media`, `page`, `input`, `route`) and an
  optional `transition`, as in CasparCG: a `media` clip has the layer's own playhead (`paused`, `position`,
  `loop`, …). A write to `…layer/<n>/producer` is a take; `…next` is preloaded. A layer that follows a Media
  channel plays a `media` input.
- **Route**: a producer that shows another part of playout instead of opening a source: a whole channel (its
  background included), or one layer's picture. Routes are video only; a route that closes a cycle is refused
  with `event/playout/error` (`code: cycle`).
- **Input** `playout/input/<i>`: a live source opened once and shared by every channel — a network stream
  (`kind: "stream"`, `uri`; see "Streams"), a capture device, DeckLink, a browser page (`kind: "page"`, `pageUrl`; a relative URL loads from the
  engine's own agent, `gst/<node>/status#httpUrl`, so the engine machine renders it, else from playout's agent),
  which is how an OGraf renderer output becomes an input, a **media channel** (`kind: "media"`, `channel`), which follows the Media
  extension's `media/<channel>/live` record (file, playhead, pause, loop) so the multiview and the switcher
  show the same playhead as the Media panel, a **text card** (`kind: "text"`, `text`, `font`, `align`,
  `color`) rendered by GStreamer's `textrender`, a **solid colour** (`kind: "color"`, `color`), a named
  colour source for slates and backgrounds, or a **custom Producer** (`kind: "custom"`, `pipeline`), a
  `gst-launch` bin description with `hasVideo`/`hasAudio` telling the engine which tails to fill. A device
  input can force a capture mode with `deviceMode`
  (`1920x1080@30`); the Inputs Inspector fills the choices from the device caps, and `aspect` is the source
  width÷height hint the grid uses to contain the picture (the capture mode and device caps are used when it is
  absent).
- **Output** `playout/<c>/output/<o>`: a channel sent out: a network stream (`kind: "stream"`, `uri`; see "Streams"), DeckLink, an MPEG-TS file
  recording, or a custom `gst-launch` chain) or a **screen** (the channel full screen on one of the hub
  machine's monitors, see "Screen outputs"), running while its `on` key is true.
- **Status** `playout/input/<i>/status`, `playout/<c>/output/<o>/status`: derived like every engine record, from
  the record and its graph's `gst/*/status` (`connecting`/`starting` until the engine reports, `live`,
  `retry`/`error`, `unavailable` with the missing runtime's `code`). A change to a failure or back is the event
  `event/playout/input` (`lost`/`back`) or `event/playout/output` (`retrying`/`failed`/`connected`). An input
  that is not in use and an output that is off have no status. The panels read the engine itself from the agents'
  `ext/gst/<agent>` records (the most alive one) and `gst/status`.

## Keys

`…` is `playout/<c>`. RO = read-only (only the backend writes it); "not persisted" = `"persist": false`.

| Key | Shape |
| --- | --- |
| `channel/playout/<c>` | `{ name, order, width, height, frameRate, sampleRate, audioChannels: 2\|8\|16, background, tally }` |
| `…layer/<n>/producer` | Producer or null |
| `…layer/<n>/next` | Producer + `auto?`, or null |
| `…layer/<n>/transition` | `{ style, duration, easing, color?, wipe?, sting?, swap? }` |
| `…layer/<n>/mix` | 0..1, the T-bar (not persisted) |
| `…layer/<n>/paused` `position` `loop` `speed` `in` `out` | clip transport, as `media/<ch>/*` |
| `…layer/<n>/on` / `fade` | boolean / `{ duration, easing }` |
| `…layer/<n>/transform` | `{ x, y, width, height, anchorX, anchorY, rotation, crop, opacity, tween? }`, fractions of the frame |
| `…layer/<n>/blend` | blend mode (`normal`, `add`, `multiply`, `screen`) |
| `…layer/<n>/volume` / `…master` | dB, at most +12 (no lower limit: JSON has no −∞, a very low value is silence) |
| `…layer/<n>/mute` / `…masterMute` | boolean: silences the layer or the whole channel; picture and volume stay as they are |
| `…layer/<n>/label` | string |
| `…layer/<n>/live` | LayerLive (RO) |
| `…stinger` | `{ file, cutPoint?, mix?, layer?, beneath? }`: a compound-take preset |
| `…live` | `{ layers, onAir, next }` (RO) |
| `…output/<o>` / `on` / `status` | the output record / boolean / status (RO, not persisted) |
| `playout/input/<i>` / `status` / `tally` | the input record / status (RO, not persisted) / tally (RO, not persisted) |
| `config/playout/recording` | what is recorded by track, and how: `{ node, device, name, format }` (a config document) |
| `playout/recording/track/<n>` | a channel's name and switches: `{ name?, off?, stereo? }` |
| `playout/recording/state` / `devices` | the recording now / the devices to choose from (RO, not persisted) |
| `playout/recording/wanted` | the recording that somebody began and nobody stopped (RO): what goes on after a restart |

Schemas: the manifest's `properties`. The schema subset has no `oneOf`: a producer is one object whose `type`
enum names it (`$defs.producer`, no JSON `type` so that null is allowed), and the backend checks the fields
each type needs. The transition is `$defs.transition`; commands take `$defs.layerArg` = `{ channel?, layer }`.

**Ids.** The channel ids `input` and `recording` are reserved by the SDK guard (`reservedChannelIds`). Input ids
`layer`, `output`, `master`, `masterMute`, `masterProcessor`, `live` and `stinger` are refused because the input record or its
status would collide with a channel-level wildcard key; input and output ids follow
`[a-z0-9][a-z0-9_-]*` (graph ids use `=` as their separator), and layer tokens are plain integers ≥ 1.

**Writes.** Every client write is checked against its schema with the manifest's `$defs` resolved, then for
what a schema cannot say (the reserved ids, the fields per producer type, a route that would close a cycle); a
refused write is the reply to its `set/<key>` request (400, `reason: invalid | reserved | invalid-id | cycle`), and
nothing is written. See `server/interface.js`. Derived GST records
are adopted and deleted only when their base spec has `owner: "playout"`; another owner's channel and runtime records
are left alone, and a desired key owned by someone else is reported with `code: owner` instead of overwritten.

**`playout/@schema`** (request): with `{ address, actions }` (the Rundown's `x-ui.remote`) it returns the
producer editor for a layer's `producer`/`next` (only the fields of the type in the cue's value, the input and
channel pickers filled) or the input record with the devices of `gst/devices`; with no address, the catalog
`{ inputs, channels: [{ id, name, layers }], devices, producers }`.

## Files

| File | What |
| --- | --- |
| `manifest.json` | the interface: properties, commands, events and streams, output, HTTP mount, cue items |
| `backend.js` | the wiring: channels, parameter checks, the layer machines, the derive step, tally, the media audio probe, commands and `playout/@schema` |
| `server/interface.js` | pure: key parsing and id rules, producer checks, seeds, schema replies |
| `server/templates.js` | pure: input, producer, channel and output ProducerSpec/ChannelSpec/ConsumerSpec builders; the encoder table |
| `server/routes.js` | pure: route source names and the cycle check |
| `server/layers.js` | pure: layer keys → the typed mixer runtime record; audio groups |
| `server/transport.js` | pure: a clip's or media input's transport → `gst/producer/<id>/transport` |
| `server/derive.js` | pure/stateful: the desired `gst/producer/*` / `gst/channel/*` / `gst/consumer/*` keys and the derived input/output statuses with their events |
| `server/layer.js` | pure: one layer state machine (take, mix, next, auto, fade, transport) |
| `server/stinger.js` | pure: the stinger record, its cut point and the take plan |
| `server/tally.js` | pure: `playout/<c>/live` and `playout/input/<i>/tally` |
| `server/whep.js` | pure/session: WHEP targets, the `wr=<target>` Consumer, the session table and the `/playout/whep` routes |
| `tracks.js`, `server/tracks.js` | recording by track: formats, file names and channels, pure; and its keys, the engine's spec and the commands in the backend |
| `waveform.js` | pure: the waveform of the tracks: its frames, its bars, and the picture of one |
| `whep-client.js` | the browser WHEP client: recvonly video + audio, DELETE, retry with backoff |
| `preview.js` | the shared WHEP preview surface of the `switcher` and `multiview` panels |
| `multiview.js` | pure: the `2x2`…`2+8` layouts, cell rects, labels and the overlay-page test |
| `overlay.html` | the transparent multiview overlay page: labels, tally borders, meters and the hub clock |
| `view.html` | the per-channel output page: a full-viewport muted autoplay video over WHEP |
| `easing.js`, `audio.js` | the 41 tween easings and the audio contract |
| `node.js` | the engine node from `config/playout/node`; maps node-relative `gst/…` keys to `gst/<node>/…` (backend and panels) |
| `common.js` | what the panels share: the engine banner, the status cell, and the id, name, order and defaults of a new record |
| `engine-notice.js` | the Inputs/Outputs notice when the engine is not running or renders in software (`ext/gst/<agent>`, `gst/status`) |
| `selection.js` | the item selection shared by the panels: an input, a channel, an output, a layer or a channel's master |
| `panels/` | `layers`, `switcher`, `multiview`, `audio`, `tracks`, `inputs`, `outputs`, `channels`, `inspector` |
| `locales/` | en and sk |

## Built

The playout MVP is wired end to end: a layer write runs the state machine, the derive step writes the channel,
producer and output graphs and the layer/master runtime records, the engine plays them, and the read-only
records follow.
The channel mixer is `glvideomixer`: the engine translates the layer groups into the element's own pads
(`xpos`, `ypos`, `width`, `height`, `crop-*`, `alpha`, the blend pair and the two sides' `zorder`), so a
layer's transform, opacity, visibility, blend and cut/mix/dip transition act on the picture, and a
transition's alpha follows the tween's easing (see `ext/gst/README.md`, "The channel mixer mapping").
Inputs run while a layer references them (or `always`, or an SRT listener, or a WHEP viewer watches `input/<i>`); tally and channel live are computed from
the layer live records; `play`/`cut`/`stop`/`pause`/`clear`/`stopOutputs` and `multiview` are served. The channel graph has
the master processor chain and per-layer strip when the engine reports the `stromdsp-*` elements:
`stromdsp-broadcastprocessor` → `stromdsp-meter` (the `playout/<c>/@loudness` stream) → `level`, and gate →
compressor → EQ → fader on every audio side. Layer and master gains are in the runtime records; a mute is a gain
of zero there, reached in 40 ms so that it does not click. The meter frame keeps four bytes per element: the layers
that have a producer or a `next`, ascending (`meteredLayers` in `audio.js`), then the master. The Audio extension
can take a channel's mix as its mixing desk (`ext/audio/README.md`, "Playout as a desk"); it asks for the same keys
as the panels here. A media file is probed once with
`gst-discoverer-1.0` (in this backend's files folder, else through its agent's `/files`, which fetches a file
another agent holds); a silent clip gets a video-only graph (an audio branch would never preroll), an
audio-bearing one gets both branches. The broadcast processor adds 269 frames in `standard`
mode at 48 kHz (5.60 ms; 133 in `low`), inside the one-frame budget at 50p (20 ms).

**Inspector.** Inputs, Channels, Outputs, Layers and Audio operate; the `inspector` panel edits what they select.
A click on an input, channel or output row, a layer row or a layer/master strip writes the shared selection
(`selection.js`), and the Inspector replaces its forms at once: the input, channel or output record, a layer's
label, transform, transition and audio strip (gate, compressor, EQ), or the master processor.
A double-click on a writable cell of the Channels, Inputs, Outputs or Layers table edits just that field in place
(the Layers table's Label column; the layer's transform, transition and audio strip stay in the Inspector).
Selection carries the owner channel,
so the Inspector keeps editing a layer after the panel that picked it switches channels; a removed record clears
the selection in its list panel. A layer picked in Layers is the same item Audio's strip picks, so the picture and
sound of one layer are edited in one place. A layer picked in Audio opens on its sound sections (gate,
compressor, EQ) and the same layer picked in Layers opens on its picture sections.

**Previews.** The `switcher` panel shows two WHEP previews through `preview.js`: the channel mix for
program (`<c>`) and the bus layer's back side for preview (`<c>/<n>/next`). A preview releases its session
when the tab is suspended, the backend is offline, the pane is too small or the panel is unmounted. The
`layers` panel has no preview: its table is the whole panel, and the large program picture comes from the
shell Web panel with the registered `view` output (or any WHEP target). A layer's `transform` is edited
numerically in the Inspector.

**Switcher AUTO/CUT.** The bus transition swaps: AUTO (`playout/@command/play`) and CUT (`playout/@command/cut`)
send the panel's transition explicitly with `swap: true`, and the panel seeds the bus layer with
`{ style: "mix", duration: 500, easing: "linear", swap: true }` when it has none. CUT still cuts, but the explicit
`swap` keeps the bus rule even when the staged producer carries an old take's transition. The picture a take
replaces therefore goes to preview, and its source keeps the green preview tally.

**Multiview.** Every input at a glance, and a click to switch. Nothing is built by hand: input n is in cell n, in the
operator's order (the Inputs panel's), and the picture follows the inputs as they are added, removed, renamed and
moved. The header's first select says what the `multiview` panel shows:

- **Inputs** is the panel's own grid, one WHEP preview per `playout/input/<i>` (`input/<i>` is a WHEP target of its
  own). Each cell has the input's status (an input that delivers says **Ready**: only the frame says what is on air).
  A direct viewer is a reference: the backend keeps that input running (`WHEP → requestInput`), so cameras stay warm
  for switching even when no layer shows them. The previews toggle turns the pictures on (one encoder each).
- **A multiview channel**, by its name, is one picture that the engine composes. Choosing **Multiview** when there is
  none makes it. It is an ordinary playout channel, so the panel, `view.html?channel=<c>` and any stream, NDI, DeckLink
  or record output added in **Outputs** carry the same picture.

A click stages the input on the channel and layer that the header names after **Click sends to**, a double-click cuts
it. A red frame is program, a green one preview. A take changes the producer, not the layer's `transform`: a layer
that still carries a scale, rotation or crop is put right with **Reset target layer transform** in the options menu.

*Layout.* **Auto** takes the smallest equal grid that holds every input (`2x2`, `3x3`, `4x4`), so another input never
makes one of them the big one. The named layouts (`2x2`, `3x3`, `4x4`, `1+4`, `1+5`, `2+8`) stay as they are, and a
note counts the inputs that do not fit. In the Inputs view the layout is the panel's own; that of a multiview channel
is in its record, the same for every station and output.

*The channel keeps itself.* A channel is a multiview when its record says `multiview` (`auto` or a layout), and
`overlay` when names, tally and clock are in the picture. The backend compares its layers with the inputs before each
derive and writes only what differs, so the cells that stay where they are run on untouched, with no panel open too.
Layers 1…17 of such a channel belong to it: what somebody else puts there is replaced, and `grid` refuses it.
`playout/@command/multiview` makes one (`channel`, `layout` and `overlay` are optional) or changes the one there is. It
refuses a channel that feeds the tally: that is a program. To be rid of a multiview, remove its channel in **Channels**.

*Overlay.* Layer 17 carries the transparent `overlay.html?channel=<c>`: a labelled box per visible cell, red/green
borders from `playout/input/*/tally`, the meters from `playout/<c>/@meter`, and the hub clock. It is above the cells and
below the switcher's keys and black and the stinger layer 2000. The page needs the engine's browser source
(`gst/status` field `browser` is `cef`); without it the panel draws the names and borders over the picture itself.

*A grid of your own.* `playout/@command/grid` writes layers 1…n of an ordinary channel as the cells of a layout, once:
each cell's producer (an input, a route, a page, …), `label` and `transform`. A null cell clears its layer and
`overlay: true` adds the overlay page.

**Master FX.** The channel graph carries the post-mix `glshader` `vfx` (after the mixer,
before `gldownload`/the queue) and every sync writes its complete `fx` group: `none`, or the take's effect,
`startedAt` and duration for a timed take, or the fader's progress for a manual one. The eleven effects are
`transition.style` values: `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`,
`spin`, `roll`, `negative` and `ripple`. The mixer pads run the effect's base transition underneath — a
`delayed-cut` for the cut-family (a cut at the envelope peak), a crossfade for `flash`/`negative`/`ripple`, a push for the whips — and the
shader (self-animating on the branch PTS) supplies the full-frame effect. `derive.js` picks the
highest live layer's FX; a finished effect resets the group to `none`. The engine's shader and its
reference frames are documented in `ext/gst/README.md`; the graph shape is tested in
`ext/playout/test/playout-templates.test.mjs`, the mapping in `ext/playout/test/playout-master-fx.test.mjs`.

**Stingers.** `playout/<c>/stinger` is a persisted preset: a clip, an optional cut point and mix, the
program layer (10 by default) and the Producer the program cuts to (`beneath`, or null for the layer's own
`next`, taken with `play`). `playout/@command/stinger` (channel optional, first by order) checks the clip under
the files folder, plays it as a `media` producer on the reserved top layer 2000, stages `beneath` as the
program layer's `next` so its graph preloads, and waits for the clip's live record: the engine reports its
duration, so the cut is scheduled at `startedAt + cutPoint` (the middle of the clip when the record has none)
and the clear at `startedAt + durationMs`. A `mix` is a `transition` tween with `startedAt` at the cut point,
so the engine plays it on the clip clock; a cut is applied on the next engine frame. `stop`/`clear` on the
stinger or program layer, or a producer take on either, cancels the pending cut and clears the clip; a new
command replaces the old. The outcome is `event/playout/stinger` (`played`, `cancelled` or `failed`) and the
command replies once the clip is on air. The clip may be on another agent: the check asks this agent's `/files`
when it is not in the local folder. A missing record or file is a command error and a `failed` event; the
program is not touched.

The clip's length is the engine's media duration; without one (a source it cannot probe) the command fails
instead of leaving the clip on air. A track-matte clip is a whole picture until
the mixer has a `sting` transition. A backend restart clears a stinger layer restored by the startup replay after two seconds instead of
resuming the cut.

**WHEP.** The hub mount `/playout/whep` is served from `ext/playout/@http` (the same `sdk/node/ext-http.js`
router as the OGraf Server API): `POST /playout/whep/<target>` takes an SDP offer and answers 201 with the
answer and a `location`; `DELETE /playout/whep/session/<id>` releases it. The targets are the channel
(`<c>`, its id or its display name case-insensitively — so `view.html?channel=main` finds the channel named
Main), a layer's picture (`<c>/<n>`, the machine's front side), its back side (`<c>/<n>/next`) and an
input (`input/<i>`). A target ensures `gst/consumer/wr=<target>` — intersrc → conversion → H.264
(on macOS VideoToolbox, `vtenc_h264_hw`, fed NV12 converted on the GPU; elsewhere x264enc when installed, the platform
table's encoder otherwise, after `videoconvert`) → h264parse → baseline caps (constrained-baseline but for VideoToolbox) →
rtph264pay → `tee t`, plus Opus → rtpopuspay → `tee ta` — waits for the engine's consumer status, then calls
`gst/@webrtc/offer`. The session table lives in the backend; the graph is removed 10 s after its last
session closes, and a stale `wr` graph of a previous run is swept at startup. The derive step does not
adopt or delete `wr` keys. `view.html?channel=<c>` plays the channel with `whep-client.js` (recvonly video
and audio, DELETE on close, retry with backoff; the client waits for ICE gathering so the offer carries its
host candidates). `&audio=1` plays its sound (the page is muted otherwise) and `&latency=low` (or `=<ms>`) sets the
receivers' jitter buffer target instead of the browser's adaptive one. A layer target keeps the side it resolved when the session opened: a take swaps sides,
so that preview needs a reconnect to follow the new front; the channel target always follows the mix.

Tests: the pure suites, `ext/playout/test/playout-backend.test.mjs` (fake KV), `ext/playout/test/playout-workflow.test.mjs`
(scratch hub + engine: colour, groups, media take, loudness, meters, an SRT listener output, a PiP composition
routed into `main`, a media input following a clip, a JPEG/PNG still and an MP3), `ext/playout/test/playout-stinger.test.mjs` (record and cut-point rules) and
`ext/playout/test/playout-stinger-workflow.test.mjs` (a generated classic clip, the cut on the clip clock and a cancellation), `ext/playout/test/playout-srt-workflow.test.mjs` (a caller output survives a listener restart, a bad URI is refused with
an event, passphrases, the RTMP retry), `ext/playout/test/playout-whep.test.mjs` (targets,
graph, sessions, routes) and `ext/playout/test/playout-whep-browser.test.mjs` (headless Chromium: `view.html` plays,
`framesDecoded` grows, a still media input has a picture at `input/<i>`, DELETE closes the session, the graph goes after 10 s; skipped without a browser).
`ext/playout/test/playout-preview.test.mjs` (the switcher preview targets, writes and session release), `ext/playout/test/playout-colours.test.mjs`
(a colour input added in the Inputs panel, recoloured in the Inspector and taken in the Switcher), `ext/playout/test/playout-multiview.test.mjs`
(layouts, the `grid` command and the multiview that keeps itself) and `ext/playout/test/playout-multiview-panel.test.mjs` (both views follow the inputs, cell hits, overlay.html)
cover the previews and the multiview; `ext/playout/test/playout-io-panels.test.mjs` covers the Inputs/Outputs panels, including an OGraf renderer
output added as a `page` input.
The NDI/DeckLink graph shapes, record checks and unavailable paths are in `ext/playout/test/playout-templates.test.mjs`;
`ext/playout/test/playout-io-hardware.test.mjs` runs real NDI/DeckLink pipelines only with `PLAYOUT_IO_HARDWARE=1` and
skips with the missing runtime/hardware otherwise (see the sections below).

## Routing

A `route` producer makes a layer show another part of playout. It opens no pipeline of its own; the channel graph
reads an intersrc of the routed graph:

| Route fields | Source | Meaning |
| --- | --- | --- |
| `background: true`, or no `layer` | `ch=<c2>=v` | the whole routed channel, background included |
| `layer` | `prod=ly=<c2>=<n>=<front>=v` | the routed layer's picture on its front side (`a` when playout does not know the side yet) |

A layer route reads the routed layer's producer graph, not the routed channel's mixer output, so a route between
layers of the same channel is safe when it does not close a loop. A whole-channel route reads `ch=<c2>`, which
depends on every layer of that channel.

Cycles are refused at the write (`event/playout/error`, `code: cycle`, the key as its address) when a route reads
its own channel output, its own layer, or closes a loop through other routes. Derive also cuts a cycle that
reaches the store another way (an initial replay or a raw KV write), reports it and keeps the rest of the
channel. The tally resolves routes recursively, with the same visited set, so a PiP composition channel of two
input layers routed into `main` layer 10 puts both inputs on program of `main`; only `tally: true` channels feed
`playout/input/<i>/tally`.

Limitations: a route carries no audio (a routed clip is silent until its routing layer gets sound another way). A
layer route reads a layer producer graph, so a layer whose producer is a `color` (inside its channel's mixer), an
`input` (`in=`, not `ly=`) or another `route` must be routed as a whole channel.

## Streams

Every network source is one kind of input, `stream`, and every network destination one kind of output, `stream`, with one
address, `uri`. Its scheme chooses the protocol, and with it which of the record's other fields count; the Inspector shows
only those. The host says who opens the connection: `0.0.0.0`
(or none) is this machine, which waits; any other is called. Changing the address is all it takes to swap an SRT feed for a camera or an NDI source: layers, tally and the
multiview refer to the input's id. `stream-address.js` reads the address for the panels and the backend alike.

**Inputs**

| Address | What it is | Fields that count |
| --- | --- | --- |
| `srt://0.0.0.0:9000`, `srt://:9000` | waits for an SRT sender on a port of this machine, all the time | `mode`, `latency` (200 ms), `passphrase`, `pbkeylen`, `streamid` |
| `srt://192.168.1.20:9000` | calls an SRT sender | the same |
| `rtsp://user:pass@192.168.1.30/live` | an IP camera | `latency` (200 ms), `transport` |
| `ndi://HOST (Camera)` | an NDI source by its name (percent-encoded works too) | `bandwidth` |
| `ndi://192.168.1.20:5961` | an NDI source by its address, where multicast is blocked | `bandwidth` |
| `udp://`, `rtmp://`, `http://` (HLS), … | opened by GStreamer as it is written | `latency` (only how long to wait for data) |

**Outputs**

| Address | What it is | Fields that count (beside the bitrates) |
| --- | --- | --- |
| `srt://0.0.0.0:9100` | waits for SRT receivers on a port of this machine | `mode`, `latency` (125 ms), `passphrase`, `pbkeylen`, `autoReconnect`, `waitForConnection` |
| `srt://192.168.1.20:9000` | calls an SRT receiver | the same |
| `rtsp://0.0.0.0/program` | served by the engine's RTSP server at that path (`/<c>/<o>` without one), for any number of players: `rtsp://<this machine>:8554/program`. The port is the engine's, so the address has none | |
| `rtsp://server:8554/live` | published to an RTSP server | `latency` |
| `rtmp://host/app` | published to an RTMP server | `key`, the stream key |
| `udp://239.0.0.1:5000` | MPEG-TS over UDP, to one machine or a multicast group | |
| `ndi://Program` | published under that NDI name, uncompressed: no bitrates | |

`stream` (`audio_video`, `video`, `audio`) leaves out one branch of any of them, and of a recording. An SRT address with `mode` `auto` (the default) listens
when its host is this machine's (`0.0.0.0`, `[::]` or none) and calls otherwise; another `mode` in the record wins over
`?mode=` in the address, as the other SRT fields do.

## SRT and RTMP

SRT is the network output that has to survive a real LAN: a remote encoder restarted, a switch rebooted, a
listener that is not there yet. The output record's options map to `srtsink` (and to `srtsrc` through its URI
for inputs) as follows. Values equal to the element's default are left out of the URI, so the graph spec stays
small and a diff only carries what the operator changed.

| Record field | Element property / URI key | Default | Meaning |
| --- | --- | --- | --- |
| `uri` | `srtsink.uri` | — | `srt://host:port[?key=value]`; validated before it reaches the element |
| `mode` | `?mode=` | by the host | `caller`, `listener` or `rendezvous` (the element's enum) |
| `latency` | `?latency=` | 125 ms (an input 200) | minimum latency in ms |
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

**Inputs.** Streams other than RTSP and NDI run inside `fallbacksrc`: no data for 2 s plus the latency
switches to its dummy stream (black and silence), it restarts the source 2 s later and never gives up
(`retry-timeout` is about 104 days, effectively forever), so a sender that drops is waited for, not lost.
RTSP is `rtspsrc` plus a `decodebin` on each RTP stream, with no fallback picture: the engine's retry
(2/5/10 s) reconnects it, and the channel mixer holds the last frame it had until then.

**Page inputs.** The Inputs panel's Add menu lists the other extensions' output pages under **From output
page**: picking an OGraf renderer writes a `kind: "page"` input with its `pageUrl` and the renderer channel's
`width`/`height`/`frameRate`, so the engine browser opens at the same viewport. The engine runs it through
`pagesrc`, the same page source as a page producer, with the page's alpha and its sound (ext/gst/README.md "Web
pages"). It needs one install per engine machine: `make -C ext/gst/engine/page`.

**Media inputs.** A `kind: "media"` input follows one media channel: its record names the channel (`channel`),
and the input reads that channel's `media/<channel>/live` record for the file, the playhead, pause and loop.
The Add menu's **From media channel** group lists the channels (the Media extension's `channel/media/<id>`
records); the Inspector repoints an input to another one. The graph is `uridecodebin3` → `in=<i>=v|a`; the live
record also becomes the input producer's transport (`gst/producer/in=<i>/transport`), so the engine seeks with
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

**Text inputs.** A `kind: "text"` input renders a text card: plain `text` (line breaks kept), a Pango
`font` (`Sans Bold 72` by default), `align` (`left`, `center` or `right`, `center` by default) and the text
`color` (`#RRGGBB[AA]`, white by default), in the record's `width`×`height` frame at its `frameRate`. The
graph is `dataurisrc` (the text as a Pango-markup `data:` URI) → `text/x-raw,format=pango-markup` →
`textrender` → `video/x-raw,format=ARGB` → `imagefreeze is-live=true`, so the one rendered frame becomes a
live stream. The frame is transparent and textrender draws its own dark outline, so a layer composites the
text over the layers below; the text sits along the bottom of the frame, horizontally per `align`, and the
layer's transform places it.
A text input has no sound (a layer still gets silence at `in=<i>=a`). Editing any field replaces the
producer, so a text change is a take rather than a live property.

**Invalid options** throw `GraphError` code `invalid`. A client write to an output or input record is checked
by `writeProblem` (`server/interface.js`), so it is refused with an `invalid` reply that names the problem and nothing is
written; a record that is already stored (from an older build, or written by a
foreign client) still fails only its graph, and its status record carries the message and state `error`.

### Testing SRT against a local listener

Two `gst-launch-1.0` windows on one machine (any spare UDP port; here 9000):

```bash
# the receiver: an SRT listener that writes what it gets
gst-launch-1.0 -q srtsrc uri='srt://:9000?mode=listener&latency=200' ! filesink location=/tmp/out.ts

# the hub: a stream output with uri srt://127.0.0.1:9000, latency 200, then .on = true
```

The output status turns `live` and `/tmp/out.ts` grows. Kill the receiver with Ctrl-C and start it again:
the caller reconnects by itself, and the file grows again within 5 s (the sink retries its connect every
~3 s; measured 3.2 s in `ext/playout/test/playout-srt-workflow.test.mjs`). For a passphrase test add `passphrase` to the
record (10 or more characters) and `?passphrase=…` to the receiver's URI; a wrong passphrase on either side
never connects and never crashes the hub. `ext/playout/test/playout-srt-workflow.test.mjs` does this against a scratch hub.

RTMP was not tested against a local server in this change: with no server on the machine, the output reaches
`retry` and the graph is rebuilt every 2, 5, then 10 s. To test it, run a local server (MediaMTX or nginx with
`nginx-rtmp`) and point an output at `rtmp://127.0.0.1/live/stream`; the FLV header is written on each retry.

## NDI

NDI is the LAN video/audio transport of the GStreamer NDI plugin (`gst-plugin-ndi`, part of gst-plugins-bad
when it is built against the NDI SDK): `ndisrc`, `ndisrcdemux`, `ndisinkcombiner` and `ndisink`. The recipe is
Strom's `blocks/builtin/ndi.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec`; no Strom code
or types are used.

**Runtime.** NDI is optional and never bundled. The machine needs the NDI runtime from Vizrt (NDI Tools or the
NDI SDK) **and** a GStreamer build with the plugin. Check the plugin with `gst-inspect-1.0 ndisrc`; a missing
factory is reported in `gst/status` field `elements` and a record that needs it becomes `unavailable` (below). The
extension itself starts and runs without NDI.

| Platform | Install |
| --- | --- |
| macOS | NDI Tools (runtime) and `brew install gstreamer`; Homebrew's 1.28 build includes `ndisrc` here. `gst-inspect-1.0 ndisrc` confirms it. |
| Windows | NDI Tools plus the GStreamer MSVC runtime/devel MSIs built with the NDI SDK; `gst-inspect-1.0 ndisrc`. |
| Linux | the NDI SDK for Linux, then a gst-plugins-bad built with it (distribution packages often omit NDI). |

NDI finds senders by mDNS on the LAN. On a network that blocks multicast, the input's address names the sender's
address instead of its name (`ndi://192.168.1.20:5961`, the element's `url-address`). NDI bandwidth modes are `-10`
(metadata only), `10` (audio only) and `100` (highest); the record's `bandwidth` accepts any integer in that
range and defaults to 100.

| Record | Field | Meaning |
| --- | --- | --- |
| input | `uri` | `ndi://` and the sender's NDI name, e.g. `ndi://HOST (Camera)`, or its address; required |
| input | `bandwidth` | receive bandwidth, −10..100 (default 100) |
| input, output | `stream` | `audio_video` (default), `video` or `audio`; the other branch is omitted |
| output | `uri` | `ndi://` and the name to publish, e.g. `ndi://Program`; required |

**Graphs.** An input is `ndisrc` (name/address, bandwidth, `timeout` 5000 ms, `connect-timeout` 10000 ms) →
`ndisrcdemux`; its `video` and `audio` pads are converted into intersink `in=<i>=v|a`. An output is raw video
(`intersrc ch=<c>=v` → `videoconvert`) and F32LE interleaved audio (`audioconvert` → `audioresample` →
capsfilter) into `ndisinkcombiner`, then `ndisink` (`ndi-name`, `async=false`); no H.264 encoder. `video` and
`audio` skip the combiner and feed `ndisink` directly.

**Reconnect.** There is no fallback picture (as with RTSP): `ndisrc` reports its receive timeout, the engine
reports the graph error and rebuilds it after 2, 5, then 10 s, and the channel mixer holds its last frame
until the sender returns. A sender that restarts under the same name is picked up by the rebuilt graph.

**Unavailable.** When `gst/status` field `elements` does not report `ndisrc`/`ndisrcdemux` (input) or
`ndisink`/`ndisinkcombiner` (output), the builder refuses the graph with `GraphError` code `unavailable`,
the record's status becomes `unavailable` with `code: "ndi-runtime"`, and `event/playout/error` carries the
same code, the missing factory and what to install. No graph is written; the rest of the channel keeps running.
The add menus mark DeckLink and Text (Inputs) and DeckLink and Screen (Outputs) as *Not on <node>* when the node playout
drives reports their factories missing (`pipelines.js` `RUNTIME_FACTORIES`); they can still be added.
A plugin that is installed but cannot load the NDI SDK at runtime is the element's own error
(`Failed loading NDI SDK`): the status is `retry` with that message, the channel keeps running, and no graph
crashes. A record with an invalid field is refused at the write with `event/playout/error` (`code: "invalid"`).

**Test.** `ext/playout/test/playout-templates.test.mjs` checks the graphs, settings and unavailable paths without hardware.
`ext/playout/test/playout-io-hardware.test.mjs` runs a sender and receiver in one `gst-launch-1.0` pipeline when
`PLAYOUT_IO_HARDWARE=1` and `ndisrc` are present; otherwise it skips with the missing runtime named.

## DeckLink

DeckLink is Blackmagic's SDI/HDMI facility I/O through gst-plugins-bad's `decklinkvideosrc`,
`decklinkvideosink`, `decklinkaudiosrc` and `decklinkaudiosink`. The recipe is Strom's
`blocks/builtin/decklink.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec` and
`ConsumerSpec`.

**Driver.** The card needs Blackmagic Desktop Video on macOS, Windows and Linux, and a GStreamer build with the
DeckLink plugin. Check it with `gst-inspect-1.0 decklinkvideosrc`; without the plugin the record becomes
`unavailable` (below). When `gst/devices` has entries but none is a DeckLink card matching `deviceNumber`, the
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
1920×1080 UYVY 30p in `1080p30`/`8bit-yuv` so the pipeline reaches PLAYING, while the audio path
(`audioconvert` → `audioresample` → capsfilter S16LE 48 kHz with `audioChannels` channels) runs into
`decklinkaudiosink`. `video` skips the audio sink. Video is never encoded: `intersrc ch=<c>=v` →
`videoconvert` → capsfilter (the mode's pixel format, frame rate and interlace) → the video sink. Nothing
interlaces, deinterlaces or scales, so a picture must match an explicit mode's size and interlace; a mismatch
is a graph error, never a silent conversion.

**Status.** A DeckLink input/output status carries `device` and `mode` in addition to `state`, `since` and
`error`, so an operator sees which card and mode the graph runs on. An audio-only output reports the filler
mode `1080p30` it actually runs.

**Unavailable.** When the needed factories are not in `gst/status` field `elements`, the builder refuses the graph with
`GraphError` code `unavailable`, the status becomes `unavailable` with `code: "decklink-runtime"`, and
`event/playout/error` carries the same code with the missing factory and what to install. No graph is written;
the rest of the channel keeps running.

**Test.** `ext/playout/test/playout-templates.test.mjs` checks the graphs, mode/interlace mapping and unavailable paths.
`ext/playout/test/playout-io-hardware.test.mjs` runs video+audio out and capture in when `PLAYOUT_IO_HARDWARE=1`, the
factories are present and the device monitor sees a card; otherwise it skips with the missing piece named.

## Recording by track

The **Tracks** panel records every channel of an audio device to a file of its own, and shows the waveform of each while
it comes in. A mixing desk connected by USB is such a device. No playout channel takes part.

- Choose the device once, in the header. It is open while the panel is visible, so a silent microphone or a clipping one
  shows before the recording begins. Grey is heard, red is recorded, yellow reached full scale. The picture is up to a third
  of a second behind the sound.
- A press on a number leaves that channel out, a press on a name changes it. The menu of a row (right click or a long press)
  makes it stereo with the next one. What is recorded is chosen before the recording begins; a name given later goes to the
  next one.
- **Time:** the magnifiers show from ten seconds to two hours, or everything since the beginning; so does the wheel with
  Ctrl or ⌘, or a pinch on a trackpad. **Height:** drag the border under any track, and all get the same; a double-click on it shares the
  panel among them again. With a finger, drag it under the name: on a waveform a finger scrolls.
- **Format**, beside the device, with what an hour of the tracks that are on takes. For 48 channels at 48 kHz:

  | Format | An hour | |
  | --- | --- | --- |
  | WAV 24, 16 bit, 32 bit float | 25, 17, 33 GB | opens everywhere |
  | FLAC 24, 16 bit | about 14, 6 GB | the same sound in less space; not every audio workstation reads it |
  | Opus 64, 96, 128 kb/s | 1.4, 2.1, 2.8 GB | for listening back |
  | AAC 128, 192, 256 kb/s | 2.8, 4.1, 5.5 GB | for listening back, plays on every phone |

  A desk sends 24 bits, so 24 bit keeps everything. A WAV longer than 4 GB (a stereo pair after four hours) is an RF64, which not
  every program opens.
- **Stop** needs a hold. The files are in the Media panel, in `recordings`, a folder for each recording named by date and time
  (`files/ograf/media/recordings/…`), with names such as `01 Kick.flac` and `05-06 Keys.flac`.
- Panels, tabs and browsers have nothing to do with the recording: they may all be closed. When the device is unplugged
  or the computer restarts, the files so far are whole, and it goes on in a folder `… (2)` by itself, unless it was away for more than
  ten minutes. It ends by itself only when the disk is nearly full, and says so.
- On a Mac, the program that started Studio needs the permission for the microphone (System Settings, Privacy & Security,
  Microphone), also for a desk. Without it, macOS gives silence and no error: all waveforms are flat lines.

**The engine records, the backend says what.** A recording is one spec, `gst/capture/tracks` ([ext/gst](../gst/README.md),
"Captures"), written while a visible panel holds `playout/@watchtracks/<view>` or something is recorded. Node touches no sound.

**The waveform costs next to nothing.** The engine takes the loudest sample of every tenth of a second, a byte per
channel, and sends them on `playout/@waveform` five times a second: half a kilobyte a second for 48 channels. A request on the
same key gets what was before, already in as many bars as the picture has. The panel moves its picture by a copy and
draws only the new bars, for the rows in view. Measured on an Apple laptop with 48 channels of noise at 48 kHz: the engine
took 4 % of a core while only looked at, 15 % recording FLAC, 36 % Opus and 68 % AAC, with 108, 119 and 205 MB in all; the
page's main thread about 1 %. A playout channel is mixed all the time, also an empty one, for another 10 %: delete the
channels on a machine that only records.

**Tests.** `playout-tracks-lib` is the pure part, `playout-tracks` the rest with the panel on the real engine and a device made of tones
(`make -C ext/gst/engine` first; skipped without it). No sound card and no desk's USB has been recorded yet. Check with the
desk connected:

- that it is listed with all its channels (a WING: 48);
- a recording of a few minutes, that every track is there, in step with the others, and that the panel reports nothing lost;
- pulling the cable while it records, and plugging it in again.

Cameras are not recorded this way yet: a recording has only the tracks of one audio device.

## Recording and custom pipelines

A `record` output writes the encoded program to an MPEG-TS file: H.264 + AAC → `mpegtsmux alignment=7` →
`filesink`. Its `file` field is a path under the files root (`shared/recordings/main.ts`). An absolute path,
`..`, an empty segment and a hidden one are refused at the write. The engine writes the file under its own files
folder (`studio-file:`, see [ext/gst/README.md](../gst/README.md) "Files"), so a recording is made on the engine's
machine. Under a namespace (`shared/…`, or an extension's folder) it is in the library: every agent lists it and
serves it while that machine is up, and agents keep a copy when `config/files` has them pull its folder
(docs/MESH.md "Files"). A path outside any namespace (`record-main.ts`) is written but never listed or served. The
default path the Outputs panel creates is `shared/recordings/<output id>.ts`, so two recordings do not share a file.

A `custom` output is the operator's own chain, with the same `in_v` / `in_a` entry elements every Consumer
uses; the engine links the channel's video and audio into them. `stream` selects which inputs are linked.
A `custom` input is the same idea for a Producer: its `pipeline` is a `gst-launch` bin description without
the output tails, and `hasVideo`/`hasAudio` say whether the engine should attach its live black or silence
filler. Both kinds are validated at the write (a missing `pipeline` or an invalid `file` is refused) and a
broken chain is reported on the record's status like any other graph error.

## Screen outputs

A `screen` output shows its channel on one of the hub machine's monitors through the engine: a
`gst/consumer` of type `screen`, which the engine draws with `glimagesink` into a window it places itself
(ext/gst/README.md, "Screen windows"). No browser and no encoder are involved. The record is
`{ name, kind: 'screen', display?, screenMode?, width?, height?, sound? }`:

- `display`: the monitor, an index into the engine's `gst/status` field `display.screens` (left to right, then top to
  bottom; 0 by default). One that is not connected opens on the primary monitor. The Inspector shows the
  monitors as a picker.
- `screenMode`: `fullscreen` (the default: a borderless window over the whole monitor, above the menu bar) or
  `window` (a titled `width`×`height` window, 1280×720 by default, centred on the monitor).
- `sound`: also play the channel's mix on the machine's default audio device (`stream: audio_video`). Without
  sound the picture is shown as the channel mixes it (the sink is not clock-synced, the lowest latency); with
  sound both sinks are synced for lip-sync, about 200 ms later.

Turning the output on opens the window and turning it off closes it; a changed record replaces the window.
Closing a titled window by hand only hides it, and the output stays `live`. Without a window server (the
engine is not in a desktop session) the output is `unavailable` with `code: "window-server"`, and without
`glimagesink` with `code: "screen-runtime"`.

**Test.** `ext/playout/test/playout-screens.test.mjs` (settings, validation, the consumer spec, derive and the
unavailable paths); the engine side is in `ext/gst/test/gst-workflow.test.mjs`.

## Not yet

What remains (none of it blocks the above):

- **Mixer v2:** a `sting` transition (an overlay clip with a matte, inside one layer's take), keys, levels,
  perspective, clip and the extended blend set. None of it is declared in the manifest or the Inspector until
  the engine can apply it. The stinger works today as a compound take (see "Stingers"): a classic clip on the
  reserved layer 2000 with the program cut beneath it on the clip clock; mask-only clips wait for `sting`.
- **Output stats:** kbps and drops in an output's status.
- **GPU zero-copy** interop between pipelines (IOSurface/Metal, D3D12, dmabuf/Vulkan), **shared encodes**
  across outputs and 4K performance.
- **Page inputs with strict network access:** today a page may load whatever it asks for.
- **WHEP through `whepserversink`:** worth a timeboxed comparison with the hand-rolled `webrtcbin` path
  (`ext/gst/README.md`); keep one path.
- **Packaging:** engine builds on CI's native runners, per-target payloads, and a bundled relocatable GStreamer
  runtime; `make -C ext/gst/engine check` already prints the OS command for a missing dependency.
- **AMCP compatibility** (optional): `PLAY`, `LOADBG`, `STOP`, `CLEAR`, `MIXER`, `CALL`, `INFO` on :5250, mapped
  onto the same KV writes.

Hardware acceptance runs on a machine with the NDI runtime or a DeckLink card (`PLAYOUT_IO_HARDWARE=1`); RTMP
needs a local server (see "SRT and RTMP").

## Operator's view

`playout` is a CasparCG-style playout and mixing server; `gst` is its GStreamer engine. They are two extensions, both
off by default (`config/ext/gst` = `{ "enabled": true }`, then `config/ext/playout` = `{ "enabled": true }`), because
they need GStreamer 1.24+ on the machine. The engine is a Rust binary, `ext/gst/bin/<target>/gst-host`; playout is a
Node backend. The full contract is in [ext/playout/README.md](README.md) and [ext/gst/README.md](../gst/README.md);
this section is the operator's view.

- **Install:** macOS `brew install gstreamer rustup`, then `rustup-init`; Debian/Ubuntu
  `apt install build-essential libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-tools gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice mesa-vulkan-drivers`
  and rustup; Windows the GStreamer MSVC runtime + devel MSI, `PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\pkgconfig`
  and the MSVC rustup toolchain. Build the engine with `make -C ext/gst/engine` (Rust 1.92+; it links Strom's
  `stromdsp-*` DSP elements statically, see [ext/gst/README.md](../gst/README.md)).
- **Channels and layers:** `channel/playout/<c>` (the seeded `main` is 1920×1080@60, 48 kHz stereo, tally), and
  `playout/<c>/layer/<n>/*` for layers by z-order. A layer plays a **producer** — a colour, a media file (under
  `files/`, named to the engine as `studio-file:<ns>/<path>`, which the engine mirrors from the agents), a browser page, a live input, a media-channel `live` transport, another channel or layer, or a range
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
  `playout/<c>/@meter` (four bytes per layer in layer order, then the master); loudness JSON arrives at 2 Hz on
  `playout/<c>/@loudness` (`momentary`, `shortTerm`, `integrated`, `range`, `truePeak`, `samplePeak`, `rms`,
  `correlation`, `channels`, `time`; silence is −200). The broadcast processor adds 5.60 ms in `standard` mode at
  48 kHz, inside the one-frame budget at 50p.
- **Inputs and outputs:** `playout/input/<i>` is a shared live source (a network stream, a device, DeckLink, a browser page, a media channel, a text card, or a solid colour). An input
  runs while a layer references it or its record says `always` (an SRT listener always runs). The
  Inputs panel's **Add input** menu also lists the other extensions' output pages under **From output page**, so
  an OGraf renderer (or any output page) becomes a page input in one click, and the media channels under **From
  media channel**, so a clip or still in the Media panel becomes a switcher/multiview source that follows the
  channel's playhead and holds its last frame (or loops) at the end. An
  output is `playout/<c>/output/<o>` = `{ kind: stream|record|decklink|screen|custom, uri, … }`, running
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
  The `multiview` panel shows every input, as previews of its own or as one composed channel (`multiview` in the
  channel's record), which the backend keeps in step with the inputs. A click stages the target layer's `next`, a
  double-click cuts. The channel is watchable through its `view.html` page and any output added in Outputs.
  The Inputs table lists the state; its Tally column (which channels) is hidden until shown from the columns menu.
- **Panels:** `layers`, `switcher`, `multiview`, `audio`, `tracks`, `inputs`, `outputs` and `channels` are the operator
  views; drops from the Media library and output pages write `next`/`producer`. Channels adds and removes the mix
  channels; Inputs, Channels, Outputs, Layers and Audio select an item, and the shell's **Inspector** edits it with
  playout's contributed editor (`inspect/item.js`: a channel's format/order/tally, the input/output record, a
  layer's transform/key/levels/transition/audio strip, or the master processor); the selection is the layout's and
  carries its channel. The `view` output page is a WHEP
  player (`/playout/whep/<channel>`, with `whep-client.js`).
- **Where the state lives:** KV under `playout/**` and `channel/playout/*`, the derived engine primitives
  (`gst/producer/*`, `gst/channel/*`, `gst/consumer/*`, all `"persist": false`), and streams/events
  (`playout/<c>/@meter`, `/loudness`, `event/playout/*`); input and output state is
  `playout/input/<i>/status` and `playout/<c>/output/<o>/status`, derived from the engine's `gst/*/status`. The engine replays the three primitive
  namespaces after a restart; playout re-derives its keys from the KV state after a crash, and a hub restart
  restores the persisted playout keys. The engine offers no arbitrary graph runner: a custom source or output is a
  Producer/Consumer pipeline string, validated and executed by the engine.
