# gst — the GStreamer engine

The GStreamer engine of the playout server (the `playout` extension runs on top of it): a generic,
declarative pipeline host. Desired graphs and their element properties are KV keys under `gst.*`,
the engine reconciles its running pipelines to them and reports status, devices and streams back
(`PLAYOUT.md` §2.3 is the interface contract). It is a supervised hub backend like any other
extension, but it is a Rust binary, `gst-host`, not a Node script.

The extension ships **disabled** (`"enabled": false`): machines without GStreamer stay untouched
until an operator enables it in the Extensions panel (which writes `config.ext.gst` =
`{"enabled": true}`).

What exists today (T04, T10, T11, T12, T13, T14, T15, T16, T17, T53, ST01, ST06, ST07, ST10, ST11, ST16): the engine starts, registers its statically linked plugins
(`intersink` / `intersrc`, `livesync`, `fallbackswitch`, `stromdsp`) and its own `layermixer` element, connects to the hub's NATS server, and exits
cleanly on `ext.gst.shutdown` or stdin EOF with every pipeline at NULL. ST01 adds Strom's twelve
`stromdsp-*` audio elements (below). T10 adds the watch on
`gst.graph.>`, the hub clock (`clock.rs`), `gst.status` (`probe.rs`), `gst.devices` (`devices.rs`) and
the owners' status records (`owner.rs`). T11 builds one pipeline per
graph (`graph.rs`: elements, props through their GParamSpec (`props.rs`), request-pad and
sometimes-pad links, the shared base time, the requested state) and reports each under
`gst.graph.<g>.status` (`reconcile.rs`), with settled states only (the steps on the way to PLAYING are
not written): a deleted key goes to NULL
and removes its status, and a failed graph is retried after 2, 5, then 10 s while the others keep
running. T12 applies a changed spec to the running pipeline element by element (`diff.rs`, below), holds
prop groups until their element appears (`holds.rs`), and idles the graphs of an owner that is `disabled`
or `stopped`. T13 watches the prop groups below a graph and animates their tweens (`tween.rs`, below). T14
follows the transport key (`.transport`) with seeks on the hub clock and reports `position` and `duration`
(`transport.rs`, below). T15 adds taps, meters and
telemetry (`streams.rs`, below) and T16 serves graphs with a `mount` over RTSP (`rtsp.rs`, below).
T17 adds the `layermixer` element (`src/layermixer/`, below), so `gst.status.elements.layermixer` is
`true`.
`ext.gst.ready` is published once the initial replay is in the reconciler.

## Element-level reconciler (T12)

A changed `gst.graph.<g>` is diffed against the spec the pipeline runs (`diff.rs`) and applied in place.
An element whose name the change does not touch stays the same GStreamer object and keeps running.

- **Added element:** made with its props (set at construction, so construct-only props work), added and
  linked, given its held prop groups, then `sync_state_with_parent`, downstream first.
- **Removed element:** its links to the elements that stay are undone with the source pad blocked, a
  compositor-style request pad is released, then it goes to NULL (upstream first) and out of the bin, on
  the reconciler's thread, never a streaming thread.
- **Changed factory or tap:** a removal, then an addition under the same name.
- **Changed props:** set in place. A prop the new spec drops goes back to its default. A prop that cannot
  change where the element is (not writable, construct-only, or flagged mutable only up to READY or PAUSED
  while it is past that, such as `filesrc location` while playing) replaces the element instead. So does
  any prop change on a tapped appsink, because the tap owns some of its props.
- **Changed links:** unlinked, then linked again while the source pad is held. A link that moves between
  two elements that stay keeps its pad blocked until the new link and the new elements downstream are up.
- **Changed `state`:** set on the pipeline. A state reached at once is reported at once, and one still
  under way is reported by the bus. A settled-state message for a state the spec no longer asks for comes
  from before the change and is not reported.

**Blocking** is the S3 method with an IDLE probe (`IDLE | BLOCK_DOWNSTREAM`). It fires as soon as no data
passes the pad, or at once on a pad that is not streaming, and the old link is undone in it. A pad of an
element that stays is held: its data waits until its new link is made. A pad of an element that goes, or
a request pad about to be released, drops its data. Everything that can fail without touching the pipeline
is checked first: names, endpoints, factories and prop values. A diff that still fails, for example a pad
that does not go idle within 1 s or two pads that cannot link, makes the reconciler rebuild the graph. The
rebuild then reports the error the T11 way: an error status, `gst.event`, `event.gst.error` for a missing
factory, and the retries.

Not diffed: a graph that is not running (it failed and waits for its retry, or it is idle), and a mounted
graph (its spec is mounted again, as in T16). Both are built from scratch.

**Meters and taps across changes.** Taps and meters keep publishing through changes that do not touch them.
The meters are shared between the reconciler and the bus watch, and they are replaced when the change alters
them. A `level` element the meter no longer lists is not read any more. A meter that still lists a removed
element is the graph's error, the same as in a fresh build.

**Held prop groups** (`holds.rs`) are kept by graph and target (`<el>.<group>` or `<el>.<pad>.<group>`)
with their KV revision, whether or not the element exists. Of the groups that set one property, the higher
revision wins. A full build applies them to every element after linking and before the pipeline starts. A diff
applies them to each new element after linking and before it starts. A pad that does not exist yet keeps
its group held until a change makes the pad. T13 feeds them and applies them (below). RTSP mounts do
not get held groups.

**Owner idling.** The `ext.>` records come into the reconciler's queue. The engine starts the graph watch
only after their replay is queued, so a graph of an owner that is already idle never starts. A status of
`disabled` or `stopped` takes the owner's graphs to NULL: their pipelines (or mounts) are dropped and their
status is `idle`. The statuses in between (`starting`, `restarting`, `crashed`) leave them idle. `running`,
or the record being deleted, builds them again from their specs. A spec written while its owner is idle is
kept and reported `idle`.

**Measured** (`cargo test hundred_add_remove_cycles -- --ignored --nocapture`; machine and versions as in
S3): the S3 scenario driven through spec changes. Three live `videotestsrc ! capsfilter ! queue` branches at
1280×720@50 go into a playing `compositor`, and a fourth branch is added and removed 100 times (120 ms on,
80 ms off). Output PTS is measured by a pad probe on the appsink's sink pad. Result: 1050 buffers
(A444_16LE 1280×720@50), every PTS delta min = max = 20.000 ms, **0 gaps over 1 frame**, no error or warning,
the three base branches, `mix` and `out` are the same objects throughout, and the slowest change took
5.3 ms. The default `cargo test` runs the same scenario for 10 cycles.

## Prop groups and tweens (T13)

**Owner decision (A9):** a generic tween keeps its two control points and adds samples of its easing between
them, because two points alone make cubic interpolation linear (`GSTREAMER.md` §2.1a). The 41 easings therefore
work on ordinary elements; layermixer pads use their tween signal.

`gst.graph.<g>.prop.<el>.<group>` (an element) and `gst.graph.<g>.prop.<el>.<pad>.<group>` (a pad) are told
apart by their number of tokens; any other key below a graph is not read by the reconciler. A written group is
held (`holds.rs`) and, when its element runs, applied at once; a deleted key is only forgotten, so its
properties keep their last values (another group that sets the same property is not applied again until the
element is built again).

- **Precedence** is per property: of the groups of one element or pad that set a property, the one with the
  higher KV revision wins, in whatever order they arrive or are applied.
- **Held groups** apply to an element as it appears (a build, or an element a diff adds or replaces). A pad
  group whose pad does not exist yet waits, and is applied after the change that makes the pad (a request pad
  linked on a mixer that stays). Pads that appear later by themselves (`pad-added`) are not watched.
- **Values** go through the property's GParamSpec (`props.rs`). Without `tween`, or with a tween that has run
  out (`startedAt + duration` before now), the values are set now. With a tween, numeric values animate and the
  other values are set at once (when the group is applied, also for a `startedAt` in the future). Without a
  hub clock sample a tween cannot be placed, and its final values apply.
- **`layermixer` pads** get the element's `tween` signal for each double: `from` (when given) is set first,
  and a tween that began before the shared base time starts at running time 0 from its value there. A pad
  property the signal does not take (`layer`) goes the generic way.
- **Every other element or pad** gets a GstController `InterpolationControlSource` bound with
  `DirectControlBinding::new_absolute`: linear mode for `linear`, cubic otherwise, with control points at
  `start` and `start + duration` in running time (`hub_ms_to_running_time` on the shared base time). For a
  non-linear easing the points also sample the easing in between: every 10 ms (16 to 1000 segments), halved
  down to 50 µs where the curve leaves its chord by more than 1e-3 of the span. GStreamer's cubic mode falls
  back to linear interpolation with fewer than three points, so two points alone would make every easing
  linear (`two_points_alone_would_make_cubic_linear`). Over a 500 ms tween the bound source stays within
  1.7e-3 of the easing for all 41 names, with at most 117 points. Points are clamped to the property's range.
  The element applies them when it syncs its values on a buffer, with the buffer's stream time, which is its
  running time on the engine's live pipelines (a non-live source with its own segment would differ). A direct
  value removes the property's binding first, so an older tween stops; a property that is not controllable
  gets its final value.

**Measured** (`cargo test a_tween_animates -- --nocapture`): a graph built through the reconciler
(live `videotestsrc` 64×36@50 → `videobalance` → `fakesink sync=true`), a tween of `saturation` 0 → 2 over
1 s with `easeInOutSine` written while it plays, read by a probe on each buffer leaving `videobalance`: at
t = 0.2597, 0.4997 and 0.7597 the saturation was 0.31484, 0.99916 and 1.72839, equal to the easing at each
buffer's running time to 5 decimals (the test allows 0.01).

## Transport following (T14)

`gst.graph.<g>.transport` has the shape and meaning of `public/media-channel.js` (`{ paused, position,
startedAt, speed, loop, start, end, duration? }`, `startedAt` in hub ms). `transport.rs` ports `mediaElapsed`,
`mediaLimit` and `mediaEnded` with JavaScript's `Number()` and truthiness rules, tested against the 52 cases of
`test/vectors/transport.json` within 1e-9. The target is `mediaElapsed(record, hub now, loaded duration)`; the
loaded duration (the pipeline's duration query) is the fallback duration, as for a loaded media element. The
engine's own "at the limit" is `mediaEnded` without its `file` check (a transport has no file).

- **Hub time on the pipeline.** The pipelines share one base time with `start-time = NONE`, so a flushing seek
  would start the new segment at running time 0, long past. Instead every sink's sink pads get an offset: the
  running time (`Timeline`, the T13 mapping) of the hub instant the seek target belongs to. A seek aims 100 ms
  ahead (`LEAD_MS`), so the target frame is decoded and prerolled before its instant. The offset is kept and
  given again to sinks a later diff adds.
- **Seeks** are `FLUSH | ACCURATE` at the record's rate (`speed` clamped to 0.25–4), with the limit as the
  segment stop, on a first record and on any change of `paused`, `position`, `startedAt` or `speed`. A change
  of `loop`, `start`, `end` or `duration` is kept for the drift check and the limit, and does not seek by
  itself. A seek the graph cannot take yet (no pipeline, a state change under way, no hub clock sample, spec
  state `null`) is pending: it runs when the pipeline settles in PAUSED or PLAYING, or on the next tick. A
  failed seek (a live source) is retried on each tick.
- **Building with a transport.** A graph whose transport exists when it is built starts at PAUSED; once it
  has prerolled it seeks, then plays. The PAUSED of that preroll is not reported. A transport written before
  its graph (the replay order) is kept, like a held prop group.
- **Paused** (or `blank`, which freezes `mediaElapsed` too) runs a playing spec at PAUSED, on the committed
  frame. The status then says `paused`. A changed spec keeps that rule (the diff's state change uses the same
  effective state).
- **Drift check.** Every 500 ms after the last seek (`Input::Tick`; a new seek starts a new chain, and ticks
  of an older chain are dropped), on a pipeline that has settled: past 0.25 s between the position query and
  the target it seeks again. A loop compares the phase across its boundary (the `mediaSync` rule).
- **Limit.** A seek target at or past the limit without `loop` lands 1 ms before the limit (the last frame)
  and pauses there. At end of stream, `loop` seeks to the wrapped target (`start` plus the overshoot), with no
  `eos` event or status. Without `loop`, the graph goes to PAUSED on its last frame and reports `eos` (event and
  status). A graph held at its limit seeks again once the record no longer puts it there (a loop or a later
  out point written since).
- **Deleting the key** forgets the transport and leaves the graph as it is: no seek, no change of state, and
  later statuses carry no `position`. The key is `persist:false` (the manifest); the engine stores the record
  only in memory (`Reconciler::transports`, one `Follow` per graph).
- **Status.** A graph with a transport carries `position` and `duration` (seconds, to the ms, read from the
  pipeline) in each playing or paused status, plus `eos: true` while it holds at its limit. The state, error
  and end-of-stream dedupe is unchanged. A tick also writes the status, with `since` = the time of the reading,
  only when it is news: the first tick after each seek, a position 0.25 s or more from the one last written,
  or a changed duration. A clip playing at speed 1 is written twice a second; a paused one is written once.
  A graph with no transport key never gets a `position`, and behaves as before.

**Measured** (`cargo test a_transport_plays -- --nocapture`): a 10 s clip (`videotestsrc num-buffers=500
pattern=ball` at 50 fps → `x264enc` → `mp4mux`) played through `filesrc ! decodebin ! videoconvert !
fakesink sync=true`. With `{ position: 3, startedAt: now, paused: false }` the ticks wrote position 3.501 at
501 ms and **4.002 at 1002 ms**, duration 10.0. Pausing at 5 held position 5.000 and the same frame (PTS and
bytes) for 1 s. A loop written at 9.5 wrapped to 0.604 s at 1.1 s, matching the target. A loop at 23 played
from 3 (3.506 at 0.5 s). A single play from 9.6 ended paused with `eos`, on the frame at PTS 9.98 s.

## Taps, meters and telemetry (T15)

- **Tap** (`tap` on an `appsink`; on any other element it is a graph error): the builder puts a chain in
  front of the appsink and the links that name the appsink go to the chain's head: a leaky `queue`
  (`max-size-buffers=1`, so a slow tap never holds back its branch) → `videorate` → capsfilter
  `framerate=<fps>` → (`videoscale` → capsfilter `width=<w>,pixel-aspect-ratio=1/1` when `width` is given;
  the height follows the aspect ratio) → `videoconvert` → `jpegenc`. The appsink gets `sync=false`,
  `max-buffers=1`, `drop=true`, and each JPEG goes out on the tap's subject as raw bytes with
  `Content-Type: application/octet-stream`. The throttle is by timestamps: a tap on a non-live source
  with nothing else pacing the pipeline runs as fast as the source.
- **Meter** (`meter: { subject, elements }`): every listed element must be a `level`; the builder sets
  `post-messages=true` and `interval=40 ms`. The graph's bus watch keeps each element's last levels and
  publishes one frame every 40 ms while any of them has posted in the last 120 ms (then one silent frame):
  `[peakL, peakR, rmsL, rmsR]` per element, in order, each `round(clamp((dB + 60) / 60, 0, 1) × 255)`,
  silence and NaN as 0, mono reading channel 0 for both sides. Meters of a mounted graph are not collected
  (the RTSP server owns that pipeline's bus).
- **Telemetry:** `gst.event` (JSON) on every error, warning, end of stream and reported state change of a
  graph, `{ graph, owner, type, message?, element?, time }` (`message` is the state for `type: "state"`;
  `owner` comes from the spec, `null` when it has none). A missing element factory is also
  `event.gst.error` `{ level: "error", message, code: "missing-factory", address: "gst.graph.<g>", time }`,
  once per spec value (its retries do not repeat it); an RTSP port that cannot be bound is
  `event.gst.error` with `code: "rtsp-port"`.
- **Delivery:** the engine's KV writes and the reconciler's messages (`gst.event`, `event.gst.error`) go
  through one ordered writer (`kv::write_all`); tap and meter frames use a bounded queue of 64 beside it and
  are dropped when it is full, never queued for a slow connection.

## Screen windows (T53)

A `display` annotation on an element (an `appsink`) opens a native window on one of the hub machine's
monitors and presents its frames there (`src/display.rs`). Playout's `screen` output uses it for a local
window or a full-screen programme display; nothing about it is HTTP or a browser.

```json
{ "factory": "appsink", "props": { "sync": true, "max-buffers": 1, "drop": true },
  "display": { "mode": "fullscreen", "display": 0, "title": "Program" } }
```

- **Fields.** `mode` is `fullscreen` (the default) or `window`; `display` is the monitor index, ordered left
  to right then top to bottom like the Displays extension's screen list; `width` and `height` are the windowed
  size (default 1280×720); `title` is the window title. A size or title the engine cannot use is a graph error.
- **Who owns the window.** The engine does: the event loop runs on the process's main thread (macOS requires
  it), so `main` starts the winit loop and the Tokio engine runs beside it. The graph only names what it wants;
  `graph.rs` and `diff.rs` attach a guard to the element (`Live.displays`) and drop it when the element goes, so
  a rebuilt graph or a changed `display` closes the old window before opening the new one.
- **Frames.** The appsink callback keeps the newest sample in a one-slot `FrameSlot` and asks the event loop to
  redraw. The redraw uploads RGBA (or BGRA/RGBx/BGRx) to a wgpu texture and draws it letterboxed on a black
  surface; frames are never queued, so a slow redraw drops frames instead of growing. A window is created before
  the pipeline starts, so its first sample already has somewhere to go.
- **Audio** is not the window's: playout's screen graph sends the channel's mix to `autoaudiosink`, the machine's
  default audio device. The graph carries `stream` like the NDI/DeckLink outputs.
- **Status and headless machines.** `gst.status.display.available` says whether the event loop started. Without
  a window server (a headless Linux host, a session the engine cannot reach) it is `false`, the engine runs
  normally, and playout reports a screen output `unavailable` with `code: "screen-runtime"` instead of writing a
  graph that could not show anything.
- **Closing.** A window's close button hides it; the graph keeps playing and its status stays `live`. The
  operator stops the output in playout's Outputs panel, which is the one place the output's state lives.
- **Tests.** `display.rs` has unit tests for the spec (defaults, mode, sizes, title) and the appsink-only rule;
  `test/playout-graphs.test.mjs` checks the graph a screen output writes. The window itself needs a desktop
  session and is not part of the automated browser tests.

## RTSP mounts (T16)

The engine runs a `gstreamer-rtsp-server` `RTSPServer` on `config.rtspPort` (default 8554, all
interfaces), with its GLib main loop on a thread of its own and a main context of its own. If the port is
taken, the engine keeps running without it: graphs with a mount report the error, and `event.gst.error`
says so once. Pick another port in the manifest's `config` when 8554 is used by another RTSP server.

A graph with `mount` (a path such as `/main/pgm`) is not run by the reconciler: it becomes a shared
(`shared = true`) media factory at that path. Its payloaders are the elements named `pay0`, `pay1`, …
Removing the key unmounts the path and closes the clients watching it; a changed spec unmounts and mounts
again; two graphs cannot share a path (the second reports an error). The graph's status is `null` while
no client watches and follows the media's state (`paused`, `playing`) while one does.

**Why a factory subclass, not a launch string.** The factory is an `RTSPMediaFactory` subclass whose
`create_element` returns a bin filled by `graph::populate`, the same code that builds every other graph:
props converted through their GParamSpec (`props.rs`), request pads, `name.video` / `name.audio`
sometimes pads linked when they appear, and taps. A launch description would have to re-encode every prop
for `gst_parse_launch` (quoting, flags, caps, enums), express the sometimes-pad rule that `parse_launch`
does not have, and then be re-parsed under different rules, a second builder in effect. The spec is also
built once into a throwaway bin when it is mounted, so a broken graph is a graph error at once rather than
a failure for the first client.

Check: `gst-launch-1.0 rtspsrc location=rtsp://127.0.0.1:8554/<mount> ! fakesink num-buffers=100`
ends with `Got EOS` once 100 buffers arrived.

## The channel mixer mapping (T17 on `glvideomixer`, A11; wipes ST06)

The channel graph uses `glvideomixer`; playout writes §2.4's semantic layer groups on its pads
(`gst.graph.playout=ch=<c>.prop.mix.sink_<p>.<group>`), and the engine translates them to the element's
own pad properties (`src/mixer/props.rs`, applied by `Holds::apply_mixer`). The element's pads do not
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
- **Geometry waits for the caps.** The mapping runs when a group arrives, and again when the graph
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
intersrc/color → queue → videoconvert (RGBA) → glupload → glshader ("wipe": true) → glvideomixer.sink_<p>
```

The pass is on **both** sides, not only the graph's `b`: a take's incoming side is whichever side the
layer machine is not showing, and `front` flips after every take (T24), so the other side is the back on
the next take. Each side carries a `wipe` prop group on every sync (`layers.js`, `wipeGroup`): the back
gets the take's pattern and timing, the front the identity. The graph marks the element `"wipe": true`;
the engine sets the fragment from `src/mixer/wipe.glsl` (one source of truth, no GLSL in the KV graph)
and the identity uniforms at construction. `glupload` before the shader is required: a `glshader` reading
system memory builds its own GL context and its GLMemory cannot link to the mixer's shared-context pads.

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
branch's own timebase (a preloaded media graph starts at 0 whenever it starts, not at the channel's running
time), which is why the start is latched from the first buffer rather than converted from the hub clock; the
elapsed hub time is subtracted so a graph rebuilt mid-take resumes at its position. An animated wipe uses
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
table and the uniforms. `reconcile::tests::the_wipe_shader_masks_the_incoming_side_and_its_progress_comes_from_the_branch`
runs a real `glvideomixer` + `glshader` and reads the output back: the endpoints of **every** pattern
(`p = 0` is `a`, `p = 1` is `b`), the border line at the edge, SMPTE 1 at 0.5, SMPTE 3 and 21 at 0.5, the
clock and the iris at 0.5, an animated run through the first-buffer latch, and `u_invert`. The *shapes* at 0.5 of the hash-based
masks (checker, noise, hex, crosshatch) and the geometric heart/star/pinwheel are verified on the CPU
only: GPU `sin`/bisection rounding is not bit-identical, so a ±2/255 readback there would test the
driver's transcendentals, not the mask.

Tests: `mixer::props` (pure: the box and crop in pixels, the zorder, the five transition styles, the
alpha product, a transition curve sampled from its style, push/slide with reverse) and three `reconcile`
tests on a real `glvideomixer`: `a_mixer_pad_maps_the_layer_groups_to_element_properties` (the pad
properties, the blend pair, a mix's alpha following its tween),
`the_mixer_mapping_produces_the_expected_pixels` (a half-way mix reads 127,0,127; a boxed layer is red
inside and transparent outside) and the wipe readback above.

## The master FX pass (STROM.md ST07)

A post-mix `glshader` for full-frame takes: the channel graph is

```
glvideomixer → glshader ("master-fx": true) → gldownload → capsfilter (RGBA) → tee → intersink
```

The graph only marks the element (`"master-fx": true` in the GraphSpec, like the wipe pass); the engine
supplies `src/mixer/master_fx.glsl` and its identity uniforms, so the GLSL stays one source of truth. The
`gldownload` is required because a standalone `glshader` emits GLMemory and the channel capsfilter/tee take
system memory (the mixer's own bin downloaded internally before this pass existed).

The group is `gst.graph.<g>.prop.vfx.fx` (the element is `vfx` in the channel graph):

| Value | Type | Meaning |
| --- | --- | --- |
| `master-fx` | string | `none`, `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative`, `ripple` |
| `master-fx-progress` | 0..1 | the manual (T-bar) progress, when the group has no duration |
| `master-fx-start` | hub ms | the take's start; the engine latches the branch's first buffer PTS and subtracts the elapsed time |
| `master-fx-duration` | ms | the run length; 0 is the manual fader |
| `master-fx-intensity` | 0..1 | the effect's depth (default 1) |

`none` maps to `u_fx = 0` and is an exact identity pass. The shader keeps Strom's timing: `fx_linear_p()`
clamps the manual progress or the PTS-relative run, and `envelope()` is `4·p·(1−p)` (exactly 0 at both
ends), so a finished take returns the picture untouched. The ten upstream bodies are combined into one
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
so a finished effect is reset in the same sync. The engine ignores an `fx` group on a graph whose `vfx`
element does not exist.

**Tests.** `mixer::master_fx` parses every name, checks the uniforms and the CPU reference's endpoints and
peak. `reconcile::tests::the_master_fx_shader_matches_its_reference_frames` runs a real `glshader` with the
master fragment (after a `glvideomixer`, as in the channel graph) and reads back one frame per effect at
`p = 0.5` against the CPU reference within ±2/255; `none` is pixel-identical to its input. The hashed
`glitch` is checked structurally (it changes the picture) because its per-frame hash is the driver's
`sin`, not a portable number. The CPU references are in `src/mixer/master_fx.rs`.

**Measurement.** `examples/st07_master_fx.rs` runs eight live 1080p50 layers through the mixer and the
pass on this machine (Apple M5 Pro, GStreamer 1.28.9, GL 4.1 Metal). 10 s, after a 2 s warm-up and before
the last second: **350/350 frames at 50.0 fps for both `none` and `glitch` at the peak, worst PTS gap
20.0 ms** (one frame). No software GL path is measured: A11 has none, so the reference comparison is CPU
math against the GPU, not software GL against hardware.

## `layermixer` (T17)

> **Superseded** (`GSTREAMER.md` §2.1a A11). The mixer is `glvideomixer` with `glshader` passes. The element below is what was built and measured. It stays as the comparison baseline for performance and capabilities (S1, step 5). No graph uses it, and no task extends it.

The §2.4 mixer, phase-2 scope: a `VideoAggregator` subclass in Rust that renders with wgpu
(`src/layermixer/`: `mod.rs` the element and its pads, `gpu.rs` the renderer and its WGSL, `math.rs`
the pure parts) plus `src/easing.rs`, the 41 easings. It is registered statically in `main.rs` like the
linked plugins, so graphs use it by factory name and `gst.status` reports it.

- **Pads.** `sink_%u` request pads take RGBA, BGRA, NV12 or I420 at any size in system memory; YUV is
  converted in the shader with the pad's colorimetry (matrix and range). The src pad gives RGBA or NV12
  at the size and rate of the downstream capsfilter (without one, the base class's choice: the largest
  input and the best input rate). P010 input is not in T17's list and is not accepted yet.
- **Element properties:** `background` (`0xRRGGBBAA`), `adapter` (`auto`, `software` or an adapter
  name; read when the element starts), `adapter-info` (`{ backend, adapter, software }` of the running
  device, or of what `adapter` resolves to before start; `null` when nothing matches), and the inherited
  `force-live` and `latency`.
- **Pad properties:** `layer`, `side`; `x`, `y`, `width`, `height`, `anchor-x`, `anchor-y`, `rotation`;
  `crop-left|top|right|bottom`; `opacity`, `visibility`, `blend` (`normal`, `add`, `multiply`, `screen`);
  `key-mode` (`alpha`, the default, or `none`); and on the `a` pad `transition-style` (`cut`, `mix`,
  `dip`), `transition-position`, `transition-color`. Perspective, clip, the other keys, levels, wipes
  and the other blends are T34.
- **Geometry.** The source fills a `width` × `height` box (fractions of the output) whose point
  (`anchor-x`, `anchor-y`) (fractions of the box) sits at (`x`, `y`); `rotation` turns the box clockwise
  about that point, in pixels, so angles are right at any aspect ratio. The defaults are the full frame.
  A crop value is the fraction of the source removed at that edge; the rest keeps its place in the box
  (a crop masks, as in CasparCG; it does not stretch). Edges are antialiased over one output pixel.
- **Blends** use the W3C compositing formula on premultiplied colour, `co = cs(1 − ab) + cb(1 − as) +
  as·ab·B(Cb, Cs)`, with `B` = `Cs` (normal), `min(Cb + Cs, 1)` (add), `Cb·Cs` (multiply) and
  `Cb + Cs − Cb·Cs` (screen). `key-mode=none` makes the source opaque; `alpha` uses its own alpha.
- **Transitions.** Each layer is one image, `wa·A + wb·B + wc·C` in premultiplied colour (A and B are
  the layer's `a` and `b` pads with their own transform, crop, key and opacity; C is
  `transition-color` over the whole frame), composited with the `a` pad's `blend`, with `p` =
  `transition-position`:
  - **cut:** `a` while `p < 1`, `b` at 1 (as a CasparCG cut with a duration, which cuts at the end);
  - **mix:** `wa = 1 − p`, `wb = p` (a true cross-dissolve, not two stacked opacities);
  - **dip:** for `p ≤ 0.5`, `wa = 1 − 2p` and `wc = 2p` (a fades into the colour); for `p > 0.5`,
    `wc = 2 − 2p` and `wb = 2p − 1` (b fades in from it). At 0.25 the layer is half a and half the
    colour, at 0.5 the colour alone, at 0.75 half the colour and half b. The colour keeps its alpha, so
    a transparent `transition-color` makes the dip a fade-out followed by a fade-in.

  A layer without an `a` pad has no transition (cut at 0), so a `b` pad alone (a preloaded `next`) is
  not shown.
- **Tweens.** `tween(pad, property, to, start, duration, easing) -> bool` animates a double pad
  property from its value at the call to `to`, from running time `start` (ns) over `duration` ns.
  Before `start` nothing changes; a zero duration jumps at `start`. Every output frame evaluates the
  active tweens at its own running time (its PTS in the src segment, so a live and a non-live pipeline
  behave the same), clamps the result to the property's range, and stores it on the pad, where reading
  the property returns it. A newer tween of the same property replaces the older one; writing the
  property directly cancels it. Unknown pad or non-double property → `false`; an unknown easing name is
  linear (with a warning). The easings match `test/vectors/easing.json` within 1e-9.
- **Adapter.** `auto` takes the best hardware adapter (discrete, integrated, virtual, other) and falls
  back to wgpu's software adapter (WARP, lavapipe, llvmpipe) when there is none; `software` takes only
  the software adapter; any other value is an adapter name (case-insensitive). The adapters are what
  `wgpu::Instance::enumerate_adapters` lists, plus `request_adapter(force_fallback_adapter)` when that
  list has no software one. No match fails the state change (READY→PAUSED) with a resource error that
  names the selection and lists the adapters, for example
  `layermixer: adapter "software": no software adapter (WARP, lavapipe or llvmpipe) on this machine:
  wgpu found "Apple M5 Pro" (metal, Integrated)`.
- **Rendering.** It accumulates in `Rgba16Float` targets: the background, then per layer the layer
  image (additive draws into a layer target) composited through ping-pong targets; then one pass
  writes RGBA (un-premultiplied) or NV12 (Y and UV passes, colour over black, UV from each 2×2 mean),
  and the frame is read back into the output buffer. Every pass reads pixel centres from
  `@builtin(position)` and loads targets with `textureLoad`, so adapters differ only by float rounding
  and texture filtering.

**Tests** (`cargo test`, in `src/easing.rs`, `src/layermixer/math.rs` and `src/layermixer/tests.rs`):
pure unit tests for the easings (against the vectors), the transform, crop and edge math, the transition
weights, the colour matrices, the tween timing and the adapter choice; element tests for the pad
properties, the `tween` signal and `probe` reporting the element; and GPU tests at 320×180: the
reference frames, the tween against the easing vectors, BGRA/NV12/I420 inputs, NV12 output, key modes,
cut, dip at 0.5, background, a live tween, `adapter-info`, and `adapter=software` failing clearly.

**Reference frames.** `engine/tests/ref/*.png` are the outputs of `ref_scenes()` in
`src/layermixer/tests.rs`: a centred half-size box, a 45° rotation, a crop, the four blends, a mix at 0.5,
a dip at 0.25 and at 0.75, and a tween (opacity 0 → 1, `easeOutCubic`, from 100 ms for 500 ms at 20 fps)
sampled at running times 200, 350 and 500 ms (t = 0.2, 0.5, 0.8; `tween-0..2`). They were generated
once on hardware (Metal, Apple M5 Pro) with the ignored generator, which refuses to run on a software
adapter:

```bash
LAYERMIXER_WRITE_REFS=1 cargo test layermixer::tests::generate_refs -- --ignored --nocapture
```

Change a scene, regenerate, and look at the PNGs before committing them. They are read and written with
GStreamer's `pngdec`/`pngenc` (plugins-good), so the tests need no PNG crate. `refs_match_on_hardware`
checks the `auto` adapter and `refs_match_on_software` the software adapter, each within ±2/255 per
channel. On a machine without a software adapter (macOS) the software test prints `SKIPPED` and passes;
CI with WARP or lavapipe sets `LAYERMIXER_REQUIRE_SOFTWARE=1` so that a missing adapter fails instead
(`LAYERMIXER_REQUIRE_GPU=1` does the same for the hardware tests).

**Verified on this Mac** (Apple M5 Pro, Metal, macOS 27.2.1, GStreamer 1.28.9, wgpu 30.0.2): every
reference frame matches at 0/255; the tween pixels are 124, 223, 253 = 255 × `easeOutCubic`(0.2, 0.5,
0.8) within 1; NV12 and I420 inputs come back within 4/255 (mean 0.50) of their RGBA source; the NV12
output is within 0.59 of an exact f64 encode of the RGBA output; and a throwaway 8-layer 1080p50 live
run (release build, boxes with rotation and all four blends) gave 50.06 fps with no errors. **Not run
here:** the software-adapter comparison (macOS has no WARP or lavapipe; wgpu's fallback probe finds
none) and the software fallback of `auto`. Both are covered by tests that run where a software adapter
exists. `videoconvert`'s own NV12 round trip of the same frames is off by up to 7/255, so it is not used
as a precision reference.

## Integration test (T18)

`node --test test/gst-workflow.test.mjs` (also part of `npm test`) runs the engine under a scratch hub
(`dist/studio-hub`, a free port, a temporary home): it enables `gst`, writes `gst.graph.test=bars`
(live `videotestsrc` SMPTE bars → `videoconvert` → a tapped `appsink`, 10 fps at 160 px) and waits for
`playing` and JPEG frames (`FF D8`, `Content-Type: application/octet-stream`). A prop group
`gst.graph.test=bars.prop.src.look` = `{ values: { pattern: "black" } }` is read back through the tap: the
median frame must drop under 0.5 × the SMPTE median (measured 1677 B against 9532 B; 75 % bars, a change
that does nothing visible, give 0.82). Then `gst-host` gets SIGKILL: `ext.gst` must go through `crashed`
/ `restarting` to `running` with a new pid, the status key must be rewritten as `playing` by the new engine
(a newer KV revision), the spec and the prop group keep the revisions written before the kill (the test
writes nothing), and the frames come back still black (the replayed group). Each wait has its own limit;
a run takes about 10 s. The file is skipped when `bin/<goos>-<goarch>/gst-host` is missing;
`GST_HOST_BIN` overrides the path checked (`GST_HOST_BIN=/nonexistent` tests the skip), while the hub
always starts the manifest's binary. The engine binds `config.rtspPort` (8554) as usual; when another RTSP
server holds it the test is unaffected (the engine reports `rtsp-port` and runs on).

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
interleaved `F32LE`; a graph converts at the edges with `audioconvert` / `audioresample` and explicit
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

**Loudness stream (ST03).** A graph element may carry `loudness = { subject, element?, interval }`; the engine
reads the element's `stromdsp-meter` message on the graph's bus thread and publishes the ST03 JSON shape on
`subject` (`momentary`, `shortTerm`, `integrated`, `range`, `truePeak`, `samplePeak`, `rms`, `correlation`,
`channels`, `time` on the hub clock; silence stays −200). The element's `interval` property must be set at
construction (the graph's `props`); setting it again after the element is created deadlocks in the plugin, so
`configure_loudness` only checks the declaration. Playout sets it on `mmeter` and publishes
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

- **Pure planning** (`stinger/mod.rs`): `detect_layout(width, height, has_alpha, looks_grey)` reads the clip's
  shape (16:9, 4:3, 9:16, their side-by-side and stacked doubles) and `plan_clip(settings, info,
  matte_supported, fallback_duration)` resolves the variant, the downgrade when the mixer cannot composite a
  matte, and the classic cut point and mix. No I/O, no GStreamer.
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
runs on `spawn_blocking`, one task per request, so it never occupies the runtime or a graph's bus thread.

Tests generate their own PNGs with `videotestsrc ! videoconvert ! caps ! pngenc ! filesink` in a scratch
folder (classic with alpha, side-by-side, stacked and mask-only), check the detected layout and the shape,
analyze a multi-frame PNG-in-MOV clip whose full-cover plateau puts the cut point on its middle frame, prove
the cache and the mtime invalidation, analyse a generated one-minute WebM within the 60 s timeout, and feed
a corrupt file to the handler and (when `nats-server` is on PATH) to a real service request. They skip with
a message when `pngenc`/`uridecodebin3` (or `vp9enc`/WebM) is not installed.

Ported from Strom's `backend/src/stinger/{mod,analysis}.rs` and `types/src/stinger.rs` at `b06d0a9`
(MIT OR Apache-2.0); see [`THIRD_PARTY.md`](THIRD_PARTY.md).

## gst-launch export (STROM.md ST16)

`gst.graph.launch` is a read-only request on the `gst` service for debugging a graph in a shell:

```bash
nats req gst.graph.launch '{"graph":"playout=main=pgm"}'
nats req gst.graph.launch '{"graph":{"elements":{"src":{"factory":"videotestsrc"},"out":{"factory":"fakesink"}},"links":[["src","out"]]}}'
```

It replies `{ "launch": "…" }`: one `gst-launch-1.0` pipeline description, pasted after
`gst-launch-1.0 -v` (the shell splits it into the words gst-launch expects). `graph` is either a graph
name, the `<g>` of `gst.graph.<g>` (one key token, `[-_=a-zA-Z0-9]+`; the key is read from KV and a
missing one is 404), or a `GraphSpec` object. An invalid request, or a spec the engine itself would
reject (unknown factory, missing or read-only property, unknown element, bad state), is a 400 standard
service error. The endpoint is registered and its subscription flushed before `ext.gst.ready`, and it
uses the same per-process queue group as the WebRTC and stinger services.

**This is a debug view, not state.** The request writes nothing to KV, builds no pipeline and runs
nothing; `graph.rs` stays the only path from a spec to a running pipeline. There is no import from
gst-launch and no way to execute an arbitrary pipeline through the hub.

Rendering rules:

- **Order.** Elements in name order (`GraphSpec.elements` is a `BTreeMap`, so the JSON's insertion order
  is not kept), links in spec order. The output is deterministic for one spec.
- **Elements.** `factory name=<name> prop=value …`, with only the props that differ from their
  `GParamSpec` default (construct-only props included). Enums use their nick, flags `a+b`, strings are
  quoted and escaped (`\"`, `\\`, `\n`), caps and structures use their GStreamer string form quoted, and
  fractions `n/d`. A property set to its default is omitted.
- **Links.** Pad references: `name.` (the default pad), `name.pad` and `name.tmpl_%u` (a request pad).
  A `.video` / `.audio` endpoint becomes `name.video` / `name.audio` when the factory declares a pad
  template of that name (`flvmux`'s request pads), and `name.` otherwise (`decodebin`'s `src_%u`
  sometimes pads): gst-launch has no media-kind reference, so there it links the first pad that fits.
- **Not rendered.** `state`, `mount`, `tap`, `meter`, `loudness`, `display`, the prop groups and the transport
  are runtime layers, not spec elements. gst-launch starts a pipeline in PLAYING (the caller sets the state
  when it needs another one), a graph with a `mount` is served by the engine's RTSP server so its element
  chain is exported without the mount, taps and meters are engine-side chains, and prop groups and
  transports are KV keys outside the `GraphSpec`.

Tests: `cargo test export::` covers the simple graph, request-pad and named-pad links, property
defaults, quoting, enums/flags, determinism and the 400 cases, and (when `gst-launch-1.0` is installed)
runs the exported simple graph under `gst-launch-1.0 -v` and asserts exit 0.

## Spike results

### S1: `layermixer` feasibility

**Owner decision: hardware only is enough for now.** The software criteria below are waived (amendment
A7 in `GSTREAMER.md` §2.1a). The software parity test in T17 stays skipped until CI runs it with
`LAYERMIXER_REQUIRE_SOFTWARE=1`.

**Result: PASS on the hardware criterion (1080p50, 8 layers, Metal); the software and
hardware-vs-software pixel criteria are NOT EVALUABLE on this machine** (T17 has since built the element
on this spike: see `layermixer` (T17) above; its software-adapter reference test is ready for a machine
with WARP or lavapipe) — macOS has no software
adapter (no WARP/lavapipe). No blocker found: gstreamer-rs 0.25.4 exposes complete
`VideoAggregator`/`VideoAggregatorPad` subclass bindings, and the minimal wgpu element sustains the
target frame rate with headroom. Throwaway example: `engine/examples/s1_layermixer.rs` (modes
`bench`, `frame`, `diff`, `adapters`, `baseline`; built `--release`).

The example is a minimal `VideoAggregator` subclass per §2.4: 8 request pads (`sink_%u`, RGBA/BGRA
in, RGBA out at the size/rate of a downstream capsfilter), each layer with a general 3×3 homography
(4-point DLT solve, perspective divide in the shader — rotation, scale and a corner-pin perspective
all go through it), crop, chroma/luma key and levels; blend modes that read the destination through
ping-pong targets (normal/add/multiply/screen); output read back to system memory (the output
GstBuffer, one blocking map per frame). Pad parameters are set programmatically (T17 makes them pad
properties); the 8 sources are `videotestsrc` at 1920×1080@50 RGBA.

- **Machine:** Apple M5 Pro (16-core GPU, arm64), macOS 27.2.1 (26B131), Metal 4.
- **Versions:** GStreamer 1.28.9 (Homebrew), Rust 1.100.1, wgpu 30.0.2. Added to
  `engine/Cargo.toml` for this spike: `wgpu = "30"` (30.0.2), `pollster` (1.0.3), `bytemuck`
  (1.25.2), `glib` (0.22.11), `gstreamer-base` (0.25.4).
- **Adapters (`adapters` mode, verbatim):** wgpu enumerates exactly one: `name="Apple M5 Pro"
  backend=Metal device_type=IntegratedGpu software=false`. `force_fallback_adapter`: **none** —
  "No suitable graphics adapter found; noop support not compiled in, vulkan support not compiled
  in, metal had no fallback adapters, dx12 support not compiled in, gl support not compiled in,
  webgpu support not compiled in". `--adapter software` fails with `wgpu: no adapter for selection
  "software"` and produces 0 frames.

**Measurements** (8 layers, 1080p50, 30 s; per-frame phases inside `aggregate_frames`, 1499 frames):

| ms | mean | p50 | p95 | max |
| --- | --- | --- | --- | --- |
| total (CPU+GPU) | 11.52 | 11.25 | 13.16 | 20.57 |
| upload (8 × 1080p `write_texture`) | 6.45 | 6.38 | 7.06 | 12.25 |
| encode (command buffer) | 0.013 | 0.012 | 0.015 | 0.039 |
| submit | 0.235 | 0.230 | 0.272 | 0.630 |
| wait (submit → readback mapped) | 4.57 | 4.30 | 6.00 | 12.95 |
| copy (readback → outbuf) | 0.261 | 0.251 | 0.322 | 1.198 |
| GPU span (timestamp queries) | 0.221 | 0.174 | 0.698 | 1.454 |

- **Hardware sustains 1080p50 with 8 layers: PASS.** 1500 frames in 30.00 s = 50.00 fps, max PTS
  gap 1.00 frame; p95 frame time 13.16 ms < the 20 ms budget. A 1-layer control scales as expected
  (total p50 2.72 ms, GPU p50 0.044 ms).
- **Software sustains at least 1080p25 with 4 layers: NOT EVALUABLE on this machine** (no software
  adapter exists; see the verbatim probe above). Nothing was substituted for it.
- **Output pixel-equal within ±2/255 hardware vs software: NOT EVALUABLE on this machine** (same
  reason). The protocol is verified and deterministic, ready for a machine with lavapipe/WARP: the
  fixed 8-layer feature scene (homography incl. a perspective corner pin, crop, chroma key, luma
  key, levels, all four blends) reads back 8 294 400 bytes RGBA and gives CRC32 `9fbdf434` on every
  run (5 runs); two independent runs diff at max 0/255 (`frame` then `diff`). On such a machine:
  `frame --dump a.raw`, `frame --adapter software --dump b.raw`, `diff a.raw b.raw`.

**Latency added on Metal:** source → appsink p50 21.9 ms with the mixer vs 2.9 ms for a plain
`videotestsrc → appsink` baseline = **+19.0 ms ≈ 0.95 frame at 50 fps** — the aggregator's one frame
of collection latency (§2.4's inherited `latency`), not GPU cost.

**Findings for T17 (no blocker):**
- gstreamer-rs 0.25.4 subclass bindings are complete: `VideoAggregatorImpl` (`update_caps`,
  `aggregate_frames`, `create_output_buffer`, `find_best_format`), `VideoAggregatorPadImpl`
  (`prepare_frame`/`clean_frame`) and `prepared_frame(token)`/`current_buffer(token)` accessors that
  are only valid inside `aggregate_frames`. Request pads take their GType from the template
  (`PadTemplate::with_gtype(…, VideoAggregatorPad::static_type())`).
- Metal GPU timing quirk: the adapter reports WebGPU `TIMESTAMP_QUERY` but neither
  `TIMESTAMP_QUERY_INSIDE_ENCODERS` nor `_INSIDE_PASSES`, so `encoder.write_timestamp` is rejected;
  with pass-level `timestamp_writes`, begin-of-pass samples land but **end-of-pass samples stay 0**
  on the M5 Pro (Metal counter-sampling quirk; wgpu-hal's Metal backend documents such failures).
  The example brackets the layer passes between the begin sample of the clear pass and the begin
  sample of a tiny dummy pass after the copy. These are stage-boundary samples on Metal — treat the
  GPU column as approximate; the `wait` column bounds GPU + driver + map at queue depth 1.
- The system-memory readback costs `wait` p50 4.3 ms of the 11.25 ms total; that is the price of
  the §2.4 contract until T51 zero-copy. Upload (66 MB/frame of source textures) is the largest CPU
  cost and is exactly the RGBA worst case (YUV inputs are a shader variant of the same path and are
  not exercised in the spike).
- `update_caps` must fixate to a real frame rate: with an unfixed downstream (no capsfilter),
  `fixate` picks 0/1 and the aggregator divides by zero. §2.4's "at the size and rate set by a
  downstream capsfilter" is load-bearing.

### S1 on `glvideomixer` (A11)

The S1 gate, re-run on the channel mixer that A11 chose (GSTREAMER.md, S1 and §2.4). The spec is
`GSTREAMER.md` (the copy of the spec named `PLAYOUT.md` in the brief is not in the repo; S1 is at its
lines 554–569). Throwaway example: `engine/examples/s1_glvideomixer.rs`; run with
`cargo run --release --example s1_glvideomixer` (no arguments runs every workload, about 70 s).

**Result.** Criterion 1 **fails** on the strict timestamp check: every frame arrives and the count is
exact, but the first two output frames both carry PTS 0, so the 20 ms slot is empty at start-up (see
the start-up note). From 40 ms to 60 s the output has no drops, and it holds 50.000 fps. Criteria 2, 3
and 4 **pass**. Per the brief, the gate stops here: the wgpu comparison (step 7) was not run.

| # | Criterion (GSTREAMER.md S1, Pass) | Result |
| --- | --- | --- |
| 1 | every frame arrives, no drops over 60 s; output holds 50 fps within 0.5% | **FAIL** (strict PTS check; count exact; one 20 ms slot mislabelled at start) |
| 2 | each shader pass matches its CPU reference within ±2/255 | **PASS** (max 2/255) |
| 3 | normal and add within ±2/255 at 100% and 50%; multiply and screen at 100%; premultiplied pass below 100% | **PASS** (native normal/add max 1/255; premultiplied max 1/255) |
| 4 | `gst.status.gpu` reports the GL renderer and version | **PASS** (mixer context: Apple M5 Pro, 4.1 Metal - 91.7) |

**Machine and versions.** Apple M5 Pro (16-core GPU, arm64), macOS 27.2 (Darwin 27.2.0). GStreamer
1.28.9 (Homebrew), opengl plugin 1.28.9 (`glvideomixer`, `glshader`, `gltransformation`, `glupload`,
`gldownload`). GL renderer `Apple M5 Pro`, vendor `Apple`, version `4.1 Metal - 91.7`, GLSL `4.10`
(GL core profile). Rust 1.100.1. The example calls `gst_gl_context_thread_add` and `glGetString` through
FFI on libgstgl, so `Cargo.toml` is unchanged. Each `glshader` uses a core `#version 150` vertex and fragment
pair. The element's default vertex shader is ES and does not link with desktop fragment code (the
GStreamer log says "Linking ES shaders with non-ES shaders"); a fragment without `#version` fails with
"#version required and missing".

**Formats the mixer accepts from system memory (LAYER_CAPS).** The bin's sink template lists 70 formats
in system memory. Negotiating each one for real (appsrc → glvideomixer → RGBA capsfilter → appsink, one
frame) accepts 68. The two it rejects are the tiled `NV12_16L32S` and `NV12_4L4`. The four formats
`LAYER_CAPS` in `ext/playout/server/graphs.js` names (RGBA, BGRA, NV12, I420) are all accepted. The
accepted list: `A420 A420_10LE A420_12LE A420_16LE A422 A422_10LE A422_12LE A422_16LE A444 A444_10LE
A444_12LE A444_16LE ABGR ARGB ARGB64 AV12 AYUV BGR BGR10A2_LE BGR10x2_LE BGR16 BGRA BGRP BGRx GBR GBRA
GRAY16_BE GRAY16_LE GRAY8 I420 I420_10LE I420_12LE I422_10LE I422_12LE NV12 NV16 NV21 NV24 NV61 P010_10LE
P012_LE P016_LE RBGA RGB RGB10A2_LE RGB10x2_LE RGB16 RGBA RGBA64_LE RGBP RGBx UYVY VUYA Y210 Y212_LE Y410
Y412_LE Y41B Y42B Y444 Y444_10LE Y444_12LE Y444_16LE YUY2 YV12 v210 xBGR xRGB`. `LAYER_CAPS` needs no
change for the mixer.

**Media.** Eight 1920×1080 50 fps H.264 files, 65 s each (3250 frames), about 98 MB each (about 12 Mbps):
`x264enc bitrate=12000 tune=zerolatency speed-preset=veryfast key-int-max=50` from `videotestsrc
pattern=snow`. `tune=zerolatency` removes the B-frame edit-list offset (with B-frames the inputs started at
40 ms; the output showed the same start-up pattern). The files lived in the scratchpad and were deleted after
the run; `SRC_DIR` in the example names their folder.

**Workload A (criterion 1).** `filesrc → qtdemux → h264parse → avdec_h264 (system memory I420) →
identity sync=true → glvideomixer sink_%u` (eight full-frame layers, zorder 0–7, alpha 1, normal blend) `→
capsfilter RGBA 1920×1080@50 → appsink` (sync=false, drop=false), run for 60 s on the pipeline clock.
Final run:

| measure | result |
| --- | --- |
| output frames with PTS < 60 s | 3000 (expected 3000; 0.5% band 2985–3015); wall-clock rate 50.000 fps |
| output timeline | one 20 ms slot empty at start (first PTS 0, 0, 40, 60 … ms); no empty slot from 40 ms to 59.98 s |
| inputs, frames / empty slots | each of the 8 inputs: 3000 / 0 |
| QoS messages on the bus | 0 |
| CPU | 132.93 s user+sys over 60.01 s wall = 222% of one core |
| latency (arrival running time − PTS) | mean 8.15, p50 7.62, p95 10.94 ms; max 123 ms (first 5 s); last 5 s: p50 8.05, p95 10.49, max 19.86 ms |
| mixer context (A6) | Apple M5 Pro, 4.1 Metal - 91.7, GLSL 4.10 |

*Start-up note.* The first two output frames are two different frames (their content hashes differ),
both labelled PTS 0, and the 20 ms label is empty. The same labels appear with one input connected alone,
with identical content hashes in the same order (`S1_ONLY=7`, `S1_HASH=1`), so the eight-way mix is not the
cause. The inputs' own PTS are 0, 20, 40 ms. The aggregator reports itself live (its upstream latency query returns `live: true`, from the
`identity sync=true` inputs); the cause of the label is not isolated. Setting the mixer `latency` to 50 or 100 ms (3 s runs) did not change the
labels. No content loss is visible: the count is exact, and the first six frames are identical to the
single-input run frame for frame (content hashes), so the mix adds no change of its own. The
gate as written counts the mislabelled slot as a drop, so it fails; the owner decides whether a start-up
relabel is acceptable or the engine must fix it. Steady-state CPU is on the order of two cores for eight
software-decoded 12 Mbps streams; GPU time was not measured.

**Workload B (criterion 2).** Each pass is one `glupload → glshader → gldownload` chain, compared with the
CPU reference on the same 1920×1080 input. Layers 0–3: crop (fractions, bilinear), then levels (in-range,
gamma, out-range, contrast about 0.5, brightness, saturation about Rec.709 luma), then a luma key (smoothstep
on luma, invert, clip, gain) written to alpha. Layer 4: a horizontal soft wipe mask in alpha.

| pass | max error (8-bit) | values beyond ±2 | result |
| --- | --- | --- | --- |
| layer 0: crop (full), levels, luma key | 1 | 0 of 8 294 400 | PASS |
| layer 1: crop (0.1, 0.05, 0.9, 0.95), levels, luma key inverted | 2 | 0 | PASS |
| layer 2: crop (left half), levels, luma key | 1 | 0 | PASS |
| layer 3: crop (centre), levels, luma key with clip | 1 | 0 | PASS |
| layer 4: wipe mask (p 0.4, softness 0.1) | 0 | 0 | PASS |
| five layers in the mixer (normal, zorder 0–4, over black) vs CPU composite | 1 | 0 of 6 220 800 | PASS |

**Workload C (criterion 3).** Destination: an opaque image; source: an opaque image on zorder 1. References
(per channel, 0..1): normal `(1−a)d + a·s`; add `min(1, d + a·s)`; multiply `(1−a)d + a·s·d`; screen
`(1−a)d + a·(s + d − s·d)`. Native: the pad's `alpha` is the opacity and the §2.4 pair sets the blend
functions. Premultiplied: a `glshader` pass writes `(s·a, a)` and the pad alpha is 1.

| mode | 100% native (factors) | 50% native (factors) | 50% premultiplied (factors) |
| --- | --- | --- | --- |
| normal | max 0, PASS (src-alpha / one-minus-src-alpha) | max 1, PASS | max 1, PASS (one / one-minus-src-alpha) |
| add | max 0, PASS (src-alpha / one) | max 1, PASS | max 0, PASS (one / one) |
| multiply | max 0, PASS (dst-color / one-minus-src-alpha) | max 85, not exact below 100% (dst-color / one-minus-src-alpha) | max 1, PASS (dst-color / one-minus-src-alpha) |
| screen | max 0, PASS (src-alpha / one-minus-src-color) | max 127, not exact below 100% (src-alpha / one-minus-src-color) | max 1, PASS (one / one-minus-src-color) |

The native multiply and screen errors at 50% are the expected result: the native pairs are exact only at full
opacity (§2.4). The premultiplied pairs keep every mode within 1/255 at 50%.

**Workload D (step 5, record).** Crop, the same 1770×1000 box at (50, 40) with crops 100/50/30/50:

| variant | max error | CPU per frame (two runs) |
| --- | --- | --- |
| pad `crop-left/right/top/bottom` | 0 (exact) | 1.44 and 1.84 ms |
| `glshader` crop | 0 (exact) | 1.61 and 1.94 ms |

Rotation, 25° clockwise about the frame centre (A4), bilinear, reference computed in the example:

| variant | max error | CPU per frame (two runs) |
| --- | --- | --- |
| `glshader` rotation | 1 | 1.62 and 1.97 ms |
| `gltransformation rotation-z=-25 ortho=true` | 1 | 1.44 and 1.85 ms |

`gltransformation` takes its `rotation-z` positive counter-clockwise on screen: `rotation-z=+25` matches the
counter-clockwise reference within 1/255 and the clockwise one not at all. **Pick:** crop by the pad's `crop-*`
properties, and rotation by `gltransformation` with `rotation-z` set to the negative of the clockwise angle
(`ortho=true`). Both forms are correct in each case; the native form is cheaper in both runs, though the margin
is 5–11%.

**Not done.** Step 7 (the wgpu `layermixer` comparison), since criterion 1 failed. The NV12 output and the
GL-memory (`vtdec`) input variants of workload A, which were not part of the gate's stated workload. GPU timings.
The software GL path (A11). The NSApplication warning ("needs to be running on the main thread") printed 103
times; the GL elements work with it, so `gst_macos_main` was not used.

### S2: Browser sources

**Result: PASS on macOS for the pass criteria** — `gstcefsrc` in a `gst-host.app` bundle renders a
transparent test page at 1920×1080 through `cefdemux` with its alpha intact and the page animating; the
page connects to NATS and reports `document.hidden`. The **20-cycle RSS check and a steady-state CPU
figure are not completed**: later in the same session CEF stopped producing frames altogether (even
`about:blank`, `gst-launch-1.0` and a LaunchServices launch; details at the end), so those two checks
must be re-run after a reboot. Linux (`wpesrc`) was not exercised here. Throwaway examples:
`engine/examples/s2_browser.rs` (capture/fps) and `engine/examples/s2_cycles.rs` (start/stop RSS loop);
the test page and bundle live next to the capture output, not in the repo.

Pipeline (per source): `cefsrc url=<page> max-video-framerate=50/1 ! cefdemux name=d
d.video ! video/x-raw,format=BGRA,width=1920,height=1080 ! queue max-size-buffers=2
leaky=downstream ! appsink`. The test page is transparent with three known regions: an opaque red
200×200 box sliding 1720 px in 2 s (linear alternate), a white 200×200 box at `opacity: 0.5`, and an
opaque black status box; it logs `document.hidden`/`visibilityState` and the bus status to the CEF
console and writes `s2.test.hidden`/`s2.test.nats` to KV.

Numbers (raw BGRA frames, sampled pixels; 100- and 250-frame captures):

- **Alpha is preserved:** transparent corner (10,10) and mid-right (1890,1050) are `BGRA 0,0,0,0`
  (composited over magenta gives `255,0,255` where the page drew nothing); the 50 % white box is
  `128,128,128,128` (premultiplied); the black status box is `B0 G0 R0 A255`. No background is drawn
  by CEF (`draw-background=false` equivalent: `cefsrc` is windowless and the page's CSS background is
  transparent).
- **Animation works and is frame-exact:** the red box's bounding box advances 0→20→36→52→72… px
  (1720 px / 2 s = 860 px/s = 17.2 px/frame at 50 fps); consecutive-frame differences are
  0.21–0.28 % of the pixels (only the box edges).
- **NATS:** the CEF console shows `[s2] nats=online` on the test page, and the bus connection carries
  its KV writes; the page's own `nats=` status line is in the console log.
- **Visibility flips:** `document.hidden=false visibilityState=visible` at load, then
  `document.hidden=true visibilityState=hidden` about 5 s later. CSS/compositor animations keep
  running, but a page driven by `requestAnimationFrame` stops: set Chromium's
  `--disable-backgrounding-occluded-windows,--disable-renderer-backgrounding,`
  `--disable-background-timer-throttling` (and, if the page must keep painting, call
  `WasHidden(false)` / disable native window occlusion) for browser sources.
- **CPU:** not measured to a usable figure; the only sample taken (`ps -o %cpu`) was ~0.0–0.4 % for
  the host and CEF helpers while no pipeline was playing, so it says nothing about capture cost.

**CEF packaging (macOS, the part that matters):**

1. Build `gstcefsrc` from source with CMake against the Homebrew GStreamer. Its CMake downloads CEF
   itself (here `cef_binary_139.0.28+g55ab8a8+chromium-139.0.7258.139_macosarm64`) and builds
   `libgstcef.dylib`, the helper app bundles (`gstcefsubprocess.app`, `… (GPU|Renderer|Plugin|Alerts).app`)
   and copies `Chromium Embedded Framework.framework`.
2. Lay out the host bundle: `Contents/MacOS/gst-host` (any executable that links GStreamer),
   `Contents/Frameworks/Chromium Embedded Framework.framework` + the helper `.app` bundles,
   `Contents/PlugIns/libgstcef.dylib`, `Contents/PlugIns/locales/`, and a
   `Contents/PlugIns/Chromium Embedded Framework.framework -> ../Frameworks/…` link. `Info.plist`:
   `CFBundleExecutable=gst-host`, `CFBundlePackageType=APPL`, `NSPrincipalClass=NSApplication`,
   `NSHighResolutionCapable=false`.
3. **The helper apps must be reachable from the plugin's directory, not only from Frameworks.**
   `gstcefsrc` derives `browser_subprocess_path` from the *plugin* path
   (`get_plugin_base_path()` → `<PlugIns>/gstcefsubprocess.app/Contents/MacOS/gstcefsubprocess`) and
   the framework directory from the *main executable* (`Contents/MacOS/../Frameworks/…`). With the
   helpers only in `Frameworks`, CEF creates the browser but **no renderer/GPU child ever starts and
   nothing paints**; symlinking the five helper bundles into `PlugIns` makes them spawn. `locales/`
   next to the plugin is likewise the path `gstcefsrc` passes to CEF.
4. Run with `GST_PLUGIN_PATH=<bundle>/Contents/PlugIns <bundle>/Contents/MacOS/gst-host …` (or
   `open -W --env GST_PLUGIN_PATH=… <bundle> --args …`). Set `GST_CEF_CACHE_LOCATION` to a per-run
   directory when several instances may coexist: CEF's default root cache is shared and leaves a
   `SingletonLock` that makes later starts hang before any child appears.
5. In a non-GUI launch the macOS keychain probe can stall CEF initialization for ~26 s
   (`Keychain lookup failed: userCanceledErr`); `GST_CEF_CHROME_EXTRA_FLAGS='--use-mock-keychain,`
   `--password-store=basic'` (comma-separated) removes it.
6. CEF needs the **main thread** and its run loop: `set_state(PLAYING)` from a worker thread hangs in
   `CefInitialize` (no subprocess ever appears), so the cycle loop runs on the main thread and pumps
   the GLib main context between non-blocking sample pulls.

Environment: Apple M5 Pro, macOS 27.2.1 (26B131), arm64; GStreamer 1.28.9 (Homebrew); CEF 139.0.28;
macOS 27.2.1. **Open issue for the re-run:** after ~14 h and many forced CEF kills, CEF stopped
painting entirely in this user session — `cefsrc` creates the browser and the helper processes, but
no `OnPaint` arrives (0 frames for `about:blank` too, from `gst-launch-1.0` as well as from the
bundle), with `No rendezvous client, terminating process (parent died?)` in the GPU child on some
runs. This is environmental (it worked earlier in the same bundle), so the CPU and 20-cycle checks
above are left for the next session rather than reported as a spike failure.

### S3: Live element add/remove

**Result: PASS on output timestamps and errors; the memory/thread criterion passes the leak
reading but fails a strict "no change vs baseline" reading** (a one-time warm-up step, numbers
below). Throwaway example: `engine/examples/s3_add_remove.rs`.

**Owner decision: the per-cycle reading is the criterion (accepted). The memory-leak check is deferred to fine-tuning.**

A playing `compositor` (standing in for `layermixer`) with 3 live inputs takes a fourth branch
(`videotestsrc ! capsfilter ! queue` → a `sink_%u` request pad) added and removed 100× (120 ms on
/ 80 ms off per cycle): addition with `sync_state_with_parent`, removal with a `BLOCK_DOWNSTREAM`
probe on the queue's src pad (unlink + `release_request_pad` while blocked, then `set_state(NULL)`
+ `bin.remove` on the caller's thread — never on the streaming thread). A capsfilter per branch
pins 1280×720@50 (`videotestsrc` has no `caps` property); output PTS is measured by a pad probe on
the appsink's sink pad.

- **Machine:** Apple M5 Pro (arm64, 16 GPU cores, Metal 4), macOS 27.2.1 (26B131).
- **Versions:** GStreamer 1.28.9 (Homebrew), gstreamer-rs 0.25.4 (crates), Rust 1.100.1.
- **Output timestamps (PASS):** 1192 buffers, negotiated `A444_16LE 1280×720@50`; every PTS delta
  min = mean = max = **20.000 ms**, the exact frame period. **0 deltas over 1 frame** (no gap at
  all), in 5 runs including the controls.
- **Bus (PASS):** **0 ERROR, 0 WARNING** on the pipeline bus over the whole run.
- **Memory/threads** (`ps -o rss=` / `ps -M | wc -l − 1`, sampled right after each teardown):
  before 154,288 KB / 16 · after 50: 212,448 KB / 17 · after 100: 212,496 KB / 17 · after NULL:
  16 threads. The whole step lands in **cycle 1** (+58.2 MB ≈ 8 × the 7.37 MB A444_16LE frame);
  cycles 1→100 are flat (+176 KB total = +1.8 KB/cycle). Threads: +1 GLib pool worker from the
  first add, freed at NULL; a `sample` at cycle ~45 shows exactly one `c3:src`/`c3_q:src` pair (the
  on-air branch) — **no leaked branch threads** over 100 add/removes.
  - strict 0→100 reading: **FAIL** (RSS +37.7%, threads +1);
  - per-cycle leak reading (25→100): **PASS** (+1.8 KB/cycle, +0 threads).
- **Notes for T12/T15:** (1) the `ps` metric is coarse and step-wise: a no-op control (same 21 s,
  no add/remove) steps +7.2 MB and +14.5 MB and drifts 16→14 threads on its own, and attaching
  `sample`/`vmmap` mid-run adds steps (+29 MB, +72 MB at attach time); `vmmap` mid-run shows 162 MB
  live in 23 `Malloc Large` regions (frame-sized), peak footprint 205 MB. (2) An I420-output run
  did not scale the one-time step down proportionally (+39.3 MB at cycle 1, +4.4 MB over cycles
  25→100): its exact nature is unattributed, but it does not grow with cycle count. (3) Harness
  gotcha for T15 taps: an appsink nobody pulls queues every frame (`max-buffers` = 0 is unlimited)
  — one undrained tap measured +80 MB/cycle (= one 7.37 MB frame × 50 fps); a tap must consume its
  samples (`max-buffers=1 drop=true` or pull).

### S4: inter + livesync isolation

**Result: FAIL on "a routed channel adds at most 1 frame"; PASS on isolation (the mixer never
stalls, the last frame is held); `producer-name` can be changed live (recorded, no pass
criterion).** The S4 gate therefore does not pass as configured. Throwaway example:
`engine/examples/s4_inter_livesync.rs` (`cargo run --release --example s4_inter_livesync`, with an
optional `--livesync-latency-ns <ns>` diagnostic knob — not the pass configuration).

Machine: MacBook Pro, Apple M5 Pro (16-core GPU, Metal 4), macOS 27.2.1 (26B131), arm64.
GStreamer 1.28.9 (Homebrew); gst-plugin-inter 0.15.2 (`intersink`/`intersrc`) and
gst-plugin-livesync 0.15.0 (`livesync`), statically registered; Rust 1.100.1. Video only,
1280×720 RGB @ 50 fps (1 frame = 20.0 ms), measured with per-frame content hashes (FNV-1a over
every 16th byte) at two appsink taps plus the elements' own counters. All four pipelines (source,
source 2, mixer 1, mixer 2) share the system monotonic clock, one base time and `start-time =
NONE`: the base time read back identical on every pipeline after every state change (0/20
mismatches on the source's 20 re-PLAYINGs).

Setup: source `videotestsrc is-live pattern=ball ! caps ! intersink producer-name=x`; mixer 1
`intersrc producer-name=x ! livesync ! compositor force-live=true ! caps ! tee` → tap appsink +
`intersink producer-name=y`; the routed channel as mixer 2 `intersrc producer-name=y ! livesync !
compositor force-live=true ! caps ! appsink`. livesync defaults: `latency=0`, `late-threshold=2 s`,
`single-segment=false`, `sync=true`.

**A. 20 source NULL/PLAYING cycles (400 ms down, 400 ms up) — PASS.** The mixer never stalled and
the last frame was held in 20/20 cycles: 14–15 output frames per 300 ms settled down window
(≈50 fps), every frame identical to the last live frame. 0 EOS, 0 errors/warnings all run. Worst
output gap inside a down window 24.7 ms (1.2 frames); right after the source returns, a gap up to
62.7 ms (3.1 frames) while the new stream re-attaches (new caps/segment through the inter link);
the largest gap of the run (61 ms) and a PTS step of +320/−280 ms happen once at warmup (~0.4 s),
before the cycles. Note the churn even in steady state: at `latency=0` livesync discards every
buffer whose running time does not advance past its last output ("Running time regresses") and
repeats the previous one — ls1 in the B window: in=56 out=100 duplicated=44 dropped=44 — so
motion degrades to ~25 fps effective even though cadence and held frames are correct.

**B. Routed channel (mixer 1 → mixer 2) — FAIL.** Steady 2 s window, 98/100 frames hash-matched
between the two taps. Added latency (capture-time content age at sink 2 vs sink 1): min 0.1 /
mean 55.4 / p95 118 / max 159 ms = 2.8 / 5.9 / 8.0 frames at 50 fps, a sawtooth (0–160 ms) from
the churn above. Criterion "at most 1 frame (20 ms)": **FAIL**. The alternative measure, buffer
running times at the sinks, reads 0–15 ms — livesync preserves buffer timestamps while holding
frames back, so the delay shows up as lateness, not a PTS offset (in the diagnostic runs the PTS
delta is exactly 0.0 while content age is 50–80 ms); capture time is what a routed channel's
consumer actually experiences. Diagnostic runs with livesync `latency` set on both livesync
elements (not the pass configuration): at 10 ms/stage the churn vanishes entirely in steady state
(ls1 and ls2: in=out=100, 0 duplicated, 0 dropped) but the route still adds a steady 50.2 ms
(2.5 frames, p95 53.8); at 40 ms/stage it adds exactly 80.0 ms (4 frames, min 75.4, max 84.3).
The hop costs own livesync slack + ≈40 ms (~2 frames: upstream latency reported across the inter
link plus one compositor aggregation), and it accumulates along a route chain — no measured
configuration reaches ≤1 frame.

**C. `intersrc producer-name` changed while PLAYING — YES, it can change live.** The property is
writable (`ParamFlags(READABLE|WRITABLE|USER_4|USER_5)` = mutable-ready + mutable-playing) and
setting it unsubscribes the appsrc from the old producer and subscribes to the new one. x→x2: new
content first seen 14 ms (0.7 frame) after the write, 3 transition frames (60 ms), then the new
producer's steady content for 67 consecutive frames. x2→x: the old frame holds ~72 ms (stale
queue draining + livesync restart), new content from ~89 ms (4.4 frames). No error text at any
point in the whole run (bus log empty for error/warning/EOS), and the property reads back as set.

### S4 re-run without livesync (owner decision: minimal latency)

The owner decided that livesync is not needed now and that routes should have minimal latency. The
example takes `--no-livesync` (`cargo run --release --example s4_inter_livesync -- --no-livesync`):
both mixers run as `intersrc ! compositor force-live=true`, with no livesync. Same machine and method
as above.

- **A. 20 NULL/PLAYING cycles: PASS.** The last frame was held in 20/20 cycles; no EOS and no errors.
- **B. Routed channel: FAIL against the criterion (1 frame = 20 ms, judged on p95).** In a steady 2 s
  window, 99 of 101 frames matched between the two taps. Added latency by content age: min 36.2 /
  mean 40.1 / p95 43.4 / max 43.9 ms, which is 2.0 / 2.2 / 2.2 frames. The delay is steady: no repeats
  and no drops (the livesync counters read zero). The timestamp measure reads 0.0 ms, as before.
  With livesync (the first run) the same route added 2.8 / 5.9 / 8.0 frames (mean / p95 / max) and
  repeated 44 and dropped 44 buffers in the window.
- **C. `producer-name` changed while playing: YES.** x→x2 showed the new content after 14.5 ms, and
  x2→x after 73.2 ms. Unchanged from the first run.

What this means: at minimal latency a routed channel costs about two frames, and each further route
hop adds about as much.

**Owner decision: a routed hop passes at 2.5 frames for now (amendment A8 in `GSTREAMER.md` §2.1a).**
The measured 2.0–2.2 frames pass that bound, so S4 passes under it; the one-frame criterion no longer
applies. Each route hop adds its own delay, so program routes stay at one hop.

### S5: A/B preload + manual mix

**Result: PASS** — B starts from its frame 0 at the moment of the take with no black frame and the
crossfade follows the 60 Hz alpha ramp — **provided the take places B's clip at the take's running
time** (`gst_pad_set_offset` on the producer's last src pad, PLAYOUT §2.3 "map hub ms to pipeline
running time"). Resuming B against the shared base time alone fails (numbers below). Throwaway
example: `engine/examples/s5_ab_mix.rs` (`cargo run --example s5_ab_mix -- <out_dir>
<shared|rebase|rebase-keep|offset>`).

Method (objective, not impressions): generated raw RGBA clips, 320×180 @ 25 fps, 200 frames each,
frame *k* a solid colour that identifies it exactly — A(k) = (255, 97k mod 256, 64),
B(j) = (131j mod 256, 255, 128); the blue channel carries the blend alpha (out_b = 64 + 64α), so
every buffer at the compositor's pads and every captured output frame decodes to (frame, alpha,
error bar). Three pipelines, one shared clock, one shared base time, `start-time = NONE` (§2.3):
A and B each `filesrc → rawvideoparse → videoconvert → intersink` (B preloaded PAUSED on its first
frame — `gst-plugin-inter` forwards preroll samples), mixer `intersrc ×2 → queue → compositor
force-live=true → appsink` with B's pad alpha driven 0→1 by a 60 Hz property loop; at mix = 1 A
goes to NULL. Evidence per run: a BUFFER probe on both compositor sink pads (what the mixer
receives, exact decode), every output frame pulled at render time (decoded alpha/k/j + ambiguity
gap), every alpha write, 60 BMP frames and CSVs in the output dir.

| mode (how B's timeline is placed at the take) | (a) no black frame | (b) B frame 0 at the take | (c) 60 Hz ramp |
| --- | --- | --- | --- |
| `shared`: shared base time only | PASS (min max(mean RGB) 161.0, 0 black) | **FAIL** — B rushes: buffer spacing 0.6 ms vs 40 ms; the mix tail shows frame 145 where frame 58 belongs | PASS (slope 0.980 /s, max dev 0.069) |
| `rebase`: B `base_time` = take | PASS (167.0) | **FAIL** — paced 40.3 ms from frame 0, but the compositor's B pad freezes on frame 26 from +1.08 s to the end while buffers 27…64 keep arriving at the pad | PASS (0.994 /s, 0.051) |
| `offset`: pad offset = take running time | PASS (163.0) | **PASS** — frame 0 held at the take, then 1,2,3… at 40.1 ms; output tail +1 per frame, max dev 0.4 frames | PASS (0.982 /s, 0.069) |

Numbers (`offset` run): B buffers at the mixer: frame 0 (PTS 0) delivered at preload (−1499 ms) and
held at the take, frame 1 at +43.9 ms, mean spacing 40.1 ms (clip frame 40 ms); output frames in
[take, +80 ms] consistent with frame 0 (worst |mean R − (1−α)·255| = 0.0; j = 1 would differ by
2.2 there, inside the 8-bit band, so the pad probe is the exact proof); tail after the mix: 37
frames exact-decoded, j = 1…62 advancing +1 per frame, max |j − (content − take)/40 ms| = 0.4; no
black frame in [−1 s, +2 s]; ramp: 61 writes, mean gap 16.67 ms, decoded alpha slope 0.982 /s,
max |decoded − ideal| 0.069 (content time ≈ render − 30 ms, measured from the writes vs decoded
alpha); mix = 1 at +1000.2 ms, A released at +1000.5 ms, every frame after is pure B (α = 1,
resid < 3). The mechanism is visible in the B pad's events: the segment re-pushed at the take with
`base = 3.500487958 s` — the take's running time.

Findings for T14/T24 (transport):
- **A take must map the clip onto the running-time line** (§2.3 hub ms → running time):
  `gst_pad_set_offset` on the producer's last src pad (only reliable on source pads; it re-pushes
  the segment with the adjusted `base`), then PLAYING. The preloaded preroll frame is what the pad
  holds at the take and playback paces 0,1,2… from there.
- **A resumed pipeline with 0-based timestamps breaks the mixer.** Shared base time alone: B
  catches up as fast as the intersrc consumer queue lets it (0.6 ms spacing) and the mix shows
  mid-clip content. `base_time = take`: pacing is right but the buffers' running times stay in the
  past — the compositor stops updating the pad on frame 26 (reproducible 3/3 runs) and holds it;
  a diagnostic that keeps the foreground alive (`rebase-keep`) instead skips/repeats frames
  (26,26,26 then 29; 36,36 then 38). `livesync` (S4) is the designated mixer-side fix-up, but the
  producer-side placement is what makes it frame-exact.
- Frame 0's display at the take is not provable from the mixed output alone (at α ≤ 0.017 the
  j = 0 vs j = 1 signature is α·131 ≤ 2.2, inside the rounding band); probe the producer's buffers
  (pure frames decode exactly) instead.

Environment: Apple M5 Pro (16-core GPU, Metal 4), macOS 27.2.1 (26B131), arm64; GStreamer 1.28.9
(Homebrew); rustc 1.100.1; gstreamer-rs 0.25.4, gst-plugin-inter 0.15.2. Encoder inventory
(`gst-inspect-1.0`; the spike needs none — raw clips): x264enc, vtenc_h264[_hw], vtenc_h265[_hw],
vtenc_prores, avenc_* (libav), vp8/9enc, av1enc, jpegenc, pngenc; mp4mux/qtmux, avimux,
mpegtsmux, webmmux — all present.

### S6: WHEP through the hub mount

**Result: PASS** — a plain `RTCPeerConnection` WHEP client in the harness browser plays the live
H.264 stream through the hub mount: answer `a=sendonly` with only H264/PT 102, 410 frames received
and 409 decoded with 0 packets lost, glass-to-glass median 31.8 ms (p95 58.2 ms) and first frame at
214 ms. Throwaway example: `engine/examples/s6_whep.rs` (`cargo run --example s6_whep --
<nats-url>`); the browser page, scratch hub and driver are a throwaway harness next to the example's
output, not in the repo.

Method: the path is the one T30 will use — `POST /spike/whep` (a throwaway extension with a
manifest `http` mount, the bridge in `core/hub/httpserver.go`) → Node backend → NATS request
`spike.s6.offer` → the Rust example, which owns one `webrtcbin` per viewer off a tee of
`videotestsrc is-live → caps → <burn-in> → timeoverlay → videoconvert → x264enc
tune=zerolatency speed-preset=ultrafast key-int-max=50 bitrate=4000 → h264parse →
video/x-h264,profile=constrained-baseline → rtph264pay config-interval=-1 pt=102 → tee`.
`DELETE` on the returned `Location` closes the session (200). Latency is measured glass-to-glass: the
probe paints the frame's capture unix time as 64 16×16 px bit blocks in the I420 luma plane (neutral
chroma under the strip), the page decodes it from a canvas in `requestVideoFrameCallback` and
compares with its own clock — the engine and the browser run on one machine, so it is one clock.
First frame is `tOffer → first rVFC` (cross-checked with `framesDecoded` in `getStats`).

Numbers (one run, Brave 158.1.100.58 headless, 1280×720 @ 50 fps, localhost): offer round trip
62.7 ms (of which ICE gathering to `complete`), `setRemoteDescription` 1 ms, track 63.6 ms, first
rVFC frame 214.1 ms, first decoded frame 239.6 ms (pass: < 1.5 s). Glass-to-glass over 323
presented frames: min 10.8, median 31.8, mean 35.7, p95 58.2, max 65.1 ms (pass: < 300 ms).
Inbound: 6752 RTP packets, 410 frames received, 409 decoded, 0 lost, 1 PLI (the initial keyframe
request), 0 NACK; the nominated candidate pair is host/udp with 0 rtt. Answer:
`m=video 9 UDP/TLS/RTP/SAVPF 102`, `a=mid:0`, `a=sendonly`, `a=fmtp:102 ... profile-level-id=42001f`
(the offer's profile; the encoder's own SPS is 42c020, below). No console errors.

Findings for T30 (the order and the trap are what cost the time):

- **Set the remote description first, then take its transceiver.** Chrome's offer carries `a=mid:0`,
  and `webrtcbin` matches sink pads to transceivers by mid before anything else. A sink pad requested
  before `set-remote-description` belongs to a transceiver with a NULL mid; the offer then creates a
  second, `recvonly` transceiver for m-line 0 and ignores the pad's, so `create-answer` intersects
  every offered format to `inactive` (m-port 0). The working order is: `set-remote-description` →
  `get-transceiver(0)` → `set_direction(sendonly)` → `set_codec_preferences` → request
  `sink_<mline>` → link the queue's src → `create-answer` → `set-local-description`.
- **`set-local-description` is what wires the sink pad.** The pad is a ghost pad whose target is set
  from the local description (`_connect_input_stream`), and `webrtcbin` holds a blocking probe on it
  until then. Waiting for RTP caps before answering therefore never completes — answer first.
- **Declare codec preferences without the encoder's SPS-derived fields.** The pad caps carry
  `profile-level-id=42c020` (from the SPS) and Chrome offers `42001f/42e01f`, and the answer rejects
  the m-line when the strings differ. Preferences of
  `application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload=<offer pt>,`
  `packetization-mode=(string)1` intersect with the offer and keep the offer's profile in the answer;
  the in-band SPS configures the decoder.
- **Caps field types matter in that string.** `packetization-mode=1` parses as an int and does not
  intersect the offer's string field; write `packetization-mode=(string)1`.
- **The per-viewer queue counts RTP packets, not frames.** `max-size-buffers=5` with
  `leaky=downstream` dropped ~60 % of the packets whenever webrtcbin's send path was a few ms behind
  (Chrome decoded nothing: 24 packets, then a stalled picture). 200 buffers ≈ 250 ms at 720p50: 0
  lost, and the latency above includes it.
- **Bring the queue up only after both sides can exist.** Sync the queue (its src already linked to
  the webrtcbin pad) and then link the tee into it; linking the tee into a NULL queue kills the tee's
  flow (`not-negotiated` up the whole pipeline), and syncing a queue whose src is unlinked stops its
  task on `NOT_LINKED` and it does not resume.
- **`rtph264pay pt` is fixed for the session.** webrtcbin does not rewrite the payload type, and
  changing it mid-stream re-pushes caps and breaks the pad/transceiver association; align it once
  (Chrome assigns 102 to its first H264 format) and keep it.
- **Headless Chrome still needs the GPU path for `requestVideoFrameCallback`.** With `--disable-gpu`
  the stream decoded (762 frames) but no frame was presented, so rVFC never ran and the page showed
  "waiting"; the same flags without it present normally. Add the background-throttling opt-outs.
- **The burn-in must neutralize chroma.** Painting only the luma plane leaves the bars' U/V under the
  strip, so "white" blocks decode tinted and the red-channel read is meaningless; and with
  `start-time = NONE` the pipeline's base time is not usable 100 ms after PLAYING — derive the
  unix-ms base from the first buffer's own PTS at the probe.

Environment: Apple M5 Pro (16-core GPU, Metal 4), macOS 27.2.1 (26B131), arm64; GStreamer 1.28.9
(Homebrew); rustc 1.100.1; gstreamer-rs 0.25.4 (`gstreamer-webrtc` with `v1_24`); Brave 158.1.100.58
headless over CDP. No STUN/TURN: host candidates only, gathered before the answer (non-trickle).

### T30: WHEP service

**Result: PASS (engine + playout + a headless browser).** The engine serves `gst.webrtc.offer` and
`gst.webrtc.close` (§2.3); playout's `/playout/whep` mount builds a `playout=wr=<target>` graph, keeps the
session table and removes the graph 10 s after its last viewer (§2.5); `ext/playout/view.html?channel=…`
plays a channel through it. The browser test
(`test/playout-whep-browser.test.mjs`, scratch hub, Brave headless, 1920×1080p50 channel) saw
`currentTime` advance, `framesDecoded` grow, `DELETE` answer 200 then 404, and the `wr` graph key gone
after the grace period. No glass-to-glass latency is measured for T30: the numbers in §S6 belong to the
spike's 1280×720 chain and are not claimed here.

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

**Handshake** (the S6 recipe, in the order that works):

1. `set-remote-description` first; then `get-transceiver(mline)`, `sendonly`, codec preferences
   (`payload=<offer pt>`, `packetization-mode=(string)1` for H.264; OPUS for audio).
2. Request `sink_<mline>` on webrtcbin and link the queue's src; answer; `set-local-description` (this is
   what wires the ghost sink pad); only then bring the queue up and link the tee into it.
3. Each session is one `webrtcbin` (`bundle-policy=max-bundle`) with one leaky queue per tee (200 RTP
   buffers, about 250 ms at 720p50 — 5 buffers dropped most of the stream in S6).
4. Host candidates only (no STUN/TURN server is set), gathered before the answer, at most 2 s. The
   candidates go into the **first** m-section, not the end of the SDP: `a=candidate` is media-level, and
   the S6 answer had one m-line, so appending at the end is wrong for a bundled video+audio answer.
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

### S13: WHEP sink spike (STROM.md ST13)

**Result: no adoption. Keep the T30/S6 hand-rolled `webrtcbin` path.** The spike used the system
`whepserversink` (GStreamer 1.28.9, gst-plugin-webrtc 0.15.4, Homebrew; `whipclientsink` is present too)
on the same Mac and the same Brave headless browser as S6. No production code changed.

Two pipelines were tested:

- **Pre-encoded H.264 relay** (the closest shape to S6): `videotestsrc is-live pattern=ball 1280×720@50 !
  timeoverlay ! videoconvert ! x264enc tune=zerolatency speed-preset=ultrafast key-int-max=50 bitrate=4000 !
  h264parse ! video/x-h264,profile=constrained-baseline ! whepserversink run-web-server=true
  web-server-host-addr=http://127.0.0.1:18081/ video-caps=video/x-h264`.
- **Raw input, sink-side encode** (`whepserversink` without `video-caps`): it selected VP8, not H.264, so
  it is not a like-for-like H.264 path.

Measured with a plain WHEP page (POST offer to the signaller, `RTCPeerConnection`, `requestVideoFrameCallback`):

| Run | Answer round trip | `ontrack` | First presented frame | Inbound |
| --- | --- | --- | --- | --- |
| H.264 relay | 132.8 ms | 337.6 ms | **419.3 ms** | 747 received / 746 decoded, 0 lost, 15 keyframes |
| VP8, sink-side encode | 102.8 ms | 301.6 ms | **350.3 ms** | 7 received / 6 decoded, 0 lost, 2 keyframes |

The S6 path's first frame was **214.1 ms** and its glass-to-glass median **31.8 ms** (p95 58.2 ms). This
spike did not measure glass-to-glass for `whepserversink` (no burn-in harness), so only the first-frame,
signalling and transport numbers above are comparable. The H.264 run's 15 keyframes over the roughly 15 s
session match the encoder's 1 s `key-int-max`; there was no extra keyframe forced by the join.

Why it loses for Studio Hub:

- **It is a second HTTP server and control plane.** The WHEP endpoint is the signaller's own server at
  `/whep/endpoint` (`signaller::host-addr`, default `127.0.0.1:9090`), not the hub's `/playout/whep` mount.
  The element has its own static web server and its own signaller object. Making it fit would mean proxying
  POST/PATCH/DELETE to the signaller and keeping a second session table beside `playout`/`gst`.
- **No host-only ICE policy in the WHEP signaller.** The answer carried `srflx` candidates from the default
  public STUN server; S6/T30 deliberately uses host candidates only (no STUN/TURN).
- **Less control over codec and keyframe policy.** With raw input it chose VP8; forcing H.264 through
  `video-caps` failed caps discovery in this build, while the S6 path fixes H.264, the payload type and
  `GstForceKeyUnit` on join explicitly.
- **It owns encoding, consumer detection and session cleanup.** That duplicates the graph/tee registry and
  the `gst.webrtc.offer`/`close` service that T30 already uses for channel, layer and input targets.

The plugin's action signals (`post`, `delete`, `patch`) are the supported external-server route if this is
revisited: they would let the hub mount own the HTTP endpoint while the sink owns the session. That is a
larger change than ST13 and would still duplicate the engine's session registry, so it is not proposed now.
The spike is closed; T30 and `src/webrtc.rs` stay as they are.
