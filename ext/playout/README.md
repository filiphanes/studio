# Playout

A playout and mixing server in the CasparCG mould. Its state is KV keys under `playout/*`. From them it derives the
`gst/producer/*`, `gst/channel/*` and `gst/consumer/*` records that the GStreamer engine ([ext/gst](../gst/README.md))
runs, and it reads back only their `status` key. A switcher is not a separate extension: it is a way of operating
playout layers.

**Turning it on.** Playout and the engine are both off by default. Build the engine on the machine that shows the
pictures ([ext/gst](../gst/README.md#install)), then enable **GStreamer Engine** and **Playout** in the
Extensions panel. Without the engine, playout keeps its state but nothing reaches a screen.

**The engine node.** Playout drives one gst node, named by the document `config/playout/node` (`"video-a"`, `main`
unless set) and read when the backend starts. The engine's keys are `gst/<node>/…` on the bus; this document and the
code name them node-relative (`gst/producer/<id>`, `gst/status`), and `node.js` maps them at the backend's edge and in
the panels. Several nodes for one channel (1+1) are [not built](../../docs/MESH.md#11-output-nodes).

## Concepts

- **Channel** `channel/playout/<c>`: one mixed output with its format, `background` and `tally`. Deleting one purges
  `playout/<c>/**`. `main` (Program, 1920×1080, 60 fps, 48 kHz stereo, tally) is seeded from `config.channels`.
- **Layer** `playout/<c>/layer/<n>/*`: `n` is the z-order, from 1. A layer exists while any of its keys does. Its
  picture and its preloaded side live on two graph sides; the side the picture is on is in `…live.front`, so a backend
  restart rebuilds the same producers instead of re-plugging the layer. A restarted backend derives nothing before its
  saved keys are replayed (and, while an engine runs, before its `gst/status` is in, for at most 5 s): its first records
  are the ones the engine already runs, which it ignores, so a hub crash under a running engine changes nothing on air.
- **Producer**: what a layer plays, one object with a `type` and, as in CasparCG, an optional `transition`. A write to
  `…layer/<n>/producer` is a take. `…next` is preloaded behind it, and with `auto` it is taken when the clip on air ends.

  | `type` | Its fields |
  | --- | --- |
  | `color` | `color` |
  | `media` | `file`: a clip with the layer's own playhead (`paused`, `position`, `loop`, `speed`, `in`, `out`). A layer that follows a Media channel plays a `media` input instead |
  | `page` | `url`, and optionally `width`, `height`, `frameRate` |
  | `input` | `input`: the id of a shared input |
  | `route` | `channel`, and optionally `layer` or `background`: another part of playout, see [Routing](#routing) |

- **Input** `playout/input/<i>`: a live source opened once and shared by every channel. Its `kind` is a network
  `stream` ([Streams](#streams)), `aes67` ([AES67](#aes67)), `decklink` ([DeckLink](#decklink)), a capture `device`,
  a `screen` capture of a display or window, a `shader` ([Shaders](#shaders)), or a `page`, `media`, `color`, `text` or
  `custom` one ([Other inputs](#other-inputs)). `audio` is its gain (dB, at most +24) and its delay (ms).
  - It runs while a layer references it, while a WHEP viewer watches `input/<i>`, while lights take their colors from it
    ([Colors for lights](#colors-for-lights)), while its record says `always`, and all the time when it waits for a
    sender (an SRT listener).
  - `aspect` (width ÷ height) is a hint that lets the multiview contain the picture before the engine knows its size.
    The size of the live picture wins over it, and so does the capture mode of a device. `deviceMode` forces such a mode
    (`1920x1080@30`); the Inspector offers those the device reports.
- **Output** `playout/<c>/output/<o>`: a channel sent out, running while its `on` key is true. Its `kind` is a network
  `stream`, `decklink`, `record` (an MPEG-TS file) or `custom` (a `gst-launch` chain, both under
  [Recording and custom pipelines](#recording-and-custom-pipelines)), or a `screen`, the channel full screen on a monitor
  of the engine's machine ([Screen outputs](#screen-outputs)). What it encodes is set by `video.bitrate` (6000 kbit/s),
  `video.keyint` (a key frame every 60 frames) and `audio.bitrate` (128 kbit/s).
- **Status** `playout/input/<i>/status`, `playout/<c>/output/<o>/status`: derived from the record and its graph's
  `gst/*/status`. It is `connecting` or `starting` until the engine reports, then `live`, `idle` (a media input with
  nothing to play), `retry` or `error`, or `unavailable` with the `code` of the missing runtime (`ndi-runtime`,
  `decklink-runtime`, `text-runtime`, `screen-runtime`, `screen-capture-runtime`, `window-server`, `gl-runtime`, `monitor`). A change to a
  failure or back is the event `event/playout/input` (`lost`, `back`) or `event/playout/output` (`retrying`, `failed`,
  `connected`). An input that is
  not in use and an output that is off have no status. The panels read the engine itself from the agents'
  `ext/gst/<agent>` records (the most alive one) and from `gst/status`.

## Keys

Every key with its fields, ranges and defaults, every command and every event is in
[docs/reference/playout.md](../../docs/reference/playout.md). What it does not say:

- **Accepted, but without an effect yet:** `rotation` in a layer's `transform`, and the transition style `sting` (the
  engine cuts, with a warning in its log). They wait for [Mixer v2](#not-yet).
- **Ids.** Channels cannot be named `input` or `recording` (`reservedChannelIds` of the SDK guard). Inputs cannot be
  named `layer`, `output`, `master`, `masterMute`, `masterProcessor`, `live` or `stinger`, which would collide with a
  channel-level wildcard key. Input and output ids are 1 to 64 letters, digits, `-` and `_`; give an input a lower-case
  one, since a producer cannot name another. Graph ids use `=` as their separator. Layer numbers from 2000 up are
  refused to clients: stingers play there.
- **Writes.** Every client write is checked against its schema with the manifest's `$defs` resolved, then for what a
  schema cannot say: the ids, the fields per producer type, a route that would close a cycle. (The schema subset has no
  `oneOf`, so a producer is one object whose `type` enum names it, without a JSON `type` so that null is allowed.) A
  refused write gets an error reply to its `set/<key>` request, `invalid` with the reason in the message, or `not-found`
  for a channel that does not exist, and nothing is written. See `server/interface.js`.
- **Ownership.** Derived GST records are adopted and deleted only when their base spec has `owner: "playout"`. Another
  owner's channel and runtime records are left alone, and a desired key owned by someone else is reported with
  `code: owner` instead of overwritten.
- **`playout/@schema`** (a request): with `{ address, actions }` (the Rundown's `x-ui.remote`) it returns the producer
  editor for a layer's `producer` or `next` (only the fields of the type in the cue's value, the input and channel
  pickers filled) or the input record with the devices of `gst/devices`. With no address it returns the catalog
  `{ inputs, channels: [{ id, name, layers }], devices, media, producers }`.
- **`playout/@sources`** (a request, for a field with `x-ui.pick`): `{ q, limit }` → the channels and inputs by name or id,
  each with its [WHEP](#whep) target as the value.
- **Records** (`playout/@create` and `playout/@remove`): a channel, input or output is made and removed by the backend; panels pass
  only the operator's choice (a translated label, a kind, a channel preset, or an output page) and select the reply.
  `@create { type: "input", kind, name?, channel? (media), output? ({ extension, channel, url }) }`, `{ type: "output", channel,
  kind, name? }`, `{ type: "channel", name?, preset? ({ width, height }) }` → `{ id, key, record }`; the backend picks the id,
  order, free SRT port, manifest defaults, kind templates, capture device and page viewport (`server/records.js`).
  `@remove { type: "input" | "channel", id }` or `{ type: "output", channel, id }` removes it; an output's `on` goes with its
  record and the derive step removes its derived `status`. Their replies carry `undo`, so panels never write a record's lifecycle or
  a read-only status: `@restore` puts a removed record back with the keys it held (a channel its layers, outputs, master and labels),
  and taking back a creation or a restore is refused (`busy`) when the record or its keys changed since, or a layer took the input. The
  three are served once the saved records are loaded.

## Files

| File | What |
| --- | --- |
| `manifest.json` | the interface: properties, commands, events and streams, output, HTTP mount, cue items |
| `backend.js` | the wiring: channels, parameter checks, the layer machines, the derive step, tally, the media audio probe, commands, record lifecycle and `playout/@schema` |
| `server/interface.js` | pure: key parsing and id rules, producer checks, seeds, schema replies |
| `server/records.js` | pure: making and placing channels, inputs and outputs (ids, order, defaults, ports, device modes, page viewports) |
| `server/templates.js`, `pipelines.js` | pure: the ProducerSpec, ChannelSpec and ConsumerSpec builders and the encoder table; the `gst-launch` strings they share with the panels |
| `server/names.js`, `server/canon.js` | pure: the names of graphs and sources; a value as canonical JSON |
| `server/routes.js` | pure: route source names and the cycle check |
| `server/layers.js`, `server/master-fx.js` | pure: layer keys → the typed mixer runtime record, audio groups; the full-frame effects |
| `server/transport.js` | pure: a clip's or media input's transport → `gst/producer/<id>/transport` |
| `server/derive.js` | pure/stateful: the desired `gst/producer/*`, `gst/channel/*` and `gst/consumer/*` keys and the derived input and output statuses with their events |
| `server/layer.js` | pure: one layer state machine (take, mix, next, auto, fade, transport) |
| `server/stinger.js` | pure: the stinger record, its cut point and the take plan |
| `server/tally.js` | pure: `playout/<c>/live` and `playout/input/<i>/tally` |
| `server/samplers.js` | the records of other extensions that ask for colors of a picture (`playout.sampler`), as sampler specs |
| `isf.js`, `server/shaders.js`, `shaders/` | pure: an ISF shader as GLSL for the engine, its parameters as uniforms and as a form; the shader files and who changed them; the included shaders |
| `monitors.js` | pure: the monitors of the engine's machine, by number and by id |
| `server/whep.js` | pure/session: WHEP targets, the `wr=…` Consumer, the session table and the `/playout/whep` routes |
| `tracks.js`, `server/tracks.js`, `waveform.js` | recording by track: formats, file names and channels; its keys, the engine's spec and the commands; the waveform's frames, bars and picture |
| `stream-address.js`, `source-aspect.js` | pure: what a stream's address means; the shape of a source |
| `whep-client.js`, `preview.js` | the browser WHEP client (recvonly video and audio, DELETE, retry with backoff); the preview surface the `switcher` and `multiview` panels share |
| `picture.js` | the preview for a panel of another extension (`dmx.picture`): shows the source it is told and lists the others |
| `multiview.js`, `overlay.html` | the layouts, cell rects, labels and the overlay-page test; the transparent page with labels, tally borders, meters and the hub clock |
| `view.html` | the output page of a channel: a full-viewport muted autoplay video over WHEP |
| `easing.js`, `audio.js` | the 41 tween easings; the audio contract |
| `node.js` | the engine node from `config/playout/node`; maps node-relative `gst/…` keys to `gst/<node>/…` |
| `common.js`, `fields.js`, `engine-notice.js`, `selection.js` | what the panels share: the engine banner, status cells, remove action and record requests; editing one field in a table; the notice when the engine is not running or renders in software; the item selection |
| `panels/`, `inspect-item.js` | the panels; the Inspector's editor of an input, a channel, an output, a layer or a master |

## How it works

A layer write runs the state machine, the derive step writes the channel, producer and output graphs and the runtime
records of layers and master, the engine plays them, and the read-only records follow. The engine reads its three
primitives again after a restart; playout derives them again from its saved keys after a crash.

**The mixer** is `glvideomixer`. The engine translates the layer groups into the element's own pads (`xpos`, `ypos`,
`width`, `height`, `crop-*`, `alpha`, the blend pair and the two sides' `zorder`), so a layer's transform, opacity,
visibility, blend and transition act on the picture, and a transition's alpha follows the tween's easing
([ext/gst](../gst/README.md), "The channel mixer mapping").

**Sound.** When the engine reports the `stromdsp-*` elements, every audio side has gate → compressor → EQ → fader, and
the master has `stromdsp-broadcastprocessor` → `stromdsp-meter` (the stream `playout/<c>/@loudness`) → `level`. A neutral
strip, with everything off, changes no sound. The gains of layers and master are in the runtime records; a mute is a gain
of zero there, reached in 40 ms so that it does not click. A meter frame (`playout/<c>/@meter`, 25 a second) has four
bytes per element: the layers that have a producer or a `next`, ascending (`meteredLayers` in `audio.js`), then the
master. The broadcast processor adds 269 frames in `standard` mode at 48 kHz (5.60 ms; 133 frames in `low`), inside the
one-frame budget at 50p (20 ms). The Audio extension can take a channel's mix as a mixing desk
([ext/audio](../audio/README.md), "Playout as a desk"); it asks for the same keys as the panels here.

**A media file** is probed once with `gst-discoverer-1.0`, in this backend's files folder, else through its agent's
`/files`, which fetches a file that another agent holds. A silent clip gets a video-only graph, because an audio branch
would never preroll.

**Selection.** The panels operate, and the Inspector edits what is selected in them (`selection.js`). The selection
carries its channel, so the Inspector keeps editing a layer after the panel that picked it switches channels. A layer
picked in Layers and its strip in Audio are the same item: from Audio it opens on its sound sections, from Layers on its
picture sections. Above the settings stand the buttons, switches and levels that the manifest declares for the item
([Live controls](../../docs/extensions.md#live-controls)): an output's On, a layer's AUTO, CUT, Stop and Clear with its volume,
mute and blend, and for a clip its loop, speed and trim. They act on the item in the Inspector, whatever the Switcher is on.

**Previews.** The `switcher` shows two WHEP previews: the channel's mix (`<c>`) and the back side of the bus layer
(`<c>/<n>/next`). A preview releases its session when the tab is hidden, the backend is offline, the pane is too small or
the panel is unmounted. For a large program picture, open the registered `view` output (or any WHEP target) in the
shell's Web panel.

**AUTO and CUT in the Switcher** swap: they send the panel's transition explicitly with `swap: true`, and the panel gives
the bus layer `{ style: "mix", duration: 0.5, easing: "linear", swap: true }` when it has none. CUT still cuts, but the
explicit `swap` keeps the bus rule even when the staged producer carries an old take's transition. So the picture a take
replaces goes to preview, and its source keeps the green preview tally.

### Colors for lights

Another extension gets the colors of parts of a channel or an input with the contribution point `playout.sampler`:

```json
"playout.sampler": { "effect": { "address": "dmx/effect/{id}", "field": "colors", "on": "dmx/effect/{id}/live", "frames": "dmx/effect/{id}/@rgb" } }
```

- **`address`** names the records that ask, **`field`** the part of them with `{ source, frameRate?, fade?, tones?, areas }`: `source` is
  `<channel>` or `input/<input>`, as in a WHEP address, and `areas` are those of
  [a Sampler](../gst/README.md#samplers), which the frames on **`frames`** come from.
- **`on`** is the key that says whether they are wanted: `true`, a number above 0 or a record with `running: true`.
  Nothing runs for the others; without `on` they are always wanted.
- With **`tones`** above 0 each area gives its palette of that many tones and not its cells.
- An area with 0 `columns` or `rows` leaves its number of cells to the extension: `cells` in the record of `on` has one
  for every area.
- A source that does not exist gives no frames, and those of one that comes back go on by themselves.

### Multiview

Every input at a glance, and a click to switch. A multiview is a channel of its own, one picture that the engine composes:
input *n* is in cell *n*, in the order of the Inputs panel, and the picture follows the inputs as they are added, removed,
renamed and moved. The panel, `view.html?channel=<c>` and any output added in **Outputs** carry the same picture. While there
is none, the panel offers to make one.

A click stages the input on the channel and layer that the header names, a double-click cuts it. A red frame is program, a
green one preview. A take changes the producer, not the layer's `transform`: a layer that still carries a scale or a crop
is put right with **Reset target layer transform** in the options menu.

- **Layout.** **Auto** takes the smallest equal grid that holds every input (`2x2`, `3x3`, `4x4`), so another input never
  makes one of them the big one. The named layouts (those three, `1+4`, `1+5`, `2+8`) stay as they are, and a note counts
  the inputs that do not fit. The layout is in the channel's record, the same for every station and output.
- **The channel keeps itself.** A channel is a multiview when its record says `multiview` (`auto` or a layout), and
  `overlay` when names, tally and clock are in the picture. The backend compares its layers with the inputs before each
  derive and writes only what differs, so the cells that stay where they are run on untouched, with no panel open too.
  Layers 1 to 17 of such a channel belong to it: what somebody else puts there is replaced.
  `playout/@command/multiview` makes one or changes the one there is; `channel`, `layout` (`auto`) and `overlay` (on) are
  optional. It refuses a channel that feeds the tally: that is a program. To be rid of a multiview, remove its channel.
- **Overlay.** Layer 17 carries the transparent `overlay.html?channel=<c>`: a labelled box per visible cell, red and green
  borders from `playout/input/*/tally`, the meters from `playout/<c>/@meter`, and the hub clock. It is above the cells and
  below the switcher's keys (20, 30), its black (1000) and the stinger layer 2000. The page needs the engine's browser
  source (`gst/status` field `browser` is `cef`); without it the panel draws the names and borders over the picture itself.

### Master FX

The channel graph carries the post-mix `glshader` `vfx` (after the mixer, before `gldownload` and the queue), and every
sync writes its complete `fx` group: `none`, or the take's effect, `startedAt` and duration for a timed take, or the
fader's progress for a manual one. The eleven effects are `transition.style` values: `glitch`, `flash`, `whipLeft`,
`whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative` and `ripple`. The mixer pads run the effect's base
transition underneath: a crossfade for `flash`, `negative` and `ripple`, a push for the whips, and a `delayed-cut` (at the
peak of the envelope) for the others. The shader animates itself on the branch's PTS. `derive.js` picks the effect of the
highest live layer, and a finished effect resets the group to `none`. The shader and its reference frames are in
[ext/gst](../gst/README.md).

### Stingers

`playout/<c>/stinger` is a saved preset: a clip, an optional cut point and mix, the program layer (10 by default) and the
producer the program cuts to (`beneath`, or null for the layer's own `next`, taken with `play`).
`playout/@command/stinger` (the first channel by order, unless one is named):

1. checks the clip under the files folder, or asks this agent's `/files` when another agent has it;
2. plays it as a `media` producer on the reserved top layer 2000, and stages `beneath` as the program layer's `next`, so
   that its graph preloads;
3. waits for the clip's live record and replies once the clip is on air. The engine reports the clip's duration, so the
   cut is scheduled at `startedAt + cutPoint` (the middle of the clip when the record has none) and the clear at
   `startedAt + durationMs`. A `mix` is a `transition` tween with `startedAt` at the cut point, so the engine plays it on
   the clip's clock; a cut is applied on the next engine frame.

`stop` or `clear` on the stinger or the program layer, or a take on either, cancels the pending cut and clears the clip; a
new command replaces the old one, which answers `busy`. The outcome is `event/playout/stinger` (`played`, `cancelled` or
`failed`). A channel without a preset is refused (`not-found`). A missing file, or a clip whose length the engine cannot
tell within 4.5 s, fails the command and emits `failed`; the program is not touched, and no clip is left on air. A
track-matte clip is a whole picture until the mixer has a `sting` transition. A backend restart clears a stinger layer that
the startup replay restored after two seconds instead of resuming the cut.

### WHEP

The hub mount `/playout/whep` is served from `ext/playout/@http` (the `sdk/node/ext-http.js` router). `POST
/playout/whep/<target>` takes an SDP offer and answers 201 with the answer and a `location`; `DELETE
/playout/whep/session/<id>` releases it. The targets:

- `<c>`: the channel's mix, by its id or its display name in any case, so `view.html?channel=main` finds the channel named
  Main;
- `<c>/<n>` and `<c>/<n>/next`: a layer's picture (the machine's front side) and its back side. The target keeps the side
  it resolved when the session opened: a take swaps the sides, so such a preview needs a reconnect to follow the new
  front, and reopening it soon does not help, since the same graph is reused;
- `input/<i>`: an input.

A target ensures `gst/consumer/wr=<target>` (with `_` for `/`): intersrc → conversion → H.264 → h264parse → baseline caps
(constrained-baseline but for VideoToolbox) → rtph264pay → `tee t`, plus Opus → rtpopuspay → `tee ta`. The encoder is
VideoToolbox on macOS (`vtenc_h264_hw`, fed NV12 converted on the GPU), elsewhere x264enc when it is installed, the
platform table's encoder otherwise, after `videoconvert`. It then waits for the engine's consumer status and calls
`gst/@webrtc/offer`. The session table lives in the backend; the graph is removed 10 s after its last session ends, and
a stale `wr` graph of a previous run is swept at startup. A viewer that crashed sends no `DELETE`: its session ends when the
engine gives it up and its token goes ([ext/gst](../gst/README.md#webrtc-whep)), so the encoding, and an input that only it
watched, stop about 40 s after the crash. The derive step does not adopt or delete `wr` keys.

`view.html?channel=<c>` plays the channel with `whep-client.js`, which waits for ICE gathering so that the offer carries its
host candidates; `?target=` takes any target instead. `&audio=1` plays its sound (the page is muted otherwise), and
`&latency=low` (or `=<ms>`) sets the receivers' jitter buffer target instead of the browser's adaptive one.

The OGraf graphic **Live video** shows a channel or an input among other graphics ([ext/ograf](../ograf/README.md#graphics)).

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

**Cycles.** A write is refused when its route reads its own channel's output or its own layer, or closes a loop through
other routes. Derive also cuts a cycle that reaches the store another way (an initial replay or a raw KV write), reports it
as `event/playout/error` (`code: cycle`, the layer as its address) and keeps the rest of the channel.

**Tally** resolves routes recursively, with the same visited set, so a PiP composition channel of two input layers routed
into `main` layer 10 puts both inputs on program of `main`. Only `tally: true` channels feed `playout/input/<i>/tally`.

**Limits.** A route carries no audio (a routed clip is silent until its routing layer gets sound another way). A layer
route reads a layer's producer graph, so a layer whose producer is a `color` (inside its channel's mixer), an `input`
(`in=`, not `ly=`) or another `route` must be routed as a whole channel.

## Streams

Every network source is one kind of input, `stream`, and every network destination one kind of output, `stream`, with one
address, `uri`. Its scheme chooses the protocol, and with it which of the record's other fields count; the Inspector shows
only those. The host says who opens the connection: `0.0.0.0` (or none) is this machine, which waits; any other is called.
Changing the address is all it takes to swap an SRT feed for a camera or an NDI source: layers, tally and the multiview
refer to the input's id. `stream-address.js` reads the address for the panels and the backend alike.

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

`stream` (`audio_video`, `video`, `audio`) leaves out one branch of any of them, and of a recording. An SRT address with
`mode` `auto` (the default) listens when its host is this machine's (`0.0.0.0`, `[::]` or none) and calls otherwise;
another `mode` in the record wins over `?mode=` in the address, as the other SRT fields do.

## SRT and RTMP

SRT is the network output that has to survive a real LAN: a remote encoder restarted, a switch rebooted, a
listener that is not there yet. The output record's options map to `srtsink` (and to `srtsrc` through its URI
for inputs) as follows. Values equal to the element's default are left out of the URI, so the graph spec stays
small and a diff only carries what the operator changed.

| Record field | Element property / URI key | Default | Meaning |
| --- | --- | --- | --- |
| `uri` | `srtsink.uri` | — | `srt://host:port[?key=value]`; validated before it reaches the element |
| `mode` | `?mode=` | by the host | `caller`, `listener` or `rendezvous` (the element's enum) |
| `latency` | `?latency=` | 0.125 (an input 0.2) | minimum latency: in seconds in the record, in ms in the address |
| `passphrase` | `?passphrase=` | none | SRT AES; libsrt takes 10–79 characters |
| `pbkeylen` | `?pbkeylen=` | none (`0`) | AES key length: 16, 24 or 32 bytes |
| `autoReconnect` | `auto-reconnect` | `true` | a calling sink reconnects by itself; off leaves a failure to the graph retry |
| `waitForConnection` | `wait-for-connection` | `false` for a listener, `true` for a caller | a listener drops while nobody calls; on, it blocks instead |
| — | `?streamid=`, `?mss=`, `?maxbw=`, `?localport=`, … | — | libsrt's socket options stay in the URI, validated |

**The URI.** `parseSrtUri` (`server/templates.js`) checks the scheme, the host and the port, then every query key
against the ones `gst_srt_object_set_uri` understands in GStreamer 1.28.9 and its value against the type the
key takes. A bare key (`?latency`) is refused: GStreamer's SRT elements crash the process on one (the upstream
bug `srt_uri_check.rs` guards). A non-numeric `latency` is refused too, as are an unknown key, a passphrase outside
10–79 characters and a `pbkeylen` that is not 16, 24 or 32. A host is required except for a listener, which may bind
every interface (`srt://:9000?mode=listener`); a port is always required. The record's fields win over the same option in
the URI, and the four connection options (`mode`, `latency`, `passphrase`, `pbkeylen`) are normalized back into the URI.
They have to be: `srtsink`'s URI handler resets every connection option the URI does not name, and the engine sets an
element's properties alphabetically, so a `passphrase` property would be wiped by the `uri` property that comes after it.
`auto-reconnect` and `wait-for-connection` are the two that stay properties (the URI does not carry them).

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
than a continuous one.

**Inputs.** Streams other than RTSP and NDI run inside `fallbacksrc`: no data for 2 s plus the latency
switches to its dummy stream (black and silence), it restarts the source 2 s later and never gives up
(`retry-timeout` is about 104 days, effectively forever), so a sender that drops is waited for, not lost.
RTSP is `rtspsrc` plus a `decodebin` on each RTP stream, with no fallback picture: the engine's retry
(2/5/10 s) reconnects it, and the channel mixer holds the last frame it had until then.

### Testing SRT against a local listener

Two `gst-launch-1.0` windows on one machine (any spare UDP port; here 9000):

```bash
# the receiver: an SRT listener that writes what it gets
gst-launch-1.0 -q srtsrc uri='srt://:9000?mode=listener&latency=200' ! filesink location=/tmp/out.ts

# the hub: a stream output with uri srt://127.0.0.1:9000, latency 0.2, then .on = true
```

The output status turns `live` and `/tmp/out.ts` grows. Kill the receiver with Ctrl-C and start it again:
the caller reconnects by itself, and the file grows again within 5 s (the sink retries its connect every
~3 s; measured 3.2 s in `playout-srt-workflow.test.mjs`, which does this against a scratch hub). For a passphrase test
add `passphrase` to the record (10 or more characters) and `?passphrase=…` to the receiver's URI; a wrong passphrase on
either side never connects and never crashes the hub.

**RTMP has not been tested against a server**: without one, the output reaches `retry` and the graph is rebuilt as
above. To test it, run a local server (MediaMTX or nginx with `nginx-rtmp`) and point an output at
`rtmp://127.0.0.1/live/stream`; the FLV header is written on each retry.

## Other inputs

- **Screen** (`kind: "screen"`): captures a display of the engine's machine or, where the platform's GStreamer source
  supports it, one window. It is video only (a layer gets silence).
  - `display` names the monitor as it does for a [screen output](#screen-outputs). While that monitor is not connected
    the input is `unavailable` with `code: "monitor"`: it never captures another one. Only macOS lists its monitors; on
    Windows `display` is `d3d11screencapturesrc`'s `monitor-index`. Linux/X11 captures the whole X display, so leave `display` 0 and crop
    it with the region.
  - `window` captures one window instead of a display: a window handle (HWND, decimal or `0x` hex) on Windows
    (`d3d11screencapturesrc capture-api=wgc window-handle=…`), or an X11 window id or title on Linux (`ximagesrc
    xid=…`/`xname=…`). macOS's `avfvideosrc` captures a display only: `window` there fails with `unsupported`, so
    capture the display and crop it with the region. A window and a region cannot be combined.
  - `regionX`, `regionY`, `regionWidth`, `regionHeight` crop the display; 0 width and height mean the whole display.
    Coordinates are screen pixels, which are points on a Retina macOS display (as `gst/status#display.screens`
    reports them).
  - `cursor` draws the pointer (true by default); `frameRate` sets the capture rate (60 by default).
  - The sources are `avfvideosrc capture-screen=true` on macOS, `d3d11screencapturesrc` on Windows and `ximagesrc`
    on Linux/X11. A missing source is `unavailable` with `code: "screen-capture-runtime"`; the engine reports the
    three factories in `gst/status#elements` and its platform in `gst/status#platform`. macOS asks for Screen
    Recording permission the first time the engine captures (System Settings → Privacy & Security → Screen
    Recording). Wayland's portal/PipeWire path is not built: use an X11 session or XWayland (`DISPLAY`).
- **Page** (`kind: "page"`, `pageUrl`, and a `width`, `height` and `frameRate` for its viewport). The engine runs it
  through `pagesrc`, the same page source as a page producer, with the page's alpha and its sound
  ([ext/gst](../gst/README.md), "Web pages"). It needs `gst-page` installed once per engine machine; without
  it the input is an error (`no-browser`). A relative URL loads from the engine's own agent (`gst/<node>/status#httpUrl`),
  so the engine's machine renders it, else from playout's agent. The Add menu lists the other extensions' output pages
  under **From output page**; an OGraf renderer picked there comes with its channel's format.
- **Media** (`kind: "media"`, `channel`) follows a channel of the Media extension: it reads `media/<channel>/live` for the
  file, the playhead, pause and loop, so the multiview and the switcher show the same playhead as the Player. The
  graph is `uridecodebin3` → `in=<i>=v|a`, and the live record also becomes the input producer's transport
  (`gst/producer/in=<i>/transport`), so the engine seeks with the channel, holds the last frame at the end, or loops while
  the channel's `loop` is on.
  - A **still image** has no transport: `imagefreeze` turns its one decoded frame into a live stream, so a viewer that
    connects later still gets the picture. A blanked still shows black.
  - An **audio file** (MP3) decodes its sound into `in=<i>=a` and publishes a black picture on `in=<i>=v`, so a layer and
    the multiview still connect while the transport drives the playhead. A silent clip or still publishes silence, because a
    layer always looks for its audio branch.
  - The channel's `stream` applies: **Video only** publishes silence, **Audio only** a black picture like an audio file. A change starts the
    producer anew at the playhead. (A layer that plays a file of its own has Mute, and opacity 0, for the same.)
  - The sound reaches the channel through the layer's strip and volume; the media channel's own `volume` is not applied.
- **Color** (`kind: "color"`, `color` `#RRGGBB[AA]`): a named solid color for slates and backgrounds, and a cheap way to
  fill a cell or a layer without a capture. The graph is a live `videotestsrc pattern=solid-color` in a 16:9 frame at the
  record's `frameRate` (60 by default), plus silence at `in=<i>=a`.
- **Text** (`kind: "text"`): a text card of plain `text` (line breaks kept), a Pango `font` (`Sans Bold 72` by default),
  `align` (`left`, `center` or `right`, `center` by default) and `color` (white by default), in the record's
  `width`×`height` frame at its `frameRate`. The graph is `dataurisrc` (the text as a Pango-markup `data:` URI) →
  `text/x-raw,format=pango-markup` → `textrender` → `video/x-raw,format=ARGB` → `imagefreeze is-live=true`, so the one
  rendered frame becomes a live stream. The frame is transparent and textrender draws its own dark outline, so a layer
  composites the text over the layers below; the text sits along the bottom of the frame, and the layer's transform places
  it. It has no sound (a layer gets silence). Editing any field replaces the producer, so a text change is a take.
- **Custom** (`kind: "custom"`, `pipeline`): a `gst-launch` bin description, see
  [Recording and custom pipelines](#recording-and-custom-pipelines).

- **Shader** (`kind: "shader"`): a moving picture computed on the GPU, see [Shaders](#shaders).

**Invalid options** are refused at the write (`invalid`, with the problem named; `writeProblem` in `server/interface.js`)
and nothing is written. A record that is already stored (from an older build, or written by a foreign client) fails only
its own graph: its status carries the message and state `error`.

## Shaders

An input of the kind `shader` draws its picture on the GPU of the engine's machine from an
[ISF](https://isf.video) file: backgrounds, patterns and light effects that never end and need no video file. Three are
included (`flow.fs`, `beams.fs` and `stripes.fs`). Put your own in `files/playout/shaders/` or upload them in the Inspector; the
extensions are `.fs`, `.frag` and `.isf`.

- **Parameters.** The Inspector shows the parameters that the file declares, and the record keeps their values in `params`.
  A new value shows in the next frame and the motion goes on. A value that the file does not declare, or that does not
  fit, is ignored and the file's own default is used.
- **What works:** shaders that only compute, in one pass, with parameters of the types `float`, `bool`, `long`, `color`
  and `point2D`, and `TIME`, `TIMEDELTA`, `FRAMEINDEX`, `DATE`, `RENDERSIZE`, `isf_FragNormCoord` and `gl_FragCoord`.
- **What does not:** filters and transitions (an `image` parameter), shaders that react to sound (`audio`, `audioFFT`),
  several or persistent passes, and imported pictures. Such an input is an error that names the reason. An `event`
  parameter stays off and has no control.
- **The motion starts again** when the file, `width`, `height` or `frameRate` changes, because the graph is built anew. Saving
  over a file that is on air does this too, so edit a copy during a show.
- **The cost** grows with `width` × `height` × `frameRate`, and some shaders from the internet are too heavy for a small GPU. Every
  channel waits for the same GPU, so try a new shader before the show, and lower its size first: a layer scales the picture.
- **Transparency** in the shader's alpha is kept, so the layers below show through. There is no sound.
- **Linux on OpenGL ES** (a Raspberry Pi, some Intel drivers) has a stricter compiler: a file that works on a desktop can
  fail there, for example on `1` where `1.0` is meant. The input's error then has the line of the file.
- Without GStreamer's OpenGL plugin the input is `unavailable` with `code: "gl-runtime"`.

`isf.js` turns the file into GLSL and `server/shaders.js` reads it. Derive writes the graph without the values, and the values into
`gst/producer/in=<i>/uniforms` ([ext/gst](../gst/README.md#shaders)), so a slider never rebuilds the graph.

## AES67

AES67 is linear PCM audio over RTP: L16 or L24, 44.1/48/96 kHz, one to 32 channels and typically 1 ms packets
over multicast UDP. It has its own input kind `aes67`, because a `stream` of kind `udp://` is MPEG-TS and expects a
picture as well as sound. The record's fields are those of the sender's SDP:

| Field | From the SDP | Meaning |
| --- | --- | --- |
| `address` | `c=` | destination IPv4 address: the multicast group (e.g. `239.69.1.1`), or `0.0.0.0` to receive unicast on the port; default `239.69.1.1` |
| `port` | `m=audio <port>` | UDP port; default 5004 |
| `encoding` | `a=rtpmap:<pt> L16/L24` | `L16` or `L24` (24-bit by default) |
| `channels` | `a=rtpmap:<pt> L24/48000/<ch>` | 1 to 32; default 2 |
| `sampleRate` | `a=rtpmap:<pt> L24/<rate>/<ch>` | `44100`, `48000` or `96000`; default 48000 |
| `payload` | `a=rtpmap:<pt>` | RTP payload type 96 to 127; default 96 |
| `latency` | | RTP jitter buffer in seconds; default 0.01 |
| `multicastIface` | | network interface(s) to join the multicast group on (`en0`, `eth0`, comma-separated); empty lets the OS choose |

The graph is one audio-only Producer: `udpsrc` (address, port, interface and the RTP caps from the fields) →
`rtpjitterbuffer latency=<latency> mode=slave drop-on-latency=true` → `rtpL16depay` or `rtpL24depay`. The producer
publishes black video to `in=<i>=v` and the audio to `in=<i>=a`; its `audio_channels` is the stream's `channels`, so
a Channel with the same `audioChannels` keeps the channels apart, while a stereo channel mixes them down. The audio
tail resamples 44.1/96 kHz to the engine's 48 kHz. `latency` should cover the network's jitter: 5–20 ms is a live
starting point; the default 200 ms of a raw RTP jitter buffer would delay the room too much. `drop-on-latency=true`
keeps a late packet from letting latency grow.

- **Discovery is manual.** GStreamer has no SAP listener; read the stream's SDP from the sender's management tool
  (Dante Controller, RAVENNA, Q-SYS…) and enter its fields once. The `aes67` input kind does not parse SDP or join
  SAP announcements.
- **Clocking.** `mode=slave` follows the sender's timing by packet arrival; GStreamer does not run PTP. A machine
  that shares a PTP grandmaster with cameras and other audio devices can be locked at the OS level; otherwise the
  jitter buffer absorbs drift.
- **Runtime.** The elements are GStreamer's `rtp` plugin (`gst-plugins-good`), reported in `gst/status#elements`.
  Without them the record is `unavailable` with `code: "aes67-runtime"`, and the add menu marks AES67 *Not on <node>*.

## NDI

NDI is the LAN video and audio transport of the GStreamer NDI plugin (`gst-plugin-ndi`, part of gst-plugins-bad
when it is built against the NDI SDK): `ndisrc`, `ndisrcdemux`, `ndisinkcombiner` and `ndisink`. The recipe is
Strom's `blocks/builtin/ndi.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec`; no Strom code
or types are used.

**Runtime.** NDI is optional and never bundled. The machine needs the NDI runtime from Vizrt (NDI Tools or the
NDI SDK) **and** a GStreamer build with the plugin. Check the plugin with `gst-inspect-1.0 ndisrc`; a missing
factory is reported in `gst/status` field `elements`.

| Platform | Install |
| --- | --- |
| macOS | NDI Tools (runtime) and `brew install gstreamer`; Homebrew's 1.28 build includes `ndisrc` here. `gst-inspect-1.0 ndisrc` confirms it. |
| Windows | NDI Tools plus the GStreamer MSVC runtime/devel MSIs built with the NDI SDK; `gst-inspect-1.0 ndisrc`. |
| Linux | the NDI SDK for Linux, then a gst-plugins-bad built with it (distribution packages often omit NDI). |

NDI finds senders by mDNS on the LAN. On a network that blocks multicast, the input's address names the sender's
address instead of its name (`ndi://192.168.1.20:5961`, the element's `url-address`). NDI bandwidth modes are `-10`
(metadata only), `10` (audio only) and `100` (highest); the record's `bandwidth` accepts any integer in that
range and defaults to 100.

**Graphs.** An input is `ndisrc` (name or address, bandwidth, `timeout` 5000 ms, `connect-timeout` 10000 ms) →
`ndisrcdemux`; its `video` and `audio` pads are converted into intersink `in=<i>=v|a`. An output is raw video
(`intersrc ch=<c>=v` → `videoconvert`) and F32LE interleaved audio (`audioconvert` → `audioresample` →
capsfilter) into `ndisinkcombiner`, then `ndisink` (`ndi-name`, `async=false`); no H.264 encoder. `video` and
`audio` skip the combiner and feed `ndisink` directly.

**Reconnect.** There is no fallback picture (as with RTSP): `ndisrc` reports its receive timeout, the engine
reports the graph error and rebuilds it after 2, 5, then 10 s, and the channel mixer holds its last frame
until the sender returns. A sender that restarts under the same name is picked up by the rebuilt graph.

**Unavailable.** When `gst/status` field `elements` does not report `ndisrc`/`ndisrcdemux` (input) or `ndisink` (output,
with `ndisinkcombiner` when it carries both picture and sound), the builder refuses the graph with `GraphError` code
`unavailable`, the record's status becomes `unavailable` with `code: "ndi-runtime"`, and `event/playout/error` carries the
same code, the missing factory and what to install. No graph is written; the rest of the channel keeps running.
The add menus mark DeckLink and Text (Inputs) and DeckLink and Screen (Outputs) as *Not on <node>* when the node playout
drives reports their factories missing (`pipelines.js` `RUNTIME_FACTORIES`); they can still be added.
A plugin that is installed but cannot load the NDI SDK at runtime is the element's own error
(`Failed loading NDI SDK`): the status is `retry` with that message, the channel keeps running, and no graph
crashes.

## DeckLink

DeckLink is Blackmagic's SDI/HDMI facility I/O through gst-plugins-bad's `decklinkvideosrc`,
`decklinkvideosink`, `decklinkaudiosrc` and `decklinkaudiosink`. The recipe is Strom's
`blocks/builtin/decklink.rs` (commit b06d0a9), rewritten against the engine's `ProducerSpec` and
`ConsumerSpec`.

**Driver.** The card needs Blackmagic Desktop Video on macOS, Windows and Linux, and a GStreamer build with the
DeckLink plugin. Check it with `gst-inspect-1.0 decklinkvideosrc`. The record is `unavailable` with
`code: "decklink-runtime"`, as for NDI, without the plugin, and when `gst/devices` has entries but none is a DeckLink card
matching `deviceNumber` (an empty list means the device monitor has not reported yet). A card that is present at build time
and then loses signal or disappears is the element's own error, so the graph goes to `retry` (the engine rebuilds it after
2, 5, then 10 s) with the card's message.

| Record | Field | Meaning |
| --- | --- | --- |
| input, output | `deviceNumber` | the card index, 0-based (default 0) |
| input, output | `decklinkMode` | a `GstDecklinkModes` nick (`auto`, `ntsc`, `pal`, `1080i50`, `1080p25`, `2160p5994`, …); default `auto` for an input, `1080p30` for an output |
| input, output | `videoFormat` | `auto`, `8bit-yuv`, `10bit-yuv`, `8bit-argb`, `8bit-bgra` or `10bit-rgb` (default `auto`) |
| input | `connection` | video connector: `auto`, `sdi`, `hdmi`, `optical-sdi`, `component`, `composite`, `svideo`; audio uses embedded for SDI/HDMI/optical and auto otherwise |
| input, output | `audioChannels` | 2, 8 or 16 at 48 kHz (default 2) |
| output | `keyer` | `off`, `internal` or `external` → the sink's `keyer-mode` (fill+key) |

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

**Status.** A DeckLink input's or output's status carries `device` and `mode` in addition to `state`, `since` and
`error`, so an operator sees which card and mode the graph runs on. An audio-only output reports the filler
mode `1080p30` it actually runs.

## Recording by track

The **Tracks** panel records every channel of an audio device to a file of its own, and shows the waveform of each while
it comes in. A mixing desk connected by USB is such a device. No playout channel takes part.

- **The device** is open while the panel is visible, so a silent microphone or a clipping one shows before the recording
  begins. Grey is heard, red is recorded, yellow reached full scale. The picture is up to a third of a second behind the
  sound.
- **What is recorded** (which channels, which pairs as stereo) is chosen before the recording begins; a name given later
  goes to the next one.
- **Format.** An hour of 48 channels at 48 kHz takes:

  | Format | An hour | |
  | --- | --- | --- |
  | WAV 24, 16 bit, 32 bit float | 25, 17, 33 GB | opens everywhere |
  | FLAC 24, 16 bit | about 14, 6 GB | the same sound in less space; not every audio workstation reads it |
  | Opus 64, 96, 128 kb/s | 1.4, 2.1, 2.8 GB | for listening back |
  | AAC 128, 192, 256 kb/s | 2.8, 4.1, 5.5 GB | for listening back, plays on every phone |

  A desk sends 24 bits, so 24 bit keeps everything. A WAV longer than 4 GB (a stereo pair after four hours) is an RF64,
  which not every program opens.
- **The files** are in the Library, in **Media** › `recordings`, a folder for each recording named by date and time
  (`files/ograf/media/recordings/…`), with names such as `01 Kick.flac` and `05-06 Keys.flac`. `recording.json` beside
  them holds the rate, the tracks, the start and end in show time (`startedAt`, `endedAt`), the frames and how many were
  lost. The engine records to a local staging folder outside the files folder and, once they are closed, uploads every track
  through the hub's `/files` API and `recording.json` last; the hub announces them as ordinary file uploads, so Media and
  every other library follow them without anyone forging an event.
- **Panels, tabs and browsers have nothing to do with the recording:** they may all be closed. When the device is
  unplugged, or the computer or the hub restarts, the files so far are whole, and the recording goes on by itself in a
  folder `… (2)`, except when the hub was away for more than ten minutes. It ends by itself only when a file cannot be
  written or the disk is nearly full, and says so.
- **On a Mac,** the program that started Studio needs the permission for the microphone (System Settings, Privacy &
  Security, Microphone), also for a desk. Without it, macOS gives silence and no error: all waveforms are flat lines.

**The engine records, the backend says what.** A recording is one spec, `gst/capture/tracks` ([ext/gst](../gst/README.md),
"Captures"), written while a visible panel holds `playout/@watchtracks/<view>` or something is recorded. Node touches no
sound.

**The waveform costs next to nothing.** The engine takes the loudest sample of every tenth of a second, a byte per
channel, and sends them on `playout/@waveform` five times a second: half a kilobyte a second for 48 channels. A request on
the same key gets what was before, already in as many bars as the picture has. The panel moves its picture by a copy and
draws only the new bars, for the rows in view. Measured on an Apple laptop with 48 channels of noise at 48 kHz: the engine
took 4 % of a core while only looked at, 15 % recording FLAC, 36 % Opus and 68 % AAC, with 108, 119 and 205 MB in all; the
page's main thread about 1 %. A playout channel is mixed all the time, also an empty one, for another 10 %: delete the
channels on a machine that only records.

**Checked** on 2026-12-28 with a WING by USB (48 channels, 48 kHz): a tone of its own on every channel, sent back inside the desk
and recorded as WAV and FLAC, 24 bit, 15 to 40 s. Every sample of every track was right, all tracks were in step and nothing was
lost. The engine took about 15 % of a core for WAV. An X32's USB card is listed with its 32 channels.

The cable pulled while it recorded: noticed after 3 s, the 48 files up to then were whole and equally long, and after it was
plugged in again the recording went on by itself in `… (2)`.

**Not verified:** a recording longer than a minute.

Cameras are not recorded this way yet: a recording has only the tracks of one audio device.

## Recording and custom pipelines

A `record` output writes the encoded program to an MPEG-TS file: H.264 + AAC → `mpegtsmux alignment=7` →
`filesink`. Its `file` field is a path under the files root; an absolute path, `..`, an empty segment and a hidden one are
refused. The engine writes the file under its own files folder (`studio-file:`, see [ext/gst](../gst/README.md), "Files"),
so a recording is made on the engine's machine. Under a namespace (`shared/…`, or an extension's folder) it is in the
library: every agent lists it and serves it while that machine is up, and agents keep a copy when `config/files` has them
pull its folder ([docs/MESH.md](../../docs/MESH.md), "Files"). A path outside any namespace (`record-main.ts`) is written
but never listed or served. The default path the Outputs panel creates is `shared/recordings/<output id>.ts`, so two
recordings do not share a file.

A `custom` output is the operator's own chain, with the same `in_v` / `in_a` entry elements every Consumer
uses; the engine links the channel's video and audio into them, those of the two that `stream` selects.
A `custom` input is the same idea for a Producer: its `pipeline` is a `gst-launch` bin description without
the output tails, and `hasVideo` (on unless false) and `hasAudio` (off unless true) say what it carries: the engine fills
the other with live black or silence. The engine runs no other graphs: a missing `pipeline` is refused at the write, and a
broken chain is reported on the record's status like any other graph error.

## Screen outputs

A `screen` output shows its channel on one of the monitors of the engine's machine: a `gst/consumer` of type `screen`,
which the engine draws with `glimagesink` into a window it places itself ([ext/gst](../gst/README.md), "Screen windows").
No browser and no encoder are involved. The record is
`{ name, kind: 'screen', display?, screenMode?, width?, height?, sound? }`:

- `display`: the monitor, by the `id` the engine's `gst/status` field `display.screens` gives it. The id stays with the
  monitor when others are added, unplugged or arranged anew. A number (0 is the leftmost) is accepted too, and playout
  replaces it with the id of the monitor that has that place at the time. Three things to know at a venue:
  - **A monitor that is unplugged takes its output with it.** The output is `retry` ("the monitor … is not connected") and
    opens again when the monitor is back; the picture never jumps to the operator's screen.
  - **Another projector is another monitor**, also on the same cable, and so is every monitor of another machine: after
    moving a show, pick the monitors again.
  - macOS tells two monitors of one model apart by their serial numbers. Some report none; those may trade places when
    their cables do.
- `screenMode`: `fullscreen` (the default: a borderless window over the whole monitor, above the menu bar) or
  `window` (a titled `width`×`height` window, 1280×720 by default, centred on the monitor).
- `sound`: also play the channel's mix on the machine's default audio device (`stream: audio_video`). Without
  sound the picture is shown as the channel mixes it (the sink is not clock-synced, the lowest latency); with
  sound both sinks are synced for lip-sync, about 200 ms later.

Turning the output on (in the Outputs panel or the Inspector) opens the window and turning it off closes it; a changed record replaces the window.
Closing a titled window by hand only hides it, and the output stays `live`. Without a window server (the
engine is not in a desktop session) the output is `unavailable` with `code: "window-server"`, and without
`glimagesink` (with sound also `autoaudiosink`) with `code: "screen-runtime"`.

## Tests

In `test/`, each named `playout-<name>.test.mjs`:

- **Pure:** `layer`, `layers`, `derive`, `tally`, `templates` (graphs, settings and the unavailable paths of every kind),
  `master-fx`, `multiview`, `stinger`, `screens`, `shader`, `whep`, `audio`, `canon`, `source-aspect`, `tracks-lib`, `manifest`; and
  `easing.test.mjs`. `backend` runs the backend on a fake KV.
- **With a scratch hub and the engine:** `workflow` (color, groups, loudness, meters, a media input following a clip, a
  PNG still, an MP3), `shader-workflow` (a shader input follows its parameters and its file), `aes67-workflow` (an 8-channel AES67 input through a channel into a WAV),
  `stinger-workflow` (the cut on the clip's clock, a cancellation), `srt-workflow` (a caller survives a
  listener's restart, bad URIs, passphrases, the RTMP retry), `survive` (a take 200 ms before a hub crash stays on air),
  `tracks` (a recording with the panel, on a device made of tones). Build the engine first; they are skipped without it.
- **With a browser:** `whep-browser`, which needs the engine too (`view.html` plays, a still has a picture at `input/<i>`,
  DELETE closes the session, the graph goes after 10 s, and also when the viewer crashed). Without an engine: `preview`, `colors`, `multiview-panel`,
  `io-panels` (also an OGraf renderer added as a page input), `shader-panel`, `audio-panel`, `panels` and `auto-tally`.
- **With hardware:** `io-hardware` runs real NDI and DeckLink pipelines (NDI: a sender and a receiver in one
  `gst-launch-1.0`; DeckLink: video and audio out, capture in) only with `PLAYOUT_IO_HARDWARE=1`, and otherwise skips,
  naming what is missing.

## Not yet

- **Mixer v2:** a `sting` transition (an overlay clip with a matte, inside one layer's take), rotation, keys, levels,
  perspective, clip and the extended blend set. Until then a stinger is a compound take (see [Stingers](#stingers)): a
  classic clip on the reserved layer 2000 with the program cut beneath it on the clip's clock. Mask-only clips wait for
  `sting`.
- **Output stats:** kbps and drops in an output's status.
- **GPU zero-copy** interop between pipelines (IOSurface/Metal, D3D12, dmabuf/Vulkan), **shared encodes**
  across outputs and 4K performance.
- **Page inputs with strict network access:** today a page may load whatever it asks for.
- **WHEP through `whepserversink`:** worth a timeboxed comparison with the hand-rolled `webrtcbin` path
  ([ext/gst](../gst/README.md)); keep one path.
- **Packaging:** releases carry the engine for Apple Silicon only. The other platforms need builds on CI's native runners,
  and every one a bundled relocatable GStreamer runtime; today `make -C ext/gst/engine check` prints the command that
  installs a missing dependency.
