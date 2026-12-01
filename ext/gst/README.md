# gst — the GStreamer engine

The GStreamer engine of the playout server. Since GST.md it is three domain primitives, each one or more
isolated `gst::Pipeline`s on one shared `SystemClock`, base time and GL display/context:

| key | primitive | runs | status |
| --- | --- | --- | --- |
| `gst.producer.<id>` | a **Producer** (`producer.rs`) | one source pipeline from a `gst-launch` string, normalized to `prod=<id>=v` / `=a` | `gst.producer.<id>.status` |
| `gst.channel.<id>` | a **Channel** (`channel.rs`) | one fixed `glvideomixer`/`audiomixer` backbone with hot-plugged layer branches, normalized to `ch=<id>=v` / `=a` | `gst.channel.<id>.status` |
| `gst.consumer.<id>` | a **Consumer** (`consumer.rs`) | one output chain reading a channel (`ch=<id>=v|a`) or a native display window | `gst.consumer.<id>.status` |

Below a spec: `.transport` (producers: `{ paused, position, startedAt, speed, loop, start, end, duration }`) and
`.prop.<element>[.<pad>].<group>` (prop groups applied by `holds.rs`; the mixer pads, the wipe and master-FX
`glshader`s, faders and the audio strip). Everything else below a primitive is the engine's own status and is
ignored. An owner (`ext.<id>`) that is `disabled` or `stopped` idles its units; a failed unit goes to NULL and is
retried after 2, 5, then 10 s while the others run. A spec that cannot be parsed or validated is reported once and
not retried: only a new value can fix it.

A changed Producer or Consumer is **replaced** (NULL, drop, spawn); a Channel hot-plugs only the layer branches
whose source changed, and both sides of a layer stay attached, so a TAKE is a front-swap/alpha/wipe prop-group
update, never a relink. A Channel that reads a replaced Producer also re-plugs the branches of that producer: a
branch left waiting at the old producer's hold or EOS is not reliably re-attached to the new `intersink`, which
would freeze the channel after a media file change. The inter plugin keeps the consumers of a released producer
pending and attaches them to the next producer with the same name, so replacing an input's Producer does not
rewrite the Channel or its consumers. Sources with no audio get live silence, sources with no video get a live
black filler, so every `intersrc` a channel holds has a producer on the other end. Producers and Consumers link
their named `in_v`/`in_a` entry elements; a Consumer with a `mount` is served by the engine's RTSP server instead
of running.
The engine also serves WHEP (`gst.webrtc.offer|close`) on consumers that end in tees `t`/`ta`, and publishes
`gst.status` (capabilities, GPU, clock), `gst.devices`, the channel meter frames and loudness JSON.

The extension ships **disabled** (`"enabled": false`): machines without GStreamer stay untouched until an
operator enables it in the Extensions panel (`config.ext.gst = { "enabled": true }`). It needs GStreamer 1.24+,
the Rust plugins (`gst-plugin-inter`, `-livesync`, `-fallbackswitch`, `gst-plugin-stromdsp`) statically linked
and a GL context for the mixer (without one it runs on per-pipeline contexts and pays the copy);
`node ext/gst/install.mjs` builds and installs `gst-host`.

`ext.gst.ready` is published once the initial replay of all three namespaces is in the engine.

## Removed by GST.md

The element-level reconciler (`graph.rs`, `diff.rs`, `reconcile.rs`, `export.rs`) is gone, and no `gst.graph.*`
key exists. Nothing diffs an element/link graph any more: a changed Producer or Consumer is replaced (NULL,
drop, spawn), and a Channel hot-plugs only the layer branches whose source changed. The history of that engine
is in the spike results at the end of this file, which still use its names.

**Owner idling** survives, keyed by primitive: the `ext.<id>` status records are replayed before the three spec
watches, so a unit of an already idle owner never starts. `disabled` or `stopped` takes the owner's units to
NULL (a mount is unmounted) and reports `idle`; `starting`, `restarting` and `crashed` leave them idle;
`running`, or the record being deleted, builds them again. A spec written while its owner is idle is kept and
reported `idle`.

**Held prop groups** are kept by primitive key and target (`<el>.<group>` or `<el>.<pad>.<group>`) with their KV
revision whether or not the element exists; the prop-group section below has the rules. RTSP mounts do not get
held groups.

## Prop groups and tweens (T13)

**Owner decision (A9):** a generic tween keeps its two control points and adds samples of its easing between
them, because two points alone make cubic interpolation linear (`GSTREAMER.md` §2.1a). The 41 easings therefore
work on ordinary elements and pads.

`gst.producer.<id>.prop.<el>.<group>`, `gst.channel.<c>.prop.<el>.<group>` and `gst.consumer.<o>.prop.<el>.<group>`
(elements) and the same with `<el>.<pad>.<group>` (pads) are told apart by their number of tokens; any other key
below a primitive record is not a group. A written group is held (`holds.rs`) and, when its element runs,
applied at once; a deleted key is only forgotten, so its properties keep their last values (another group that
sets the same property is not applied again until the element is built again).

- **Precedence** is per property: of the groups of one element or pad that set a property, the one with the
  higher KV revision wins, in whatever order they arrive or are applied.
- **Held groups** apply to an element as it appears (a build, or a branch a Channel hot-plugs). A pad group
  whose pad does not exist yet waits, and is applied after the change that makes the pad (a mixer pad a
  branch requests). Pads that appear later by themselves (`pad-added`) are not watched.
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
  within 1.7e-3 of the easing for all 41 names, with at most 117 points. Points are clamped to the property's
  range. The element applies them when it syncs its values on a buffer, with the buffer's stream time, which is
  its running time on the engine's live pipelines (a non-live source with its own segment would differ). A
  direct value removes the property's binding first, so an older tween stops; a property that is not
  controllable gets its final value.

**Measured** (`cargo test tween::tests -- --nocapture`): the control-point source reproduces every easing
within 1.7e-3 through GStreamer's controller (`src/tween.rs`).

## Transport following (T14)

`gst.producer.<id>.transport` has the shape and meaning of `public/media-channel.js` (`{ paused, position,
startedAt, speed, loop, start, end, duration? }`, `startedAt` in hub ms). `transport.rs` ports `mediaElapsed`,
`mediaLimit` and `mediaEnded` with JavaScript's `Number()` and truthiness rules, tested against the 52 cases of
`test/vectors/transport.json` within 1e-9. The target is `mediaElapsed(record, hub now, loaded duration)`; the
loaded duration (the pipeline's duration query) is the fallback duration, as for a loaded media element. The
engine's own "at the limit" is `mediaEnded` without its `file` check (a transport has no file).

- **Hub time on the pipeline.** The pipelines share one base time with `start-time = NONE`, so a flushing seek
  would start the new segment at running time 0, long past. Instead every sink's sink pads get an offset: the
  running time (`Timeline`, the T13 mapping) of the hub instant the seek target belongs to. A seek aims 100 ms
  ahead (`LEAD_MS`), so the target frame is decoded and prerolled before its instant. The offset is kept and
  given again to sinks a later rebuild adds.
- **Seeks** are `FLUSH | ACCURATE` at the record's rate (`speed` clamped to 0.25–4), with the limit as the
  segment stop, on a first record and on any change of `paused`, `position`, `startedAt` or `speed`. A change
  of `loop`, `start`, `end` or `duration` is kept for the drift check and the limit, and does not seek by
  itself. A seek the Producer cannot take yet (no pipeline, a state change under way, no hub clock sample, spec
  state `null`) is pending: it runs when the pipeline settles in PAUSED or PLAYING, or on the next tick. A
  failed seek (a live source) is retried on each tick.
- **Building with a transport.** A Producer whose transport exists when it is built starts at PAUSED; once it
  has prerolled it seeks, then plays. The PAUSED of that preroll is not reported. A transport written before
  its Producer (the replay order) is kept, like a held prop group.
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
  and pauses there. At end of stream, `loop` seeks to the wrapped target (`start` plus the overshoot), with no
  `eos` event or status. Without `loop`, the Producer goes to PAUSED on its last frame and reports `eos` (event
  and status). A Producer held at its limit seeks again once the record no longer puts it there (a loop or a
  later out point written since).
- **Deleting the key** forgets the transport and leaves the Producer as it is: no seek, no change of state,
  and later statuses carry no `position`. The key is `persist:false` (the manifest); the engine stores the
  record only in memory (`Engine::transports`, one `Follow` per Producer).
- **Status.** A Producer with a transport carries `position` and `duration` (seconds, to the ms, read from the
  pipeline) in each playing or paused status, plus `eos: true` while it holds at its limit. The state, error
  and end-of-stream dedupe is unchanged. A tick also writes the status, with `since` = the time of the reading,
  only when it is news: the first tick after each seek, a position 0.25 s or more from the one last written,
  or a changed duration. A clip playing at speed 1 is written twice a second; a paused one is written once.
  A Producer with no transport key never gets a `position`.

**Measured** (`cargo test transport::tests -- --nocapture`): the 52 `test/vectors/transport.json` cases match
the JavaScript ports within 1e-9, and `a_plan_aims_ahead_wraps_a_loop_and_stops_short_of_the_limit`,
`a_loop_compares_the_phase_across_its_boundary` and `a_held_transport_pauses_a_playing_graph_only` cover the
seek plan, the loop wrap and the held limit (`src/transport.rs`).

## Meters, telemetry and delivery (T15)

- **Meter** (`meter: { subject, elements }` on a Channel spec): every listed element must be a `level`; the
  builder sets `post-messages=true` and `interval=40 ms`. The channel's bus watch keeps each element's last
  levels and publishes one frame every 40 ms while any of them has posted in the last 120 ms (then one silent
  frame): `[peakL, peakR, rmsL, rmsR]` per element, in order, each `round(clamp((dB + 60) / 60, 0, 1) × 255)`,
  silence and NaN as 0, mono reading channel 0 for both sides. `Channel::meter_spec` lists one `lv_<layer>` per
  layer, then `master_level`. Meters of a mounted Consumer are not collected (the RTSP server owns that
  pipeline's bus).
- **Loudness** (`loudness: { subject, element?, interval }`): the channel's `stromdsp-meter` (`mmeter`) posts
  its message on the channel's bus and the engine publishes the ST03 JSON shape (below).
- **Telemetry:** `gst.event` (JSON) on every error, warning, end of stream and reported state change of a unit,
  `{ kind, id, owner, type, message?, element?, time }` (`kind`/`id` are the primitive and its id, `type` the
  message kind, `owner` from the spec and `null` when it has none). A missing element or a failed start is a
  `gst.event` of type `error` plus the unit's `.status` with `state: "error"` and the message, then retries after
  2, 5 and then every 10 s. An invalid spec (bad JSON, an invalid id, an unparseable pipeline) is reported once
  and not retried; writing a new spec is the only fix. `event.gst.error` is the engine's own failures; today that
  is an RTSP port that cannot be bound, with `code: "rtsp-port"`.
- **Delivery:** the engine's KV writes and its messages (`gst.event`, `event.gst.error`) go through one ordered
  writer (`kv::write_all`); meter and loudness frames use a bounded queue of 64 beside it and are dropped when
  it is full, never queued for a slow connection.

## Screen windows (T53)

A Consumer of kind `screen` opens a native window on one of the hub machine's monitors and presents the
channel's picture there (`src/display.rs`, `consumer.rs`). Playout's `screen` output uses it for a local window
or a full-screen programme display; nothing about it is HTTP or a browser.

```json
{ "type": "screen", "mode": "fullscreen", "display": 0, "title": "Program" }
```

- **Fields.** `mode` is `fullscreen` (the default) or `window`; `display` is the monitor index, ordered left
  to right then top to bottom like the Displays extension's screen list; `width` and `height` are the windowed
  size (default 1280×720); `title` is the window title. A size or title the engine cannot use is a spec error.
- **Who owns the window.** The engine does: the event loop runs on the process's main thread (macOS requires
  it), so `main` starts the winit loop and the Tokio engine runs beside it. The Consumer only names what it
  wants; `consumer.rs` keeps the window guard and drops it when the Consumer goes, so a replaced Consumer or a
  changed `display` closes the old window before opening the new one.
- **Frames.** The appsink callback keeps the newest sample in a one-slot `FrameSlot` and asks the event loop to
  redraw. The redraw uploads RGBA (or BGRA) to a wgpu texture and draws it letterboxed on a black surface;
  frames are never queued, so a slow redraw drops frames instead of growing. A window is created before the
  pipeline starts, so its first sample already has somewhere to go. The appsink is **not clock-synced**
  (`sync=false`): the window is a live monitor, its wgpu present (`Fifo`) paces it against the monitor and
  the slot drops what it cannot show. A synchronized appsink in the same pipeline as the output's audio
  (`autoaudiosink`, a live sink with about 200 ms latency) accepted only one frame in ten — 5 fps from a
  50 fps channel — and the leaky queues dropped the rest.
- **Audio** is not the window's: playout's screen output sends the channel's mix to `autoaudiosink`, the
  machine's default audio device. The Consumer carries `stream` like the NDI/DeckLink outputs.
- **Status and headless machines.** `gst.status.display.available` says whether the event loop started. Without
  a window server (a headless Linux host, a session the engine cannot reach) it is `false`, the engine runs
  normally, and playout reports a screen output `unavailable` with `code: "screen-runtime"` instead of writing a
  Consumer that could not show anything.
- **Closing.** A window's close button hides it; the Consumer keeps playing and its status stays `playing`. The
  operator stops the output in playout's Outputs panel, which is the one place the output's state lives.
- **Tests.** `display.rs` has unit tests for the spec (defaults, mode, sizes, title) and the appsink-only rule;
  `consumer.rs` checks the stream mode's branches and the no-window-server error; `test/gst-workflow.test.mjs`
  opens a real window when the engine reports a window server (it skips otherwise).

## RTSP mounts (T16)

The engine runs a `gstreamer-rtsp-server` `RTSPServer` on `config.rtspPort` (default 8554, all
interfaces), with its GLib main loop on a thread of its own and a main context of its own. If the port is
taken, the engine keeps running without it: Consumers with a mount report the error, and `event.gst.error`
says so once. Pick another port in the manifest's `config` when 8554 is used by another RTSP server.

A Consumer with `mount` (a path such as `/main/pgm`) is not run by the engine: it becomes a shared
(`shared = true`) media factory at that path. Its payloaders are the elements named `pay0`, `pay1`, …
Removing the key unmounts the path and closes the clients watching it; a changed spec unmounts and mounts
again; two Consumers cannot share a path (the second reports an error). Its status is `null` while
no client watches and follows the media's state (`paused`, `playing`) while one does.

**Why a factory subclass.** The factory is an `RTSPMediaFactory` subclass whose `create_element` returns a
`gst::Pipeline` built from the output's Consumer chain: the chain plus an `intersrc ! queue` into its
`in_v`/`in_a` entry elements. The pipeline gets the engine's shared clock, base time and GL context like
every other Consumer, so an RTSP client's media runs on the same timeline as the Producers and Channels it
reads. The spec is built once into a throwaway pipeline when it is mounted, so a broken chain is an error
at once rather than a failure for the first client.

Check: `gst-launch-1.0 rtspsrc location=rtsp://127.0.0.1:8554/<mount> ! fakesink num-buffers=100`
ends with `Got EOS` once 100 buffers arrived.

## The channel mixer mapping (T17 on `glvideomixer`, A11; wipes ST06)

The channel uses `glvideomixer`; playout writes §2.4's semantic layer groups on its pads
(`gst.channel.<c>.prop.mix.sink_<p>.<group>`), and the engine translates them to the element's own pad
properties (`src/mixer/props.rs`, applied by `Holds::apply_mixer`). The element's pads do not
understand `x`, `opacity`, `transition-style` or a crop in fractions; the engine does, and it has what
the mapping needs: the output size (the mixer's src caps) and each source's size (the sink pad's caps).

| §2.4 group | Element property |
| --- | --- |
| `identity` `{ layer, side }` | `zorder` = `layer · 4` for side `a`, `layer · 4 + 2` for side `b` |
| `transform` `x`, `y`, `width`, `height`, `anchor-*` | `xpos`, `ypos`, `width`, `height` in output pixels |
| `transform` `crop-*` (fractions of the source) | `crop-left|top|right|bottom` in source pixels, with the visible part kept in place (A4) |
| `look` `opacity` × `visibility` × the side's share of `transition-position` | `alpha` |
| `look` `blend` | `blend-function-src-rgb`, `blend-function-dst-rgb` (the S1 pairs) |
| `wipe` (the `glshader` element, not a pad) | its `uniforms` structure; see "The wipe pass" |

- **Two sides, two zorders.** `b` (the incoming side) draws above `a` (the outgoing one), so `mix` is a
  real cross-dissolve rather than two stacked opacities; the gap of two keeps another layer from falling
  between them.
- **Alpha is a curve, not a number.** `cut` steps at the end, `dip` is piecewise, and a layer's opacity
  and visibility may tween at their own times. The engine samples the composed alpha every 10 ms into a
  GstController control source (`tween::bind_curve`) on the pad's `alpha`, so every easing and style
  animate exactly; a static change is set directly.
- **Geometry waits for the caps.** The mapping runs when a group arrives, and again when the channel
  reports `playing`/`paused`: a box needs the output size and a crop needs the source size. A group that
  arrives before them is held and applied at preroll.
- **Dip v1** fades `a` out and then `b` in over the layers below; the channel colour shows through
  (a separate transition-colour pad is T34). **`push` and `slide`** move the pads sideways on the same
  progress curve: `slide` moves `b` over a still `a`, `push` moves both by the output width;
  `transition-reverse` swaps the direction. **`wipe`** leaves both alphas at their own opacity and masks
  `b` in its shader (below), so `p = 0` is `a` and `p = 1` is `b`. **Rotation, perspective, clip, `levels`,
  the keys and the premultiplied blend pass are not applied yet** (T34); the engine logs a warning for a
  value it cannot apply and keeps the rest of the group. `multiply` and `screen` are exact at full
  opacity; below it the pass the S1 measurements describe is still missing.

### The wipe pass (STROM.md ST06)

Every layer side with a picture has a `glshader` in front of its mixer pad:

```
intersrc/color → queue → glupload → glcolorconvert → glshader (wipe) → glvideomixer.sink_<p>
```

The pass is on **both** sides, not only the channel's `b`: a take's incoming side is whichever side the
layer machine is not showing, and `front` flips after every take (T24), so the other side is the back on
the next take. Each side carries a `wipe` prop group on every sync (`layers.js`, `wipeGroup`): the back
gets the take's pattern and timing, the front the identity. `channel.rs` builds the shader with the fragment
from `src/mixer/wipe.glsl` (one source of truth, no GLSL in KV) and the identity uniforms. `glupload` before
the shader is required: a `glshader` reading system memory builds its own GL context and its GLMemory cannot
link to the mixer's shared-context pads. There is no CPU `videoconvert` in the branch; the Producer's tail
already publishes RGBA/BGRA/NV12/I420 and `glcolorconvert` does the rest on the GPU.

The group's values are the shader's uniforms (`Holds::apply_wipe` → `mixer::wipe::apply`):

| Value | Type | Meaning |
| --- | --- | --- |
| `u_pattern` | int | the mask: SMPTE 1–8, 21–24, or 101–116 for the Strom masks (table below) |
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

**SMPTE mapping.** 1–8 and 21–24 follow the numbers of SMPTE 258M-1993 and the descriptions in GStreamer's
`smpte` element. Where Strom has the same mask, its GLSL is ported; the boxes 3–8 and 22–24 are implemented
from the SMPTE definitions (Strom has only the linear and the vertical barn-door masks).

| SMPTE | Mask | `u_pattern` | Source |
| --- | --- | --- | --- |
| 1 | bar wipe, left to right | 1 | `wipe_linear` (`u_dx = 1`) |
| 2 | bar wipe, top to bottom | 2 | `wipe_linear` (`u_dy = 1`) |
| 3 | box from the top-left corner | 3 | new, SMPTE definition |
| 4 | box from the top-right corner | 4 | new, SMPTE definition |
| 5 | box from the bottom-right corner | 5 | new, SMPTE definition |
| 6 | box from the bottom-left corner | 6 | new, SMPTE definition |
| 7 | four boxes, from the corners to the centre | 7 | new, SMPTE definition |
| 8 | four boxes, from each quadrant centre to its corners | 8 | new, SMPTE definition |
| 21 | barn doors, vertical seam opening left/right | 21 | `wipe_barn_doors` |
| 22 | barn doors, horizontal seam opening top/bottom | 22 | new, SMPTE definition |
| 23 | box from the top edge's midpoint | 23 | new, SMPTE definition |
| 24 | box from the right edge's midpoint | 24 | new, SMPTE definition |

The remaining Strom masks have no SMPTE code; `wipe.pattern` selects them above 100:

| `u_pattern` | Mask | Source |
| --- | --- | --- |
| 101 | bar wipe, right to left | `wipe_linear` (`u_dx = −1`) |
| 102 | bar wipe, bottom to top | `wipe_linear` (`u_dy = −1`) |
| 103 | venetian blinds | `wipe_blinds` (`u_count = 12`) |
| 104 | checkerboard, staggered local reveal | `wipe_checker` (20×11 cells) |
| 105 | clock, from 12 o'clock clockwise | `wipe_clock` |
| 106 | iris open, centre out | `wipe_iris` (`u_iris_close = 0`) |
| 107 | iris close, outside in | `wipe_iris` (`u_iris_close = 1`) |
| 108 | luma, darkest first | `wipe_luma` |
| 109 | melt, column-staggered top-down reveal | `wipe_melt` (the upright, b-side branch; the dripping inverted branch is not ported) |
| 110 | noise dissolve | `wipe_noise` (90 px cells) |
| 111 | heart iris | `wipe_heart` |
| 112 | star iris | `wipe_star` |
| 113 | pinwheel, six blades | `wipe_pinwheel` (`u_blades = 6`) |
| 114 | crosshatch dissolve | `wipe_crosshatch` |
| 115 | hexagon dissolve | `wipe_hex` (48 px cells) |
| 116 | directional warp (drag on the sweep) | `wipe_warp` |

**Tests.** `mixer::wipe` is the CPU reference for every pattern: endpoints (`p = 0` is 0, `p = 1` is 1 at
every sampled pixel), monotonicity along `p`, a reference frame at `p = 0.5`, the border line, the SMPTE
table and the uniforms (`mixer::wipe::tests`). The channel's plumbing is covered by
`channel::tests::a_channel_hot_plugs_and_releases_colour_branches` (the wipe shader exists on every branch and
the resting pass is a passthrough), `a_take_updates_the_same_branches_and_pads` (a take changes the same pads)
and `every_producer_pixel_format_reaches_the_mixer_without_a_cpu_convert`. The GPU readback of every pattern
measured before GST.md went with the removed reconciler tests; the CPU reference and the shader's uniforms are
what the suite checks now.

Tests: `mixer::props` (pure: the box and crop in pixels, the zorder, the five transition styles, the
alpha product, a transition curve sampled from its style, push/slide with reverse — see
`mixer::props::tests`).

## The master FX pass (STROM.md ST07)

A post-mix `glshader` for full-frame takes: the channel backbone is

```
glvideomixer → glshader (vfx) → gldownload → capsfilter (RGBA) → queue → intersink ch=<c>=v
```

`channel.rs` builds the shader with `src/mixer/master_fx.glsl` and its identity uniforms, so the GLSL stays
one source of truth. The `gldownload` is required because a standalone `glshader` emits GLMemory and the
channel's capsfilter intersink takes system memory (every Consumer can read that today).

The group is `gst.channel.<c>.prop.vfx.fx` (the element is `vfx`):

| Value | Type | Meaning |
| --- | --- | --- |
| `master-fx` | string | `none`, `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative`, `ripple` |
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
grows too large for float32 after a day of runtime.

**Playout styles.** `transition.style` may name any of the eleven effects. The layer still needs a normal
pad transition underneath, so playout maps it (`server/master-fx.js`):

| Style | Base transition |
| --- | --- |
| `glitch`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll` | `delayed-cut` (a cut at p = 0.5, the envelope peak) |
| `flash`, `negative`, `ripple` | crossfade |
| `whipLeft`, `whipRight` | push left/right under directional motion blur |

`derive.js` writes the `fx` group from the layer machine's run/manual phase; a timed take carries
`master-fx-start`/`master-fx-duration`, a T-bar carries `master-fx-progress`. The group is always complete,
so a finished effect is reset in the same sync. The engine ignores an `fx` group on a channel whose `vfx`
element does not exist.

**Tests.** `mixer::master_fx` parses every name, checks the uniforms and the CPU reference's endpoints and
peak (`only_none_is_the_identity_pass`, `a_group_defaults_to_the_identity_and_parses_every_effect`,
`an_animated_group_parks_the_start_and_a_manual_one_uses_progress`, `the_reference_is_identity_at_both_ends`,
`the_reference_changes_the_picture_at_the_peak`). `channel::tests` builds the real `glshader` and checks the
passthrough switches (`a_channel_hot_plugs_and_releases_colour_branches`). The GPU readback per effect went
with the removed reconciler tests; the shared fragment and the uniform mapping are what the suite checks now.
The CPU references are in `src/mixer/master_fx.rs`.

**Measurement.** Eight live 1080p50 layers through the mixer and the pass on this machine (Apple M5 Pro,
GStreamer 1.28.9, GL 4.1 Metal). 10 s, after a 2 s warm-up and before the last second: **350/350 frames at
50.0 fps for both `none` and `glitch` at the peak, worst PTS gap 20.0 ms** (one frame). No software GL path
is measured: A11 has none, so the reference comparison is CPU math against the GPU, not software GL
against hardware.

## Integration test (T18)

`node --test test/gst-workflow.test.mjs` (also part of `npm test`) runs the engine under a scratch hub
(`dist/studio-hub`, a free port, a temporary home): it enables `gst`, writes `gst.producer.test=bars`
(live `videotestsrc` SMPTE bars) and `gst.channel.test` (layer 1 reads `prod=test=bars`), waits for
`playing`, and writes `gst.consumer.out=test=frames` (the channel picture to a JPEG file). A 320×180 layer
produces JPEGs; then the mixer pad's `look` group (`gst.channel.test.prop.mix.sink_2.look`,
`{ values: { opacity: 0 } }`) hides it, and the file's growth drops. Then `gst-host` gets SIGKILL:
`ext.gst` must go through `crashed`/`restarting` to `running` with a new pid, the three primitives and the
prop group are replayed from KV (the test writes nothing after the kill), and frames flow again. Each wait
has its own limit; a run takes about 12 s. A second test in the same file writes a `gst.consumer.out=test=screen`
of kind `screen` and waits for it to play, after checking `gst.status.display.available`; it skips on a
machine with no window server. The file is skipped when `bin/<goos>-<goarch>/gst-host` is missing;
`GST_HOST_BIN` overrides the path checked, while the hub always starts the manifest's binary. The engine
binds `config.rtspPort` (8554) as usual; when another RTSP server holds it the test is unaffected (the
engine reports `rtsp-port` and runs on).

## Developer setup

GStreamer ≥ 1.24 comes from the platform's package manager (§2.7 of `PLAYOUT.md`); the Rust
plugins are linked into `gst-host`, so only the GStreamer runtime and development files are
needed system-wide.

| OS | Install |
| --- | --- |
| macOS | `brew install gstreamer rustup` and `rustup-init` (Apple Silicon) |
| Linux (Debian/Ubuntu) | `apt install libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice gstreamer1.0-wpe mesa-vulkan-drivers`, plus rustup |
| Windows | GStreamer MSVC runtime + devel MSI; `PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\pkgconfig`; rustup (MSVC toolchain) |

The engine needs **Rust 1.92 or newer** (`rust-version` in `engine/Cargo.toml`: gst-plugin-stromdsp
and gstreamer-rs 0.25 need it). `rustup update stable` when `rustc --version` is older; `install.mjs`
checks it and stops with the required version rather than letting cargo fail.

On macOS the Homebrew rustup is keg-only; `install.mjs` puts `/opt/homebrew/opt/rustup/bin` and
`~/.cargo/bin` in front of `PATH` itself, so no shell setup is needed.

## Build and install

```bash
node ext/gst/install.mjs
node ext/gst/install.mjs --preflight   # check GStreamer 1.24+, headers, runtime elements and Rust, build nothing
```

This runs `cargo build --release` in `engine/` (build output in `engine/.target/`, gitignored) and
installs the binary to `ext/gst/bin/<goos>-<goarch>/gst-host[.exe]`, where `<goos>` is `darwin`,
`linux` or `windows` and `<goarch>` is `arm64` or `amd64` — the path the manifest's per-platform
`backend.command` names. The copy lands as a `*.tmp` file first and is renamed into place, so the
hub's extension watcher never restarts the backend on a half-copied executable (a finished binary
does restart it, which is what you want after a rebuild).

Then enable the extension in the Extensions panel. The engine needs `STUDIO_NATS_URL` etc., which
the hub passes to every backend; running `gst-host` standalone without them fails fast.

Checks: `cargo fmt --check && cargo clippy -- -D warnings && cargo test` in `engine/`
(rustup on `PATH`), `node --check ext/gst/install.mjs`, and `npm test` at the repo root.

`install.mjs` reads the engine's `rust-version` (`1.92`) and checks `rustc --version` before it starts
cargo, so an old toolchain fails with “gst-host needs Rust 1.92 or newer” instead of a cargo error or a
linker failure halfway through the build.

## Optional NDI and DeckLink runtimes (STROM.md ST10/ST11)

The engine does not bundle either runtime. Both are optional: `probe.rs` reports the eight factories in
`gst.status.elements`, and playout turns a record into `unavailable` with an `event.playout.error` code
(`ndi-runtime`, `decklink-runtime`) when a needed one is missing.

| Runtime | Factories | Install |
| --- | --- | --- |
| NDI | `ndisrc`, `ndisrcdemux`, `ndisinkcombiner`, `ndisink` | the NDI runtime from Vizrt (NDI Tools or the NDI SDK) and a GStreamer (gst-plugins-bad) built with gst-plugin-ndi; macOS Homebrew's 1.28 includes it, Linux distribution packages often omit NDI |
| DeckLink | `decklinkvideosrc`, `decklinkvideosink`, `decklinkaudiosrc`, `decklinkaudiosink` | Blackmagic Desktop Video (the driver) and a GStreamer (gst-plugins-bad) built with the DeckLink SDK |

`gst-inspect-1.0 ndisrc` / `gst-inspect-1.0 decklinkvideosrc` confirms each. The engine's device monitor also
lists DeckLink cards as `Video/Source`/`Audio/Source` when the plugin's device provider sees them. Hardware
tests are in `test/playout-io-hardware.test.mjs`, gated by `PLAYOUT_IO_HARDWARE=1`; without the runtime they
skip with the missing piece named, so a developer machine and CI stay green.

## Strom DSP elements (STROM.md ST01)

The engine links [Strom's audio DSP plugin](https://github.com/Eyevinn/strom-dsp) as a **dependency**,
pinned to the git revision `3309b00f360a4094b7bc9aae48c229e74febfe81` in `engine/Cargo.toml` (the crate
is `publish = false` upstream, so a branch would not be reproducible):

```toml
gst-plugin-stromdsp = { git = "https://github.com/Eyevinn/strom-dsp", rev = "3309b00f360a4094b7bc9aae48c229e74febfe81" }
```

The plugin pulls in the `strom-dsp` library itself, so no second dependency names it. `main.rs`
registers it with `gststromdsp::plugin_register_static()` after `gst::init()`, next to `gstrsinter`,
`gstlivesync` and `gstfallbackswitch`; a failure is fatal at startup, like theirs. There is no
`GST_PLUGIN_PATH`, no dynamic plugin install and no vendored copy. Its twelve elements work on
interleaved `F32LE`; a channel converts at the edges with `audioconvert` / `audioresample` and explicit
caps (STROM.md §1), which ST03/ST04 do for the master chain and the per-layer strip.

All twelve are in `engine/src/probe.rs`, so `gst.status.elements` reports them:

`stromdsp-gate`, `stromdsp-compressor`, `stromdsp-equalizer`, `stromdsp-limiter`, `stromdsp-ducker`,
`stromdsp-deesser`, `stromdsp-delay`, `stromdsp-stereo`, `stromdsp-cleanup`, `stromdsp-declipper`,
`stromdsp-meter`, `stromdsp-broadcastprocessor`.

`cargo test` registers the plugin in `tests::the_stromdsp_plugin_registers_its_meter` and checks that
`gst::ElementFactory::find("stromdsp-meter")` finds it; `probe::tests::the_stromdsp_elements_are_all_probed`
checks the probe list. A scratch hub enabled with `config.ext.gst = {"enabled": true}` reports
`ext.gst` `running` and `gst.status.elements` true for every one of the twelve (verified on this Mac,
GStreamer 1.28.9, with `GST_PLUGIN_PATH` unset; `gst-inspect-1.0 stromdsp-meter` outside the engine
finds nothing, which is the point of the static registration).

**Loudness stream (ST03).** A Channel spec may carry `loudness = { subject, element?, interval }`; the engine
reads the element's `stromdsp-meter` message on the channel's bus thread and publishes the ST03 JSON shape on
`subject` (`momentary`, `shortTerm`, `integrated`, `range`, `truePeak`, `samplePeak`, `rms`, `correlation`,
`channels`, `time` on the hub clock; silence stays −200). The element's `interval` property must be set at
construction (`channel.rs` sets it when it makes `mmeter`); setting it again after the element is created
deadlocks in the plugin, so `configure_meters` only checks the declaration. Playout names the subject
`playout.<c>.loudness`. The broadcast processor adds 269 frames in `standard` mode at 48 kHz (5.60 ms, 257 at
44.1 kHz, 133 in `low` mode); the channel budget is one frame at the channel rate (20 ms at 50p).

**License:** `MIT OR Apache-2.0`, copyright © 2026 Eyevinn Technology. Both license texts are in
[`third_party/strom-dsp/`](third_party/strom-dsp/); the upstream URL, revision, crate list and licensed
elements are recorded in [`THIRD_PARTY.md`](THIRD_PARTY.md).

**Build cost and size (measured on this Mac: Apple M5 Pro, Rust 1.100.1, GStreamer 1.28.9).** A clean
release build (`cargo clean && cargo build --release`, all dependencies) took **32.4 s** with the plugin
against **31.0 s** for the same tree without it (+1.4 s). The release binary is **16,753,744 B** with the
plugin against **15,335,808 B** without it, a delta of **+1,417,936 B (+1.35 MiB, +9.2 %)**; the binary
that was actually installed before this change was 15,335,168 B, so the shipped delta is +1,418,576 B.
All sizes are the same stripped release profile (`install.mjs`'s `cargo build --release`). The first
build after the dependency is added also fetches and compiles the `strom-dsp` crate and its DSP/FFT
dependencies (`ebur128`, `realfft`, `rustfft`, `fearless_simd`); that is included in the 32.4 s.

## Stinger analysis (STROM.md ST08)

A stinger clip is analyzed once, off the streaming path, and the result is what a take plans from
(PLAYOUT.md T50). `engine/src/stinger/` has two halves:

- **Layout** (`stinger/mod.rs`): `detect_layout(width, height, has_alpha, looks_grey)` reads the clip's shape
  (16:9, 4:3, 9:16, their side-by-side and stacked doubles). No I/O, no GStreamer. Planning a take from the
  analysis and the operator's record is playout's (`ext/playout/server/stinger.js`).
- **Analysis** (`stinger/analysis.rs`): `uridecodebin3` → `videoconvert` → `appsink` with RGBA caps; every
  eighth pixel of every frame is sampled for alpha coverage, luma and chroma. The result is
  `StingerClipInfo` (`width`, `height`, `framerateNum/Den`, `frames`, `durationMs`, `hasAlpha`,
  `detectedLayout`, `coverPeakMs`, `coverPeak`, `matteStartMs`, `matteMidpointMs`, `matteEndMs`,
  `analysisMs`). A decode is capped at 60 s. Results and failures are cached by path, mtime and length, so
  re-selecting a clip does not decode it again.

The NATS service `gst` exposes `gst.stinger.analyze` with `{ file }`, a path under `STUDIO_FILES_DIR`. A
relative path may not contain `..`; an absolute path must canonicalize under the folder (symlinks included);
a missing file is 404 and a clip no decoder can read is 422, both standard NATS service errors. The endpoint
is registered and its subscription flushed before `ext.gst.ready`, so the first request finds it. The decode
runs on `spawn_blocking`, one task per request, so it never occupies the runtime or a channel's bus thread.

Tests generate their own PNGs with `videotestsrc ! videoconvert ! caps ! pngenc ! filesink` in a scratch
folder (classic with alpha, side-by-side, stacked and mask-only), check the detected layout and the shape,
analyze a multi-frame PNG-in-MOV clip whose full-cover plateau puts the cut point on its middle frame, prove
the cache and the mtime invalidation, analyse a generated one-minute WebM within the 60 s timeout, and feed
a corrupt file to the handler and (when `nats-server` is on PATH) to a real service request. They skip with
a message when `pngenc`/`uridecodebin3` (or `vp9enc`/WebM) is not installed.

Ported from Strom's `backend/src/stinger/{mod,analysis}.rs` and `types/src/stinger.rs` at `b06d0a9`
(MIT OR Apache-2.0); see [`THIRD_PARTY.md`](THIRD_PARTY.md).

## Debugging a pipeline (was STROM.md ST16)

The `gst.graph.launch` request and the exporter behind it went with the reconciler: there is no service that
renders a graph as a `gst-launch-1.0` line any more. The specs already are launch strings — a Producer's
`pipeline` and a Consumer's `pipeline` — so a pipeline is debugged directly:

- a Producer's string pasted into `gst-launch-1.0 -v <string> ! fakesink` (its tails are the producer's, and
  the harness adds them), or a Consumer's chain with `in_v`/`in_a` replaced by a test source;
- the running engine with `GST_DEBUG=…` (the hub logs its stderr);
- `gst-inspect-1.0 <factory>` for an element's properties, and `gst.status.elements` for what this build has.

Nothing in the hub executes an arbitrary pipeline: a spec is data, and the engine (a supervised process of its
own) is the only thing that builds and runs it, in that Producer's or Consumer's isolated `gst::Pipeline`.

## WebRTC (WHEP)

**Result: PASS (engine + playout + a headless browser).** The engine serves `gst.webrtc.offer` and
`gst.webrtc.close` (§2.3); playout's `/playout/whep` mount builds a `playout=wr=<target>` graph, keeps the
session table and removes the graph 10 s after its last viewer (§2.5); `ext/playout/view.html?channel=…`
plays a channel through it. The browser test
(`test/playout-whep-browser.test.mjs`, scratch hub, Brave headless, 1920×1080p50 channel) saw
`currentTime` advance, `framesDecoded` grow, `DELETE` answer 200 then 404, and the `wr` graph key gone
after the grace period. No glass-to-glass latency is claimed for the service.

**Service.** `src/webrtc.rs` registers two endpoints on the `gst` service, in a per-process queue group
like the stinger analysis (every hub's engine receives leafnode requests; its own hub's playout must be
answered locally):

- `gst.webrtc.offer` `{ graph, video: "t", audio?: "ta", sdp }` → `{ session, sdp }`;
- `gst.webrtc.close` `{ session }` → `{ released }` (idempotent; playout turns an unknown id into 404).

The reconciler publishes each running graph's pipeline and element map to a shared `Registry` after a
build or an in-place diff, and forgets it when the graph is torn down, idled or fails. A request finds the
named tees in that map; a graph that has not been replayed yet is a 404 and playout retries after the
engine reports its status. Sessions belong to one build: a rebuilt pipeline (or a rebuilt tee)
closes them, and the viewers reconnect; an unrelated element change in the same graph keeps them. The registry also drops sessions when ICE fails or the peer connection closes; the signal runs
on a GStreamer thread, so it only sends the session id to the service task, which does the teardown.

**Handshake** (the order that works):

1. `set-remote-description` first; then `get-transceiver(mline)`, `sendonly`, codec preferences
   (`payload=<offer pt>`, `packetization-mode=(string)1` for H.264; OPUS for audio).
2. Request `sink_<mline>` on webrtcbin and link the queue's src; answer; `set-local-description` (this is
   what wires the ghost sink pad); only then bring the queue up and link the tee into it.
3. Each session is one `webrtcbin` (`bundle-policy=max-bundle`) with one leaky queue per tee (200 RTP
   buffers, about 250 ms at 720p50 — 5 buffers dropped most of the stream in the spike).
4. Host candidates only (no STUN/TURN server is set), gathered before the answer, at most 2 s. The
   candidates go into the **first** m-section, not the end of the SDP: `a=candidate` is media-level, and
   a bundled answer has one m-line, so appending at the end is wrong for a video+audio answer.
5. The answer goes out, then an upstream `GstForceKeyUnit` is sent from the video tee, so the viewer
   decodes a keyframe rather than waiting for `key-int-max` (one second at 50 fps). Chrome's initial PLI
   also reaches x264enc.

**Payload type.** webrtcbin does not rewrite RTP payload types, so the packets must carry a PT the offer
lists. The first viewer of a fresh graph sets the payloader's `pt` to its offer's value (102 for Chrome's
first H.264 format; 111 for Opus); a later offer that wants a different PT is refused with 415 instead of
breaking the running stream. That is a real limitation of one encoder feeding several viewers: all viewers
of one graph must agree on the PT, which every Chromium-family browser does.

**Layer targets and takes.** `playout=wr=<c>=<n>` resolves the layer's **front** side at the moment the
session opens; `<c>/<n>/next` resolves the back side. A take swaps the machine's sides rather than the
graphs, so an open layer preview keeps showing the old side after the take and needs a reconnect to follow
the new front. The channel target (`<c>`) reads `ch=<c>=v|a` and always follows the mix. T31 can decide to
rebuild the `wr` graph when the front flips; T30 documents the limitation instead of hiding it.

**Tests.** `src/webrtc.rs` has a real SDP round trip without a browser: a peer `webrtcbin` creates an
offer (H.264 + Opus), the engine answers, the peer applies the answer, and RTP buffers arrive on both
m-lines; `close` releases the session. It skips when `webrtcbin`/x264enc/the RTP elements are missing.
`test/playout-whep.test.mjs` covers the target parser, the graph builder, the session table and its 10 s
removal, the HTTP routes and the derive step leaving `wr` graphs alone.
